import { z } from 'zod';
import { defineContract } from '../contract.js';
import { traceOutboxOps } from '../trace.js';
import { InstructionsSchema, ProfileContextSchema } from '../profile.js';
import { RunConflictResultSchema, RunFailSchema, RunOutcomeKind, RunResultSchema, RunStatus, RunStep } from '../provider.js';
import { MadeUnitSchema, OwnedUnitSchema } from '../vcs-conflicts.js';

export const RunSpecSchema = z.object({
  prompt: z.string(),
  cwd: z.string(),
  model: z.string(),
  profile: z.string(),
  guards: z.object({
    hooks: z.array(z.string()),
    allowTools: z.array(z.string()),
    denyCommands: z.array(z.string()),
    allowModels: z.array(z.string()),
  }),
  timeoutSec: z.number().int().min(1),
  runId: z.string(),
  effort: z.string().optional(),
  resumeSessionId: z.string().optional(),
  role: z.enum(['worker', 'judgment']).optional(),
  instructions: InstructionsSchema.optional(),
  context: ProfileContextSchema.optional(),
  schema: z.record(z.string(), z.unknown()).optional(),
  startBudget: z.number().int().min(1).optional(),
  /** What the dispatcher added to the prompt from the task's thread and files (MG3): sizes only, recorded in `sessions.run.context`. */
  taskContext: z.object({ entries: z.number().int(), artifacts: z.number().int(), bytes: z.number().int(), cap: z.number().int(), truncated: z.boolean() }).optional(),
});

/** Where a run starts: a workspace plugin id with the options of its `machines.json` entry (core 4.15.1). */
export const RunWorkspaceSchema = z.object({ plugin: z.string().min(1), options: z.record(z.string(), z.unknown()).default({}), project: z.string().nullable().default(null), /** The units the task owns on this machine (vcs-conflicts.md 5); the dispatcher fills it. */ units: z.array(OwnedUnitSchema).optional() });

/** Who works an `external` run (dual-execution.md section 13): a local `session`, an outside `person` or the `owner`. */
export const WorkerKind = z.enum(['session', 'person', 'owner', 'llm']);
export type WorkerKind = z.infer<typeof WorkerKind>;

/** Why a run was cancelled when the cause is not a failure of the run to start (occupancy-u8-workarounds.md item 3). Null: no such cause; the run counts as a failed start if it never started. */
export const RunEndCause = z.enum(['workspace-busy', 'workspace-lease-ended', 'start-refused']);
export type RunEndCause = z.infer<typeof RunEndCause>;

export const RunView = z.object({
  id: z.string(),
  taskId: z.string().nullable(),
  taskRev: z.number().int(),
  runKey: z.string(),
  /** `external`: a run with no process, held by a worker outside the dispatcher (a lease for a session, none for a person or the owner). */
  kind: z.enum(['work', 'judgment', 'external']),
  status: RunStatus,
  /** The principal string that opened an `external` run and may renew, submit and hand it back; null for the other kinds. */
  claimedBy: z.string().nullable().default(null),
  /** Who works an `external` run; null for `work` and `judgment` (the worker is then `kimbiseo`, see `workerOf`). */
  workerKind: WorkerKind.nullable().default(null),
  /** Stored only for `person` (`person:<name>`) and `owner`; null for a `session` run (its id is `claimedBy`) and for the process kinds. */
  workerId: z.string().nullable().default(null),
  /** The lease of an `external` run in seconds (a session); null for a person, the owner and the process kinds. The expiry is `heartbeatAt` plus this, derived. */
  leaseTtlSec: z.number().int().nullable().default(null),
  /** The time a person or owner run is expected to be done (reports mark it `overdue` after it); null for none. Never acted on. */
  due: z.string().nullable().default(null),
  provider: z.string(),
  model: z.string(),
  profile: z.string(),
  account: z.string().nullable(),
  reservationId: z.string().nullable(),
  runDir: z.string(),
  /** Pid of the supervising wrapper. */
  pid: z.number().int().nullable(),
  childPid: z.number().int().nullable(),
  /** Start time of the wrapper as recorded from evidence; null when it could not be established. */
  bornAt: z.string().nullable(),
  childBornAt: z.string().nullable(),
  attempt: z.number().int(),
  outcome: RunOutcomeKind.nullable(),
  /** Result object for `result` outcomes, failure object for `fail`/`invalid`/`lost`. */
  result: z.union([RunResultSchema, RunFailSchema, RunConflictResultSchema]).nullable(),
  usage: z.object({ input: z.number(), cachedInput: z.number(), output: z.number(), costUsd: z.number().optional() }).nullable(),
  modelsUsed: z.array(z.string()),
  sessionId: z.string().nullable(),
  reservedAt: z.string(),
  startedAt: z.string().nullable(),
  heartbeatAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  /** The linked machine the run was placed on (chosen once at reserve time); null for the local machine. */
  machine: z.string().nullable().default(null),
  /** Where a run on a linked machine is in its steps; null for a local run. */
  step: RunStep.nullable().default(null),
  /** A cancel was asked for a run that cannot be confirmed stopped yet (a linked machine); the run is cancelled only when a reachable status shows it gone. */
  pendingCancel: z.boolean().default(false),
  /** Stored with the cancel: a cancel that is not a failed start (the workspace was taken, the ledger refused the start). Null otherwise. */
  endCause: RunEndCause.nullable().default(null),
  /** Where the run works, from its own start record: the workspace plugin, the project and the units the task owned when it started (vcs-conflicts.md 5). Null for a run with no workspace. */
  workspace: z.object({ plugin: z.string(), project: z.string().nullable(), units: z.array(OwnedUnitSchema).default([]), /** The units the run worked in, written when the run ends (`inspect`); the dispatcher registers the ones with files for the task (vcs-conflicts.md 5). */ made: z.array(MadeUnitSchema).default([]) }).nullable().default(null),
  /** Whether the last status poll of the run's machine was answered. Null for a local run, or before the first poll of this server process. */
  linkState: z.enum(['reachable', 'unreachable']).nullable().default(null),
  /** When the machine last answered a status poll (this process's clock); null before the first answer. */
  lastSeenAt: z.string().nullable().default(null),
});
export type RunView = z.infer<typeof RunView>;

