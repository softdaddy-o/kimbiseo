import { z } from 'zod';
import { ADOPT_UNVERSIONED, SCHEMA_VERSIONS, CAPABILITY_PROTOCOL, OUTCOME_PROTOCOL, RESULT_PROTOCOL, filedTaskLine, resultReportFlaws, abilitiesMissing, abilitiesOf, narrowestCovering, profileAbilities, stepText, assigneesFlaw, ensureSchema, dispatcherContract as dispatcherContractDef } from '@kimbiseo/contracts';
import type { Ability, ResultKind } from '@kimbiseo/contracts';
import type { ClaimGrants, Clock, CollectionSchema, DbMigration, ContractClient, Handlers, ProviderCatalogEntry, Storage, TraceInput } from '@kimbiseo/contracts';
import { ROUND_STAGES, createOutbox, iso, nullLogger, percentileOf, sleep, systemClock, traceOutboxSchema } from '@kimbiseo/contracts';
import type { RoundStage } from '@kimbiseo/contracts';
import type { LeaseView, Logger, RunView, TaskView, ledgerContract, resourcesContract, sessionsContract, tokensContract, trackerContract } from '@kimbiseo/contracts';
import { ACTIVE_RUN_STATUSES, DEFAULT_OWNERS, actorMatches, actorOfRun, assigneesOfExecutor, autonomousOf, effectiveAssignees, servedActors, UnitType, attributeHolder, dispatcherContract, effectiveExecutor, principalString, providerFits, reachesQuietHours, resolveWorkspace, storedConflict, workerOf, workspaceEntryFor } from '@kimbiseo/contracts';
import type { MachinesFile, ProfileBody, WorkspaceLookup } from '@kimbiseo/contracts';
import { cancelConfirmed, cancellableAfterFailedStart, classify, due } from './reconcile.js';
import { CONTEXT_DEFAULT_ENTRIES, CONTEXT_MAX_FILES, buildTaskContext } from './run-context.js';
import type { TaskContextMeta } from './run-context.js';
import { parseCron, planCron, planSchedule } from './schedules.js';
import type { CronExpr } from './schedules.js';
import type { ScheduleSpec } from './schedules.js';
import type { Inconsistency } from './reconcile.js';
import { createJudgmentBatch, judgmentSchema } from './judgment-batch.js';
import type { JudgmentBatchOptions } from './judgment-batch.js';
import { createWaitEngine, liveFacts } from './waits.js';
import type { WaitEngineOptions } from './waits.js';
import { auditSchedule, createAudit } from './audit.js';
import type { AuditAdapter } from './audit.js';

export * from './reconcile.js';
export * from './judgment.js';
export * from './judgment-batch.js';
export * from './persona.js';
export * from './schedules.js';
export * from './waits.js';
export * from './start-resources.js';
import { startResourceSet, validateStartResourceSet } from './start-resources.js';
import { createSubmitLinks, submitPageOf } from './submit-links.js';


export type Profile = ProfileBody;

/**
 * Providers whose declared abilities cover the profile, in the profile's preference order and then by id.
 * Data in, data out: the plugin ids are opaque, so no code here branches on a provider name.
 */
export function selectProviders(catalog: ProviderCatalogEntry[], profile: Profile): { fit: ProviderCatalogEntry[]; dropped: Array<{ id: string; reasons: string[] }> } {
  const fit: ProviderCatalogEntry[] = [];
  const dropped: Array<{ id: string; reasons: string[] }> = [];
  for (const p of catalog) {
    const r = providerFits(p.capabilities, profile);
    if (r.ok) fit.push(p);
    else dropped.push({ id: p.id, reasons: r.reasons });
  }
  const rank = (id: string) => {
    const i = profile.prefer.indexOf(id);
    return i < 0 ? Number.MAX_SAFE_INTEGER : i;
  };
  return { fit: fit.sort((a, b) => rank(a.id) - rank(b.id) || a.id.localeCompare(b.id)), dropped };
}

/** The last slot each schedule handled, so a restart does not run a slot twice or forget a missed one. */
export const scheduleStateSchema: CollectionSchema = { name: 'schedule_state', fields: { lastSlot: { type: 'int' }, updatedAt: { type: 'timestamp' } } };

export const dispatcherSchema: CollectionSchema[] = [traceOutboxSchema, scheduleStateSchema, ...judgmentSchema];

/** 1 -> 2: adds the `schedule_state` collection. Existing data is unchanged. */
const ADD_SCHEDULE_STATE: DbMigration = { from: 1, to: 2, name: 'add schedule_state', run: async () => {} };
/** 2 -> 3: adds `judgment_log` and `judgment_cursor` (the judgment batch). Existing data is unchanged. */
const ADD_JUDGMENT_STATE: DbMigration = { from: 2, to: 3, name: 'add judgment_log and judgment_cursor', run: async () => {} };

export interface DispatcherOptions {
  /** Storage handle scoped to this module (only holds its trace outbox). */
  storage: Storage;
  ledger: ContractClient<typeof ledgerContract>;
  sessions: ContractClient<typeof sessionsContract>;
  tokens: ContractClient<typeof tokensContract>;
  /**
   * The tracker module (M5). With it, every round runs one synchronization (fail-open) and the coordinator watches the intent
   * rows of chat assignments (S5 row, core 4.14). Without it the dispatcher knows nothing about trackers.
   */
  tracker?: ContractClient<typeof trackerContract>;
  /** The resources module, read to decide `lease` waits. Without it a `lease` wait is never released by code; it rechecks at `until` and then escalates. */
  resources?: ContractClient<typeof resourcesContract>;
  /** The wait engine (core-schema 5.2 and 5.6 steps 1 and 2). On by default; `false` turns it off (tests that drive waits by hand). */
  waits?: WaitEngineOptions | false;
  /** Loaded provider plugins and their declared capabilities. */
  providers: () => ProviderCatalogEntry[];
  profiles: Record<string, Profile>;
  /** Profile used per task tier. */
  tierProfiles?: Record<string, string>;
  /** Working directory handed to runs that name no workspace (the `workspace-none` default). */
  workDir: string;
  /**
   * Which machine this dispatcher places runs on and what `machines.json` says about its workspaces (core 4.15.1).
   * Without it every run starts in `workDir`, as on a machine with no mapping at all.
   */
  placement?: {
    machineId: string;
    machines: MachinesFile;
    /**
     * The linked machines of `machines` (the entries with a `link`), when the host has links for them. `ready` says whether the machine's last probe
     * (kept fresh by the host) reached it and found it able to start a detached process. Without it every run stays on this machine.
     */
    linked?: { ready(machineId: string): Promise<boolean> };
  };
  /** Opens a workspace plugin by id; only `pendingChanges` uses it (read-only listing of the owner's change lists). */
  workspaces?: WorkspaceLookup;
  clock?: Clock;
  logger?: Logger;
  pollIntervalMs?: number;
  /** How many of the last thread entries of a task go into the run prompt (MG3). Default 20; 0 turns the block off. */
  contextEntries?: number;
  /** Consecutive failed starts of one task before it is held. */
  maxStartFailures?: number;
  /**
   * The judgment batch (roadmap CH2b-2): with it, a `new` inbox entry or a user comment on a task thread wakes one judgment run in the background,
   * subject to the minimum interval and the daily cap; the answer is applied by code. Without it entries stay `new`.
   */
  judgment?: JudgmentBatchOptions;
  /**
   * Occupancy v2 (docs/architecture/occupancy-v2.md): WL4 and WL6 follow every lease of a `ws:<runId>` start bundle, the `options.busyOn` resources included.
   * On by default; `false` goes back to the resources that guard a workspace only.
   */
  occupancyBundleLeases?: boolean;
  /**
   * Stage 3b (occupancy-v2.md N2): the ids of the start resource set (`options.resource` and `options.busyOn`) are checked against the active resources before a run is made.
   * `warn` (default): one owner notice (a trace `dispatcher.workspace.config_invalid` and a log line) per workspace and id list; the start goes on. `block`: the task is also passed over
   * as `workspace-config`, so no run is made and cancelled every round. `off`: not checked. A resource list that cannot be read is never a reason to stop (fail open).
   */
  startResourceCheck?: 'off' | 'warn' | 'block';
  /**
   * Stage 3c (occupancy-v2.md, N3, D1): WL1 asks for the workspace resource and every `options.busyOn` resource in one request (all `exclusive`, all granted or none, R2), a start
   * that finds it busy is undone as WL2, and `settle` carries on with a reserved run only when its request is held. On unless `false` (the rollback: the workspace resource only,
   * `busyOn` read only at WL0). While it is on, `startResourceCheck` defaults to `block`. Resources that cannot answer never stop a start (D1, workspace-lease.md WL3).
   */
  atomicWorkspaceBundle?: boolean;
  /** Called after every round (the host pulls trace outboxes here). */
  afterTick?: () => Promise<void>;
  /** Periodic jobs, read at every round (the pack layer decides what is in the list). */
  schedules?: () => ScheduleSpec[];
  /** Optional operational audit adapter. When present, the built-in audit schedule runs in this dispatcher process. */
  audit?: AuditAdapter;
  /** Grace time `G` of the reconciliation table: an inconsistency is acted on only when it is at least this old. Default 60 seconds (09 4.14). */
  graceMs?: number;
  /** Asked before a new run is started. False stops new starts while running runs are still settled (upgrade drain). */
  acceptNew?: () => boolean;
  /** Human-readable progress lines. */
  onProgress?: (line: string) => void;
  /** Length of one window of round measurements written to the trace log. Default 5 minutes. */
  roundWindowMs?: number;
  /** A round longer than this also writes its own `dispatcher.round.slow` event with the time of each step. Default 5 seconds. */
  slowRoundMs?: number;
  /** Milliseconds from a monotonic source, for the length of a round and its steps. Default `performance.now`. */
  timer?: () => number;
}

export interface DrainResult {
  stalled: string | null;
}

const ACTOR = 'dispatcher';
const TERMINAL: RunView['status'][] = ['ended', 'lost', 'cancelled'];

