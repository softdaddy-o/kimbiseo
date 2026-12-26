import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ALL_ACTORS, COORDINATOR_ACTOR, parseJsonFile, upgradeConfigDoc } from '@kimbiseo/contracts';
import type { HealthReport, HealthScoreSignal } from '@kimbiseo/contracts';
import { HealthRulesSchema, createMonitor, evaluate, signalsOf, trackerInputOf, unknownRuleKeys } from '@kimbiseo/health';
import type { ExternalStore, HealthInputs, HealthRules, LevelChange } from '@kimbiseo/health';
import { lastBackupTime } from '@kimbiseo/host';
import type { Host } from '@kimbiseo/host';
import { readRestoreTest } from './backup-job.js';
import { WEB_STRING_KEYS } from './web/string-keys.js';

const HOUR = 3_600_000;

/** A run of a model reads health and never puts a measurement (a model only reads, core-extensions 4.15.15): a worker or session credential is refused. */
export const mayPutExternal = (principal: { kind: string }): boolean => principal.kind !== 'worker' && principal.kind !== 'session';

/** `config/health.json`: thresholds only. A broken file is reported and the defaults are used (fail-open). */
export function loadHealthRules(configDir: string, warn: (m: string) => void): HealthRules {
  const file = join(configDir, 'health.json');
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return {};
  }
  try {
    const { doc } = upgradeConfigDoc(file, parseJsonFile(file, text));
    const parsed = HealthRulesSchema.safeParse(doc);
    if (!parsed.success) throw new Error(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
    for (const k of unknownRuleKeys(parsed.data.signals)) warn(`health.json: "${k}" is not a signal id and is ignored`);
    return parsed.data.signals;
  } catch (e) {
    warn(`health.json cannot be used, the default thresholds apply: ${(e as Error).message}`);
    return {};
  }
}

export interface HealthDeps {
  host: Host;
  configDir: string;
  /** Durations of the rounds of the last hour, kept by the server. */
  rounds: () => Array<{ atMs: number; ms: number }>;
  backupDisabled: () => boolean;
  backupTarget: () => string;
  /** How the restriction of server.json went when the server wrote it. */
  endpointProtection: () => { ok: boolean; reason?: string } | null;
  /** The latest external values (`health.external`); without it nothing external is measured. */
  external?: Pick<ExternalStore, 'list'>;
  /** The owner's dictionary of the page text (web-strings.json), read as the page reads it; empty when none is set. */
  webStrings?: () => Record<string, string>;
  now?: () => Date;
}

export interface HealthService {
  report(): Promise<HealthReport>;
  signal(id: string): Promise<HealthScoreSignal | null>;
  /** One evaluation interval: computes, applies flap suppression, and returns the level changes to record. */
  evaluateOnce(): Promise<{ report: HealthReport; changes: LevelChange[] }>;
}

async function safe<T>(fn: () => Promise<T>): Promise<T | null> {
  try {
    return await fn();
  } catch {
    return null;
  }
}

/** The keys the page uses that a set dictionary has no entry for; null when there is no dictionary (the page is English on purpose). */
const missingStrings = (dictionary: Record<string, string>): string[] | null =>
  Object.keys(dictionary).length === 0 ? null : WEB_STRING_KEYS.filter((k) => !Object.prototype.hasOwnProperty.call(dictionary, k));