/** The worker of any run as (kind, id): `kimbiseo` for a run the dispatcher started (id: the run id), else the stored worker of the `external` run. */
export const workerOf = (run: Pick<RunView, 'id' | 'kind' | 'claimedBy' | 'workerKind' | 'workerId'>): { kind: 'kimbiseo' | WorkerKind; id: string } =>
  run.kind !== 'external' ? { kind: 'kimbiseo', id: run.id } : run.workerKind === 'session' || run.workerKind === null ? { kind: 'session', id: run.claimedBy ?? run.id } : { kind: run.workerKind, id: run.workerId ?? run.id };

/**
 * The actor reference of a run (assignee-model.md 1.3): `kimbiseo:<profile>` for a run the dispatcher started, `session:<guid>`, `llm:<label>`, `person:<name>`, or `person:owner`.
 * One reading for the review rule, the listings and the screens; nothing of it is stored.
 */
export const actorOfRun = (run: Pick<RunView, 'id' | 'kind' | 'claimedBy' | 'workerKind' | 'workerId' | 'profile'>): string =>
  run.kind !== 'external'
    ? `kimbiseo:${run.profile}`
    : run.workerKind === 'owner'
      ? 'person:owner'
      : run.workerKind === 'person' || run.workerKind === 'llm'
        ? (run.workerId ?? run.id)
        : `session:${run.claimedBy ? run.claimedBy.slice(run.claimedBy.indexOf(':') + 1) : run.id}`;

/** The `--by` filter of the listings: `kim` (the dispatcher), `elsewhere` (every other actor), `<kind>:*` (every actor of a kind), or one actor (its reference, or the worker id the listings print). */
export const runMatchesBy = (run: Pick<RunView, 'id' | 'kind' | 'claimedBy' | 'workerKind' | 'workerId' | 'profile'>, by: string): boolean =>
  by === 'kim' ? run.kind !== 'external' : by === 'elsewhere' ? run.kind === 'external' : by.endsWith(':*') ? actorOfRun(run).startsWith(by.slice(0, -1)) : actorOfRun(run) === by || workerOf(run).id === by;

export const RunLanding = z.object({ runId: z.string(), state: z.enum(['fetched', 'rejected', 'unknown']), sha: z.string().nullable(), ref: z.string().nullable(), reasons: z.array(z.string()) });
export type RunLanding = z.infer<typeof RunLanding>;

