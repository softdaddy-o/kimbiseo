import { z } from 'zod';
import { ExecutorInput } from './ledger.js';
import { defineContract } from '../contract.js';
import { traceOutboxOps } from '../trace.js';

export const TickReport = z.object({
  /** Number of runs whose result was applied this round. */
  applied: z.number().int(),
  /** Number of runs started this round. */
  started: z.number().int(),
  /** Set when due work exists but nothing could be started (no provider, start failures). */
  stalled: z.string().nullable(),
});

export const dispatcherContract = defineContract({
  module: 'dispatcher',
  version: '1.5.0',
  commands: {
    /** One round. Every step uses deterministic command ids, so repeating a round is harmless. */
    tick: { req: z.object({}).default({}), res: TickReport, naturallyIdempotent: true },
    /**
     * V25 with a check the ledger cannot make: the executor of a task is refused while any run of the task is live (`task-has-live-run`).
     * The request goes to the ledger with the caller's principal as `actor`, so the owner check of the ledger applies to the caller and not to the dispatcher.
     */
    setExecutor: {
      req: z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), executor: ExecutorInput.nullable(), reason: z.string().default('') }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), state: z.string().nullable().default(null), rev: z.number().int().nullable().default(null) }),
    },
    /** V32 with the check the ledger cannot make: the tier of a task is refused while any run of the task is live (`task-has-live-run`). The caller's principal is the actor. */
    setTier: {
      req: z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), tier: z.enum(['small', 'large']), reason: z.string().default('') }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), state: z.string().nullable().default(null), rev: z.number().int().nullable().default(null) }),
    },
    /** V28 with the check the ledger cannot make: the project of a task is refused while any run of the task is live (`task-has-live-run`). The caller's principal is the actor. */
    setProject: {
      req: z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), project: z.string().min(1).nullable(), reason: z.string().default('') }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), state: z.string().nullable().default(null), rev: z.number().int().nullable().default(null) }),
    },
    ...traceOutboxOps.commands,
  },
  queries: {
    status: {
      req: z.object({}).default({}),
      res: z.object({
        activeRuns: z.number().int(),
        ready: z.number().int(),
        running: z.number().int(),
        /** Cross-module inconsistencies found by the last reconciliation step (09 4.14); the source of `saga.inconsistency_age`. */
        /** `taskId` is null for an unfinished chat assignment (S5): no task exists yet, and `assignmentId` names its intent row (1.1). */
        inconsistencies: z.array(z.object({ row: z.string(), taskId: z.string().nullable(), runId: z.string().nullable(), ageSec: z.number(), assignmentId: z.string().nullable().default(null) })).default([]),
        oldestInconsistencyAgeSec: z.number().nullable().default(null),
      }),
    },
    ...traceOutboxOps.queries,
  },
});
