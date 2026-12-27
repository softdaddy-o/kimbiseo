import type { HealthLevel } from '@kimbiseo/contracts';
import { percentileOf } from '@kimbiseo/contracts';

type Reason = { taskId?: string; runId?: string; leaseId?: string; traceSeq?: number; note?: string };

/**
 * Everything the signals read, as plain data. The server fills it from the read contracts of the modules
 * (core 4.9); `evaluate` never calls a module. A field that is `null` or missing means "not measured",
 * which gives `unknown`, never red (fail-open).
 */
export interface HealthInputs {
  now: Date;
  /** Rounds of the last hour: when each ended and how long it took. */
  rounds?: Array<{ atMs: number; ms: number }> | null;
  /** The ready tasks with the time they became ready. */
  readyTasks?: Array<{ taskId: string; since: string }> | null;
  /** Ready tasks the dispatcher cannot place (no workspace maps their project): each is a problem at once, not when the queue is old. `null`: not read. */
  unplaced?: Array<{ taskId: string; project: string | null; why: string }> | null;
  /** The newest judgment run that was refused because the program cannot keep it inside its limits (`dispatcher.status`), `refused` null when there is none; `null`: not read. */
  judgment?: { refused: { at: string; detail: string } | null } | null;
  /** The inbox entries nobody has processed yet (`new`), with the time each was written. */
  inbox?: Array<{ entryId: string; since: string }> | null;
  /** The questions that are with a coordinator, not with the owner (question-brief.md): `toRead` ones wait for a reading, the others for the coordinator. `null`: not read. */
  heldBackQuestions?: Array<{ askId: string; taskId: string | null; toRead: boolean; since: string }> | null;
  /** Active or dependency-ready next milestones with no non-done tasks. */
  milestoneIdle?: Array<{ milestoneId: string; projectId: string; status: 'active' | 'next'; taskCount: number }> | null;
  /** The change-authorship rollout (`ledger.changeAuthorship`, last 7 days); `null`: not read. */
  changeAuthorship?: { mode: 'off' | 'warn' | 'on'; wouldRefuse: number; registrations: number } | null;
  /** Open waits (unresolved), with their `escalateAfter` time. */
  openWaits?: Array<{ waitId: string; taskId: string; escalateAfter: string }> | null;
  /** Runs that finished in the last 24 hours. */
  finishedRuns?: Array<{ runId: string; failed: boolean }> | null;
  /** Tasks that waited for a budget refusal, with the time of the first refusal. */
  budgetBlocked?: Array<{ taskId: string; since: string }> | null;
  backup?: {
    lastBackupAt: string | null;
    /** `null` when no restore test ran yet. */
    lastRestoreTest: { at: string; ok: boolean; backup: string } | null;
    /** True when backups are turned off by settings. */
    disabled: boolean;
  } | null;
  /** Rows waiting in module trace outboxes: when the oldest was written. */
  traceOutbox?: Array<{ module: string; oldestAt: string }> | null;
  /** Unresolved cross-module inconsistencies (core 4.14). */
  inconsistencies?: Array<{ taskId: string | null; runId: string | null; ageSec: number; assignmentId?: string | null }> | null;
  /** The tracker module (core 4.10): seconds the longest-failing link has been failing, the number of `conflict` links, why, and the links that are not fine. `undefined` when the module is not read here. */
  tracker?: { maxLagSec: number; conflicts: number; reasons: string[]; missingPlugins?: string[]; links: Array<{ id: string; taskId: string; syncState: string }> } | null;
  /** Whether server.json could be restricted to the current user (the token in it is the only guard of the local entrance on Windows). */
  endpointProtection?: { ok: boolean; reason?: string } | null;
  /** The latest external values (`health.external`): the disk family becomes the signals of module `machines`. `null`: they could not be read. */
  external?: Array<{ id: string; value: number; at: string; source: string }> | null;
  /** Per machine, the hours since the last sign of work on it (`resources.machineIdle`); `null`: not read. `idleHours` null: nothing was ever seen on the machine (not measured). */
  machineIdle?: Array<{ machine: string; idleHours: number | null; heldBy: { holder: string; resourceId: string } | null; lastUseAt: string | null }> | null;
  /** The signals the resources module owns (`resources.healthSignals`, core 4.9) with the verdict it gave each; `null`: not read. */
  resourceSignals?: Array<{ name: string; level: 'ok' | 'warn' | 'critical'; value: number; reason: string }> | null;
  /** The signals of the `context.*` family need M2 data (usage, `sessions.run.context`): not measured yet. */
  context?: unknown;
  /** Per signal, when it first became `unknown` (a derived cache of the server; `unknown` for over an hour counts as yellow). */
  unknownSince?: Record<string, string>;
  /** Why `media.json` as it is now is not in use; null when it is. */
  mediaConfigProblem?: string | null;
  /** The keys of the page text the owner's dictionary (web-strings.json) has no entry for; null: no dictionary is set. */
  webStringsMissing?: string[] | null;
  /** The media store and the ledger's figures of it; null: they could not be read. */
  media?: { usedBytes: number; capBytes: number; outsideBytes: number; storeDownSince: string | null; lost: Array<{ artifactId: string; taskId: string; at: string }> } | null;
}

