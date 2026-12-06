import { z } from 'zod';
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
  version: '1.0.0',
  commands: {
    /** One round. Every step uses deterministic command ids, so repeating a round is harmless. */
    tick: { req: z.object({}).default({}), res: TickReport, naturallyIdempotent: true },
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
        inconsistencies: z.array(z.object({ row: z.string(), taskId: z.string(), runId: z.string().nullable(), ageSec: z.number() })).default([]),
        oldestInconsistencyAgeSec: z.number().nullable().default(null),
      }),
    },
    ...traceOutboxOps.queries,
  },
});
