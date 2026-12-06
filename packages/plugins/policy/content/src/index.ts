import { readFileSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { z } from 'zod';
import { CONTENT_FIELDS, MAX_SCAN } from './match.js';
import type { WireResult, WireRule } from './match.js';
import type { PluginContext, PolicyAction, PolicyContext, PolicyPlugin, PolicyPluginModule, PolicyResult } from '@kimbiseo/contracts';

// The general content rule engine behind the `content-policy` pack. The engine knows no banned word: the rules are data
// (a values file, or the `rules` option), and what a rule matches never appears in a reason, an event or an error.

/** The version of the rules file format. A file with a higher version is refused; there are no older versions yet. */
export const RULES_SCHEMA_VERSION = 1;

/** The action kinds this plugin decides. Both an external write is not undone by a later correction, so a plugin error asks. */
export const ACTIONS = ['tracker.write'] as const;

export const MatchSchema = z.discriminatedUnion('kind', [
  /** The text appears anywhere. */
  z.object({ kind: z.literal('text'), value: z.string().min(1).max(200) }),
  /** The text appears as a whole word (letters, digits and underscore do not touch it). */
  z.object({ kind: z.literal('word'), value: z.string().min(1).max(200) }),
  /** A regular expression (flags `i`, `m`, `s`, `u` only). */
  z.object({ kind: z.literal('regex'), value: z.string().min(1).max(200), flags: z.string().regex(/^[imsu]*$/).default('') }),
]);

export const RuleSchema = z.object({
  /** Named in reasons and events instead of the matched text. */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  match: MatchSchema,
  caseInsensitive: z.boolean().default(true),
  /** The payload fields the rule looks at; default: every content field. */
  fields: z.array(z.string().min(1)).min(1).optional(),
  /** `deny`: the field is not written. `ask`: held until the user answers. `mask`: written with the match replaced. */
  action: z.enum(['deny', 'ask', 'mask']),
  /** What a match is replaced with (`mask` only). */
  replacement: z.string().max(200).default('[removed]'),
});
export type Rule = z.output<typeof RuleSchema>;

export const RulesFileSchema = z.object({
  schemaVersion: z.number().int(),
  rules: z.array(RuleSchema).default([]),
});
export type RulesFile = z.output<typeof RulesFileSchema>;

export const OptionsSchema = z
  .object({
    /** The rules themselves (a values file's content). */
    rules: z.unknown().optional(),
    /** Or a path to a rules file. Giving both is an error. */
    rulesFile: z.string().min(1).optional(),
    /** The most time one judgment may take before the write is denied. */
    timeoutMs: z.number().int().min(10).max(10_000).default(250),
    /** Turns off the structure check of regular expressions when the rules are read. The time limit still holds. For tests and for rules you have vetted. */
    allowComplexPatterns: z.boolean().default(false),
  })
  .refine((o) => !(o.rules !== undefined && o.rulesFile !== undefined), 'give rules or rulesFile, not both');

/** Parses a rules file's content: checks the version first, so a newer file is refused whole and not half understood. */
export function parseRules(input: unknown): RulesFile {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('the rules must be an object');
  const v = (input as { schemaVersion?: unknown }).schemaVersion;
  if (typeof v !== 'number') throw new Error('the rules have no schemaVersion');
  if (!Number.isInteger(v) || v < 1) throw new Error('the rules have an invalid schemaVersion');
  if (v > RULES_SCHEMA_VERSION) throw new Error(`the rules have schemaVersion ${v}; this plugin reads up to ${RULES_SCHEMA_VERSION}`);
  const parsed = RulesFileSchema.parse({ ...(input as object), schemaVersion: RULES_SCHEMA_VERSION });
  const ids = parsed.rules.map((r) => r.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) throw new Error(`two rules have the id ${dup}`);
  return parsed;
}

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The compiled form of a rule: one global regular expression. Throws for a pattern that does not compile. */
/** The most unbounded repeats (`*`, `+`, `{n,}`) a pattern may have: each one more multiplies the work on a long text. */
const MAX_UNBOUNDED = 2;

/**
 * Structure check of a pattern, by reading it as a tree of groups (not by matching its text). Refused: a repeated group that holds a
 * repeat or an alternative at any depth, a repeat that holds a repeated group, back references, and more than MAX_UNBOUNDED unbounded repeats.
 * Returns the reason, or null when the pattern is acceptable.
 */
export function unsafePattern(src: string): string | null {
  type G = { risky: boolean };
  const stack: G[] = [{ risky: false }];
  let unbounded = 0;
  let lastGroup: G | null = null; // the group that just closed (a repeat right after it applies to it)
  const repeatAt = (i: number): { len: number; unbounded: boolean } | null => {
    const ch = src[i];
    if (ch === '*' || ch === '+') return { len: 1, unbounded: true };
    if (ch === '?') return { len: 1, unbounded: false };
    const m = /^\{(\d+)(,(\d*))?\}/.exec(src.slice(i));
    if (m) return { len: m[0].length, unbounded: m[2] !== undefined && m[3] === '' };
    return null;
  };
  let i = 0;
  /** A repeat right after a character, escape or class. */
  const atomRepeat = (): void => {
    const r = repeatAt(i);
    if (r) {
      if (r.unbounded) unbounded += 1;
      stack[stack.length - 1]!.risky = true;
      i += r.len;
    }
    lastGroup = null;
  };
  while (i < src.length) {
    const ch = src[i]!;
    if (ch === '\\') {
      const n = src[i + 1] ?? '';
      if (/[1-9]/.test(n) || n === 'k') return 'back references are not allowed';
      i += 2;
      atomRepeat();
    } else if (ch === '[') {
      i += 1;
      while (i < src.length && src[i] !== ']') i += src[i] === '\\' ? 2 : 1;
      i += 1;
      atomRepeat();
    } else if (ch === '(') {
      stack.push({ risky: false });
      i += 1;
      if (src.startsWith('?', i)) i += src.startsWith('?<', i) && !/^\?<[=!]/.test(src.slice(i)) ? src.indexOf('>', i) - i + 1 : 2 + (/^\?<[=!]/.test(src.slice(i)) ? 1 : 0);
      lastGroup = null;
    } else if (ch === ')') {
      const g = stack.pop();
      if (!g || stack.length === 0) return 'the pattern has an unmatched parenthesis';
      lastGroup = g;
      i += 1;
      const r = repeatAt(i);
      const parent = stack[stack.length - 1]!;
      if (r) {
        if (g.risky) return 'a repeated group that holds a repeat or an alternative is not allowed';
        if (r.unbounded) unbounded += 1;
        parent.risky = true;
        i += r.len;
        lastGroup = null;
      } else if (g.risky) parent.risky = true;
    } else if (ch === '|') {
      stack[stack.length - 1]!.risky = true;
      i += 1;
      lastGroup = null;
    } else {
      i += 1;
      const r = repeatAt(i);
      if (ch !== '{' && r) {
        if (r.unbounded) unbounded += 1;
        stack[stack.length - 1]!.risky = true;
        i += r.len;
      }
      lastGroup = null;
    }
  }
  void lastGroup;
  if (stack.length !== 1) return 'the pattern has an unmatched parenthesis';
  if (unbounded > MAX_UNBOUNDED) return `more than ${MAX_UNBOUNDED} unbounded repeats are not allowed`;
  return null;
}

export function compile(rule: Rule, opts: { allowComplex?: boolean } = {}): RegExp {
  if (rule.match.kind === 'regex' && !opts.allowComplex) {
    const bad = unsafePattern(rule.match.value);
    if (bad) throw new Error(`rule ${rule.id}: ${bad}`);
  }
  const flags = new Set(['g', ...(rule.match.kind === 'regex' ? rule.match.flags.split('') : [])]);
  if (rule.caseInsensitive) flags.add('i');
  let source: string;
  if (rule.match.kind === 'text') source = escape(rule.match.value);
  else if (rule.match.kind === 'word') source = `(?<![\\p{L}\\p{N}_])${escape(rule.match.value)}(?![\\p{L}\\p{N}_])`;
  else source = rule.match.value;
  if (rule.match.kind !== 'regex') flags.add('u');
  try {
    return new RegExp(source, [...flags].join(''));
  } catch {
    // The engine's own message quotes the pattern, and a pattern is exactly what must not leak.
    throw new Error(`rule ${rule.id}: the pattern does not compile`);
  }
}

export { CONTENT_FIELDS } from './match.js';

type Hit = WireResult['hits'][number];
const describe = (hits: Hit[]): string => hits.map((h) => `${h.id} in ${h.field}`).join(', ');

/** Raised when the matching did not finish in time. The write is then denied: an answer that cannot be had must not let the content go out. */
export class MatchTimeout extends Error {
  override name = 'MatchTimeout';
}

/**
 * Runs the rules over a payload in a worker thread and ends the worker when `timeoutMs` passes. A regular expression runs
 * synchronously, so only a separate thread keeps a slow pattern from stopping the whole process.
 */
export function evaluateIsolated(rules: WireRule[], payload: unknown, timeoutMs: number): Promise<WireResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./worker.js', import.meta.url), { workerData: { rules, payload } });
    let timer: NodeJS.Timeout | undefined;
    const fail = (e: Error): void => {
      clearTimeout(timer);
      void worker.terminate();
      reject(e);
    };
    // Start-up is not counted against the limit, but it has its own generous one.
    timer = setTimeout(() => fail(new Error('the matching worker did not start')), START_LIMIT_MS);
    worker.on('message', (m: { ready?: boolean; result?: WireResult }) => {
      if (m.ready) {
        clearTimeout(timer);
        timer = setTimeout(() => fail(new MatchTimeout(`the rules did not finish in ${timeoutMs} ms`)), timeoutMs);
      } else if (m.result) {
        clearTimeout(timer);
        void worker.terminate();
        resolve(m.result);
      }
    });
    worker.once('error', (e: Error) => fail(e));
  });
}