/** What `HealthInputs.tracker` is made of: the answer of `tracker.status` (core 4.10), as plain data: `openLinks` there is the one list of links that need somebody. */
export function trackerInputOf(
  status: { links: Record<string, number>; maxLagSec: number; reasons: string[]; missingPlugins?: string[]; openLinks?: Array<{ id: string; taskId: string; syncState: string }> },
): HealthInputs['tracker'] {
  // A status without `openLinks` (an older server) cannot say which links need somebody: the tracker signals are `unavailable`, never a silent green.
  if (status.openLinks === undefined) return undefined;
  // `openLinks` (finished tasks already left out, by `tracker.status`) is the one source for the conflict count and the listed links; `status.links` is a raw count for display and is not read here.
  const open = status.openLinks;
  return {
    maxLagSec: status.maxLagSec,
    conflicts: open.filter((l) => l.syncState === 'conflict').length,
    reasons: status.reasons,
    missingPlugins: status.missingPlugins ?? [],
    links: open.map((l) => ({ id: l.id, taskId: l.taskId, syncState: l.syncState })),
  };
}

export interface Thresholds {
  yellow: number;
  red: number;
}

export interface Measure {
  value: number | null;
  reasons: Reason[];
  /** A level the measurement forces regardless of the value (the backup signal has two measures). */
  floor?: HealthLevel;
  note?: string;
  /** See UNAVAILABLE. */
  unavailable?: boolean;
}

