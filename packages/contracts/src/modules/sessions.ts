import { z } from 'zod';
import { defineContract } from '../contract.js';
import { traceOutboxOps } from '../trace.js';
import { InstructionsSchema, ProfileContextSchema } from '../profile.js';
import { RunFailSchema, RunOutcomeKind, RunResultSchema, RunStatus, RunStep } from '../provider.js';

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
export const RunWorkspaceSchema = z.object({ plugin: z.string().min(1), options: z.record(z.string(), z.unknown()).default({}), project: z.string().nullable().default(null) });

export const RunView = z.object({
  id: z.string(),
  taskId: z.string().nullable(),
  taskRev: z.number().int(),
  runKey: z.string(),
  kind: z.enum(['work', 'judgment']),
  status: RunStatus,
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
  result: z.union([RunResultSchema, RunFailSchema]).nullable(),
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
  /** Whether the last status poll of the run's machine was answered. Null for a local run, or before the first poll of this server process. */
  linkState: z.enum(['reachable', 'unreachable']).nullable().default(null),
  /** When the machine last answered a status poll (this process's clock); null before the first answer. */
  lastSeenAt: z.string().nullable().default(null),
});
export type RunView = z.infer<typeof RunView>;

export const sessionsContract = defineContract({
  module: 'sessions',
  version: '1.0.0',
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
      req: z.object({ commandId: z.string(), runId: z.string(), reason: z.string() }),
      res: z.object({ run: RunView.nullable() }),
    },
    ...traceOutboxOps.commands,
  },
  queries: {
    get: { req: z.object({ runId: z.string() }), res: RunView.nullable() },
    active: { req: z.object({}).default({}), res: z.array(RunView) },
    byTask: { req: z.object({ taskId: z.string() }), res: z.array(RunView) },
    ...traceOutboxOps.queries,
  },
});