const START_LIMIT_MS = 5_000;

/** The wire form of a rule. `compile` has already checked it. */
const toWire = (rule: Rule, re: RegExp): WireRule => ({ id: rule.id, source: re.source, flags: re.flags, action: rule.action, replacement: rule.replacement, fields: rule.fields ?? null });

export function create(ctx: PluginContext): PolicyPlugin {
  const o = OptionsSchema.parse(ctx.options);
  const source = o.rulesFile !== undefined ? JSON.parse(readFileSync(o.rulesFile, 'utf8')) : (o.rules ?? { schemaVersion: RULES_SCHEMA_VERSION, rules: [] });
  const wire = parseRules(source).rules.map((rule) => toWire(rule, compile(rule, { allowComplex: o.allowComplexPatterns })));

  return {
    actions: [...ACTIONS],
    irreversible: [...ACTIONS],
    async check(action: PolicyAction, ctx: PolicyContext): Promise<PolicyResult> {
      // What cannot be checked is not let out: a field longer than the limit is denied whole.
      const looked = new Set<string>([...CONTENT_FIELDS, ...wire.flatMap((w) => w.fields ?? [])]);
      const p = action.payload && typeof action.payload === 'object' ? (action.payload as Record<string, unknown>) : {};
      if (wire.length > 0 && [...looked].some((f) => typeof p[f] === 'string' && (p[f] as string).length > MAX_SCAN)) return { verdict: 'deny', reason: 'content rule: too-long (the text is longer than can be checked)' };
      let result: WireResult;
      try {
        result = wire.length === 0 ? { hits: [], masked: null } : await evaluateIsolated(wire, action.payload, o.timeoutMs);
      } catch (e) {
        // A slow or failed judgment is an error, not a verdict: the policy engine answers `ask` for this irreversible action, and the
        // tracker holds the write and judges it again later (deny only after repeated failures). Nothing unchecked goes out.
        throw e;
      }
      const { hits, masked } = result;
      const denies = hits.filter((h) => h.action === 'deny');
      if (denies.length) return { verdict: 'deny', reason: `content rule: ${describe(denies)}` };
      // An `allow` answer to an earlier ask settles the asks only; deny and mask still apply.
      const asks = ctx?.answer === 'allow' ? [] : hits.filter((h) => h.action === 'ask');
      if (asks.length) return { verdict: 'ask', reason: `content rule: ${describe(asks)}`, key: `content:${asks.map((h) => `${h.id}/${h.field}`).join(',')}` };
      if (masked) return { verdict: 'allow', reason: `masked by content rule: ${describe(hits)}`, rewrite: masked };
      return { verdict: 'allow', reason: 'no content rule matched' };
    },
  };
}

export const manifest: PolicyPluginModule['manifest'] = {
  slot: 'policy',
  apiVersion: '1.0.0',
  capabilities: { actions: [...ACTIONS], irreversible: [...ACTIONS] },
};