export async function createDispatcher(opts: DispatcherOptions): Promise<{
  handlers: Handlers<typeof dispatcherContract>;
  tick(): Promise<{ applied: number; started: number; stalled: string | null }>;
  drain(): Promise<DrainResult>;
  /** Writes the measurements of the open window now (the server calls it when it stops, so a clean stop loses nothing). */
  flushRoundWindow(): Promise<void>;
  /** Resolves when no judgment run is in flight (tests, drain). */
  judgmentIdle(): Promise<void>;
}> {
  const { ledger, sessions, tokens } = opts;
  const clock = opts.clock ?? systemClock;
  const contextEntries = opts.contextEntries ?? CONTEXT_DEFAULT_ENTRIES;

  /** The owner's words of the newest answered question of a task, whole, from the question itself: the history block is bounded and may leave them out. Fail-open like the history. */
  async function ownerAnswer(taskId: string): Promise<string> {
    try {
      const last = (await ledger.asks({ taskId, status: 'answered', limit: 1000 })).sort((a, b) => (a.answeredAt ?? '').localeCompare(b.answeredAt ?? '')).at(-1);
      const given = last?.answer as { text?: unknown; choice?: unknown } | null | undefined;
      if (!last || typeof given?.text !== 'string' || given.text.trim() === '') return '';
      return `--- The newest answer to a question of this task (${last.answeredAt}) ---\nQuestion: ${last.question}\n${typeof given.choice === 'string' ? `Chosen: ${given.choice}\n` : ''}Answer: ${given.text}\n--- End of the answer ---`;
    } catch (e) {
      say(`task ${taskId}: its answered questions could not be read (${(e as Error).message})`);
      return '';
    }
  }

  /** The bounded history block of a task, or an empty text when there is nothing to show (or it cannot be read: the run goes on without it). */
  async function taskHistory(taskId: string, startBudget: number | undefined): Promise<{ text: string; meta: TaskContextMeta }> {
    const none = { text: '', meta: { entries: 0, artifacts: 0, bytes: 0, cap: 0, truncated: false } };
    if (contextEntries <= 0) return none;
    let newestFirst: Awaited<ReturnType<typeof ledger.thread>>;
    let files: Awaited<ReturnType<typeof ledger.artifactsList>>;
    try {
      newestFirst = await ledger.thread({ taskId, limit: contextEntries + 1, order: 'desc' });
      files = await ledger.artifactsList({ taskId, limit: CONTEXT_MAX_FILES + 1 });
    } catch (e) {
      say(`task ${taskId}: its history could not be read, the run starts with the prompt alone (${(e as Error).message})`);
      return none;
    }
    return buildTaskContext({ thread: [...newestFirst].reverse(), artifacts: files, maxEntries: contextEntries, ...(startBudget !== undefined ? { startBudget } : {}) });
  }
  const logger = opts.logger ?? nullLogger;
  const pollMs = opts.pollIntervalMs ?? 500;
  const maxStartFailures = opts.maxStartFailures ?? 3;
  const tierProfiles = opts.tierProfiles ?? { small: 'worker-small', large: 'worker-large' };
  const say = opts.onProgress ?? (() => {});
  await opts.storage.define(dispatcherSchema);
  await ensureSchema({ storage: opts.storage, namespace: 'dispatcher', migrations: [ADOPT_UNVERSIONED, ADD_SCHEDULE_STATE, ADD_JUDGMENT_STATE], current: SCHEMA_VERSIONS.dispatcher!, appVersion: dispatcherContractDef.version, now: () => clock.now() });
  const outbox = createOutbox(opts.storage, clock);
  let batch: ReturnType<typeof createJudgmentBatch> | null = null;
  const audit = opts.audit ? createAudit(opts.audit, () => clock.now(), (text, error) => logger.warn(text, { event: 'dispatcher.audit.not_recorded', error: error.message })) : null;
  /** Runs this process started itself; any other running run found at settle time was left by an earlier process. */
  const startedHere = new Set<string>();
  /** Unmapped (task, project) pairs already reported for the current `machines.json`, so a repeated skip is recorded once. */
  const reportedUnmapped = new Set<string>();
  const machinesStamp = opts.placement ? JSON.stringify(opts.placement.machines) : '';
  const reattached = new Set<string>();

  // ---- round measurements: one window event per `roundWindowMs`, one event per slow round --------------------------------
  const windowMs = opts.roundWindowMs ?? 300_000;
  const slowRoundMs = opts.slowRoundMs ?? 5000;
  const timer = opts.timer ?? (() => performance.now());
  interface RoundWindow {
    startedAt: number;
    startedMono: number;
    durations: number[];
    stages: Record<RoundStage, number[]>;
    skipped: Record<string, number>;
    started: number;
    discarded: number;
    maxGapMs: number;
  }
  const emptyStages = (): Record<RoundStage, number[]> => ({ settle: [], tracker: [], reconcile: [], schedules: [], start: [], afterTick: [] });
  let roundWindow: RoundWindow | null = null;
  let lastRoundStartMono: number | null = null;
  let roundCandidates: number | null = null;
  /** The parts of the `schedules` step of the current round, for the slow-round event; null until that step has run. */
  let scheduleParts: { cron: number; batch: number; specGaps: number } | null = null;

  /** Counts one skipped candidate in the open window. Every skip is counted, also the ones whose trace event is written once per key. */
  /** The order of a round: the fast lane first, then priority, then the older task (the queue key that S2 keeps for a task that waits for a workspace). */
  const dueOrder = (a: { lane: TaskView['lane']; priority: number; createdAt: string }, b: { lane: TaskView['lane']; priority: number; createdAt: string }): number =>
    (a.lane === b.lane ? 0 : a.lane === 'fast' ? -1 : 1) || b.priority - a.priority || a.createdAt.localeCompare(b.createdAt);

  const countSkip = (reason: string): void => {
    if (roundWindow) roundWindow.skipped[reason] = (roundWindow.skipped[reason] ?? 0) + 1;
  };

  /** What the last round that reached a ready task did with it when it did not start it: the reason code, the sentence and the time (`queue` reads it; never stored). */
  let lastStartRoundAt: string | null = null;
  const noted = new Set<string>();
  const passedOver = new Map<string, { reason: string; detail: string; at: string }>();
  const passOver = (taskId: string, reason: string, detail: string): void => {
    passedOver.set(taskId, { reason, detail, at: iso(clock.now()) });
  };

  const trace = (t: Omit<TraceInput, 'component' | 'actor'>) => {
    return outbox.recordAlone({ component: 'dispatcher', actor: ACTOR, ...t });
  };
  const waitEngine = opts.waits === false ? null : createWaitEngine({ ledger, facts: liveFacts(ledger, opts.resources), clock, ...(opts.waits ? { opts: opts.waits } : {}), trace });
  if (opts.judgment) {
    batch = createJudgmentBatch({ quiet: (timeoutSec) => quietOn(null, timeoutSec), ledger, sessions, tokens, storage: opts.storage, clock, opts: opts.judgment, profile: opts.profiles.judgment, ...(audit ? { audit, auditProfile: opts.profiles.audit } : {}), providers: opts.providers, pickProvider: (p) => selectProviders(opts.providers(), p), trace, say });
  }

  async function flushRoundWindow(): Promise<void> {
    const w = roundWindow;
    if (!w || w.durations.length === 0) return;
    roundWindow = null;
    const stat = (xs: number[]) => ({ p95Ms: Math.round(percentileOf(xs, 95) ?? 0), maxMs: Math.round(xs.length ? Math.max(...xs) : 0) });
    await trace({
      kind: 'action',
      name: 'dispatcher.rounds.window',
      reason: 'window',
      inputs: {
        windowStart: iso(new Date(w.startedAt)),
        windowMs: Math.round(timer() - w.startedMono),
        n: w.durations.length,
        p50Ms: Math.round(percentileOf(w.durations, 50) ?? 0),
        p95Ms: Math.round(percentileOf(w.durations, 95) ?? 0),
        maxMs: Math.round(Math.max(...w.durations)),
        maxGapMs: Math.round(w.maxGapMs),
        stages: Object.fromEntries(ROUND_STAGES.map((k) => [k, stat(w.stages[k])])),
        skipped: w.skipped,
        started: w.started,
        discarded: w.discarded,
      },
      outcome: 'recorded',
      durationMs: Math.round(Math.max(...w.durations)),
    });
  }

  // ---- S2: apply a finished run to the ledger, tokens (idempotent by command id) ----------------------

  /** S2 step 3. Idempotent by command id, so it is safe to send again after any interruption. */
  async function recordUsage(run: RunView, taskId: string): Promise<void> {
    if (run.status !== 'ended') return;
    await tokens.record({
      commandId: `usage:${run.id}`,
      runId: run.id,
      taskId,
      reservationId: run.reservationId,
      provider: run.provider,
      model: run.model,
      account: run.account ?? 'default',
      usage: run.usage ? { input: run.usage.input, cachedInput: run.usage.cachedInput, output: run.usage.output, ...(run.usage.costUsd !== undefined ? { costUsd: run.usage.costUsd } : {}) } : null,
    });
  }

  /**
   * The evidence of `run-end:conflict`: the confirmed conflicts without their raw facts, each with the relation of its holder to the ledger (3.4), derived here because only the
   * dispatcher sees the ledger's units and the live runs. The ledger takes the disposition from this and the task's own history.
   */
  async function conflictEvidence(run: RunView, task: TaskView, base: Record<string, unknown>): Promise<Record<string, unknown>> {
    const result = run.result as { summary: string; phase: 'prepare' | 'run'; conflicts: Parameters<typeof storedConflict>[0][]; supportsRecheck?: boolean; adopt?: boolean };
    const ownedUnits = new Map((await ledger.unitOwners({})).owners.map((o) => [o.unitKey, o.taskId] as const));
    // The units of the live runs of other tasks on the same machine and project: a branch name means nothing across repositories.
    const project = run.workspace?.project ?? null;
    const liveRunUnits = (await sessions.active({})).flatMap((r) =>
      r.id === run.id || r.taskId === null || r.taskId === task.id || (r.machine ?? null) !== (run.machine ?? null) || (r.workspace?.project ?? null) !== project ? [] : (r.workspace?.units ?? []).map((u) => ({ type: u.type, ref: u.ref, taskId: r.taskId as string, runId: r.id })),
    );
    const conflicts = result.conflicts.slice(0, 50).map((c) => ({ ...storedConflict(c), holderKind: attributeHolder(c, { taskId: task.id, ownedUnits, liveRunUnits }) }));
    return {
      runId: base.runId,
      attempt: base.attempt,
      phase: result.phase,
      machine: run.machine ?? null,
      project,
      plugin: run.workspace?.plugin ?? 'unknown',
      supportsRecheck: result.supportsRecheck === true,
      adopt: result.adopt === true,
      summary: result.summary.slice(0, 500),
      conflicts,
    };
  }

  /**
   * The units the task owns now on this machine and project, from the one ledger query that names each owned unit with the facts of its newest registration (`unitOwners`, which reads every
   * registration, so no page limit can drop a unit or give an old ref). Fail-open: a ledger that cannot answer gives none, and the run starts as it would without units.
   */
  async function ownedUnitsOf(taskId: string, machine: string | null, project: string | null) {
    try {
      const out: Array<{ unitKey: string; vcs: 'p4' | 'git' | 'svn' | 'hg'; type: never; ref: string }> = [];
      for (const o of (await ledger.unitOwners({ taskId })).owners) {
        if (!o.vcs || !o.ref || o.machine !== machine || o.project !== project) continue;
        out.push({ unitKey: o.unitKey, vcs: o.vcs as 'p4' | 'git' | 'svn' | 'hg', type: (o.type ?? 'change') as never, ref: o.ref });
      }
      return out;
    } catch {
      return [];
    }
  }

  /**
   * On every outcome, a unit the run worked in that has files opened in it is registered `opened` for the run's task (an empty one is not), so the next run of the task works in it instead of meeting it as `unclaimed`.
   * A refusal (the unit belongs to another task now) is one system thread entry and the run outcome is unchanged; any other failure is only logged (fail open).
   */
  async function registerMadeUnits(run: RunView, task: TaskView): Promise<void> {
    const made = (run.workspace?.made ?? []).filter((u) => u.files > 0);
    for (const u of made) {
      try {
        const r = await ledger.transition({ commandId: `unit:${run.id}:${u.unitKey}`, taskId: task.id, event: 'claim-unit', rev: task.rev, actor: ACTOR, evidence: { requestedBy: ACTOR, vcs: u.vcs, type: u.type, ref: u.ref, unitKey: u.unitKey, machine: run.machine ?? null, project: run.workspace?.project ?? null, via: 'run', runId: run.id } });
        if (!r.ok && r.reason !== 'already-owned') {
          await trace({ kind: 'failure', name: 'dispatcher.unit.not_registered', taskId: task.id, runId: run.id, reason: r.reason, inputs: { ref: u.ref, unitKey: u.unitKey }, outcome: 'refused' });
          if (r.reason === 'unit-owned') await ledger.addThread({ commandId: `unit-note:${run.id}:${u.unitKey}`, taskId: task.id, by: ACTOR, kind: 'system', text: stepText('unit-not-registered', { ref: u.ref }), runId: run.id, ref: null });
        }
      } catch (e) {
        opts.logger?.warn?.('the run-end registration of a unit failed', { runId: run.id, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  async function applyRun(run: RunView): Promise<boolean> {
    if (!run.taskId) return false;
    let task = await ledger.get({ id: run.taskId });
    if (!task) return false;

    // Usage first, whatever state the task is in: an interrupted earlier apply never leaves a run unbilled.
    await recordUsage(run, task.id);

    // S1 was interrupted before the V4 transition: the run exists and has a receipt (or even a result).
    if (task.state === 'ready' && task.rev === run.taskRev && (run.pid !== null || run.kind === 'external')) {
      const r = await ledger.transition({
        commandId: `v4:${run.runKey}`,
        taskId: task.id,
        event: 'run-start',
        rev: task.rev,
        actor: ACTOR,
        evidence: run.kind === 'external' ? { runId: run.id, claimedBy: run.claimedBy, repaired: true } : { runId: run.id, pid: run.pid, bornAt: run.bornAt, repaired: true },
      });
      if (r.ok) task = (await ledger.get({ id: task.id })) as TaskView;
      else if (r.reason === 'executor-external') await trace({ kind: 'failure', name: 'dispatcher.run.applied', taskId: task.id, runId: run.id, commandId: `apply:${run.id}`, reason: 'executor-external', inputs: { runStatus: run.status }, outcome: 'rejected:executor-external' });
    }
    if (task.state !== 'running' || task.runId !== run.id) {
      // Never started (no receipt) or already applied: nothing to settle.
      return false;
    }

    // The run-end registration (vcs-conflicts.md 5), before the end is applied: the task still holds this run, so the ledger accepts it, and a crash before the apply repeats it with the same command id.
    await registerMadeUnits(run, task);

    const attempt = run.attempt;
    const evidenceBase = { runId: run.id, attempt, outcome: run.outcome, status: run.status };
    let event: 'run-end:conflict' | 'run-end:result' | 'run-end:wait' | 'run-end:next' | 'run-end:fail' | 'run-end:invalid' | 'run-end:lost' | 'run-end:policy';
    let evidence: Record<string, unknown>;
    // A run that said it lacked a tool (abilities.md) is not a result for review. When its profile really lacked what it names, the task goes back to ready for the narrowest profile of its tier
    // that covers it (the assignee pin names it, in the same step); when no profile does, the run fails without a retry and the task goes to a judgment wait. A claim that the profile can explain nothing about is an ordinary result.
    const claimed: Ability[] = run.status === 'ended' && run.outcome === 'result' && run.result && 'abilities' in run.result && Array.isArray(run.result.abilities) ? (run.result.abilities as Ability[]) : [];
    const lacked = claimed.length > 0 ? abilitiesMissing(profilesProviding(run.profile), claimed) : [];
    if (lacked.length > 0) {
      const cover = coveringProfile(task, [...new Set([...abilitiesOf(task.body), ...claimed])] as Ability[]);
      const said = run.result && 'text' in run.result ? run.result.text : '';
      if (cover) {
        event = 'run-end:next';
        evidence = { ...evidenceBase, next: { text: stepText('capability-handed-back', { subject: lacked.join(', '), ref: cover, ...(said ? { note: said.slice(0, 300) } : {}) }) }, assignTo: { assignees: [`kimbiseo:${cover}`] } };
      } else {
        event = 'run-end:fail';
        evidence = { ...evidenceBase, retryable: false, reason: 'tool', detail: `no profile of the tier ${task.tier} gives ${lacked.join(', ')}: ${said.slice(0, 300)}` };
      }
    } else if (run.status === 'ended' && run.outcome === 'result' && run.result && 'summary' in run.result) {
      event = 'run-end:result';
      const statedKind: ResultKind = 'kind' in run.result ? run.result.kind : 'unstated';
      // The ledger wants the result as an artifact (09 5.3 V5/V6). The first slice records the run's summary as one.
      const art = await ledger.registerArtifact({ commandId: `artifact:${run.id}`, taskId: task.id, runId: run.id, kind: 'result', path: `run:${run.id}`, meta: { summary: run.result.summary, kind: statedKind } });
      if (!art.ok) throw new Error(`could not register the result of run ${run.id}: ${art.reason}`);
      evidence = { ...evidenceBase, artifactId: art.id, summary: run.result.summary, resultKind: statedKind, usage: run.usage, sessionId: run.sessionId, models: run.modelsUsed };
    } else if (run.kind === 'external' && run.status === 'ended' && run.outcome === 'wait' && run.result && 'wait' in run.result && run.result.wait) {
      // A worker outside the dispatcher parked its own task (X11 with a wait): V8 with the wait it named.
      event = 'run-end:wait';
      evidence = { ...evidenceBase, wait: { kind: run.result.wait.kind, on: run.result.wait.on, ...(run.result.wait.until ? { until: run.result.wait.until } : {}), label: run.result.wait.label ?? stepText('handed-back-to-wait') }, ...('assignTo' in run.result && run.result.assignTo ? { assignTo: run.result.assignTo } : {}) };
    } else if (run.kind === 'external' && run.status === 'ended' && run.outcome === 'wait' && run.result && 'text' in run.result) {
      // A wait outcome without its wait: the task is given back with the note.
      event = 'run-end:next';
      evidence = { ...evidenceBase, next: { text: run.result.text } };
    } else if (run.status === 'ended' && run.outcome === 'next' && run.result && 'text' in run.result) {
      // A worker outside the dispatcher gave the task back with a note (V7): the note is the next step.
      event = 'run-end:next';
      evidence = { ...evidenceBase, next: { text: run.result.text }, ...('assignTo' in run.result && run.result.assignTo ? { assignTo: run.result.assignTo } : {}) };
    } else if (run.status === 'ended' && run.outcome === 'fail' && run.result && 'retryable' in run.result) {
      event = 'run-end:fail';
      evidence = { ...evidenceBase, retryable: run.result.retryable, reason: run.result.reason, detail: run.result.detail };
    } else if (run.status === 'ended' && run.outcome === 'policy') {
      // Not retried: it goes to a judgment wait so the same forbidden model is not used again.
      event = 'run-end:policy';
      evidence = { ...evidenceBase, detail: run.result && 'detail' in run.result ? run.result.detail : stepText('policy-violation'), models: run.modelsUsed };
    } else if (run.status === 'ended' && run.outcome === 'conflict' && run.result && 'conflicts' in run.result && run.result.phase === 'run') {
      // The run met a version-control conflict the plugin confirmed (vcs-conflicts.md V29): the ledger decides between a retry, a wait, a question and a re-plan.
      // A conflict at prepare is not applied here: that run never started the task from `ready`, so it stays on the old path (run-end:invalid, retried) until the start site applies V29 itself.
      event = 'run-end:conflict';
      evidence = await conflictEvidence(run, task, evidenceBase);
    } else if (run.status === 'ended') {
      event = 'run-end:invalid';
      evidence = { ...evidenceBase, detail: run.result && 'detail' in run.result ? run.result.detail : stepText('invalid-result') };
    } else {
      event = 'run-end:lost';
      evidence = { ...evidenceBase, detail: run.status === 'cancelled' ? 'cancelled' : 'lost' };
    }

    // The host runs the ledger with `exhaustion: judgment`, so the last failure is V11 (a judgment wait). Code never holds a task (held-and-waiting.md).
    let res = await ledger.transition({ commandId: `apply:${run.id}`, taskId: task.id, event, rev: task.rev, actor: ACTOR, evidence });
    if (!res.ok && event === 'run-end:wait') {
      // The ledger refused the wait (a task wait whose blockers finished meanwhile, a cycle): the task goes back to ready with the note instead of staying with a dead run.
      const text = run.result && 'text' in run.result ? run.result.text : stepText('handed-back');
      res = await ledger.transition({ commandId: `apply-wait-fallback:${run.id}`, taskId: task.id, event: 'run-end:next', rev: task.rev, actor: ACTOR, evidence: { ...evidenceBase, next: { text: stepText('wait-refused', { reason: res.reason, note: text }) } } });
    }

    await trace({
      kind: res.ok ? 'action' : 'failure',
      name: 'dispatcher.run.applied',
      taskId: task.id,
      runId: run.id,
      commandId: `apply:${run.id}`,
      reason: event,
      inputs: { attempt },
      outcome: res.ok ? res.state : `rejected:${res.reason}`,
    });
    say(res.ok ? `run ${run.id} applied: task is now ${res.state}` : `run ${run.id} not applied (${res.reason})`);
    return res.ok;
  }

  // ---- settle everything that is in flight ---------------------------------------------------------------

  /** S1 step 5 repair: the run has a receipt but the task never left `ready`. Idempotent by command id. */
  async function repairV4(run: RunView): Promise<void> {
    const task = run.taskId ? await ledger.get({ id: run.taskId }) : null;
    if (task && task.state === 'ready' && task.rev === run.taskRev && (run.pid !== null || run.kind === 'external')) {
      const r = await ledger.transition({
        commandId: `v4:${run.runKey}`,
        taskId: task.id,
        event: 'run-start',
        rev: task.rev,
        actor: ACTOR,
        evidence: run.kind === 'external' ? { runId: run.id, claimedBy: run.claimedBy, repaired: true } : { runId: run.id, pid: run.pid, bornAt: run.bornAt, repaired: true },
      });
      // N4 (occupancy-v2.md 3.0): the executor of the task changed to `external` after this run was reserved. The ledger refuses the start; the run is undone, as in S1 step 5.
      if (!r.ok && r.reason === 'executor-external' && run.kind !== 'external') await undoRefusedStart(run, r.reason);
    }
  }

  /** A run whose V4 the ledger refused for the executor: cancelled, its token and workspace lease given back (the same compensation as S1 step 5). */
  async function undoRefusedStart(run: RunView, reason: string): Promise<void> {
    // Not a failed start: it must not count toward `maxStartFailures`.
    const out = await sessions.cancel({ commandId: `cancel:${run.id}`, runId: run.id, reason: `v4-rejected:${reason}`, cause: 'start-refused' });
    if (run.reservationId) await tokens.release({ commandId: `release:${run.id}`, reservationId: run.reservationId });
    await returnLeaseAfterCancel(run.id, out.run, 'returned');
  }

  /** The machines of a start set that have no recent check (WL0b); asking starts their checks. No answer: none, the request itself decides (fail open). */
  async function uncheckedOf(ids: string[]): Promise<string[]> {
    if (!opts.resources || ids.length === 0) return [];
    try {
      return (await opts.resources.uncheckedFor({ resourceIds: ids })).waitingFor;
    } catch {
      return [];
    }
  }

  /** Nobody else has what is missing: the last check of it ran out before the request, so the undone run gets no busy pause. */
  const heldByCheckOnly = (leases: LeaseView[]): boolean =>
    leases.length > 0 && leases.every((l) => l.state === 'granted' || (l.holdDetail !== null && l.holdDetail !== undefined && 'cause' in l.holdDetail && l.holdDetail.cause === 'not-checked'));

  /**
   * WL1: one `resources.request` for the whole start set, all `exclusive`, keyed by the run (`ws:<runId>`, so asking again after a crash is the same request).
   * `granted`: every lease is held. `busy`: a lease waits (the caller undoes the run, WL2). `unknown`: no answer or a refusal; the caller starts without a lease (D1) and a request
   * that may have been stored is given back first.
   */
  async function requestWorkspaceBundle(runId: string, holderKey: string, taskId: string | null, ids: string[], ttlSec: number): Promise<{ leased: 'granted' | 'busy' | 'unknown'; why: string; notChecked: boolean }> {
    let leased: 'granted' | 'busy' | 'unknown' = 'unknown';
    let why = 'no-answer';
    let notChecked = false;
    try {
      const rr = await opts.resources!.request({
        commandId: `ws:${runId}`,
        requestKey: `ws:${runId}`,
        holder: { key: holderKey, taskId, kind: 'run', runId },
        needs: ids.map((resource) => ({ resource, mode: 'exclusive' as const })),
        ttlSec,
      });
      if (rr.refusal || rr.errors.length > 0 || rr.rejected.length > 0) why = rr.refusal ?? rr.rejected[0]?.reason ?? 'invalid-request';
      else if (rr.leases.length > 0 && rr.leases.every((l) => l.state === 'granted')) leased = 'granted';
      else if (rr.leases.length > 0) {
        leased = 'busy';
        notChecked = heldByCheckOnly(rr.leases);
      }
    } catch (e) {
      why = e instanceof Error ? e.message.slice(0, 120) : 'request-failed';
      // The request may have been stored before the call failed: it is given back, so a lease the run does not know about never waits in the queue (a run that starts without a lease holds none).
      await releaseWorkspaceLease(runId, 'returned');
    }
    return { leased, why, notChecked };
  }

  /**
   * A `reserved` run found after a crash. Without this check `sessions.start` would run it with no lease at all when the crash came between a busy answer and the undo (N3), or
   * for a task that became `external` meanwhile (N4). Returns whether the run may start; when not, it is undone here, or stays reserved while a machine it needs is being checked.
   * `held` or no request: start. `open`: WL2 (the bundle is withdrawn). `ended`: the run is cancelled. A status that cannot be read: start and say so (D1).
   */
  async function mayResumeReserved(run: RunView): Promise<boolean> {
    const task = run.taskId ? await ledger.get({ id: run.taskId }) : null;
    if (task) {
      const project = task.project && !task.assignees ? (await ledger.projects({})).find((p) => p.id === task.project) : null;
      if (startRefusal(task, project as ProjectSet) !== null) {
        await undoRefusedStart(run, 'executor-external');
        return false;
      }
    }
    if (!atomicBundle() || !opts.resources) return true;
    let state: 'open' | 'held' | 'ended' | null = null;
    let notChecked = false;
    try {
      const st = await opts.resources.requestStatus({ requestKey: `ws:${run.id}` });
      state = st.refusal === 'unknown-request' ? null : st.state;
      notChecked = heldByCheckOnly(st.leases);
    } catch (e) {
      await trace({ kind: 'decision', name: 'dispatcher.workspace.lease_unknown', taskId: run.taskId, runId: run.id, reason: 'workspace-lease-unknown', inputs: { why: e instanceof Error ? e.message.slice(0, 120) : 'status-failed' }, outcome: 'started-without-lease' });
      return true;
    }
    if (state === 'held') return true;
    if (state === null) {
      // No request exists: the crash came between `reserveRun` and the request (WL0 will not run again). A run of a workspace that names a resource asks now, with the same request key.
      const entry = !run.machine && opts.placement ? resolveWorkspace(opts.placement.machines, opts.placement.machineId, run.workspace?.project ?? null) : null;
      const options = entry && entry.kind === 'mapped' ? entry.entry.options : null;
      // The same ids the start path would have asked for: an unregistered `busyOn` id is left out, or the whole request would be rejected and the run would start with no lease.
      const bad = options && startCheck() !== 'off' && opts.resources ? await unregisteredStartIds(run.taskId ?? '', { options }) : [];
      const ids = startResourceSet(options).filter((id) => !bad.includes(id));
      if (ids.length === 0) return true;
      // A server that has just started has no check yet: the run stays reserved and the round after the check carries it on.
      if ((await uncheckedOf(ids)).length > 0) return false;
      const timeoutSec = opts.profiles[run.profile]?.timeoutSec ?? 0;
      const { leased, why, notChecked: unread } = await requestWorkspaceBundle(run.id, run.runKey, run.taskId, ids, timeoutSec + 600);
      if (leased === 'granted') return true;
      if (leased === 'unknown') {
        await trace({ kind: 'decision', name: 'dispatcher.workspace.lease_unknown', taskId: run.taskId, runId: run.id, reason: 'workspace-lease-unknown', inputs: { resource: ids[0] ?? '', why }, outcome: 'started-without-lease' });
        return true;
      }
      state = 'open';
      notChecked = unread;
    }
    // `open`: another holder has part of the bundle (WL2). `ended`: nothing of it is held. Either way the run must not start.
    if (state === 'open') {
      if (task && !notChecked) {
        const e = !run.machine && opts.placement ? resolveWorkspace(opts.placement.machines, opts.placement.machineId, run.workspace?.project ?? null) : null;
        noteWorkspaceBusy(task, e && e.kind === 'mapped' ? workspaceResource(e.entry) : null);
      }
      await releaseWorkspaceLease(run.id, 'withdrawn');
    }
    if (run.reservationId) await tokens.release({ commandId: `release:${run.id}`, reservationId: run.reservationId });
    await sessions.cancel({ commandId: `cancel:${run.id}`, runId: run.id, reason: state !== 'open' ? 'workspace-lease-ended' : notChecked ? 'resource-check' : 'workspace-busy', cause: state === 'open' ? 'workspace-busy' : 'workspace-lease-ended' });
    return false;
  }

  async function settle(): Promise<number> {
    let applied = 0;
    const active = await sessions.active({});
    for (const run of active) {
      // A judgment run belongs to the judgment batch, which follows it and applies its answer.
      if (run.kind === 'judgment') continue;
      // An external run (a session, a person, the owner) has no process: refresh only lets a lease that ran out end it (V10 puts the task back to `ready`).
      if (run.kind === 'external') {
        const { run: ext } = await sessions.refresh({ runId: run.id });
        if (ext && ext.status === 'running') await repairV4(ext);
        else if (ext && TERMINAL.includes(ext.status) && (await applyRun(ext))) applied++;
        continue;
      }
      let { run: fresh } = await sessions.refresh({ runId: run.id });
      if (!fresh) continue;

      if (fresh.status === 'reserved') {
        // S1 stopped after the run was reserved: carry on from there instead of cancelling (start is idempotent).
        await trace({ kind: 'action', name: 'dispatcher.run.resumed', taskId: fresh.taskId, runId: fresh.id, reason: 'reserved-run-found', inputs: {}, outcome: 'resuming' });
        // N3/N4 (occupancy-v2.md 2.2): the run is carried on only when its task is still for `kim` and its workspace request, if it has one, is held.
        if (!(await mayResumeReserved(fresh))) continue;
        const started = await sessions.start({ commandId: `start:${fresh.runKey}`, runId: fresh.id });
        fresh = started.run;
        startedHere.add(fresh.id);
        if (!started.ok && fresh.status !== 'ended') {
          if (fresh.reservationId) await tokens.release({ commandId: `release:${fresh.id}`, reservationId: fresh.reservationId });
          if (cancellableAfterFailedStart(fresh.status)) await sessions.cancel({ commandId: `cancel:${fresh.id}`, runId: fresh.id, reason: 'start-failed' });
          // The sessions module undid it because of the quiet hours: its task stays `ready`, so what it holds goes back.
          if (started.reason === 'machine-quiet') await returnLeaseAfterCancel(fresh.id, fresh, 'withdrawn');
          continue;
        }
      }

      if (fresh.status === 'running') {
        // Running with a ready task means V4 was interrupted: repair it. A run this process did not start
        // is a re-attach to a wrapper that survived a restart.
        if (!startedHere.has(fresh.id) && !reattached.has(fresh.id)) {
          reattached.add(fresh.id);
          await trace({ kind: 'action', name: 'dispatcher.run.reattached', taskId: fresh.taskId, runId: fresh.id, reason: 'live-wrapper', inputs: { pid: fresh.pid }, outcome: 'running' });
          say(`re-attached to run ${fresh.id}`);
        }
        await repairV4(fresh);
        continue;
      }
      if (TERMINAL.includes(fresh.status) && (await applyRun(fresh))) applied++;
    }
    // A task can be `running` while its run is already terminal (apply interrupted), or have no run at all.
    for (const task of await ledger.find({ states: ['running'], limit: 100 })) {
      if (!task.runId) continue;
      const run = await sessions.get({ runId: task.runId });
      if (!run) {
        const res = await ledger.transition({
          commandId: `apply:${task.runId}`,
          taskId: task.id,
          event: 'run-end:lost',
          rev: task.rev,
          actor: ACTOR,
          evidence: { runId: task.runId, attempt: 1, detail: 'run row missing' },
        });
        if (res.ok) applied++;
      } else if (TERMINAL.includes(run.status) && (await applyRun(run))) applied++;
    }
    return applied;
  }

  type ProjectSet = { settings?: { assignees?: readonly string[] | null } } | null | undefined;
  /** A2d: the one start rule. The dispatcher starts a ready task only when its effective set is exactly one autonomous actor that this dispatcher serves: `kimbiseo:auto` or a pin to a configured profile. */
  const startRefusal = (task: TaskView, project: ProjectSet): 'assignee-elsewhere' | 'assignee-not-served' | null => {
    const actor = autonomousOf(task, project);
    if (actor === null) return 'assignee-elsewhere';
    return servedActors(Object.keys(opts.profiles)).includes(actor) ? null : 'assignee-not-served';
  };

  // ---- S1: start one candidate ------------------------------------------------------------------------------

  /** What a work run is assumed to need when its task declares nothing. */
  const DEFAULT_WORK_NEED: Ability[] = ['read', 'edit', 'shell'];

  const pickProvider = (profile: Profile) => selectProviders(opts.providers(), profile);

  /** The profile family of a task: the profile of its tier, and the `<profile>-<variant>` and `<profile>@<project>` files beside it (abilities.md). */
  const entryProfileOf = (task: TaskView): string | undefined => (task.project && opts.placement ? workspaceEntryFor(opts.placement.machines.machines[opts.placement.machineId]?.workspaces ?? {}, task.project)?.profile : undefined);
  const profilesProviding = (name: string): Ability[] => (opts.profiles[name] ? profileAbilities(opts.profiles[name]!) : []);
  /** The narrowest profile of the family of the task that covers `need` (a project-specific one first); null when none does. */
  function coveringProfile(task: TaskView, need: readonly Ability[]): string | null {
    const tierProfile = tierProfiles[task.tier] ?? 'worker-small';
    const entry = entryProfileOf(task);
    const family = (name: string): boolean => {
      const base = name.split('@')[0]!;
      const suffix = name.includes('@') ? name.slice(name.indexOf('@') + 1) : null;
      return (base === tierProfile || base.startsWith(`${tierProfile}-`)) && (suffix === null || suffix === (task.project ?? null) || suffix === (entry ?? null));
    };
    const cands = Object.keys(opts.profiles).filter(family).map((name) => ({ name, abilities: profilesProviding(name) }));
    return (narrowestCovering(cands.filter((c) => c.name.includes('@')), need) ?? narrowestCovering(cands, need))?.name ?? null;
  }

  /** How long a task has been `ready`, from the time of its last ledger change. */
  const readyMs = (task: TaskView): number => Math.max(0, clock.now().getTime() - Date.parse(task.updatedAt));

  /** True when machines.json sets a `link` or a `maxRuns` anywhere: only then may several runs be live, each machine within its own cap. */
  const submitLinks = createSubmitLinks({ now: () => clock.now().getTime(), warn: (m, f) => logger.warn(m, f) });
  const machineCaps = (): boolean => Object.values(opts.placement?.machines.machines ?? {}).some((m) => m.link !== undefined || m.maxRuns !== undefined);
  /** True when a run with this time limit, started now, would be alive in the quiet hours of the machine (`null` is this machine; placement.md 2b). */
  const quietOn = (machine: string | null, timeoutSec: number): boolean => reachesQuietHours(opts.placement?.machines.machines[machine ?? opts.placement.machineId]?.quietHours, clock.now(), timeoutSec);
  /** A provider cap also lets several runs live at once (placement.md 2); the machine default of one live run follows `machineCaps` only. */
  const severalPlaces = (): boolean => machineCaps() || Object.keys(opts.placement?.machines.providerLimits ?? {}).length > 0;

  /** Live runs of the dispatcher (kind `work`: judgment runs and external runs of a local session or a person are not its own) of one provider on all machines. */
  async function liveOfProvider(provider: string): Promise<number> {
    return (await sessions.active({})).filter((r) => r.kind === 'work' && r.provider === provider).length;
  }
  /** The `provider-full` trace is written once for a task, provider and cap (a provider at its cap is the steady state, not an event for every round). */
  const reportedFull = new Set<string>();

  /** Live runs (judgment runs excluded) placed on a machine: `null` is this machine. Counted from the stored runs at the moment of the call. */
  async function liveOn(machine: string | null): Promise<number> {
    return (await sessions.active({})).filter((r) => r.kind === 'work' && (r.machine ?? null) === machine).length;
  }

  /**
   * The first linked machine, in `machines.json` order, that can take this task (machine-transport.md, 5.1): it has a mapping for the project (a task
   * without a project uses the shared folder of `workspace-none` there), the host says its link is ready, it is below its `maxRuns` (default 1), and at
   * least one of the fitting providers can run remotely (only those are tried). Undefined when there is none: the task is then skipped as before.
   */
  async function chooseLinked(task: TaskView, fitting: ProviderCatalogEntry[], timeoutSec: number): Promise<{ machine: string; workspace: { plugin: string; options: Record<string, unknown>; project: string | null }; providers: ProviderCatalogEntry[] } | undefined> {
    const placement = opts.placement;
    if (!placement?.linked) return undefined;
    const remote = fitting.filter((p) => p.capabilities.remote === true);
    if (remote.length === 0) {
      countSkip('provider-not-remote');
      return undefined;
    }
    for (const [id, m] of Object.entries(placement.machines.machines)) {
      if (id === placement.machineId || !m.link) continue;
      const mapped = workspaceEntryFor(m.workspaces, task.project ?? null);
      if (task.project != null && !mapped) continue;
      if ((await liveOn(id)) >= (m.maxRuns ?? 1)) continue;
      if (quietOn(id, timeoutSec)) continue;
      if (!(await placement.linked.ready(id))) continue;
      return { machine: id, workspace: mapped ? { plugin: mapped.plugin, options: mapped.options, project: task.project ?? null } : { plugin: 'workspace-none', options: {}, project: task.project ?? null }, providers: remote };
    }
    return undefined;
  }

  /** The settings of every project, by id, for the executor rule. */
  async function projectsById(tasks: ReadonlyArray<{ assignees?: unknown; project: string | null }>): Promise<Map<string, { settings: { assignees?: string[] | null } }>> {
    // Only a task with a project and no executor of its own needs the project's value.
    if (!tasks.some((t) => !t.assignees && t.project)) return new Map();
    return new Map((await ledger.projects({})).map((p) => [p.id, p as { settings: { assignees?: string[] | null } }]));
  }

  let changesInFlight: Promise<{ available: boolean; error: string | null; rows: Array<{ workspace: string; change: string; description: string; files: number; ready: boolean; notReady: string[]; link: string | null }> }> | null = null;
  let changesCache: { at: number; value: { available: boolean; error: string | null; rows: Array<{ workspace: string; change: string; description: string; files: number; ready: boolean; notReady: string[]; link: string | null }> } } | null = null;

  async function startOne(): Promise<{ started: boolean; stalled: string | null; applied: number }> {
    // A task meant for an external worker (a local session, a person, the owner) (its own executor, else its project's) is never started here (docs/architecture/dual-execution.md).
    // Due tasks only (the ledger applies the time in the query), up to the ledger's largest page: tasks for an external worker are skipped below and must not push a kim task out of the window.
    const ready = await ledger.find({ states: ['ready'], dueBy: iso(clock.now()), limit: 1000 });
    const projects = await projectsById(ready);
    const due = [];
    for (const t of ready) {
      const refusal = startRefusal(t, t.project ? projects.get(t.project) : null);
      if (refusal !== null) countSkip(refusal);
      else due.push(t);
    }
    roundCandidates = due.length;
    lastStartRoundAt = iso(clock.now());
    // A reason is kept only while the task is still waiting here: one that left `ready` (claimed, held, done) loses it.
    {
      const waiting = new Set(ready.map((t) => t.id));
      for (const id of [...passedOver.keys()]) if (!waiting.has(id)) passedOver.delete(id);
      for (const k of [...reportedFull]) if (!waiting.has(k.split('|')[0] ?? '')) reportedFull.delete(k);
      for (const id of [...workspaceQueue.keys()]) if (!waiting.has(id)) workspaceQueue.delete(id);
    }
    if (due.length === 0) return { started: false, stalled: null, applied: 0 };
    due.sort(dueOrder);
    let stalled: string | null = null;
    let applied = 0;

    for (const task of due) {
      // A result that was never applied (interrupted after the run ended) is applied before anything new starts.
      const runs = await sessions.byTask({ taskId: task.id });
      const unapplied = runs.find((r) => r.status === 'ended' && r.taskRev === task.rev);
      if (unapplied && (await applyRun(unapplied))) {
        applied++;
        continue;
      }

      // A project may carry its own profile (`<tier profile>@<project>`, e.g. one that lets the worker edit files in a git worktree).
      // Only the profile file decides: a task without that file keeps the tier profile, so no project gets wider tools by accident.
      const tierProfile = tierProfiles[task.tier] ?? 'worker-small';
      // The profile of the project is `<tier>@<project>`; failing that, the `profile` its workspace entry names on this machine (placement.md 1): `<tier>@<that>`.
      const entryProfile = task.project && opts.placement ? workspaceEntryFor(opts.placement.machines.machines[opts.placement.machineId]?.workspaces ?? {}, task.project)?.profile : undefined;
      const autoProfile = task.project && opts.profiles[`${tierProfile}@${task.project}`] ? `${tierProfile}@${task.project}` : entryProfile && opts.profiles[`${tierProfile}@${entryProfile}`] ? `${tierProfile}@${entryProfile}` : tierProfile;
      // A pin (`kimbiseo:<profile>`) names the profile outright; `kimbiseo:auto` keeps the choice above (assignee-model.md decision 5).
      const pinned = autonomousOf(task, task.project ? projects.get(task.project) : null);
      const pinName = pinned !== null && pinned !== 'kimbiseo:auto' ? pinned.slice('kimbiseo:'.length) : null;
      // What the task needs decides the profile, not the tier alone (abilities.md): the profile of the tier is kept when it covers the need, else the narrowest profile of the same tier that does;
      // when none does, the task does not start and the owner's side sees why in the same round (health `dispatcher.unplaced`, the thread note).
      const need = abilitiesOf(task.body);
      let profileName = pinName ?? autoProfile;
      // Nothing declared is "unknown", not "nothing needed" (abilities.md): a work run then goes to a profile with edit and shell when the tier has one. Fail-open: without one the tier profile stays.
      if (need.length === 0 && pinName === null && opts.profiles[profileName]?.role !== 'judgment' && abilitiesMissing(profilesProviding(profileName), DEFAULT_WORK_NEED).length > 0) {
        const pick = coveringProfile(task, DEFAULT_WORK_NEED);
        if (pick) {
          await trace({ kind: 'decision', name: 'dispatcher.profile.chosen_by_need', taskId: task.id, reason: 'need-unknown', inputs: { from: profileName, to: pick, need: DEFAULT_WORK_NEED }, outcome: 'switched' });
          profileName = pick;
        }
      }
      if (need.length > 0) {
        const lacks = abilitiesMissing(profilesProviding(profileName), need);
        if (lacks.length > 0) {
          const pick = pinName !== null ? null : coveringProfile(task, need);
          if (pick) {
            await trace({ kind: 'decision', name: 'dispatcher.profile.chosen_by_need', taskId: task.id, reason: 'profile-lacks-abilities', inputs: { from: profileName, to: pick, need, lacks }, outcome: 'switched' });
            profileName = pick;
          } else {
            const reason = pinName !== null ? 'profile-lacks-abilities' : 'no-capable-profile';
            countSkip(reason);
            stalled = `${reason}: ${lacks.join(', ')} for profile ${profileName}`;
            const key = `${task.id}|${reason}|${profileName}|${lacks.join(',')}|${Object.keys(opts.profiles).sort().join(',')}`;
            if (!noted.has(key)) {
              noted.add(key);
              await trace({ kind: 'decision', name: 'dispatcher.candidate.skipped', taskId: task.id, reason, inputs: { profile: profileName, need, lacks, waitedMs: readyMs(task) }, outcome: 'skipped' });
              try {
                await ledger.addThread({ commandId: `nocap:${key}`.slice(0, 200), taskId: task.id, by: ACTOR, kind: 'system', text: stepText('task-no-capable-profile', { subject: lacks.join(', '), ref: task.tier }) });
              } catch {
                // The note is a convenience; the health signal and the queue still report it.
              }
            }
            passOver(task.id, reason, stalled);
            continue;
          }
        }
      }
      const profile = opts.profiles[profileName];
      if (!profile) {
        countSkip('no-profile');
        await trace({ kind: 'decision', name: 'dispatcher.candidate.skipped', taskId: task.id, reason: 'no-profile', inputs: { profile: profileName, waitedMs: readyMs(task) }, outcome: 'skipped' });
        stalled = `no profile ${profileName}`;
        passOver(task.id, 'no-profile', stalled);
        continue;
      }
      const { fit: providers, dropped } = pickProvider(profile);
      if (providers.length === 0) {
        countSkip('no-provider-with-required-capabilities');
        await trace({ kind: 'decision', name: 'dispatcher.candidate.skipped', taskId: task.id, reason: 'no-provider-with-required-capabilities', inputs: { profile: profileName, dropped, waitedMs: readyMs(task) }, outcome: 'skipped' });
        stalled = 'no provider declares the capabilities this profile requires';
        passOver(task.id, 'no-provider-with-required-capabilities', stalled);
        continue;
      }

      // Where the run starts is a property of this machine (machines.json), decided by code. An unmapped project never starts in a guessed folder.
      let workspace: { plugin: string; options: Record<string, unknown>; project: string | null; units?: Awaited<ReturnType<typeof ownedUnitsOf>> } | null = null;
      let machine: string | null = null;
      let providersToTry = providers;
      if (opts.placement) {
        const res = resolveWorkspace(opts.placement.machines, opts.placement.machineId, task.project ?? null);
        const localCap = opts.placement.machines.machines[opts.placement.machineId]?.maxRuns;
        // Without a cap this machine keeps its old limit of one live run.
        const localFull = machineCaps() ? (await liveOn(null)) >= (localCap ?? 1) : false;
        const localQuiet = quietOn(null, profile.timeoutSec);
        // Only a profile that says `any` may leave this machine, and only when this one cannot take the run (no mapping for the project, its own cap reached, or its quiet hours).
        if ((res.kind === 'unmapped' || localFull || localQuiet) && profile.placement === 'any') {
          const chosen = await chooseLinked(task, providers, profile.timeoutSec);
          if (chosen) {
            machine = chosen.machine;
            workspace = chosen.workspace;
            providersToTry = chosen.providers;
          }
        }
        if (machine === null && localFull && res.kind !== 'unmapped') {
          countSkip('machine-full');
          stalled = `machine ${opts.placement.machineId} is at its maxRuns`;
          passOver(task.id, 'machine-full', stalled);
          continue;
        }
        if (machine === null && localQuiet && res.kind !== 'unmapped') {
          const q = opts.placement.machines.machines[opts.placement.machineId]?.quietHours;
          countSkip('machine-quiet');
          stalled = `machine ${opts.placement.machineId} is quiet from ${q?.from} to ${q?.to}; a run of up to ${Math.ceil(profile.timeoutSec / 60)} min would reach into it`;
          passOver(task.id, 'machine-quiet', stalled);
          continue;
        }
        if (machine === null && res.kind === 'unmapped') {
          countSkip('workspace-unmapped');
          const key = `${task.id}|${res.project}|${machinesStamp}`;
          if (!reportedUnmapped.has(key)) {
            reportedUnmapped.add(key);
            await trace({ kind: 'decision', name: 'dispatcher.candidate.skipped', taskId: task.id, reason: 'workspace-unmapped', inputs: { project: res.project, machineId: res.machineId, waitedMs: readyMs(task) }, outcome: 'skipped' });
          }
          stalled = `no workspace for project ${res.project} on machine ${res.machineId}`;
          // The owner's side must see it in the same round (health `dispatcher.unplaced` is red from the queue): the task thread says what is missing and where to put it, once per machines file.
          if (!noted.has(key)) {
            noted.add(key);
            try {
              await ledger.addThread({ commandId: `unmapped:${key}`, taskId: task.id, by: ACTOR, kind: 'system', text: stepText('task-unplaced', { subject: res.project, ref: res.machineId }) });
            } catch {
              // The note is a convenience; the health signal and the queue still report it.
            }
          }
          passOver(task.id, 'workspace-unmapped', stalled);
          continue;
        }
        if (machine === null && res.kind === 'mapped') workspace = { plugin: res.entry.plugin, options: res.entry.options, project: task.project ?? null };
      }

      const attempt = runs.length + 1;
      // One key per start attempt of this task revision, counted from the stored runs (never from memory).
      const sameRev = runs.filter((r) => r.taskRev === task.rev);
      const runKey = `${task.id}:${task.rev}:${sameRev.length}`;
      const neverStarted = sameRev.filter((r) => r.pid === null && (r.status === 'lost' || r.status === 'cancelled') && !r.endCause).length;
      // WL0: a workspace that another holder uses or waits for is not started in. Read only; nothing is reserved yet.
      const wsResource = machine === null && opts.resources ? workspaceResource(workspace) : null;
      if (wsResource && opts.resources) {
        try {
          // The resources that guard the workspace (`options.resource`) and those that mean the same people work in it (`options.busyOn`, for example the build tool and the editor of that PC).
          const held = (await Promise.all([wsResource, ...workspaceBusyOn(workspace)].map((id) => openLeasesOf(id)))).flat();
          const cooling = (workspaceBusyAt.get(task.id) ?? 0) + BUSY_COOLDOWN_MS > clock.now().getTime();
          // S2: a task ahead in the order that is cooling down for this workspace keeps its place; this one waits behind it.
          const ahead = held.length === 0 && !cooling ? queuedAhead(task, wsResource) : null;
          if (ahead) {
            countSkip('workspace-queued');
            stalled = `workspace ${wsResource} is kept for task ${ahead}, which asked first`;
            passOver(task.id, 'workspace-queued', stalled);
            continue;
          }
          if (held.length > 0 || cooling) {
            countSkip('workspace-busy');
            stalled = `workspace ${wsResource} is in use by ${held[0]?.holder ?? 'another holder'}${held[0] && held[0].resourceId !== wsResource ? ` (${held[0].resourceId})` : ''}${held.length === 0 ? ' (the last start found it taken)' : ''}`;
            passOver(task.id, 'workspace-busy', stalled);
            continue;
          }
        } catch (e) {
          await trace({ kind: 'decision', name: 'dispatcher.workspace.lease_unknown', taskId: task.id, reason: 'workspace-lease-unknown', inputs: { resource: wsResource, why: e instanceof Error ? e.message.slice(0, 120) : 'read-failed' }, outcome: 'started-without-lease' });
        }
      }
      // N2 (occupancy-v2.md 3b): ids of the start resource set that no active resource defines.
      let badStartIds: string[] = [];
      if (wsResource && opts.resources && startCheck() !== 'off') {
        badStartIds = await unregisteredStartIds(task.id, workspace);
        if (badStartIds.length > 0 && startCheck() === 'block') {
          countSkip('workspace-config');
          stalled = `workspace ${wsResource} names resources that no resource file defines: ${badStartIds.join(', ')}`;
          passOver(task.id, 'workspace-config', stalled);
          continue;
        }
      }
      // The one set that is checked (WL0b) and asked for (WL1).
      const startIds = atomicBundle() ? startResourceSet(workspace?.options).filter((id) => !badStartIds.includes(id)) : wsResource ? [wsResource] : [];
      // WL0b: a machine whose last check is too old is checked beside the rounds. The run is not made before the answer is there: its request would only be held, the run undone and the task kept back for the busy pause.
      if (wsResource && opts.resources) {
        const waitingFor = await uncheckedOf(startIds);
        if (waitingFor.length > 0) {
          countSkip('resource-check');
          stalled = `waiting for the check of ${waitingFor.join(', ')}`;
          passOver(task.id, 'resource-check', stalled);
          continue;
        }
      }
      let reservation: { provider: ProviderCatalogEntry; reservationId: string | null; account: string | null } | null = null;
      let lastBudgetReason = 'budget';
      let providerFull = 0;
      for (const provider of providersToTry) {
        // A provider at its cap (machines.json providerLimits, all machines together) is not tried; the next fitting one is.
        // Provider caps without any machine cap: a provider that has no cap of its own keeps the old limit of one live run (the caps must not lift every other provider's limit).
        const cap = opts.placement?.machines.providerLimits?.[provider.id]?.maxRuns ?? (!machineCaps() && Object.keys(opts.placement?.machines.providerLimits ?? {}).length > 0 ? 1 : undefined);
        if (cap !== undefined && (await liveOfProvider(provider.id)) >= cap) {
          providerFull++;
          countSkip('provider-full');
          const fullKey = `${task.id}|${provider.id}|${cap}`;
          if (!reportedFull.has(fullKey)) {
            reportedFull.add(fullKey);
            await trace({ kind: 'decision', name: 'dispatcher.candidate.skipped', taskId: task.id, reason: 'provider-full', inputs: { provider: provider.id, cap, waitedMs: readyMs(task) }, outcome: 'skipped' });
          }
          continue;
        }
        const r = await tokens.reserve({
          commandId: `reserve:${runKey}:${provider.id}`,
          runKey: `${runKey}:${provider.id}`,
          taskId: task.id,
          provider: provider.id,
          tier: task.tier,
          estimate: profile.estimateTokens ?? 2000,
        });
        if (r.allow) {
          reservation = { provider, reservationId: r.reservationId, account: r.account };
          break;
        }
        countSkip(r.reasonCode ?? 'unknown');
        lastBudgetReason = r.reasonCode ?? 'unknown';
        await trace({ kind: 'decision', name: 'dispatcher.candidate.skipped', taskId: task.id, reason: r.reasonCode, inputs: { provider: provider.id, waitedMs: readyMs(task), limit: 'budget' }, outcome: 'denied' });
      }
      if (!reservation) {
        stalled = providerFull === providersToTry.length ? 'every fitting provider is at its limit' : `no provider could reserve budget${providerFull > 0 ? ` (${providerFull} at their limit)` : ''}`;
        passOver(task.id, providerFull === providersToTry.length ? 'provider-at-limit' : lastBudgetReason, stalled);
        continue;
      }

      await trace({
        kind: 'decision',
        name: 'dispatcher.candidate.selected',
        taskId: task.id,
        reason: 'ready-and-due',
        inputs: { lane: task.lane, priority: task.priority, due: due.length, provider: reservation.provider.id, profile: profileName, attempt, rev: task.rev, readyMs: readyMs(task) },
        outcome: 'selected',
      });

      // The request the task was filed with, or the description that has replaced it (set-body).
      const described = typeof task.body.description === 'string' && task.body.description ? `${task.title}\n\n${task.body.description}` : task.title;
      const basePrompt = typeof task.body.prompt === 'string' && task.body.prompt ? task.body.prompt : described;
      // The history of the task (MG3). Fail-open: a task whose thread cannot be read still runs with its prompt alone.
      const history = await taskHistory(task.id, profile.startBudget);
      const filed = profile.role !== 'judgment' && typeof task.body.userWords === 'string' ? `${filedTaskLine(task.id, task.title)}\n\n${basePrompt}` : basePrompt;
      const promptBase = [filed, history.text, await ownerAnswer(task.id)].filter((x) => x !== '').join('\n\n');
      // Every worker run ends with the way to say a tool is missing (abilities.md): the claim is read by code, so a gap never becomes a result for review.
      const prompt = profile.role === 'judgment' ? promptBase : `${promptBase}\n\n${CAPABILITY_PROTOCOL}\n\n${RESULT_PROTOCOL}\n\n${OUTCOME_PROTOCOL}`;
      // The units the task owns on this machine and project go with the run, for a plugin that honours them (vcs-conflicts.md 5): `prepare` opens the run inside them, and a conflict is attributed to this run.
      if (workspace && opts.workspaces?.conflictsOf?.(workspace.plugin)?.adopt === true) {
        const units = await ownedUnitsOf(task.id, machine, workspace.project);
        if (units.length > 0) workspace = { ...workspace, units };
      }
      const reserved = await sessions.reserveRun({
        commandId: `run:${runKey}`,
        runKey,
        taskId: task.id,
        taskRev: task.rev,
        provider: reservation.provider.id,
        model: profile.models?.[reservation.provider.id] ?? profile.model,
        profile: profileName,
        account: reservation.account,
        reservationId: reservation.reservationId,
        attempt,
        workspace,
        ...(machine !== null ? { machine } : {}),
        spec: {
          prompt,
          cwd: opts.workDir,
          model: profile.models?.[reservation.provider.id] ?? profile.model,
          profile: profileName,
          guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [], ...(profile.guards ?? {}) },
          ...(profile.effort ? { effort: profile.effort } : {}),
          ...(profile.role ? { role: profile.role } : {}),
          ...(profile.startBudget ? { startBudget: profile.startBudget } : {}),
          ...(history.text ? { taskContext: history.meta } : {}),
          ...(task.body.resultSchema && typeof task.body.resultSchema === 'object' ? { schema: task.body.resultSchema as Record<string, unknown> } : {}),
          ...(profile.instructions !== undefined ? { instructions: profile.instructions } : {}),
          ...(profile.context ? { context: profile.context } : {}),
          timeoutSec: profile.timeoutSec,
          runId: 'assigned-by-sessions',
        },
      });
      if (reserved.refused) {
        // The task already has a live run (on any machine, also an `unknown` one): no second one starts, and the budget held for this try goes back.
        if (reservation.reservationId) await tokens.release({ commandId: `release:refused:${runKey}`, reservationId: reservation.reservationId });
        countSkip('task-has-live-run');
        await trace({ kind: 'decision', name: 'dispatcher.candidate.skipped', taskId: task.id, runId: reserved.run.id, reason: 'task-has-live-run', inputs: { liveStatus: reserved.run.status, waitedMs: readyMs(task) }, outcome: 'skipped' });
        stalled = 'the task already has a live run';
        passOver(task.id, 'task-has-live-run', stalled);
        continue;
      }
      const run = reserved.run;
      // The units the run carries were read from the ledger before the run was recorded. A task that gave one up meanwhile (and another task may have claimed it, which checked the live runs before this run existed)
      // must not start a run in it: ownership is read again now that the run is recorded. With the check of `claimUnit`, which reads the live runs after the release, one of the two always sees the other. A ledger that cannot answer lets the run go on.
      if (workspace?.units?.length) {
        let stale = false;
        try {
          const owned = new Set((await ledger.unitOwners({ taskId: task.id })).owners.map((o) => o.unitKey));
          stale = workspace.units.some((u) => !owned.has(u.unitKey));
        } catch {
          // fail open
        }
        if (stale) {
          if (reservation.reservationId) await tokens.release({ commandId: `release:${run.id}`, reservationId: reservation.reservationId });
          const staleCancel = await sessions.cancel({ commandId: `cancel:${run.id}`, runId: run.id, reason: 'units-changed', cause: 'start-refused' });
          await returnLeaseAfterCancel(run.id, staleCancel.run, 'withdrawn');
          stalled = 'the task gave up a unit of this run while it was being recorded';
          passOver(task.id, 'task-changed', stalled);
          continue;
        }
      }
      // WL1: the lease of the workspace, asked for when the run exists (the request id is the run's, so a later try is a new request).
      if (wsResource && opts.resources) {
        const { leased, why, notChecked } = await requestWorkspaceBundle(run.id, runKey, task.id, startIds, profile.timeoutSec + 600);
        if (leased === 'busy') {
          // WL2: another holder took the workspace between the check and the request. The run is undone; it is not a failed start.
          if (!notChecked) noteWorkspaceBusy(task, wsResource);
          if (reservation.reservationId) await tokens.release({ commandId: `release:${run.id}`, reservationId: reservation.reservationId });
          const busyCancel = await sessions.cancel({ commandId: `cancel:${run.id}`, runId: run.id, reason: notChecked ? 'resource-check' : 'workspace-busy', cause: 'workspace-busy' });
          await returnLeaseAfterCancel(run.id, busyCancel.run, 'withdrawn');
          countSkip(notChecked ? 'resource-check' : 'workspace-busy');
          stalled = notChecked ? `the check of what workspace ${wsResource} needs ran out while the run was starting` : `workspace ${wsResource} was taken while the run was starting`;
          passOver(task.id, notChecked ? 'resource-check' : 'workspace-busy', stalled);
          continue;
        }
        if (leased === 'unknown') await trace({ kind: 'decision', name: 'dispatcher.workspace.lease_unknown', taskId: task.id, runId: run.id, reason: 'workspace-lease-unknown', inputs: { resource: wsResource, why }, outcome: 'started-without-lease' });
      }
      say(`starting run ${run.id} (attempt ${attempt})`);
      const started = await sessions.start({ commandId: `start:${runKey}`, runId: run.id });
      const sRun = started.run;

      // V29 at the start site (vcs-conflicts.md 4.2, NOD 8): `prepare` met a confirmed conflict, so no process was started and the task is still `ready`. The conflict is decided here, from `ready`,
      // not counted as a start failure. If the ledger refuses the step, the run goes on the old path below (fail open: the task is retried as before).
      if (sRun.status === 'ended' && sRun.outcome === 'conflict' && sRun.result && 'phase' in sRun.result && sRun.result.phase === 'prepare') {
        let applied: { ok: boolean; state?: string | null; reason?: string } = { ok: false, reason: 'not-tried' };
        try {
          await recordUsage(sRun, task.id);
          const ev = await conflictEvidence(sRun, task, { runId: run.id, attempt, outcome: sRun.outcome, status: sRun.status });
          applied = await ledger.transition({ commandId: `apply:${run.id}`, taskId: task.id, event: 'run-end:conflict', rev: task.rev, actor: ACTOR, evidence: ev });
        } catch (e) {
          // Any read or write that fails here is the same case as a refusal: the run goes on the old path, the next round decides again.
          applied = { ok: false, reason: `error:${e instanceof Error ? e.message.slice(0, 80) : 'unknown'}` };
        }
        await trace({ kind: applied.ok ? 'action' : 'failure', name: 'dispatcher.run.applied', taskId: task.id, runId: run.id, commandId: `apply:${run.id}`, reason: 'run-end:conflict', inputs: { attempt, phase: 'prepare' }, outcome: applied.ok ? String(applied.state) : `rejected:${applied.reason}` });
        if (applied.ok) {
          await releaseWorkspaceLease(run.id, 'prepare-conflict');
          say(`run ${run.id} met a version-control conflict at prepare: task is now ${applied.state}`);
          stalled = 'a version-control conflict at prepare';
          continue;
        }
      }

      if (!started.ok && started.reason === 'machine-quiet') {
        // The quiet hours came near while the workspace was prepared: the run was undone without a process. That is no failed start.
        if (reservation.reservationId) await tokens.release({ commandId: `release:${run.id}`, reservationId: reservation.reservationId });
        await returnLeaseAfterCancel(run.id, sRun, 'withdrawn');
        countSkip('machine-quiet');
        stalled = 'the quiet hours of the machine came near while the run was starting';
        passOver(task.id, 'machine-quiet', stalled);
        continue;
      }

      if (!started.ok && sRun.status !== 'ended') {
        const n = neverStarted + 1;
        await trace({ kind: 'failure', name: 'dispatcher.run.start_failed', taskId: task.id, runId: run.id, reason: started.reason ?? 'start-failed', inputs: { failures: n }, outcome: 'failed' });
        if (reservation.reservationId) await tokens.release({ commandId: `release:${run.id}`, reservationId: reservation.reservationId });
        // Cancel first, then give the lease back: a run that may still be running on a linked machine keeps it until the cancel is confirmed (M2).
        const failedCancel = cancellableAfterFailedStart(sRun.status) ? await sessions.cancel({ commandId: `cancel:${run.id}`, runId: run.id, reason: 'start-failed' }) : null;
        await returnLeaseAfterCancel(run.id, failedCancel ? failedCancel.run : sRun, 'returned');
        if (n >= maxStartFailures) {
          const cur = await ledger.get({ id: task.id });
          if (cur && cur.state === 'ready') {
            // V11 from `ready`: the task waits for a judgment instead of being held (code never holds a task, held-and-waiting.md).
            const r = await ledger.transition({ commandId: `start-failed:${task.id}:${cur.rev}`, taskId: task.id, event: 'start-failed', rev: cur.rev, actor: ACTOR, evidence: { failures: n, lastReason: started.reason ?? '' } });
            await trace({ kind: 'action', name: 'dispatcher.task.start_failed_wait', taskId: task.id, runId: run.id, reason: 'start-failed', inputs: { failures: n }, outcome: r.ok ? r.state : `rejected:${r.reason}` });
            say(`task ${task.id} waits for a judgment after ${n} failed starts: ${started.reason ?? ''}`);
          }
        }
        stalled = `start failed: ${started.reason ?? 'unknown'}`;
        passOver(task.id, 'start-failed', stalled);
        continue;
      }

      const v4 = await ledger.transition({
        commandId: `v4:${runKey}`,
        taskId: task.id,
        event: 'run-start',
        rev: task.rev,
        actor: ACTOR,
        evidence: { runId: run.id, pid: sRun.pid, bornAt: sRun.bornAt },
      });
      if (!v4.ok) {
        // The task changed while the run was starting (S1 step 5 rejected): undo the run.
        const refusedCancel = await sessions.cancel({ commandId: `cancel:${run.id}`, runId: run.id, reason: `v4-rejected:${v4.reason}`, cause: 'start-refused' });
        if (reservation.reservationId) await tokens.release({ commandId: `release:${run.id}`, reservationId: reservation.reservationId });
        await returnLeaseAfterCancel(run.id, refusedCancel.run, 'returned');
        stalled = `task changed while starting (${v4.reason})`;
        passOver(task.id, 'task-changed', stalled);
        continue;
      }
      startedHere.add(run.id);
      passedOver.delete(task.id);
      return { started: true, stalled: null, applied };
    }
    return { started: false, stalled, applied };
  }

  // ---- Saga coordinator (09 4.14): find cross-module inconsistencies with read contracts and act on the old ones ----------

  const graceMs = opts.graceMs ?? 60_000;
  let found: Inconsistency[] = [];

  /**
   * Looks at every live run and every running task, classifies each pair with the decision table (first match
   * wins) and acts when the inconsistency is at least `G` old. Ages come from timestamps stored by the modules, never
   * from memory, so a restart does not reset them. Every action uses the same commandId as the step it repeats.
   */
  // ---- Workspace lease (docs/architecture/workspace-lease.md): a workspace entry may name the resource that guards it ----------------

  /** When a start of a task last found the workspace taken after the check (a hold the check does not see, such as a lease on a parent path): the task waits a minute before the next try, so no run is made and cancelled every round. */
  const workspaceBusyAt = new Map<string, number>();
  /**
   * S2 (occupancy-v2.md 8b): the place of a task in the queue for a workspace. A task whose start found the workspace taken keeps its original queue key (lane, priority, creation time, the same
   * order the round sorts by) for the minute of its cooldown; a task behind it in that order does not take the workspace meanwhile. Tasks for other workspaces are not held back. Memory only: a restart
   * forgets it, which costs one round of fairness, never a start.
   */
  const workspaceQueue = new Map<string, { resource: string; lane: TaskView['lane']; priority: number; createdAt: string }>();
  const BUSY_COOLDOWN_MS = 60_000;
  const noteWorkspaceBusy = (task: TaskView, resource: string | null): void => {
    workspaceBusyAt.set(task.id, clock.now().getTime());
    if (resource) workspaceQueue.set(task.id, { resource, lane: task.lane, priority: task.priority, createdAt: task.createdAt });
  };
  /** The task ahead of this candidate that is cooling down for the same workspace, or null. An entry that ran out is dropped. */
  const queuedAhead = (task: TaskView, resource: string): string | null => {
    const nowMs = clock.now().getTime();
    for (const [id, q] of workspaceQueue) {
      if ((workspaceBusyAt.get(id) ?? 0) + BUSY_COOLDOWN_MS <= nowMs) {
        workspaceQueue.delete(id);
        continue;
      }
      if (id !== task.id && q.resource === resource && dueOrder(q, task) < 0) return id;
    }
    return null;
  };
  /** The granted and the requested leases of a resource (two reads by state: a read of all of them is cut at a page and misses the open ones once the history is long). */
  async function openLeasesOf(resourceId: string) {
    const res = opts.resources;
    if (!res) return [];
    return [...(await res.leases({ resourceId, state: 'granted' })), ...(await res.leases({ resourceId, state: 'requested' }))];
  }
  /** `options.busyOn`: more resources whose lease or waiting request makes the dispatcher pass the workspace over (read only; a run never requests them). */
  const workspaceBusyOn = (w: { options: Record<string, unknown> } | null): string[] => (Array.isArray(w?.options?.busyOn) ? (w!.options.busyOn as unknown[]).filter((x): x is string => typeof x === 'string' && x !== '') : []);
  const workspaceResource = (w: { options: Record<string, unknown> } | null): string | null => (typeof w?.options?.resource === 'string' ? w.options.resource : null);
  /**
   * The resources of the workspaces of this machine whose leases WL4 and WL6 follow: the ones that guard a workspace (`options.resource`) and, for an entry that has one,
   * the ones it names in `options.busyOn` (occupancy-v2.md 2.3, N1: a start bundle leases them together with the workspace, so they need the same heartbeat and release).
   */
  const workspacePrimaryIds = (): Set<string> => {
    const out = new Set<string>();
    for (const e of Object.values(opts.placement?.machines.machines[opts.placement.machineId]?.workspaces ?? {})) {
      const id = workspaceResource({ options: e.options ?? {} });
      if (id) out.add(id);
    }
    return out;
  };
  const workspaceResourceIds = (): Set<string> => {
    const out = new Set<string>();
    for (const e of Object.values(opts.placement?.machines.machines[opts.placement.machineId]?.workspaces ?? {})) {
      const id = workspaceResource({ options: e.options ?? {} });
      if (!id) continue;
      out.add(id);
      if (opts.occupancyBundleLeases !== false) for (const b of workspaceBusyOn({ options: e.options ?? {} })) out.add(b);
    }
    return out;
  };
  const atomicBundle = (): boolean => opts.atomicWorkspaceBundle !== false;
  const startCheck = (): 'off' | 'warn' | 'block' => opts.startResourceCheck ?? (atomicBundle() ? 'block' : 'warn');
  /** The workspace entries already reported, so the owner notice comes once per entry and id list (memory only: a restart may repeat it once). */
  const reportedConfig = new Set<string>();
  /** The ids of the start resource set that no active resource defines; reports them once. A resource list that cannot be read gives none (fail open). */
  async function unregisteredStartIds(taskId: string, w: { options: Record<string, unknown> } | null): Promise<string[]> {
    const all = startResourceSet(w?.options);
    // Only the `busyOn` ids are checked: an unregistered `options.resource` keeps the WL3 fail-open (the request is rejected and the run starts without a lease).
    const ids = all.slice(1);
    if (ids.length === 0 || !opts.resources) return [];
    let defined: Set<string>;
    try {
      defined = new Set((await opts.resources.resources({})).filter((r) => r.active).map((r) => r.id));
    } catch {
      return [];
    }
    const v = validateStartResourceSet(ids, defined);
    if (v.ok) return [];
    const key = `${all.join(',')}|${v.bad.join(',')}`;
    if (!reportedConfig.has(key)) {
      reportedConfig.add(key);
      opts.logger?.warn?.('workspace start resources are not defined', { resource: all[0], ids: v.bad });
      await trace({ kind: 'failure', name: 'dispatcher.workspace.config_invalid', taskId, reason: 'busyOn-unregistered', inputs: { resource: all[0] ?? '', ids: v.bad }, outcome: startCheck() === 'block' ? 'passed-over' : 'warned' });
    }
    return v.bad;
  }
  /** M2: the workspace lease of a cancelled run is given back only when the cancel is confirmed; while a linked machine still runs the process, the lease stays held and WL6 returns it when the run is gone. */
  async function returnLeaseAfterCancel(runId: string, run: RunView | null | undefined, reason: string): Promise<void> {
    if (cancelConfirmed(run)) {
      await releaseWorkspaceLease(runId, reason);
      return;
    }
    await trace({ kind: 'decision', name: 'dispatcher.workspace.lease_kept', runId, reason: 'cancel-pending', inputs: {}, outcome: 'held-until-run-gone' });
  }
  /** Gives back the whole lease request of a run in one call (WL5, WL2); a failure is logged, the round goes on (WL6 finds what is left). */
  async function releaseWorkspaceLease(runId: string, reason: string): Promise<void> {
    if (!opts.resources) return;
    try {
      // The whole bundle ends in one resources transaction (occupancy-v2.md 8b M3): there is no moment at which a smaller bundle is held or granted.
      const r = await opts.resources.releaseBundle({ commandId: `ws-release:${runId}:${reason}`, requestKey: `ws:${runId}`, reason });
      if (!r.ok) opts.logger?.warn?.('workspace lease bundle not released', { runId, reason: r.refusal ?? 'refused' });
    } catch (e) {
      opts.logger?.warn?.('workspace lease release failed', { runId, reason: e instanceof Error ? e.message : String(e) });
    }
  }
  /** WL4 and WL6, every round: the lease of a live run is kept alive; the lease of a run that is not live (it ended, was lost or cancelled, or the server restarted) is released. */
  async function workspaceLeases(): Promise<number> {
    const ids = workspaceResourceIds();
    if (!opts.resources || ids.size === 0) return 0;
    let n = 0;
    try {
      const live = new Set((await sessions.active({})).map((r) => r.id));
      const nowMs = clock.now().getTime();
      // A resource that only `busyOn` names is followed for the bundles (`ws:` keys) alone: a run-kind lease of another client on it is not ours to release.
      const primary = workspacePrimaryIds();
      let open = (await Promise.all([...ids].map((id) => openLeasesOf(id)))).flat().filter((l) => l.holderKind === 'run' && (primary.has(l.resourceId) || l.requestKey.startsWith('ws:')));
      if (opts.occupancyBundleLeases !== false) {
        // A start bundle is one request key (`ws:<runId>`): the whole key is read, so a lease on a resource that the settings no longer name, or the rest of a bundle whose release was cut short, is followed too.
        const byId = new Map(open.map((l) => [l.id, l]));
        for (const key of new Set(open.filter((l) => l.requestKey.startsWith('ws:')).map((l) => l.requestKey))) {
          try {
            for (const l of await opts.resources.leases({ requestKey: key })) if (l.holderKind === 'run' && (l.state === 'granted' || l.state === 'requested')) byId.set(l.id, l);
          } catch (e) {
            opts.logger?.warn?.('workspace lease bundle read failed', { requestKey: key, reason: e instanceof Error ? e.message : String(e) });
          }
        }
        open = [...byId.values()];
      }
      const bundlesDone = new Set<string>();
      for (const l of open) {
        try {
          if (l.runId !== null && live.has(l.runId)) {
            if (l.state === 'granted') await opts.resources.heartbeat({ leaseId: l.id });
            continue;
          }
          // A request with no run yet is left for one minute: the start step may be between the request and the run.
          if (l.runId === null && nowMs - Date.parse(l.requestedAt) < 60_000) continue;
          // A start bundle (`ws:<runId>`) is returned whole, in one transaction (M3); another run-held lease one by one.
          if (l.requestKey.startsWith('ws:')) {
            if (bundlesDone.has(l.requestKey)) continue;
            bundlesDone.add(l.requestKey);
            const r = await opts.resources.releaseBundle({ commandId: `ws-release:${l.requestKey}:returned`, requestKey: l.requestKey, reason: 'returned' });
            n += r.released.length;
          } else {
            await opts.resources.release({ commandId: `ws-release:${l.id}`, leaseId: l.id, reason: 'returned' });
            n++;
          }
        } catch (e) {
          // One lease that cannot be read or changed does not stop the others.
          opts.logger?.warn?.('workspace lease step failed', { leaseId: l.id, reason: e instanceof Error ? e.message : String(e) });
        }
      }
    } catch (e) {
      opts.logger?.warn?.('workspace lease round failed', { reason: e instanceof Error ? e.message : String(e) });
    }
    return n;
  }

  async function reconcile(): Promise<number> {
    const nowMs = clock.now().getTime();
    const pairs = new Map<string, { task: TaskView; run: RunView | null }>();
    for (const run of await sessions.active({})) {
      if (!run.taskId) continue;
      const task = await ledger.get({ id: run.taskId });
      // A run outside the dispatcher is judged only when the task does not run it (a claim that stopped before V4, or a task that moved): then the S3 row closes it.
      if (run.kind === 'external' && task && task.state === 'running' && task.runId === run.id) continue;
      if (task) pairs.set(`${task.id}:${run.id}`, { task, run });
    }
    for (const task of await ledger.find({ states: ['running'], limit: 200 })) {
      const run = task.runId ? await sessions.get({ runId: task.runId }) : null;
      pairs.set(`${task.id}:${run?.id ?? 'none'}`, { task, run });
    }
    const now: Inconsistency[] = [];
    let acted = 0;
    for (const { task, run } of pairs.values()) {
      const rows = await ledger.transitions({ taskId: task.id });
      const lastV4 = [...rows].reverse().find((r) => r.event === 'run-start');
      const lastV4RunId = typeof lastV4?.evidence.runId === 'string' ? lastV4.evidence.runId : null;
      const openAsks = (await ledger.asks({ taskId: task.id, status: 'open', limit: 1 })).length;
      const applied = !(run && task.state === 'running' && task.runId === run.id);
      const d = classify({ task, run, lastV4RunId, openAsks, applied });
      if (!d.def || !d.def.inconsistent) continue;
      let basis: string | null | undefined;
      switch (d.def.ageBasis) {
        case 'run.reservedAt':
          basis = run?.reservedAt;
          break;
        case 'rev-raising transition at':
          basis = rows.find((r) => run && r.rev > run.taskRev)?.at ?? task.updatedAt;
          break;
        case 'V4 at or run.endedAt':
          basis = run?.endedAt ?? lastV4?.at ?? task.updatedAt;
          break;
        case 'run.endedAt':
          basis = run?.endedAt;
          break;
        case 'assignment.at':
          break;
      }
      const ageMs = Math.max(0, nowMs - Date.parse(basis ?? task.updatedAt));
      now.push({ row: d.row as Inconsistency['row'], taskId: task.id, runId: run?.id ?? null, ageMs });
      // A person's stop (hold, close, back to backlog) is not a crash to wait out: the run is cancelled in this round. Only a revision drift
      // without a stop keeps the grace period, which exists for a start that is still being applied.
      const explicitStop = d.row === 'S3-cancel' && (task.state === 'held' || task.state === 'done' || task.state === 'backlog');
      if (!explicitStop && !due(d, ageMs, graceMs)) continue;
      await trace({ kind: 'action', name: 'dispatcher.reconcile.acted', taskId: task.id, ...(run ? { runId: run.id } : {}), reason: d.row as string, inputs: { action: d.action, ageSec: Math.round(ageMs / 1000), graceSec: Math.round(graceMs / 1000) }, outcome: d.action });
      switch (d.action) {
        case 'repair-v4':
          if (run) await repairV4(run);
          break;
        case 'cancel-run':
          if (run) {
            await sessions.cancel({ commandId: `cancel:${run.id}`, runId: run.id, reason: `task-${task.state}` });
            if (run.reservationId) await tokens.release({ commandId: `release:${run.id}`, reservationId: run.reservationId });
          }
          break;
        case 'mark-lost':
          if (run) await applyRun({ ...run, status: run.status === 'cancelled' ? 'cancelled' : 'lost' });
          else
            await ledger.transition({ commandId: `apply:${task.runId ?? task.id}`, taskId: task.id, event: 'run-end:lost', rev: task.rev, actor: ACTOR, evidence: { runId: task.runId, attempt: 1, detail: 'run row missing' } });
          break;
        case 'apply-result':
          if (run) await applyRun(run);
          break;
        case 'none':
          break;
      }
      acted++;
    }
    acted += await reconcileAssignments(nowMs, now);
    found = now;
    return acted;
  }

  /**
   * The S5 row of the table: an intent row of `tracker.assignments` that is still `assigning` has no task and no run. After `G` the
   * same `assign` is sent again; the tracker continues steps 2 to 4 or removes the mark. A failure here changes nothing and the row
   * is looked at again in the next round (fail-open: the rest of the round does not depend on it).
   */
  async function reconcileAssignments(nowMs: number, now: Inconsistency[]): Promise<number> {
    if (!opts.tracker) return 0;
    let rows: Awaited<ReturnType<ContractClient<typeof trackerContract>['assignments']>>;
    try {
      rows = await opts.tracker.assignments({ state: 'assigning', limit: 200 });
    } catch (e) {
      logger.warn('assignments could not be read', { error: (e as Error).message });
      return 0;
    }
    let acted = 0;
    for (const a of rows) {
      const d = classify({ task: null, run: null, assignment: a, lastV4RunId: null, openAsks: 0, applied: false });
      if (!d.def || !d.def.inconsistent) continue;
      const ageMs = Math.max(0, nowMs - Date.parse(a.at));
      now.push({ row: d.row as Inconsistency['row'], taskId: a.taskId, assignmentId: a.commandId, runId: null, ageMs });
      if (!due(d, ageMs, graceMs)) continue;
      await trace({ kind: 'action', name: 'dispatcher.reconcile.acted', commandId: a.commandId, reason: d.row as string, inputs: { action: d.action, tracker: a.tracker, externalId: a.externalId, ageSec: Math.round(ageMs / 1000), graceSec: Math.round(graceMs / 1000) }, outcome: d.action });
      try {
        await opts.tracker.assign({ commandId: a.commandId, tracker: a.tracker, externalId: a.externalId, via: a.via });
      } catch (e) {
        logger.warn('assignment could not be continued', { commandId: a.commandId, error: (e as Error).message });
      }
      acted++;
    }
    return acted;
  }

  /** One synchronization of the linked trackers (core 5.6, step 4.4). A tracker that fails never stops the round. */
  async function trackerRound(): Promise<void> {
    if (!opts.tracker) return;
    try {
      await opts.tracker.sync({});
    } catch (e) {
      logger.warn('tracker round failed', { error: (e as Error).message });
    }
  }

  // ---- periodic jobs ------------------------------------------------------------------------------------------------------

  /** Creates the task of every schedule whose slot has come. The commandId names the slot, so a repeat creates nothing. */
  const cronCache = new Map<string, CronExpr>();
  const cronReported = new Set<string>();
  const cronScanned = new Map<string, number>();
  async function runSchedules(): Promise<number> {
    const specs = [...(opts.schedules?.() ?? [])];
    if (audit && !specs.some((s) => s.key === auditSchedule.key)) specs.push(auditSchedule);
    let fired = 0;
    for (const spec of specs) {
      const nowMs = clock.now().getTime();
      const row = await opts.storage.transaction((tx) => tx.get('schedule_state', spec.key));
      const last = row ? Number(row.lastSlot) : null;
      let plan;
      let scanTo: number | null = null;
      if (spec.cron !== undefined) {
        let expr = cronCache.get(spec.cron);
        if (!expr) {
          try {
            expr = parseCron(spec.cron);
          } catch (e) {
            if (!cronReported.has(spec.key)) {
              cronReported.add(spec.key);
              opts.logger?.warn('schedule has an invalid cron expression and is not run', { event: 'dispatcher.schedule.invalid', schedule: spec.key, error: (e as Error).message });
            }
            continue;
          }
          cronCache.set(spec.cron, expr);
        }
        plan = planCron(expr, spec.missedPolicy, last, nowMs, cronScanned.get(spec.key) ?? null);
        // The scan position moves forward only when nothing is left to store for these minutes (below): a create that throws is searched again.
        scanTo = Math.floor(nowMs / 60_000);
      } else {
        plan = planSchedule({ everyMs: spec.everyMs as number, missedPolicy: spec.missedPolicy }, last, nowMs);
      }
      if (plan.action === 'none') {
        if (scanTo !== null) cronScanned.set(spec.key, scanTo);
        continue;
      }
      if (plan.action === 'fire') {
        if (spec.key === auditSchedule.key && audit) {
          // Only the facts are collected here; the judgment batch asks when a judgment is due. A round that cannot be read is said and left out; the other schedules go on and the next slot tries again.
          const collected = await audit.collect().catch((e: unknown) => {
            opts.logger?.warn('the audit round failed', { event: 'dispatcher.audit.failed', error: (e as Error).message });
            return null;
          });
          await trace({ kind: 'action', name: 'dispatcher.schedule.fired', reason: plan.late ? 'late-catchup' : 'on-time', inputs: { schedule: spec.key, slot: plan.slot }, outcome: collected === null ? 'failed' : `closed:${collected.closed}` });
          if (collected !== null) fired++;
        } else {
        const created = await ledger.create({
          commandId: `schedule:${spec.key}:${plan.slot}`,
          title: spec.template.title,
          body: { ...spec.template.body, schedule: spec.key, slot: plan.slot },
          lane: spec.template.lane,
          actor: 'dispatcher',
          ack: 'auto',
          project: spec.template.project,
          origin: 'local',
          state: 'ready',
        });
        await trace({ kind: 'action', name: 'dispatcher.schedule.fired', ...(created.ok ? { taskId: created.id } : {}), reason: plan.late ? 'late-catchup' : 'on-time', inputs: { schedule: spec.key, slot: plan.slot, missed: plan.missed }, outcome: created.ok ? 'created' : `rejected:${created.reason}` });
        // A refused create is final for this slot (the same request would be refused again), so the slot is marked handled below.
        if (created.ok) fired++;
        }
      } else {
        await trace({ kind: 'decision', name: 'dispatcher.schedule.skipped', reason: 'too-late', inputs: { schedule: spec.key, slot: plan.slot, lateSec: Math.round(plan.lateMs / 1000), missed: plan.missed }, outcome: 'skipped' });
      }
      const lastSlot = plan.slot;
      await opts.storage.transaction(async (tx) => {
        const patch = { lastSlot, updatedAt: iso(clock.now()) };
        if (!(await tx.update('schedule_state', spec.key, patch))) await tx.insert('schedule_state', { id: spec.key, ...patch });
      });
      if (scanTo !== null) cronScanned.set(spec.key, scanTo);
    }
    return fired;
  }

  async function tick(): Promise<{ applied: number; started: number; stalled: string | null }> {
    const t0 = timer();
    const wallStart = clock.now().getTime();
    if (!roundWindow) roundWindow = { startedAt: wallStart, startedMono: t0, durations: [], stages: emptyStages(), skipped: {}, started: 0, discarded: 0, maxGapMs: 0 };
    const w = roundWindow;
    // The gap between two rounds and the window length are measured on the monotonic timer, so a change of the wall clock does not distort them.
    if (lastRoundStartMono !== null) w.maxGapMs = Math.max(w.maxGapMs, t0 - lastRoundStartMono);
    lastRoundStartMono = t0;
    roundCandidates = null;
    // Only the steps that ran are in here: a discarded round does not add zeros for the steps it never reached.
    const stageMs: Partial<Record<RoundStage, number>> = {};
    scheduleParts = null;
    let stage: RoundStage = 'settle';
    const step = async <T>(name: RoundStage, fn: () => Promise<T>): Promise<T> => {
      stage = name;
      const s0 = timer();
      try {
        return await fn();
      } finally {
        stageMs[name] = timer() - s0;
      }
    };
    let started = 0;
    try {
      // Steps 1 and 2 (waits) run inside the settle step, before the runs are refreshed (step 4); the step timer measures them together.
      let applied = await step('settle', async () => (waitEngine ? await waitEngine.tick() : 0) + (await settle()));
      await step('tracker', () => trackerRound());
      // Step 3.5 of the round (09 5.6), after the runs were refreshed so the table reads settled rows.
      applied += await step('reconcile', async () => (await reconcile()) + (await workspaceLeases()));
      await step('schedules', async () => {
        // The three parts are timed apart so a slow schedules step names its cause (a stall of 60 s was found in this step with no further detail).
        const parts = { cron: 0, batch: 0, specGaps: 0 };
        scheduleParts = parts;
        let p0 = timer();
        const fired = await runSchedules();
        parts.cron = timer() - p0;
        p0 = timer();
        await batch?.tick();
        parts.batch = timer() - p0;
        p0 = timer();
        // SV20: a specification question that nobody answered for the project's days is reported once (an event); the question stays open. A failure here never stops the round.
        try {
          await ledger.markStaleSpecGaps({});
        } catch (e) {
          opts.logger?.warn?.('specification question stale marking failed', { reason: e instanceof Error ? e.message : String(e) });
        }
        // AI-3 (T7): the due action of overdue questions. Like the step above, a failure here never stops the round.
        try {
          const due = await ledger.dueActions({});
          // A question that is due and was not acted on must be visible, not silent: a warning with the counts while any are stuck or failed.
          if (due && (due.failed > 0 || due.stuck > 0)) opts.logger?.warn?.('due questions not acted on', { overdue: due.overdue, stuck: due.stuck, failed: due.failed, answered: due.answered, escalated: due.escalated, cancelled: due.cancelled });
        } catch (e) {
          opts.logger?.warn?.('due actions failed', { reason: e instanceof Error ? e.message : String(e) });
        }
        parts.specGaps = timer() - p0;
        return fired;
      });
      let stalled: string | null = null;
      await step('start', async () => {
        const active = (await sessions.active({})).filter((r) => r.kind === 'work');
        // One live run at a time, as before, unless the owner set up several places to run (a `maxRuns` or a linked machine in machines.json):
        // then a start is tried while others live, and `startOne` keeps each machine within its own cap.
        if ((active.length === 0 || severalPlaces()) && (opts.acceptNew?.() ?? true)) {
          const r = await startOne();
          applied += r.applied;
          if (r.started) started = 1;
          stalled = r.stalled;
        }
      });
      if (opts.afterTick) {
        await step('afterTick', async () => {
          try {
            await (opts.afterTick as () => Promise<void>)();
          } catch (e) {
            logger.warn('afterTick failed', { error: (e as Error).message });
          }
        });
      }
      await closeRound(w, t0, stageMs, started, false, stage);
      return { applied, started, stalled };
    } catch (e) {
      await closeRound(w, t0, stageMs, started, true, stage);
      throw e;
    }
  }

  /** Puts one round into the open window, writes the slow-round event when due, and writes the window when its time is over. Never throws. */
  async function closeRound(w: RoundWindow, t0: number, stageMs: Partial<Record<RoundStage, number>>, started: number, discarded: boolean, stage: RoundStage): Promise<void> {
    try {
      const durationMs = timer() - t0;
      w.durations.push(durationMs);
      for (const k of ROUND_STAGES) {
        const ms = stageMs[k];
        if (ms !== undefined) w.stages[k].push(ms);
      }
      w.started += started;
      if (discarded) {
        w.discarded += 1;
        await trace({ kind: 'failure', name: 'dispatcher.round.discarded', reason: 'round-threw', inputs: { stage, limitMs: null, elapsedMs: Math.round(durationMs) }, outcome: 'discarded', durationMs: Math.round(durationMs) });
      } else if (durationMs > slowRoundMs) {
        await trace({
          kind: 'decision',
          name: 'dispatcher.round.slow',
          reason: 'over-slow-round-ms',
          inputs: {
            durationMs: Math.round(durationMs),
            slowRoundMs,
            stages: Object.fromEntries(ROUND_STAGES.map((k) => [k, Math.round(stageMs[k] ?? 0)])),
            started,
            candidates: roundCandidates,
            ...(scheduleParts ? { scheduleParts: { cron: Math.round(scheduleParts.cron), batch: Math.round(scheduleParts.batch), specGaps: Math.round(scheduleParts.specGaps) } } : {}),
          },
          outcome: 'slow',
          durationMs: Math.round(durationMs),
        });
      }
      if (timer() - w.startedMono >= windowMs) await flushRoundWindow();
    } catch (e) {
      logger.warn('recording the round measurements failed', { error: (e as Error).message });
    }
  }

  /** Runs rounds until no task is `ready` or `running` (or nothing can make progress). */
  async function drain(): Promise<DrainResult> {
    let stalledRounds = 0;
    for (;;) {
      const t = await tick();
      const found = await ledger.find({ states: ['ready', 'running'], limit: 500 });
      const projects = await projectsById(found);
      // A task meant for a session is not this dispatcher's to finish: leaving it in `pending` would report a stall for ever.
      const pending = found.filter((t) => startRefusal(t, t.project ? projects.get(t.project) : null) === null);
      const active = (await sessions.active({})).filter((r) => r.kind === 'work');
      if (pending.length === 0 && active.length === 0) {
        await batch?.idle();
        return { stalled: null };
      }
      if (t.started > 0 || t.applied > 0) stalledRounds = 0;
      let wait = pollMs;
      if (active.length === 0) {
        const due = pending.filter((p) => p.state === 'ready' && (p.nextRunAt === null || p.nextRunAt <= iso(clock.now())));
        if (due.length === 0 && pending.every((p) => p.state === 'ready')) {
          // Everything is waiting for its retry time.
          const next = Math.min(...pending.map((p) => Date.parse(p.nextRunAt as string)));
          wait = Math.max(pollMs, Math.min(next - clock.now().getTime(), 30_000));
          say(`waiting ${Math.ceil(wait / 1000)}s for the next retry time`);
        } else if (t.started === 0 && t.applied === 0) {
          if (++stalledRounds >= 3) return { stalled: t.stalled ?? 'no progress' };
        }
      }
      await sleep(wait);
    }
  }

  /** The caller as the stored principal string: a bound principal wins; `system` (the host) keeps the name it gives. */
  const actorOf = (given: string, ctx: { principal: Parameters<typeof principalString>[0] } | undefined): string => (ctx && ctx.principal.kind !== 'system' ? principalString(ctx.principal) : given);
  /**
   * The change of a task's assignees with the check the ledger cannot make: refused while any run of the task is live (`task-has-live-run`).
   * `write` sends the change to the ledger as the given actor; the value that must be in place afterwards is `wanted`.
   */
  const setAssigneesChecked = async (
    req: { commandId: string; taskId: string; actor: string },
    ctx: { principal: Parameters<typeof principalString>[0] } | undefined,
    wanted: readonly string[] | null,
    write: (actor: string) => Promise<{ ok: true; state: string; rev: number } | { ok: false; reason: string; state: string | null; rev: number | null }>,
  ): Promise<{ ok: boolean; reason: string | null; state: string | null; rev: number | null }> => {
    const task = await ledger.get({ id: req.taskId });
    if (!task) return { ok: false, reason: 'unknown-task', state: null, rev: null };
    // `system` is the host itself and keeps the name it gives; any other caller acts as its principal.
    const actor = actorOf(req.actor, ctx);
    const live = async (): Promise<boolean> => (await sessions.byTask({ taskId: task.id })).some((r) => ACTIVE_RUN_STATUSES.includes(r.status));
    if (await live()) return { ok: false, reason: 'task-has-live-run', state: task.state, rev: task.rev };
    const res = await write(actor);
    if (!res.ok) return { ok: false, reason: res.reason, state: res.state, rev: res.rev };
    // A claim may start between the check and the write, and a repeated command id answers the first answer without writing: read the task again.
    // The answer is ok only when the value is in place and no run is live.
    const now = await ledger.get({ id: req.taskId });
    const same = (a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean => JSON.stringify(a ? [...a].sort() : null) === JSON.stringify(b ? [...b].sort() : null);
    if (now && same(now.assignees, wanted) && !(await live())) return { ok: true, reason: null, state: res.state, rev: res.rev };
    if (now && !same(now.assignees, task.assignees) && (await live())) {
      const undone = await ledger.setAssignees({ commandId: `${req.commandId}:undo`, taskId: req.taskId, actor, assignees: task.assignees ?? null, reason: stepText('undo-concurrent-run') });
      // The ledger refuses the undo when the run already holds the task (V25): the value stays and the caller is told so.
      if (!undone.ok) return { ok: false, reason: 'run-started-value-kept', state: now.state, rev: now.rev };
    }
    return { ok: false, reason: 'task-has-live-run', state: task.state, rev: task.rev };
  };
  const callerClass = (actor: string): 'user' | 'coordinator' | 'session' | 'declared' | 'unknown' | 'other' =>
    actor === 'user' ? 'user' : actor.startsWith('coordinator:') ? 'coordinator' : actor.startsWith('session:') ? 'session' : actor.startsWith('declared:') ? 'declared' : actor === 'unknown' ? 'unknown' : 'other';
  type ClaimAnswer = { ok: boolean; reason: string | null; run: RunView | null; state: string | null; rev: number | null };
  const refusedClaim = (reason: string): ClaimAnswer => ({ ok: false, reason, run: null, state: null, rev: null });
  /** Whether `actor` may act for the run: the claimer, or the user for a person or owner run. */
  const mayAct = (actor: string, r: RunView): boolean => r.claimedBy === actor || (callerClass(actor) === 'user' && (r.workerKind === 'person' || r.workerKind === 'owner'));
  /** The live external run of a task and whether `actor` may act for it (the claimer, or the user for a person or owner run); else the reason it may not. */
  async function heldRun(taskId: string, actor: string): Promise<{ run: RunView } | { reason: string }> {
    const runs = (await sessions.byTask({ taskId })).filter((r) => r.kind === 'external');
    const live = runs.find((r) => r.status === 'running');
    if (!live) {
      const last = runs[runs.length - 1];
      if (last && last.claimedBy === actor && last.status === 'lost') return { reason: 'claim-lapsed' };
      if (last && last.claimedBy === actor && last.status === 'cancelled') return { reason: 'claim-cancelled' };
      return { reason: 'no-claim' };
    }
    if (mayAct(actor, live)) return { run: live };
    return { reason: 'not-claimer' };
  }

  /**
   * The session grants the claimer of `run` holds for the task, when its claim ends (occupancy-u8-workarounds.md item 5): given back when `release`, listed as `held` otherwise
   * (a lapse or a forced release by someone else, or `keepGrants`: the next step uses the same machine). Fail-open: a read or a release that fails leaves the lease held and the end of the claim stands.
   */
  async function claimGrants(taskId: string, run: RunView, release: boolean): Promise<ClaimGrants> {
    const out: ClaimGrants = { released: [], held: [] };
    // A session claim is `session:<id>` or `declared:<id>`; its leases carry the bare lower-case id as holder. A person or the owner holds no session grant.
    const m = /^(?:session|declared):(.+)$/.exec(run.claimedBy ?? '');
    if (!m || !opts.resources) return out;
    const holder = (m[1] as string).toLowerCase();
    try {
      for (const l of await opts.resources.leases({ holder })) {
        if (l.taskId !== taskId || (l.state !== 'granted' && l.state !== 'requested')) continue;
        if (release) {
          try {
            const r = await opts.resources.release({ commandId: `claim-end:${run.id}:${l.id}`, leaseId: l.id, reason: 'returned', caller: { sessionId: holder }, contractProtection: 'free' });
            if (!r.refusal) {
              out.released.push({ leaseId: l.id, resourceId: l.resourceId });
              continue;
            }
          } catch {
            // stays held
          }
        }
        out.held.push({ leaseId: l.id, resourceId: l.resourceId, state: l.state });
      }
    } catch {
      // unreadable: nothing is said, nothing is released
    }
    return out;
  }

  /** True when the review a task waits for would be done by the worker who did the work under review. */
  /** R1: the author of a result is the actor of the run that wrote it (named by the review step); a claim of the review by that same actor is a self-review. `who` is the claiming actor reference, when it is known. */
  async function isOwnReview(task: TaskView, actor: string, who: string | null): Promise<boolean> {
    const author = (task.nextStep as { authorRunId?: string } | null)?.authorRunId;
    const authorRun = author ? await sessions.get({ runId: author }) : null;
    if (!authorRun || authorRun.kind !== 'external') return false;
    return authorRun.claimedBy === actor || (who !== null && actorOfRun(authorRun) === who);
  }
  /** R1: true when nobody can review the result of a task waiting for a review: every asked actor is the author (or the set is the author alone) and the owner is the author too. A class form (`kind:*`) always has someone else. A task of an autonomous actor is reviewed by the dispatcher itself. */
  async function noEligibleReviewer(task: TaskView, project: ProjectSet | null): Promise<boolean> {
    if (task.nextStep?.kind !== 'review' || autonomousOf(task, project) !== null) return false;
    const author = (task.nextStep as { authorRunId?: string }).authorRunId;
    const authorRun = author ? await sessions.get({ runId: author }) : null;
    const authorActor = authorRun && authorRun.kind === 'external' ? actorOfRun(authorRun) : null;
    if (authorActor === null) return false;
    // An empty set cannot exist (I14 refuses it in the ledger and in the project settings); if it did, only the owner could claim the review, and the owner is the author here, so `every` on it would be true for the right reason.
    return authorActor === 'person:owner' && effectiveAssignees(task, project).every((e) => !e.endsWith(':*') && e === authorActor);
  }
  /** Whether the end of `runId` was applied to the task (V5/V6/V7/V8..: a run-end transition naming it). */
  async function wasApplied(taskId: string, runId: string): Promise<boolean> {
    return (await ledger.transitions({ taskId })).some((r) => r.event !== 'run-start' && r.evidence.runId === runId);
  }

  /** The actor reference of a claiming worker: `session:<guid>`, `llm:<label>`, `person:<name>`; the owner is `person:owner`. */
  const claimingActor = (actor: string, workerKind: 'session' | 'person' | 'owner' | 'llm', workerId: string | null): string =>
    workerKind === 'session' ? `session:${actor.slice(actor.indexOf(':') + 1)}` : workerKind === 'owner' ? 'person:owner' : workerKind === 'llm' ? (workerId as string) : (workerId as string);
  /** True when placement is configured and no machine of machines.json maps a workspace for the project: the dispatcher cannot start such a task anywhere. */
  function projectUnplaceable(project: string | null): boolean {
    if (!opts.placement || project === null) return false;
    const file = opts.placement.machines;
    const ids = new Set([opts.placement.machineId, ...Object.keys(file.machines)]);
    for (const id of ids) if (resolveWorkspace(file, id, project).kind !== 'unmapped') return false;
    return true;
  }
  /** A2: who may claim. The effective set must not be one autonomous actor (the dispatcher starts those), and the claiming actor must be in it (a class form `kind:*` matches every actor of the kind). A review step may also be claimed by the owner. */
  async function claimEligibility(task: TaskView, actor: string, workerKind: 'session' | 'person' | 'owner' | 'llm', workerId: string | null): Promise<string | null> {
    const projects = await projectsById([task]);
    const project = task.project ? projects.get(task.project) : null;
    // The dispatcher owns only what it can place. A task of a project that no machine maps a workspace for is passed over by every round and would wait for ever
    // (queue age red, claim refused as `autonomous-task`): there a session, a person or the owner may claim it. Derived from machines.json on every call, nothing stored.
    const unplaceable = projectUnplaceable(task.project ?? null);
    if (autonomousOf(task, project) !== null) {
      if (!unplaceable) return 'autonomous-task';
      return null;
    }
    const who = claimingActor(actor, workerKind, workerId);
    if (effectiveAssignees(task, project).some((e) => actorMatches(e, who))) return null;
    if (task.nextStep?.kind === 'review' && who === 'person:owner') return null;
    return 'not-assignee';
  }

  /** The steps of a claim once the caller is allowed to make it (shared by `claim` and `handover`). */
  async function claimCore(task: TaskView, actor: string, req: { commandId: string; workerKind: 'session' | 'person' | 'owner' | 'llm'; workerId: string | null; ttlSec: number | null; due: string | null; provider: string; model: string; account: string | null; host: string; cwd: string }): Promise<ClaimAnswer> {
    const refused = await claimEligibility(task, actor, req.workerKind, req.workerId);
    if (refused) return refusedClaim(refused);
    const live = (await sessions.byTask({ taskId: task.id })).find((r) => ACTIVE_RUN_STATUSES.includes(r.status));
    const mine = live && live.kind === 'external' && live.claimedBy === actor && live.workerKind === req.workerKind && ((req.workerKind !== 'person' && req.workerKind !== 'llm') || live.workerId === req.workerId);
    if (live && !mine) return refusedClaim('task-has-live-run');
    if (!live && task.state !== 'ready') return refusedClaim(`not-ready:${task.state}`);
    if (task.nextStep?.kind === 'review' && (await isOwnReview(task, actor, claimingActor(actor, req.workerKind, req.workerId)))) return refusedClaim('self-review');
    // A kind with a lease (session, llm: the session driving the model keeps it alive) lapses when its calls stop; a person or the owner has a due time instead.
    const leased = req.workerKind === 'session' || req.workerKind === 'llm';
    const ttl = leased ? (req.ttlSec ?? 3600) : null;
    const due = leased ? req.due : (req.due ?? iso(new Date(clock.now().getTime() + 7 * 86_400_000)));
    const known = (await sessions.byTask({ taskId: task.id })).filter((r) => r.kind === 'external' && r.taskRev === task.rev).length;
    const runKey = mine ? live!.runKey : `${task.id}:${task.rev}:external:${known + 1}`;
    const opened = await sessions.openExternal({
      commandId: `claim:${actor}:${req.commandId}`,
      runKey,
      taskId: task.id,
      taskRev: mine ? live!.taskRev : task.rev,
      claimedBy: actor,
      workerKind: req.workerKind,
      workerId: req.workerKind === 'session' ? null : req.workerKind === 'owner' ? 'owner' : req.workerId,
      provider: req.provider,
      model: req.model,
      account: req.account,
      leaseTtlSec: ttl,
      due,
      host: req.host,
      cwd: req.cwd,
    });
    if (opened.refused) return refusedClaim(opened.refused);
    // A receipt answers by command id only: a command id used before for another task must neither start nor cancel anything here.
    if (opened.run.taskId !== task.id) return refusedClaim('command-id-reused');
    const run = opened.run;
    // V4 (also again for a repeat while the task is still `ready`, which repairs a claim that stopped between the two steps). The evidence names the claimer.
    const fresh = (await ledger.get({ id: task.id })) as TaskView;
    if (fresh.state === 'ready' && fresh.rev === run.taskRev) {
      const v4 = await ledger.transition({ commandId: `v4:${run.runKey}`, taskId: task.id, event: 'run-start', rev: fresh.rev, actor: ACTOR, evidence: { runId: run.id, claimedBy: actor } });
      if (!v4.ok) {
        await sessions.cancel({ commandId: `cancel:${run.id}`, runId: run.id, reason: `v4-rejected:${v4.reason}`, cause: 'start-refused' });
        return refusedClaim(v4.reason);
      }
      return { ok: true, reason: null, run, state: v4.state, rev: v4.rev };
    }
    if (fresh.state === 'running' && fresh.runId === run.id) return { ok: true, reason: null, run, state: fresh.state, rev: fresh.rev };
    // The task moved between the two steps: a run that never started is closed now, so it cannot block later claims or the dispatcher.
    if (!mine) await sessions.cancel({ commandId: `cancel:${run.id}`, runId: run.id, reason: `not-ready:${fresh.state}` });
    return { ok: false, reason: `not-ready:${fresh.state}`, run, state: fresh.state, rev: fresh.rev };
  }

  const handlers: Handlers<typeof dispatcherContract> = {
    async tick() {
      const r = await tick();
      return { applied: r.applied, started: r.started, stalled: r.stalled };
    },
    async queue({ limit }) {
      const ready = await ledger.find({ states: ['ready'], limit: 500 });
      const projects = await projectsById(ready);
      const nowIso = iso(clock.now());
      const noReviewer = new Set<string>();
      for (const t of ready) if (await noEligibleReviewer(t, t.project ? (projects.get(t.project) as ProjectSet | undefined) ?? null : null)) noReviewer.add(t.id);
      const rows = ready.map((t) => {
        const executor = effectiveExecutor(t, t.project ? projects.get(t.project) : null);
        const notBefore = t.nextRunAt !== null && t.nextRunAt > nowIso ? t.nextRunAt : null;
        // A reason older than the last round that looked at the ready tasks is not shown: no round has tried the task since.
        const seen = passedOver.get(t.id);
        const passed = seen && lastStartRoundAt !== null && seen.at >= lastStartRoundAt ? seen : undefined;
        const refusal = startRefusal(t, t.project ? projects.get(t.project) : null);
        // A task for another actor is `external`; a task for KimBiseo's own actor that this dispatcher does not serve is `skipped` with its reason.
        const status = refusal === 'assignee-elsewhere' ? ('external' as const) : refusal ? ('skipped' as const) : notBefore ? ('not-due' as const) : passed ? ('skipped' as const) : ('next' as const);
        const shown = refusal === 'assignee-not-served' ? { reason: refusal, detail: `${autonomousOf(t, t.project ? projects.get(t.project) : null) ?? ''} is not a profile this dispatcher serves`, at: lastStartRoundAt ?? nowIso } : passed;
        return { t, executor, assignees: [...effectiveAssignees(t, t.project ? projects.get(t.project) : null)], notBefore, passed: shown, status };
      });
      const rank = (s: string): number => (s === 'external' ? 2 : s === 'not-due' ? 1 : 0);
      rows.sort((a, b) => rank(a.status) - rank(b.status) || (a.t.lane === b.t.lane ? 0 : a.t.lane === 'fast' ? -1 : 1) || b.t.priority - a.t.priority || a.t.createdAt.localeCompare(b.t.createdAt));
      return {
        total: rows.length,
        rows: rows.slice(0, limit).map(({ t, executor, assignees, notBefore, passed, status }) => ({
          taskId: t.id,
          title: t.title,
          project: t.project,
          priority: t.priority,
          executor,
          assignees,
          notBefore,
          status,
          reason: status === 'skipped' ? (passed?.reason ?? null) : null,
          detail: status === 'skipped' ? (passed?.detail ?? null) : null,
          since: status === 'skipped' ? (passed?.at ?? null) : null,
          noEligibleReviewer: noReviewer.has(t.id),
        })),
      };
    },
    async changeLink({ items }) {
      const spaces = opts.placement?.machines.machines[opts.placement.machineId]?.workspaces ?? {};
      const links = await submitLinks.links(items.map(({ ref, project }) => {
        // No project given: the project of the task is not known, so any template of this machine serves (the old rule).
        const entry = project === undefined ? Object.values(spaces).find((e) => typeof e.options?.submitLink === 'string') : workspaceEntryFor(spaces, project);
        return { change: ref, page: submitPageOf(entry?.options) };
      }));
      return { rows: items.map(({ ref }, i) => ({ ref, link: links[i] ?? null })) };
    },
    async pendingChanges() {
      if (!opts.workspaces || !opts.placement) return { available: false, error: null, rows: [] };
      const now = clock.now().getTime();
      if (changesCache && now - changesCache.at < (changesCache.value.error === null ? 60_000 : 15_000)) return changesCache.value;
      if (changesInFlight) return changesInFlight;
      const placement = opts.placement;
      const workspaces = opts.workspaces;
      const run = (async () => {
      const machine = placement.machines.machines[placement.machineId];
      const rows: Array<{ workspace: string; change: string; description: string; files: number; ready: boolean; notReady: string[]; link: string | null }> = [];
      let available = false;
      let error: string | null = null;
      const seen = new Set<string>();
      // Only an entry that asks for it (`listPending: true`) is listed: the workspace of a project run is on the same client and would list the same change lists again.
      for (const [key, entry] of Object.entries(machine?.workspaces ?? {})) {
        if (entry.options?.listPending !== true) continue;
        try {
          const inst = await workspaces.open(entry.plugin, entry.options ?? {});
          if (!inst?.pending) continue;
          available = true;
          for (const c of await inst.pending()) if (!seen.has(c.change) && seen.add(c.change)) rows.push({ workspace: key, change: c.change, description: c.description, files: c.files, ready: c.ready, notReady: c.notReady, link: c.link });
        } catch (e) {
          error = 'the change list read failed';
          logger.warn('pending changes read failed', { event: 'dispatcher.pending_changes_failed', workspace: key, error: (e as Error).message });
        }
      }
      const value = { available, error, rows };
      changesCache = { at: now, value };
      return value;
      })();
      changesInFlight = run;
      try {
        return await run;
      } finally {
        changesInFlight = null;
      }
    },
    // There is one position for all threads; it is given for the tasks with a typed answer, which the rollback check asks about.
    async judgmentPositions() {
      const seq = (await batch?.position()) ?? 0;
      return [...new Set((await ledger.typedAnswers({})).flatMap((a) => a.taskId ?? []))].map((taskId) => ({ taskId, seq }));
    },
    async status() {
      const [readyAll, running, active] = await Promise.all([
        ledger.find({ states: ['ready'], limit: 1000 }),
        ledger.find({ states: ['running'], limit: 1000 }),
        sessions.active({}),
      ]);
      // `ready` counts the ready tasks this dispatcher is responsible for (executor kim): a task for an external worker waits for its worker, not for a slot here.
      const readyProjects = await projectsById(readyAll);
      const ready = readyAll.filter((t) => startRefusal(t, t.project ? readyProjects.get(t.project) : null) === null);
      const oldest = found.length ? Math.max(...found.map((f) => f.ageMs)) : null;
      return {
        activeRuns: active.length,
        ready: ready.length,
        running: running.length,
        inconsistencies: found.map((f) => ({ row: f.row, taskId: f.taskId, runId: f.runId, ageSec: Math.round(f.ageMs / 1000), assignmentId: f.assignmentId ?? null })),
        oldestInconsistencyAgeSec: oldest === null ? null : Math.round(oldest / 1000),
        judgmentRefused: (await batch?.refused()) ?? null,
      };
    },
    async placement() {
      const file = opts.placement?.machines;
      const local = opts.placement?.machineId ?? null;
      const active = (await sessions.active({})).filter((r) => r.kind === 'work');
      const providerIds = new Set<string>([...opts.providers().map((p) => p.id), ...Object.keys(file?.providerLimits ?? {})]);
      const providers = [...providerIds].sort().map((id) => ({ id, maxRuns: file?.providerLimits?.[id]?.maxRuns ?? null, live: active.filter((r) => r.provider === id).length }));
      const ids = new Set<string>(Object.keys(file?.machines ?? {}));
      if (local !== null) ids.add(local);
      const machines = [...ids].map((id) => {
        const m = file?.machines[id];
        const isLocal = id === local;
        const maxRuns = m?.maxRuns ?? null;
        const effectiveMax = isLocal ? (maxRuns ?? (machineCaps() ? 1 : severalPlaces() ? null : 1)) : (maxRuns ?? 1);
        return {
          id,
          local: isLocal,
          via: isLocal ? null : (m?.link?.plugin ?? (m?.runner ? 'runner' : null)),
          maxRuns,
          effectiveMax,
          live: active.filter((r) => (r.machine ?? null) === (isLocal ? null : id)).length,
          quietHours: m?.quietHours ?? null,
          workspaces: Object.entries(m?.workspaces ?? {}).map(([key, w]) => ({ key, plugin: w.plugin })),
        };
      });
      return { providers, machines };
    },
    async setExecutor(req, ctx) {
      // The transport has already read the old name `session` as `external`; a direct caller may not have been through it.
      const wanted = (req.executor as string | null) === 'session' ? 'external' : req.executor;
      return setAssigneesChecked(req, ctx, assigneesOfExecutor(wanted), (actor) => ledger.setExecutor({ commandId: req.commandId, taskId: req.taskId, actor, executor: wanted, reason: req.reason }));
    },
    async setAssignees(req, ctx) {
      return setAssigneesChecked(req, ctx, req.assignees, (actor) => ledger.setAssignees({ commandId: req.commandId, taskId: req.taskId, actor, assignees: req.assignees, reason: req.reason }));
    },
    async claimUnit(req, ctx) {
      const task = await ledger.get({ id: req.taskId });
      const none = (reason: string) => ({ ok: false, reason, state: task?.state ?? null, rev: task?.rev ?? null, unitKey: null, ref: null });
      if (!task) return none('unknown-task');
      const actor = actorOf(req.actor, ctx);
      const who = callerClass(actor);
      const owner = who === 'user' || who === 'coordinator';
      if (task.state === 'done') return none('task-done');
      // A session gets a unit KimBiseo made for it and never claims an existing one; the ledger repeats this check in its transaction, here it only keeps the plugin from making a unit for a caller that would be refused.
      if (!owner) {
        if (req.unit !== null) return none('not-owner');
        const live = (await sessions.byTask({ taskId: task.id })).find((r) => r.kind === 'external' && r.status === 'running');
        if (!live || !mayAct(actor, live)) return none('not-live-claimer');
      }
      if (req.machine !== null) return none('machine-unsupported');
      if (!opts.workspaces || !opts.placement) return none('no-workspace');
      const resolved = resolveWorkspace(opts.placement.machines, opts.placement.machineId, task.project ?? null);
      if (resolved.kind !== 'mapped') return none('no-workspace');
      const caps = opts.workspaces.conflictsOf?.(resolved.entry.plugin);
      if (!caps || !caps.vcs) return none('no-conflicts-capability');
      const inst = await opts.workspaces.open(resolved.entry.plugin, resolved.entry.options ?? {});
      if (!inst || (req.unit ? !inst.describeUnit : !inst.createUnit)) return none('no-conflicts-capability');
      // What the plugin answers is checked here: a unit with a type or key the ledger would refuse must not get as far as a registration.
      const UnitFacts = z.object({ type: UnitType, ref: z.string().min(1).max(200), unitKey: z.string().regex(/^[0-9a-f]{16}$/) });
      let unit: z.infer<typeof UnitFacts>;
      let made = false;
      try {
        if (req.unit) {
          const d = await inst.describeUnit!({ type: req.unit.type, ref: req.unit.ref });
          if (!d.exists || d.state === 'gone') return none('unit-gone');
          if (d.state !== 'pending') return none('unit-not-pending');
          if (!d.sameIdentity) return none('unit-other-identity');
          const facts = UnitFacts.safeParse({ type: req.unit.type, ref: req.unit.ref, unitKey: d.unitKey });
          if (!facts.success) return none('plugin-invalid-answer');
          unit = facts.data;
        } else {
          const facts = UnitFacts.safeParse(await inst.createUnit!({ id: task.id, project: task.project ?? null }));
          if (!facts.success) return none('plugin-invalid-answer');
          unit = facts.data;
          made = true;
        }
      } catch (e) {
        logger.warn('claimUnit: the workspace plugin failed', { event: 'dispatcher.claim_unit_failed', taskId: task.id, error: (e as Error).message });
        return none('plugin-failed');
      }
      // A unit this call made and could not register is taken back (best effort), so a refusal leaves no empty unit in the version-control system; if the plugin cannot, the unit is named in the trace.
      const undoMade = async (why: string): Promise<void> => {
        if (!made) return;
        let discarded = false;
        try {
          if (inst.discardUnit) {
            await inst.discardUnit({ type: unit.type, ref: unit.ref });
            discarded = true;
          }
        } catch {
          // reported below
        }
        await trace({ kind: 'failure', name: 'dispatcher.unit.orphaned', taskId: task.id, reason: why, inputs: { ref: unit.ref, unitKey: unit.unitKey }, outcome: discarded ? 'discarded' : 'left-in-vcs' });
      };
      // The unit is the workspace unit of another task's live run: it is not claimed under that run. A run carries only units its own task owned when it was reserved, so this meets the window between a release and the new claim;
      // a run cannot take a unit later (its units come from the ledger's ownership, which this claim is about to change), so no check inside the ledger transaction is needed. The runs of this machine are the ones with no machine or this machine's id.
      const project = task.project ?? null;
      const here = opts.placement?.machineId ?? null;
      const onThisMachine = (m: string | null | undefined): boolean => (m ?? null) === null || (m ?? null) === here;
      if ((await sessions.active({})).some((r) => r.taskId !== null && r.taskId !== task.id && onThisMachine(r.machine) && (r.workspace?.project ?? null) === project && (r.workspace?.units ?? []).some((u) => u.unitKey === unit.unitKey))) {
        await undoMade('unit-in-run');
        return none('unit-in-run');
      }
      let res: Awaited<ReturnType<typeof ledger.transition>>;
      try {
        res = await ledger.transition({
          commandId: req.commandId,
          taskId: task.id,
          event: 'claim-unit',
          rev: task.rev,
          actor: ACTOR,
          evidence: { requestedBy: actor, vcs: caps.vcs, type: unit.type, ref: unit.ref, unitKey: unit.unitKey, machine: null, project, via: req.unit ? 'claim' : 'new' },
        });
      } catch (e) {
        await undoMade('ledger-error');
        throw e;
      }
      if (!res.ok) {
        await undoMade(res.reason);
        return none(res.reason);
      }
      return { ok: true, reason: null, state: res.state, rev: res.rev, unitKey: unit.unitKey, ref: unit.ref };
    },
    async releaseUnit(req, ctx) {
      const task = await ledger.get({ id: req.taskId });
      if (!task) return { ok: false, reason: 'unknown-task', state: null, rev: null };
      const actor = actorOf(req.actor, ctx);
      const res = await ledger.transition({ commandId: req.commandId, taskId: task.id, event: 'release-unit', rev: task.rev, actor: ACTOR, evidence: { requestedBy: actor, unitKey: req.unitKey } });
      return res.ok ? { ok: true, reason: null, state: res.state, rev: res.rev } : { ok: false, reason: res.reason, state: task.state, rev: task.rev };
    },
    async auditRun(req, ctx) {
      if (!['user', 'coordinator'].includes(callerClass(actorOf(req.actor, ctx)))) return { ok: false, reason: 'not-owner' };
      if (!audit || !batch) return { ok: false, reason: 'audit-off' };
      audit.request();
      return { ok: true, reason: null };
    },
    async auditAck(req, ctx) {
      const actor = actorOf(req.actor, ctx);
      if (!['user', 'coordinator'].includes(callerClass(actor))) return { ok: false, reason: 'not-owner' };
      if (!audit) return { ok: false, reason: 'audit-off' };
      const r = await audit.acknowledge(req.id, actor);
      return { ok: r === 'ok', reason: r === 'ok' ? null : r };
    },
    async audit() {
      return audit ? { enabled: true, instruction: await audit.instruction(), lastRound: await audit.lastRound(), lastFailure: audit.lastFailure(), findings: await audit.findings() } : { enabled: false, instruction: null, lastRound: null, lastFailure: null, findings: [] };
    },
    async setTier(req, ctx) {
      const task = await ledger.get({ id: req.taskId });
      if (!task) return { ok: false, reason: 'unknown-task', state: null, rev: null };
      const actor = ctx && ctx.principal.kind !== 'system' ? principalString(ctx.principal) : req.actor;
      const live = async (): Promise<boolean> => (await sessions.byTask({ taskId: task.id })).some((r) => ACTIVE_RUN_STATUSES.includes(r.status));
      if (await live()) return { ok: false, reason: 'task-has-live-run', state: task.state, rev: task.rev };
      const res = await ledger.setTier({ commandId: req.commandId, taskId: req.taskId, actor, tier: req.tier, reason: req.reason });
      if (!res.ok) return { ok: false, reason: res.reason, state: res.state, rev: res.rev };
      // A claim may start between the check and the write, and a repeated command id answers the first answer without writing: read the task again.
      const now = await ledger.get({ id: req.taskId });
      if (now && now.tier === req.tier && !(await live())) return { ok: true, reason: null, state: res.state, rev: res.rev };
      if (now && now.tier !== task.tier && (await live())) {
        const undone = await ledger.setTier({ commandId: `${req.commandId}:undo`, taskId: req.taskId, actor, tier: task.tier, reason: stepText('undo-concurrent-run') });
        if (!undone.ok) return { ok: false, reason: 'run-started-value-kept', state: now.state, rev: now.rev };
      }
      return { ok: false, reason: 'task-has-live-run', state: task.state, rev: task.rev };
    },
    async setProject(req, ctx) {
      const task = await ledger.get({ id: req.taskId });
      if (!task) return { ok: false, reason: 'unknown-task', state: null, rev: null };
      const actor = ctx && ctx.principal.kind !== 'system' ? principalString(ctx.principal) : req.actor;
      const live = async (): Promise<boolean> => (await sessions.byTask({ taskId: task.id })).some((r) => ACTIVE_RUN_STATUSES.includes(r.status));
      if (await live()) return { ok: false, reason: 'task-has-live-run', state: task.state, rev: task.rev };
      const res = await ledger.setProject({ commandId: req.commandId, taskId: req.taskId, actor, project: req.project, reason: req.reason });
      if (!res.ok) return { ok: false, reason: res.reason, state: res.state, rev: res.rev };
      // A run may start between the check and the write: the value is put back when the ledger still allows it.
      if (await live()) {
        const undone = await ledger.setProject({ commandId: `${req.commandId}:undo`, taskId: req.taskId, actor, project: task.project ?? null, reason: stepText('undo-concurrent-run') });
        if (!undone.ok) return { ok: false, reason: 'run-started-value-kept', state: task.state, rev: task.rev };
        return { ok: false, reason: 'task-has-live-run', state: task.state, rev: task.rev };
      }
      return { ok: true, reason: null, state: res.state, rev: res.rev };
    },
    // ---- workers outside the dispatcher (dual-execution.md section 13): claim, submit, handback ----------------------------------
    async claim(req, ctx) {
      const task = await ledger.get({ id: req.taskId });
      if (!task) return refusedClaim('unknown-task');
      const actor = actorOf(req.actor, ctx);
      const who = callerClass(actor);
      // Who may claim for whom. A session claims for itself; a person is recorded by the owner or a coordinator; the owner only by the user.
      if (req.workerKind === 'session') {
        if (who === 'unknown') return refusedClaim('identity-required');
        if (who !== 'session' && who !== 'declared') return refusedClaim('claimer-must-be-a-session');
        if (req.workerId !== null) return refusedClaim('session-has-no-worker-id');
      } else if (req.workerKind === 'llm') {
        // A local model is driven by a session: the caller is that session and the label names the model.
        if (who === 'unknown') return refusedClaim('identity-required');
        if (who !== 'session' && who !== 'declared') return refusedClaim('claimer-must-be-a-session');
        if (req.workerId === null || !/^llm:\S{1,64}$/.test(req.workerId)) return refusedClaim('llm-id-invalid');
      } else if (req.workerKind === 'person') {
        if (who !== 'user' && who !== 'coordinator') return refusedClaim('not-owner');
        if (req.workerId === null || !/^person:\S{1,64}$/.test(req.workerId)) return refusedClaim('person-id-invalid');
      } else {
        if (who !== 'user') return refusedClaim('not-owner');
        if (req.workerId !== null && req.workerId !== 'owner') return refusedClaim('owner-id-invalid');
      }
      return claimCore(task, actor, req);
    },

    async handover(req, ctx) {
      const task = await ledger.get({ id: req.taskId });
      if (!task) return refusedClaim('unknown-task');
      const actor = actorOf(req.actor, ctx);
      const who = callerClass(actor);
      const owner = who === 'user' || who === 'coordinator';
      const toOwner = req.to === 'owner' || req.to === 'person:owner';
      if (!toOwner && !/^person:\S{1,64}$/.test(req.to)) return refusedClaim('person-id-invalid');
      const endId = `handover:${actor}:${req.commandId}:end`;
      const claimId = `handover:${req.commandId}`;
      const newClaim = (t: TaskView) => claimCore(t, actor, { commandId: claimId, workerKind: toOwner ? 'owner' : 'person', workerId: toOwner ? null : req.to, ttlSec: null, due: req.due, provider: 'other', model: 'unknown', account: null, host: '', cwd: '' });
      const externals = (await sessions.byTask({ taskId: task.id })).filter((r) => r.kind === 'external');
      const live = externals.find((r) => r.status === 'running');
      let giveBack: RunView | null = null;
      // What step 2 would refuse is checked before step 1, so a refusal never costs the claimer its run.
      const notEligible = await claimEligibility(task, actor, toOwner ? 'owner' : 'person', toOwner ? null : req.to);
      if (notEligible) return refusedClaim(notEligible);
      if (task.nextStep?.kind === 'review' && (await isOwnReview(task, actor, toOwner ? 'person:owner' : req.to))) return refusedClaim('self-review');
      const prevText = task.nextStep && 'text' in task.nextStep && task.nextStep.text ? `\n(next step before the handover: ${task.nextStep.text.split('\n')[0]!.slice(0, 300)})` : '';
      const note = stepText('handed-over', { subject: req.to, note: req.note.trim(), reason: prevText });
      const endIt = (r: RunView, usage: typeof req.usage = null) => sessions.endExternal({ commandId: endId, runId: r.id, outcome: 'next', result: { summary: note.split('\n')[0]!, text: note, artifact: null, ack: 'auto' } as never, usage });
      // Step 1 ends the old run. Its receipt is keyed by the command (and the caller), so a repeat gets the old answer and never touches a newer run.
      if (live) {
        const holds = mayAct(actor, live);
        if (!holds && !owner) return refusedClaim('not-claimer');
        if (toOwner && who !== 'user' && !holds) return refusedClaim('not-owner');
        // The numbers belong to the run's own worker: an owner ending someone else's run records none.
        const ended = await endIt(live, holds ? req.usage : null);
        if (!ended.run || ended.run.taskId !== task.id) return refusedClaim(ended.run ? 'command-id-reused' : 'no-claim');
        if (!ended.ended) return refusedClaim(`status-${ended.run.status}`);
        if (ended.run.status === 'ended') await applyRun(ended.run);
        giveBack = holds && !req.keepGrants ? live : null;
      } else {
        // No live run: a repeat after step 1 (the receipt exists), or the owner delegating a task that is ready.
        const last = externals[externals.length - 1];
        const probe = last ? await endIt(last, null) : null;
        // The stored answer of step 1 is a repeat of the same handover only when it is about this task and the run that is still the last one.
        const retry = probe?.ended === true && probe.run?.taskId === task.id && probe.run.id === last?.id;
        if (retry && probe?.run?.status === 'ended') await applyRun(probe.run);
        if (!retry && !owner) return refusedClaim('no-claim');
        if (!retry && toOwner && who !== 'user') return refusedClaim('not-owner');
      }
      const mid = (await ledger.get({ id: task.id })) as TaskView;
      // Step 2: the new run. The dispatcher skips the task (executor external) in between; a failure leaves it ready.
      // The old claim ended in step 1 whatever step 2 does, so its session grants are given back (or kept and listed) in every outcome: a refusal, and an exception too (a storage or ledger error).
      let claimed: Awaited<ReturnType<typeof newClaim>>;
      try {
        claimed = await newClaim(mid);
      } catch (e) {
        if (live) await claimGrants(task.id, live, giveBack !== null);
        throw e;
      }
      return live ? { ...claimed, grants: await claimGrants(task.id, live, giveBack !== null) } : claimed;
    },

    async submit(req, ctx) {
      const task = await ledger.get({ id: req.taskId });
      if (!task) return { ok: false, reason: 'unknown-task', state: null, rev: null };
      const actor = actorOf(req.actor, ctx);
      const found = await heldRun(task.id, actor);
      if ('reason' in found) {
        // A retry of a submit that went through: the run ended, so the answer is the same; an apply that stopped half-way is finished first.
        const last = (await sessions.byTask({ taskId: task.id })).filter((r) => r.kind === 'external').pop();
        if (found.reason === 'no-claim' && last && last.status === 'ended' && mayAct(actor, last)) {
          // Only the same command (same id) is a retry: its end receipt answers "ended"; a different submit finds no receipt and stays refused.
          const prior = await sessions.endExternal({ commandId: `submit:${last.id}:${req.commandId}`, runId: last.id, outcome: req.outcome, result: { summary: 'retry', text: 'retry', artifact: null, ack: 'auto' } as never, usage: null });
          if (prior.ended) {
            await applyRun(last);
            const again = (await ledger.get({ id: task.id })) as TaskView;
            return { ok: await wasApplied(task.id, last.id), reason: 'already-ended', state: again.state, rev: again.rev };
          }
        }
        return { ok: false, reason: found.reason, state: task.state, rev: task.rev };
      }
      const run = found.run;
      const reviewing = task.nextStep?.kind === 'review';
      if (req.outcome === 'result') {
        if (reviewing && req.verdict === null) return { ok: false, reason: 'verdict-required', state: task.state, rev: task.rev };
        if (!reviewing && req.verdict !== null) return { ok: false, reason: 'verdict-not-allowed', state: task.state, rev: task.rev };
      } else if (req.verdict !== null) return { ok: false, reason: 'verdict-not-allowed', state: task.state, rev: task.rev };
      if (reviewing && req.outcome === 'result') {
        if (await isOwnReview(task, run.claimedBy ?? actor, actorOfRun(run))) return { ok: false, reason: 'self-review', state: task.state, rev: task.rev };
        // The review artifact is registered here, with the verdict, before the result is applied; the apply registers the same command id and gets this one back.
        const reviewed = (task.nextStep as { resultArtifact: string }).resultArtifact;
        const art = await ledger.registerArtifact({ commandId: `artifact:${run.id}`, taskId: task.id, runId: run.id, kind: 'review', path: `run:${run.id}`, meta: { verdict: req.verdict, of: reviewed, notes: req.text, summary: req.summary || req.text.slice(0, 200) } });
        if (!art.ok) return { ok: false, reason: art.reason, state: task.state, rev: task.rev };
      }
      const text = req.text.trim();
      const summary = req.summary.trim() || text.split('\n')[0]!.slice(0, 200) || (req.outcome === 'result' ? 'done' : req.outcome);
      const result =
        req.outcome === 'result'
          ? { summary, text: text || summary, artifact: null, ack: req.ack, kind: req.resultKind }
          : req.outcome === 'next'
            ? { summary, text: text || summary, artifact: null, ack: 'auto' as const }
            : { reason: 'other' as const, retryable: false, detail: text || 'failed' };
      const ended = await sessions.endExternal({ commandId: `submit:${run.id}:${req.commandId}`, runId: run.id, outcome: req.outcome, result: result as never, usage: req.usage });
      if (!ended.run) return { ok: false, reason: 'no-claim', state: task.state, rev: task.rev };
      if (!ended.ended && ended.run.status !== 'ended') return { ok: false, reason: ended.run.status === 'lost' ? 'claim-lapsed' : ended.run.status === 'cancelled' ? 'claim-cancelled' : `status-${ended.run.status}`, state: task.state, rev: task.rev };
      const didApply = await applyRun(ended.run);
      const after = (await ledger.get({ id: task.id })) as TaskView;
      const applied = didApply || (await wasApplied(task.id, run.id));
      const grants = applied ? await claimGrants(task.id, run, !req.keepGrants) : undefined;
      // O2 (owner-card.md 4): a result without a conclusion line or evidence is accepted and gets a warning line in the thread (fail-open: the task must not stall at the end of a long run).
      if (applied && req.outcome === 'result' && !reviewing && req.resultKind !== 'progress') {
        const flaws = resultReportFlaws(text);
        if (flaws.length > 0) {
          try {
            await ledger.addThread({ commandId: `weak:${run.id}`, taskId: task.id, by: ACTOR, kind: 'system', text: stepText('result-report-weak', { subject: flaws.join(', ') }) });
          } catch {
            // The warning is a convenience; the owner card still shows what is missing.
          }
        }
      }
      return { ok: applied, reason: applied ? null : after.runId === run.id ? 'apply-pending' : `task-moved:${after.state}`, state: after.state, rev: after.rev, ...(grants ? { grants } : {}) };
    },

    async handback(req, ctx) {
      const task = await ledger.get({ id: req.taskId });
      if (!task) return { ok: false, reason: 'unknown-task', state: null, rev: null };
      const actor = actorOf(req.actor, ctx);
      const who = callerClass(actor);
      const owner = who === 'user' || who === 'coordinator';
      if (req.waitFor && (req.to === 'kim' || req.force)) return { ok: false, reason: 'wait-excludes-to-and-force', state: task.state, rev: task.rev };
      // Who a reminder is for is said, never read from the note (held-and-waiting.md, V26).
      if (req.waitFor?.kind === 'time' && req.note.trim() && !req.waitFor.for) return { ok: false, reason: 'wake-for-required', state: task.state, rev: task.rev };
      if (req.waitFor?.kind === 'time' && req.note.trim().length > 500) return { ok: false, reason: 'wait-note-too-long', state: task.state, rev: task.rev };
      if (req.waitFor?.kind === 'task' && req.waitFor.for) return { ok: false, reason: 'wait-on-invalid', state: task.state, rev: task.rev };
      if (req.waitFor?.for === 'owner' && !owner) return { ok: false, reason: 'wake-not-owner', state: task.state, rev: task.rev };
      if (req.to === 'kim' && !owner) return { ok: false, reason: 'not-owner', state: task.state, rev: task.rev };
      // A5: `assignTo` and the old `to: 'kim'` are two spellings of one step; a wait parks the task and so excludes both.
      if (req.assignTo && (req.to !== null || req.waitFor || !owner)) return { ok: false, reason: req.to !== null ? 'to-conflict' : req.waitFor ? 'wait-excludes-to-and-force' : 'not-owner', state: task.state, rev: task.rev };
      if (req.assignTo && req.assignTo.assignees !== null) {
        const flaw = assigneesFlaw(req.assignTo.assignees);
        if (flaw) return { ok: false, reason: `assignees-invalid:${flaw}`, state: task.state, rev: task.rev };
      }
      const externals = (await sessions.byTask({ taskId: task.id })).filter((r) => r.kind === 'external');
      let live = externals.find((r) => r.status === 'running');
      // A retry of a hand-back that already ended its run (same command id, whatever claim came after it) finishes that request and never acts on a newer run.
      let done: (typeof externals)[number] | undefined;
      for (const r of [...externals].reverse()) {
        if (r.status !== 'ended' && r.status !== 'cancelled') continue;
        if ((await sessions.endExternal({ commandId: `handback:${r.id}:${req.commandId}:end`, runId: r.id, outcome: 'next', result: { summary: 'retry', text: 'retry', artifact: null, ack: 'auto' } as never, usage: null })).ended && (owner || mayAct(actor, r))) {
          done = r;
          break;
        }
      }
      if (done) live = done;
      const resumed = !!done || !live;
      if (!live) {
        const last = externals[externals.length - 1];
        const left = last && (last.status === 'ended' || last.status === 'cancelled');
        // The end of the run was done by a handback (its end receipt exists; a cancelled run only for the owner): the retry finishes the apply and the executor step.
        const byHandback = left && (await sessions.endExternal({ commandId: `handback:${last.id}:${req.commandId}:end`, runId: last.id, outcome: 'next', result: { summary: 'retry', text: 'retry', artifact: null, ack: 'auto' } as never, usage: null })).ended;
        if (last && left && (owner || mayAct(actor, last)) && (byHandback || (owner && last.status === 'cancelled'))) live = last;
        else return { ok: false, reason: 'no-claim', state: task.state, rev: task.rev };
      }
      const waitFor = req.waitFor && req.waitFor.kind === 'task' && !req.waitFor.until ? { ...req.waitFor, until: iso(new Date(clock.now().getTime() + 86_400_000)) } : req.waitFor;
      if (waitFor && !resumed) {
        // Checked before the run ends: a wait the ledger would refuse must not cost the claim.
        const w = waitFor;
        if (w.until !== undefined && !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(w.until)) return { ok: false, reason: 'wait-on-invalid', state: task.state, rev: task.rev };
        if (w.kind === 'time') {
          const atText = String(w.on.at);
          const at = Date.parse(atText);
          if (Object.keys(w.on).join() !== 'at' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(atText) || !Number.isFinite(at)) return { ok: false, reason: 'wait-on-invalid', state: task.state, rev: task.rev };
          if (at <= clock.now().getTime()) return { ok: false, reason: 'wait-time-not-in-future', state: task.state, rev: task.rev };
        } else {
          if (Object.keys(w.on).join() !== 'mode' || (w.on.mode !== 'all' && w.on.mode !== 'any')) return { ok: false, reason: 'wait-on-invalid', state: task.state, rev: task.rev };
          const open = (await Promise.all(task.blockedBy.map((id) => ledger.get({ id })))).filter((t) => t && t.state !== 'done');
          if (open.length === 0) return { ok: false, reason: 'nothing-to-wait-for', state: task.state, rev: task.rev };
        }
      }
      const note = req.note.trim() || stepText('released-by', { subject: actor });
      const holds = mayAct(actor, live);
      if (resumed) {
        // the run is already ended or cancelled: finish the apply, then the executor step below
        await applyRun((await sessions.get({ runId: live.id })) ?? live);
      } else if (!holds) {
        if (!(req.force && owner)) return { ok: false, reason: 'not-claimer', state: task.state, rev: task.rev };
        // X8: the owner takes a run away from someone else: the run is cancelled and V10 puts the task back to `ready`.
        // With `assignTo` the run is ended like a hand-back instead (V7), because the end result is what carries the new assignees into the one ledger step.
        if (req.assignTo) {
          const ended = await sessions.endExternal({ commandId: `handback:${live.id}:${req.commandId}:end`, runId: live.id, outcome: 'next', result: { summary: note, text: note, artifact: null, ack: 'auto', assignTo: req.assignTo } as never, usage: null });
          if (ended.run && ended.run.status === 'ended') await applyRun(ended.run);
        } else {
          const cancelled = await sessions.cancel({ commandId: `handback:${live.id}:cancel`, runId: live.id, reason: `released-by:${actor}${req.note.trim() ? `: ${req.note.trim()}` : ''}` });
          if (cancelled.run) await applyRun(cancelled.run);
        }
      } else {
        const ended = await sessions.endExternal({ commandId: `handback:${live.id}:${req.commandId}:end`, runId: live.id, outcome: req.waitFor ? 'wait' : 'next', result: { summary: note, text: note, artifact: null, ack: 'auto', ...(waitFor ? { wait: { kind: waitFor.kind, /* the note comes back when the time does: V12 makes it the next step */ on: waitFor.kind === 'time' && req.note.trim() ? { ...waitFor.on, note: req.note.trim() } : waitFor.on, ...(waitFor.until ? { until: waitFor.until } : {}), ...(waitFor.label ? { label: waitFor.label } : {}) } } : {}), ...(waitFor?.for === 'owner' ? { assignTo: { assignees: [...DEFAULT_OWNERS] } } : req.assignTo ? { assignTo: req.assignTo } : {}) } as never, usage: req.usage });
        if (ended.run && ended.run.status === 'ended') await applyRun(ended.run);
      }
      let after = (await ledger.get({ id: task.id })) as TaskView;
      if (after.runId === live.id) return { ok: false, reason: 'apply-pending', state: after.state, rev: after.rev };
      if (req.to === 'kim') {
        // The executor is set whatever state the task landed in (it only decides who may start the task next); the note says why.
        const ex = await ledger.setExecutor({ commandId: `handback:${live.id}:exec`, taskId: task.id, actor, executor: 'kim', reason: stepText('handed-back-to-kim', { note: req.note.trim() }) });
        if (!ex.ok) return { ok: false, reason: `executor-not-set:${ex.reason}`, state: after.state, rev: after.rev };
        after = (await ledger.get({ id: task.id })) as TaskView;
      }
      if (req.waitFor && after.state !== 'waiting') return { ok: false, reason: `wait-refused:${after.state}`, state: after.state, rev: after.rev };
      return { ok: true, reason: null, state: after.state, rev: after.rev, grants: await claimGrants(task.id, live, !req.keepGrants && holds) };
    },
    async traceOutbox({ afterSeq, limit }) {
      return (await outbox.read(afterSeq, limit)) as never;
    },
    async traceAck({ uptoSeq }) {
      return { removed: await outbox.ack(uptoSeq) };
    },
  };

  return { handlers, tick, drain, flushRoundWindow, judgmentIdle: async () => void (await batch?.idle()) };
}

export { buildTaskContext, contextCap, CONTEXT_DEFAULT_CAP, CONTEXT_DEFAULT_ENTRIES, CONTEXT_MAX_FILES } from './run-context.js';
export type { TaskContextMeta, TaskContextInput } from './run-context.js';

export * from './audit.js';