export interface SignalDef {
  id: string;
  module: string;
  unit: string;
  window: string;
  direction: 'above' | 'below';
  /** `gte`: "≥ yellow" (counts); `gt`: "> yellow" (durations and ratios). */
  compare: 'gt' | 'gte';
  defaults: Thresholds;
  stage: 'M4' | 'M5' | 'M6' | 'M7';
  /** The worst level this signal can show: `yellow` caps a measurement or a rule that would say red (a signal whose fault no automatic action can fix). */
  maxLevel?: 'yellow';
  measure(inputs: HealthInputs, th: Thresholds): Measure;
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const ageSec = (now: Date, iso: string): number => Math.max(0, (now.getTime() - Date.parse(iso)) / 1000);
const top = <T>(rows: T[], n = 20): T[] => rows.slice(0, n);

export function percentile(values: number[], p: number): number | null {
  return percentileOf(values, p);
}

/** A read that failed or returned nothing: `unknown`, and it turns yellow when it lasts over an hour. */
const NOT_MEASURED = (note: string): Measure => ({ value: null, reasons: [], note });
/** Cannot be measured here (no data source in this build, a provider that emits nothing, switched off, too few samples): `unknown` for good, never yellow. */
const UNAVAILABLE = (note: string): Measure => ({ value: null, reasons: [], note, unavailable: true });

/**
 * A signal the resources module computes itself (`resources.healthSignals`): its value is the module's count and its verdict is the module's own level (`warn` is at least yellow,
 * `critical` red), so the thresholds here and the module cannot disagree: the level is the module's, carried as a floor. Not read, or not in the answer: `unknown`.
 */
const fromResources = (name: string, i: HealthInputs): Measure => {
  if (!i.resourceSignals) return NOT_MEASURED('the resources module was not read');
  const s = i.resourceSignals.find((x) => x.name === name);
  if (!s) return NOT_MEASURED(`the resources module did not report ${name}`);
  if (s.level === 'ok') return { value: s.value, reasons: [] };
  return { value: s.value, reasons: [{ note: s.reason }], floor: s.level === 'critical' ? 'red' : 'yellow' };
};

/** The signals this build measures. The `context.*` family is listed too, but reads M2 data that does not exist yet, so it is `unknown`. */
export const SIGNALS: SignalDef[] = [
  {
    id: 'dispatcher.cycle_p95',
    module: 'dispatcher',
    unit: 's',
    window: '1h',
    direction: 'above',
    compare: 'gt',
    defaults: { yellow: 2, red: 5 },
    stage: 'M4',
    measure: (i) => {
      const rows = i.rounds?.filter((r) => i.now.getTime() - r.atMs <= HOUR);
      if (!rows || rows.length === 0) return NOT_MEASURED('no round in the last hour');
      const p = percentile(rows.map((r) => r.ms), 95) as number;
      return { value: p / 1000, reasons: rows.filter((r) => r.ms >= p).slice(0, 20).map((r) => ({ note: `round of ${r.ms} ms at ${new Date(r.atMs).toISOString()}` })) };
    },
  },
  {
    id: 'dispatcher.queue_age',
    module: 'dispatcher',
    unit: 'min',
    window: 'now',
    direction: 'above',
    compare: 'gt',
    defaults: { yellow: 30, red: 120 },
    stage: 'M4',
    measure: (i) => {
      if (!i.readyTasks) return NOT_MEASURED('ready tasks were not read');
      if (i.readyTasks.length === 0) return { value: 0, reasons: [] };
      const sorted = [...i.readyTasks].sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
      return { value: ageSec(i.now, (sorted[0] as { since: string }).since) / 60, reasons: top(sorted).map((t) => ({ taskId: t.taskId })) };
    },
  },
  {
    id: 'dispatcher.unplaced',
    module: 'dispatcher',
    unit: 'tasks',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 1 },
    stage: 'M4',
    measure: (i) => {
      if (!i.unplaced) return NOT_MEASURED('the dispatcher queue was not read');
      return { value: i.unplaced.length, reasons: top(i.unplaced).map((t) => ({ taskId: t.taskId, note: t.why })) };
    },
  },
  {
    id: 'dispatcher.judgment_refused',
    module: 'dispatcher',
    unit: 'problems',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    // Red at once: while it lasts nothing new is read, sorted or asked, and only a person can update the program.
    defaults: { yellow: 1, red: 1 },
    stage: 'M4',
    measure: (i) => {
      if (i.judgment === undefined) return UNAVAILABLE('the judgment runs are not read in this build');
      if (!i.judgment) return NOT_MEASURED('the dispatcher status was not read');
      const r = i.judgment.refused;
      return r ? { value: 1, reasons: [{ note: `the newest judgment could not start inside its limits (${r.at}): ${r.detail}` }] } : { value: 0, reasons: [] };
    },
  },
  {
    id: 'ledger.milestone_idle',
    module: 'ledger',
    unit: 'milestones',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 3 },
    stage: 'M7',
    maxLevel: 'yellow',
    measure: (i) => {
      if (!i.milestoneIdle) return UNAVAILABLE('milestones were not read');
      return { value: i.milestoneIdle.length, reasons: top(i.milestoneIdle).map((m) => ({ note: `${m.status} milestone ${m.milestoneId} in project ${m.projectId} has ${m.taskCount} non-done tasks` })) };
    },
  },
  {
    id: 'ledger.inbox_age',
    module: 'ledger',
    unit: 'min',
    window: 'now',
    direction: 'above',
    compare: 'gt',
    defaults: { yellow: 15, red: 60 },
    stage: 'M6',
    measure: (i) => {
      if (!i.inbox) return NOT_MEASURED('the inbox was not read');
      if (i.inbox.length === 0) return { value: 0, reasons: [] };
      const sorted = [...i.inbox].sort((a, b) => Date.parse(a.since) - Date.parse(b.since));
      return { value: ageSec(i.now, (sorted[0] as { since: string }).since) / 60, reasons: top(sorted).map((e) => ({ note: `inbox entry ${e.entryId}` })) };
    },
  },
  {
    // A question that is held back must not be forgotten: one nobody could read for (limit 2 hours), or one a coordinator has not settled within a day. Yellow at most: it never goes to the owner.
    id: 'ledger.held_back_questions',
    module: 'ledger',
    unit: 'h',
    window: 'now',
    direction: 'above',
    compare: 'gt',
    defaults: { yellow: 2, red: 24 },
    stage: 'M7',
    maxLevel: 'yellow',
    measure: (i) => {
      if (!i.heldBackQuestions) return NOT_MEASURED('the questions were not read');
      const hours = (q: { since: string }): number => ageSec(i.now, q.since) / 3600;
      const unread = i.heldBackQuestions.filter((q) => q.toRead).sort((a, b) => hours(b) - hours(a));
      const late = i.heldBackQuestions.filter((q) => !q.toRead && hours(q) > 24);
      const where = (q: { askId: string; taskId: string | null }): string => `question ${q.askId}${q.taskId === null ? '' : ` of task ${q.taskId}`}`;
      return {
        value: unread.length > 0 ? hours(unread[0]!) : 0,
        reasons: top([...unread.map((q) => ({ note: `${where(q)} waits to be read for: kim todo brief ${q.askId}` })), ...late.map((q) => ({ note: `${where(q)} waits for a coordinator for more than a day: kim todo --actor person:coordinator` }))]),
        ...(late.length > 0 ? { floor: 'yellow' as const } : {}),
      };
    },
  },
  {
    id: 'resources.machine_idle',
    module: 'resources',
    unit: 'h',
    window: 'now',
    direction: 'above',
    compare: 'gt',
    defaults: { yellow: 6, red: 72 },
    stage: 'M7',
    measure: (i) => {
      if (!i.machineIdle) return NOT_MEASURED('the machine use was not read');
      const rows = i.machineIdle.filter((m) => m.idleHours !== null).sort((a, b) => (b.idleHours as number) - (a.idleHours as number));
      if (rows.length === 0) return { value: 0, reasons: [] };
      const text = (m: (typeof rows)[number]): string => `${m.machine} has had no running work for ${Math.floor(m.idleHours as number)} hours${m.heldBy ? `; it is held by ${m.heldBy.holder} (${m.heldBy.resourceId})${m.lastUseAt ? ` with no sign of use since ${m.lastUseAt}` : ' with no sign of use'}` : '; it is free'}`;
      return { value: rows[0]!.idleHours as number, reasons: top(rows).map((m) => ({ note: text(m) })) };
    },
  },
  {
    id: 'resources.lease_overrun',
    module: 'resources',
    unit: 'leases',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 1_000_000 },
    stage: 'M7',
    measure: (i) => fromResources('resources.lease_overrun', i),
  },
  {
    id: 'resources.lease_unstarted',
    module: 'resources',
    unit: 'grants',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 1_000_000 },
    stage: 'M7',
    maxLevel: 'yellow',
    measure: (i) => fromResources('resources.lease_unstarted', i),
  },
  {
    id: 'resources.lease_leftover',
    module: 'resources',
    unit: 'leases',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 1_000_000 },
    stage: 'M7',
    maxLevel: 'yellow',
    measure: (i) => fromResources('resources.lease_leftover', i),
  },
  {
    id: 'resources.check_unread',
    module: 'resources',
    unit: 'resources',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 1_000_000 },
    stage: 'M7',
    maxLevel: 'yellow',
    measure: (i) => fromResources('resources.check_unread', i),
  },
  {
    id: 'resources.enum_check_pending',
    module: 'resources',
    unit: 'rows',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 1_000_000 },
    stage: 'M7',
    maxLevel: 'yellow',
    measure: (i) => fromResources('resources.enum_check_pending', i),
  },
  {
    id: 'resources.yield_ignored',
    module: 'resources',
    unit: 'leases',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 1_000_000 },
    stage: 'M7',
    maxLevel: 'yellow',
    measure: (i) => fromResources('resources.yield_ignored', i),
  },
  {
    id: 'resources.would_end',
    module: 'resources',
    unit: 'leases',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    // Informational: a warn period is intended, so no threshold is reachable (lease-reclaim.md 7.1).
    defaults: { yellow: 1_000_000, red: 2_000_000 },
    stage: 'M7',
    maxLevel: 'yellow',
    measure: (i) => fromResources('resources.would_end', i),
  },
  {
    id: 'ledger.change_would_refuse',
    module: 'ledger',
    unit: 'records',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    // Informational: the count the switch from `warn` to `on` waits on (vcs-conflicts.md 14); it never turns the overall verdict red.
    defaults: { yellow: 1, red: 1_000_000 },
    stage: 'M7',
    maxLevel: 'yellow',
    measure: (i) => (i.changeAuthorship ? { value: i.changeAuthorship.mode === 'warn' ? i.changeAuthorship.wouldRefuse : 0, reasons: [{ note: `mode ${i.changeAuthorship.mode}, ${i.changeAuthorship.registrations} registrations in 7 days` }] } : NOT_MEASURED('the change-authorship state was not read')),
  },
  {
    id: 'ledger.stalled_waits',
    module: 'ledger',
    unit: 'waits',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 5 },
    stage: 'M4',
    measure: (i) => {
      if (!i.openWaits) return NOT_MEASURED('waits were not read');
      const late = i.openWaits.filter((w) => Date.parse(w.escalateAfter) < i.now.getTime());
      return { value: late.length, reasons: top(late).map((w) => ({ taskId: w.taskId, note: `wait ${w.waitId}` })) };
    },
  },
  {
    id: 'sessions.failure_rate',
    module: 'sessions',
    unit: '%',
    window: '24h',
    direction: 'above',
    compare: 'gt',
    defaults: { yellow: 10, red: 25 },
    stage: 'M4',
    measure: (i) => {
      if (i.finishedRuns === undefined) return UNAVAILABLE('finished runs are not read yet (needs the M2 sessions read model)');
      if (!i.finishedRuns) return NOT_MEASURED('finished runs could not be read');
      if (i.finishedRuns.length < 5) return UNAVAILABLE(`only ${i.finishedRuns.length} finished runs (at least 5 are needed)`);
      const failed = i.finishedRuns.filter((r) => r.failed);
      return { value: (failed.length / i.finishedRuns.length) * 100, reasons: top(failed).map((r) => ({ runId: r.runId })) };
    },
  },
  {
    id: 'tokens.budget_blocked',
    module: 'tokens',
    unit: 'tasks',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 1_000_000 },
    stage: 'M4',
    measure: (i) => {
      if (i.budgetBlocked === undefined) return UNAVAILABLE('budget refusals are not read yet (needs the M3 tokens read model)');
      if (!i.budgetBlocked) return NOT_MEASURED('budget refusals could not be read');
      const long = i.budgetBlocked.filter((b) => ageSec(i.now, b.since) > 30 * 60);
      const oldest = long.reduce((m, b) => Math.max(m, ageSec(i.now, b.since)), 0);
      // Yellow for any task blocked over 30 minutes; red when the oldest has waited over 2 hours (the count has no red threshold of its own).
      return { value: long.length, reasons: top(long).map((b) => ({ taskId: b.taskId })), ...(oldest > 2 * HOUR / 1000 ? { floor: 'red' as const } : {}) };
    },
  },
  {
    id: 'server.backup_freshness',
    module: 'server',
    unit: 'h',
    window: 'now',
    direction: 'above',
    compare: 'gt',
    // Yellow: the last backup is older than 2 h. Red: older than 26 h. The restore test adds its own rule below.
    defaults: { yellow: 2, red: 26 },
    stage: 'M4',
    measure: (i) => {
      const b = i.backup;
      if (!b) return NOT_MEASURED('backup state was not read');
      if (b.disabled) return UNAVAILABLE('backups are turned off in the settings');
      const reasons: Reason[] = [];
      let floor: HealthLevel | undefined;
      const t = b.lastRestoreTest;
      if (t && !t.ok) {
        floor = 'red';
        reasons.push({ note: `the restore test of ${t.backup} failed at ${t.at}` });
      } else if (t && ageSec(i.now, t.at) > 8 * 24 * 3600) {
        floor = 'yellow';
        reasons.push({ note: `the last restore test is older than 8 days (${t.at})` });
      }
      if (!b.lastBackupAt) return { value: null, reasons: [...reasons, { note: 'no backup has been written yet' }], ...(floor ? { floor } : {}), note: 'no backup has been written yet' };
      return { value: ageSec(i.now, b.lastBackupAt) / 3600, reasons, ...(floor ? { floor } : {}) };
    },
  },
  {
    id: 'trace.write_failures',
    module: 'trace',
    unit: 'min',
    window: 'now',
    direction: 'above',
    compare: 'gt',
    // Age of the oldest row still waiting in a module's trace outbox. Failure counts need a metric no module writes yet.
    defaults: { yellow: 5, red: 60 },
    stage: 'M4',
    measure: (i) => {
      if (!i.traceOutbox) return NOT_MEASURED('trace outboxes were not read');
      if (i.traceOutbox.length === 0) return { value: 0, reasons: [] };
      const sorted = [...i.traceOutbox].sort((a, b) => Date.parse(a.oldestAt) - Date.parse(b.oldestAt));
      return { value: ageSec(i.now, (sorted[0] as { oldestAt: string }).oldestAt) / 60, reasons: top(sorted).map((o) => ({ note: `module ${o.module}: oldest row ${o.oldestAt}` })) };
    },
  },
  {
    id: 'server.endpoint_protection',
    module: 'server',
    unit: 'problems',
    window: 'since start',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 1_000_000 },
    stage: 'M4',
    measure: (i) => {
      if (!i.endpointProtection) return NOT_MEASURED('the server has not written server.json yet');
      return i.endpointProtection.ok ? { value: 0, reasons: [] } : { value: 1, reasons: [{ note: 'server.json is not restricted to the current user: ' + (i.endpointProtection.reason ?? 'unknown reason') }] };
    },
  },
  {
    id: 'server.media_config',
    module: 'server',
    unit: 'problems',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 1_000_000 },
    stage: 'M4',
    measure: (i) => {
      if (i.mediaConfigProblem === undefined) return NOT_MEASURED('media.json was not looked at');
      return i.mediaConfigProblem === null ? { value: 0, reasons: [] } : { value: 1, reasons: [{ note: 'a change of media.json was refused and the settings before it stay: ' + i.mediaConfigProblem }] };
    },
  },
  {
    id: 'media.used_pct',
    module: 'media',
    unit: '%',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 80, red: 95 },
    stage: 'M4',
    measure: (i) => {
      if (!i.media) return NOT_MEASURED('the media figures were not read');
      return { value: (i.media.usedBytes / i.media.capBytes) * 100, reasons: [] };
    },
  },
  {
    id: 'media.store',
    module: 'media',
    unit: 'min',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    // 0 while the store answers; from the first miss the minutes it has not, at least 1, so it is yellow at once and red after an hour.
    defaults: { yellow: 1, red: 60 },
    stage: 'M4',
    measure: (i) => {
      if (!i.media) return NOT_MEASURED('the media figures were not read');
      if (i.media.storeDownSince === null) return { value: 0, reasons: [] };
      return { value: Math.max(1, ageSec(i.now, i.media.storeDownSince) / 60), reasons: [{ note: 'the media store has not answered since ' + i.media.storeDownSince }] };
    },
  },
  {
    id: 'media.drift',
    module: 'media',
    unit: '%',
    window: 'now',
    direction: 'above',
    compare: 'gt',
    // Bytes in the store that KimBiseo did not register, against what it uses.
    defaults: { yellow: 1, red: 1_000_000 },
    stage: 'M4',
    measure: (i) => {
      if (!i.media) return NOT_MEASURED('the media figures were not read');
      const { outsideBytes, usedBytes } = i.media;
      if (outsideBytes <= 0) return { value: 0, reasons: [] };
      return { value: (outsideBytes / Math.max(1, usedBytes)) * 100, reasons: [{ note: `${outsideBytes} bytes in the media store are not registered by KimBiseo` }] };
    },
  },
  {
    id: 'media.lost',
    module: 'media',
    unit: 'objects',
    window: '7d',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 1_000_000 },
    stage: 'M4',
    measure: (i) => {
      if (!i.media) return NOT_MEASURED('the media figures were not read');
      return { value: i.media.lost.length, reasons: i.media.lost.slice(0, 5).map((l) => ({ taskId: l.taskId, note: `${l.artifactId} was removed by something outside KimBiseo (${l.at})` })) };
    },
  },
  {
    id: 'server.web_strings_missing',
    module: 'server',
    unit: 'strings',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    defaults: { yellow: 1, red: 1_000_000 },
    stage: 'M4',
    measure: (i) => {
      if (!i.webStringsMissing) return UNAVAILABLE('no dictionary of page text is set (web-strings.json)');
      return { value: i.webStringsMissing.length, reasons: i.webStringsMissing.slice(0, 20).map((k) => ({ note: `web-strings.json has no entry for "${k}"` })) };
    },
  },
  {
    id: 'saga.inconsistency_age',
    module: 'dispatcher',
    unit: 'min',
    window: 'now',
    direction: 'above',
    compare: 'gt',
    defaults: { yellow: 2, red: 15 },
    stage: 'M4',
    measure: (i) => {
      if (!i.inconsistencies) return NOT_MEASURED('inconsistencies were not read');
      if (i.inconsistencies.length === 0) return { value: 0, reasons: [] };
      const sorted = [...i.inconsistencies].sort((a, b) => b.ageSec - a.ageSec);
      return { value: (sorted[0] as { ageSec: number }).ageSec / 60, reasons: top(sorted).map((c) => ({ ...(c.taskId ? { taskId: c.taskId } : {}), ...(c.runId ? { runId: c.runId } : {}), ...(c.assignmentId ? { note: `unfinished assignment ${c.assignmentId}` } : {}) })) };
    },
  },
  {
    id: 'tracker.sync_lag',
    module: 'tracker',
    unit: 'min',
    window: 'now',
    direction: 'above',
    compare: 'gt',
    // Yellow after 15 minutes of failing, red after 2 hours; a link in `conflict` is red at once (overwriting stopped, a person has to look).
    defaults: { yellow: 15, red: 120 },
    stage: 'M5',
    measure: (i) => {
      if (i.tracker === undefined) return UNAVAILABLE('the tracker module is not read here');
      if (!i.tracker) return NOT_MEASURED('tracker status could not be read');
      const t = i.tracker;
      const bad = t.links.filter((l) => l.syncState === 'lagging' || l.syncState === 'conflict');
      const reasons: Reason[] = [...t.reasons.map((r) => ({ note: r })), ...top(bad).map((l) => ({ taskId: l.taskId, note: `link ${l.id} is ${l.syncState}` }))];
      return { value: t.maxLagSec / 60, reasons, ...(t.conflicts >= 1 ? { floor: 'red' as const } : {}) };
    },
  },
  {
    id: 'tracker.plugin_missing',
    module: 'tracker',
    unit: 'trackers',
    window: 'now',
    direction: 'above',
    compare: 'gte',
    // A link of an unfinished task whose tracker has no configured plugin: the installation lacks something it needs. Yellow, never red (nothing is failing that a plugin could fix by itself).
    defaults: { yellow: 1, red: 1_000_000 },
    maxLevel: 'yellow',
    stage: 'M5',
    measure: (i) => {
      if (i.tracker === undefined) return UNAVAILABLE('the tracker module is not read here');
      if (!i.tracker) return NOT_MEASURED('tracker status could not be read');
      const missing = i.tracker.missingPlugins ?? [];
      return { value: missing.length, reasons: missing.map((t) => ({ note: `no plugin is configured for the tracker ${t}` })) };
    },
  },
  ...[
    ['context.base_tokens', '%', 80, 100],
    ['context.after_mandatory_reads', '%', 50, 75],
    ['context.compactions_per_run', 'compactions', 1, 3],
    ['context.reread_ratio', '%', 20, 40],
    ['context.calls_after_blocked', 'calls', 5, 20],
  ].map(
    ([id, unit, yellow, red]): SignalDef => ({
      id: id as string,
      module: 'sessions',
      unit: unit as string,
      window: id === 'context.calls_after_blocked' ? 'all runs' : '24h',
      direction: 'above',
      compare: id === 'context.compactions_per_run' ? 'gte' : 'gt',
      defaults: { yellow: yellow as number, red: red as number },
      stage: 'M4',
      measure: () => UNAVAILABLE('needs the M2 usage and sessions.run.context data'),
    }),
  ),
];

export const SIGNAL_IDS: string[] = SIGNALS.map((s) => s.id);