export const sessionsContract = defineContract({
  module: 'sessions',
  version: '1.10.0',
  commands: {
    reserveRun: {
      req: z.object({
        commandId: z.string(),
        runKey: z.string(),
        taskId: z.string().nullable(),
        taskRev: z.number().int(),
        provider: z.string(),
        model: z.string(),
        profile: z.string(),
        account: z.string().nullable().default(null),
        reservationId: z.string().nullable().default(null),
        attempt: z.number().int().min(1),
        /** `judgment` for a run of the judgment batch (no task); every other run is `work`. */
        kind: z.enum(['work', 'judgment']).default('work'),
        spec: RunSpecSchema,
        workspace: RunWorkspaceSchema.nullable().default(null),
        /** The linked machine the dispatcher placed the run on; absent or null means the local machine. Stored once and never changed. */
        machine: z.string().nullable().default(null),
      }),
      res: z.object({
        run: RunView,
        created: z.boolean(),
        /** Set when no run was made because the task already has a live run (any machine); `run` is then that run and `created` is false. */
        refused: z.literal('task-has-live-run').optional(),
      }),
    },
    /**
     * Launches the supervising wrapper and waits for its receipt. For a run on a linked machine it finishes staging and the spawn call and
     * returns `ok: true` with the run in any live status (the receipt arrives through the status poll); a failed staging returns `ok: false`
     * with the run `lost`.
     */
    start: {
      req: z.object({ commandId: z.string(), runId: z.string() }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), run: RunView }),
    },
    /**
     * Converges the run row with the files in the run folder (receipt, heartbeat, exit file) and the
     * liveness of the wrapper. This is also the re-attach step after a restart. Safe to repeat.
     */
    refresh: {
      req: z.object({ runId: z.string() }),
      res: z.object({ run: RunView.nullable() }),
      naturallyIdempotent: true,
    },
    cancel: {
      req: z.object({ commandId: z.string(), runId: z.string(), reason: z.string(), cause: RunEndCause.optional() }),
      res: z.object({ run: RunView.nullable() }),
    },
    /**
     * Opens a run of kind `external` (no process): one transaction that refuses when the task has a live run of any kind, returns the claimer's own live run
     * when there is one (a repeat), and otherwise inserts the row `running`. `runKey` is chosen by the caller. A session run has a lease (`leaseTtlSec`);
     * a person or owner run has none (null) and an optional `due` time that only reports read.
     */
    openExternal: {
      req: z.object({
        commandId: z.string(),
        runKey: z.string(),
        taskId: z.string(),
        taskRev: z.number().int(),
        claimedBy: z.string().min(1),
        workerKind: WorkerKind,
        workerId: z.string().min(1).nullable().default(null),
        provider: z.string().default('other'),
        model: z.string().default('unknown'),
        account: z.string().nullable().default(null),
        leaseTtlSec: z.number().int().min(300).max(86_400).nullable(),
        due: z.string().nullable().default(null),
        host: z.string().default(''),
        cwd: z.string().default(''),
      }),
      res: z.object({ run: RunView, created: z.boolean(), refused: z.enum(['task-has-live-run', 'run-key-used']).optional() }),
    },
    /** Renews the lease of every live `external` run whose `claimedBy` is the principal (only runs that have a lease). */
    touch: { req: z.object({ claimedBy: z.string().min(1) }), res: z.object({ renewed: z.number().int() }), naturallyIdempotent: true },
    /** Ends a live `external` run: the one advance from `running` (the first of a submit and a lapse wins). */
    endExternal: {
      req: z.object({
        commandId: z.string(),
        runId: z.string(),
        outcome: RunOutcomeKind,
        result: z.union([RunResultSchema, RunFailSchema]).nullable().default(null),
        usage: z.object({ input: z.number(), cachedInput: z.number(), output: z.number(), costUsd: z.number().optional() }).nullable().default(null),
      }),
      res: z.object({ run: RunView.nullable(), ended: z.boolean() }),
    },
    ...traceOutboxOps.commands,
  },
  queries: {
    get: { req: z.object({ runId: z.string() }), res: RunView.nullable() },
    /** Live runs, oldest first. Filters: `kinds` (run kinds), `workerKind` and `workerId` (the worker of `workerOf`: a session matches by `claimedBy`). */
    active: {
      req: z.object({ kinds: z.array(z.enum(['work', 'judgment', 'external'])).min(1).optional(), workerKind: z.enum(['kimbiseo', 'session', 'person', 'llm', 'owner']).optional(), workerId: z.string().min(1).optional() }).default({}),
      res: z.array(RunView),
    },
    byTask: { req: z.object({ taskId: z.string() }), res: z.array(RunView) },
    /** The work of the task's runs that is not on the base branch (roadmap.md, Landing), oldest run first; asked of each run's workspace plugin. */
    pendingLandings: { req: z.object({ taskId: z.string() }), res: z.array(RunLanding) },
    ...traceOutboxOps.queries,
  },
});