/** Reads the inputs through the read contracts only. A read that fails leaves that input unmeasured, which is `unknown`, never red. */
export async function gatherInputs(d: HealthDeps, unknownSince: Record<string, string>): Promise<HealthInputs> {
  const { host } = d;
  const now = (d.now ?? (() => new Date()))();
  const ready = await safe(() => host.ledger.readyQueue({ limit: 500 }));
  const allTasks = await safe(async () => {
    const rows = await host.ledger.find({ states: ['backlog', 'ready', 'running', 'waiting', 'held', 'done'], limit: 100001 });
    return rows.length > 100000 ? null : rows;
  });
  const milestones = await safe(() => host.ledger.milestones({ summary: true }));
  const inbox = await safe(() => host.ledger.inbox({ status: 'new', limit: 500 }));
  const heldBack = await safe(() => host.ledger.todo({ actor: ALL_ACTORS, limit: 1000 }));
  const waits = await safe(() => host.ledger.waits({ open: true, limit: 500 }));
  const status = await safe(() => host.dispatcher.status({}));
  const queue = await safe(() => host.dispatcher.queue({ limit: 500 }));
  const outboxes = await Promise.all(
    (
      [
        ['ledger', () => host.ledger.traceOutbox({ afterSeq: 0, limit: 1 })],
        ['dispatcher', () => host.dispatcher.traceOutbox({ afterSeq: 0, limit: 1 })],
        ['sessions', () => host.sessions.traceOutbox({ afterSeq: 0, limit: 1 })],
        ['tokens', () => host.tokens.traceOutbox({ afterSeq: 0, limit: 1 })],
      ] as Array<[string, () => Promise<Array<{ at: string }>>]>
    ).map(async ([module, read]) => ({ module, rows: await safe(read) })),
  );
  const machineIdle = await safe(() => host.resources.machineIdle({}));
  const resourceSignals = await safe(() => host.resources.healthSignals({}));
  const changeAuthorship = await safe(() => host.ledger.changeAuthorship({ sinceHours: 168 }));
  const external = d.external ? await safe(() => d.external!.list()) : null;
  const trackerStatus = await safe(() => host.tracker.status({}));
  const target = d.backupTarget();
  const last = lastBackupTime(target);
  const test = readRestoreTest(target);
  const rounds = d.rounds().filter((r) => now.getTime() - r.atMs <= HOUR);
  return {
    now,
    rounds: rounds.length ? rounds : null,
    readyTasks: ready ? ready.map((t) => ({ taskId: t.taskId, since: t.since })) : null,
    unplaced: queue ? queue.rows.filter((r) => r.status === 'skipped' && (r.reason === 'workspace-unmapped' || r.reason === 'no-capable-profile' || r.reason === 'profile-lacks-abilities')).map((r) => ({ taskId: r.taskId, project: r.project, why: r.reason === 'workspace-unmapped' ? `no workspace is mapped for project ${r.project ?? '(none)'} (machines.json)` : `no profile gives what the task needs: ${r.detail ?? r.reason}` })) : null,
    judgment: status ? { refused: status.judgmentRefused } : null,
    milestoneIdle: milestones && allTasks ? (() => {
      const open = new Map<string, number>();
      for (const t of allTasks) if (t.milestone && t.state !== 'done') open.set(t.milestone, (open.get(t.milestone) ?? 0) + 1);
      const rows: Array<{ milestoneId: string; projectId: string; status: 'active' | 'next'; taskCount: number }> = [];
      for (const m of milestones) if (m.status === 'active' && (open.get(m.id) ?? 0) === 0) rows.push({ milestoneId: m.id, projectId: m.projectId, status: 'active', taskCount: open.get(m.id) ?? 0 });
      const byProject = new Map<string, typeof milestones>();
      for (const m of milestones) { const list = byProject.get(m.projectId) ?? []; list.push(m); byProject.set(m.projectId, list); }
      for (const list of byProject.values()) {
        const active = list.filter((m) => m.status === 'active').sort((a, b) => a.order - b.order)[0];
        const next = list.filter((m) => m.status === 'pending' && (!active || m.order > active.order))
          .filter((m) => m.dependsOn.every((id) => list.find((candidate) => candidate.id === id)?.status === 'done'))
          .sort((a, b) => a.order - b.order)[0];
        if (next && (open.get(next.id) ?? 0) === 0) rows.push({ milestoneId: next.id, projectId: next.projectId, status: 'next', taskCount: open.get(next.id) ?? 0 });
      }
      return rows;
    })() : null,
    inbox: inbox ? inbox.map((e) => ({ entryId: e.id, since: e.at })) : null,
    heldBackQuestions: heldBack
      ? heldBack.flatMap((i) => (i.origin.source === 'ask' && i.brief && (i.brief.rereadSince !== null || i.actors.includes(COORDINATOR_ACTOR)) ? [{ askId: i.origin.askId, taskId: i.taskId, toRead: i.brief.rereadSince !== null, since: i.brief.rereadSince ?? i.brief.brief?.at ?? i.since }] : []))
      : null,
    openWaits: waits ? waits.map((w) => ({ waitId: w.id, taskId: w.taskId, escalateAfter: w.escalateAfter })) : null,
    inconsistencies: status ? status.inconsistencies.map((c) => ({ taskId: c.taskId, runId: c.runId, ageSec: c.ageSec, assignmentId: c.assignmentId })) : null,
    backup: { lastBackupAt: last ? last.toISOString() : null, lastRestoreTest: test ? { at: test.at, ok: test.ok, backup: test.backup } : null, disabled: d.backupDisabled() },
    traceOutbox: outboxes.every((o) => o.rows === null)
      ? null
      : outboxes.filter((o) => o.rows && o.rows.length > 0).map((o) => ({ module: o.module, oldestAt: (o.rows as Array<{ at: string }>)[0]!.at })),
    tracker: trackerStatus ? trackerInputOf(trackerStatus) : null,
    endpointProtection: d.endpointProtection(),
    mediaConfigProblem: d.host.media.configProblem(),
    media: await d.host.media.health().catch(() => null),
    webStringsMissing: missingStrings(d.webStrings?.() ?? {}),
    machineIdle,
    resourceSignals,
    changeAuthorship: changeAuthorship ? { mode: changeAuthorship.mode, wouldRefuse: changeAuthorship.wouldRefuse, registrations: changeAuthorship.registrations } : null,
    external: external ? external.map((e) => ({ id: e.id, value: e.value, at: e.at, source: e.source })) : null,
    unknownSince,
  };
}

export function createHealthService(d: HealthDeps, rules: HealthRules): HealthService {
  const monitor = createMonitor();
  const compute = async (): Promise<HealthReport> => evaluate({ inputs: await gatherInputs(d, monitor.unknownSince()), rules });
  return {
    report: compute,
    async signal(id) {
      return signalsOf(await compute()).find((s) => s.id === id) ?? null;
    },
    async evaluateOnce() {
      const report = await compute();
      return { report, changes: monitor.step(report).changes };
    },
  };
}


