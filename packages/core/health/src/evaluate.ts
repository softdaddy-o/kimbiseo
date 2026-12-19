import { z } from 'zod';
import type { HealthLevel, HealthReport, HealthScoreSignal } from '@kimbiseo/contracts';
import { diskSignals, parseDiskKey } from './disk.js';
import { SIGNALS } from './signals.js';
import type { HealthInputs, SignalDef, Thresholds } from './signals.js';

/** `health.json`: only thresholds change by settings; formulas are code (core 4.9). */
export const HealthRulesSchema = z
  .object({
    schemaVersion: z.number().int().optional(),
    signals: z.record(z.string(), z.object({ yellow: z.number().optional(), red: z.number().optional() }).strict()).default({}),
  })
  .strict();
export type HealthRules = z.infer<typeof HealthRulesSchema>['signals'];

const RANK: Record<HealthLevel, number> = { unknown: -1, green: 0, yellow: 1, red: 2 };
const SCORE: Partial<Record<HealthLevel, number>> = { green: 100, yellow: 50, red: 0 };
const worst = (a: HealthLevel, b: HealthLevel): HealthLevel => (RANK[a] >= RANK[b] ? a : b);
const UNKNOWN_TO_YELLOW_MS = 60 * 60_000;

function levelOf(def: SignalDef, value: number, th: Thresholds): HealthLevel {
  const beyond = (limit: number): boolean => (def.compare === 'gte' ? value >= limit : value > limit);
  if (beyond(th.red)) return 'red';
  if (beyond(th.yellow)) return 'yellow';
  return 'green';
}

export function thresholdsOf(def: SignalDef, rules: HealthRules): Thresholds {
  const r = rules[def.id] ?? {};
  return { yellow: r.yellow ?? def.defaults.yellow, red: r.red ?? def.defaults.red };
}

/** Rule names in `health.json` that match no signal; the server logs them so a typo is not silently ignored. */
export function unknownRuleKeys(rules: HealthRules): string[] {
  const known = new Set(SIGNALS.map((s) => s.id));
  return Object.keys(rules).filter((k) => !known.has(k) && parseDiskKey(k) === null);
}

/** The same inputs and the same time give the same report (a pure function). */
export function evaluate(args: { inputs: HealthInputs; rules?: HealthRules }): HealthReport {
  const { inputs } = args;
  const rules = args.rules ?? {};
  const computedAt = inputs.now.toISOString();
  const modules: HealthReport['modules'] = {};
  for (const def of SIGNALS) {
    const th = thresholdsOf(def, rules);
    const m = def.measure(inputs, th);
    let level: HealthLevel;
    if (m.value === null && !m.floor) {
      level = 'unknown';
      const since = inputs.unknownSince?.[def.id];
      // Only a failed read ages into yellow; a signal that cannot be measured here stays unknown (core 4.9).
      if (!m.unavailable && since && inputs.now.getTime() - Date.parse(since) > UNKNOWN_TO_YELLOW_MS) level = 'yellow';
    } else {
      level = m.value === null ? 'green' : levelOf(def, m.value, th);
      if (m.floor) level = worst(level, m.floor);
    }
    if (def.maxLevel === 'yellow' && level === 'red') level = 'yellow';
    const signal: HealthScoreSignal = {
      id: def.id,
      module: def.module,
      value: m.value,
      unit: def.unit,
      level,
      thresholds: { ...th, direction: def.direction },
      window: def.window,
      reasons: level === 'yellow' || level === 'red' ? m.reasons.slice(0, 20) : [],
      note: m.note ?? null,
      unavailable: m.unavailable === true,
      sampledAt: null,
      computedAt,
    };
    (modules[def.module] ??= { level: 'unknown', score: null, signals: [] }).signals.push(signal);
  }
  // The signals of the external disk values (module `machines`): one per measured drive, only when something was measured.
  for (const signal of diskSignals(inputs.external ?? [], rules, inputs.now)) (modules[signal.module] ??= { level: 'unknown', score: null, signals: [] }).signals.push(signal);
  const moduleScores: number[] = [];
  let overall: HealthLevel = 'unknown';
  for (const mod of Object.values(modules)) {
    const scored = mod.signals.filter((s) => s.level !== 'unknown').map((s) => SCORE[s.level] as number);
    mod.score = scored.length ? scored.reduce((a, b) => a + b, 0) / scored.length : null;
    mod.level = mod.signals.reduce<HealthLevel>((l, s) => worst(l, s.level), 'unknown');
    if (mod.score !== null) moduleScores.push(mod.score);
    overall = worst(overall, mod.level);
  }
  return { overall: { level: overall, score: moduleScores.length ? moduleScores.reduce((a, b) => a + b, 0) / moduleScores.length : null }, modules, computedAt };
}

/** The ids of the signals of a report, flat. */
export const signalsOf = (r: HealthReport): HealthScoreSignal[] => Object.values(r.modules).flatMap((m) => m.signals);

// ---------------------------------------------------------------------------------------------
// Level changes and flap suppression (derived caches; reset on restart)

export interface LevelChange {
  id: string;
  from: HealthLevel | null;
  to: HealthLevel;
  reasons: HealthScoreSignal['reasons'];
}

export interface Monitor {
  /** Applies flap suppression to a report and returns the levels as shown plus the changes to record. */
  step(report: HealthReport): { shown: Record<string, HealthLevel>; changes: LevelChange[] };
  /** When each signal first became `unknown` (for the one-hour rule). */
  unknownSince(): Record<string, string>;
}

/**
 * Downward moves (toward red) apply at once; an upward move needs two evaluations in a row that agree (core 4.9).
 * After a restart the first evaluation records only yellow and red.
 */
export function createMonitor(): Monitor {
  const shown = new Map<string, HealthLevel>();
  const pending = new Map<string, { level: HealthLevel; count: number }>();
  const since = new Map<string, string>();
  return {
    unknownSince: () => Object.fromEntries(since),
    step(report) {
      const changes: LevelChange[] = [];
      const out: Record<string, HealthLevel> = {};
      for (const s of signalsOf(report)) {
        // The start of a failed read is kept while the read keeps failing, also after the one-hour rule has turned the level yellow
        // (a yellow with no value is that aged level); only a read that works again clears it.
        if (s.value === null && !s.unavailable && (s.level === 'unknown' || s.level === 'yellow')) {
          if (!since.has(s.id)) since.set(s.id, report.computedAt);
        } else since.delete(s.id);
        const prev = shown.get(s.id) ?? null;
        let next: HealthLevel = s.level;
        // A signal that goes unknown for a moment (one failed read) keeps its last level: no red/unknown/red flapping in the log.
        if (s.level === 'unknown' && prev !== null && prev !== 'unknown' && !s.unavailable) {
          out[s.id] = prev;
          continue;
        }
        if (prev !== null && RANK[s.level] < RANK[prev] && s.level !== 'unknown') {
          const p = pending.get(s.id);
          const count = p && p.level === s.level ? p.count + 1 : 1;
          pending.set(s.id, { level: s.level, count });
          next = count >= 2 ? s.level : prev;
        } else pending.delete(s.id);
        if (next !== prev) {
          shown.set(s.id, next);
          if (RANK[next] >= 1 || (prev !== null && RANK[prev] >= 1)) changes.push({ id: s.id, from: prev, to: next, reasons: s.reasons });
        }
        out[s.id] = next;
      }
      return { shown: out, changes };
    },
  };
}
