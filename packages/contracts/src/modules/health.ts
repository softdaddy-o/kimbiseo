import { z } from 'zod';
import { defineContract } from '../contract.js';

export const HealthLevel = z.enum(['green', 'yellow', 'red', 'unknown']);
export type HealthLevel = z.infer<typeof HealthLevel>;

export const HealthReason = z.object({
  traceSeq: z.number().int().optional(),
  taskId: z.string().optional(),
  runId: z.string().optional(),
  leaseId: z.string().optional(),
  directiveId: z.string().optional(),
  /** A short human sentence for reasons that have no id (for example "no backup yet"). */
  note: z.string().optional(),
});

export const HealthScoreSignal = z.object({
  id: z.string(),
  module: z.string(),
  value: z.number().nullable(),
  unit: z.string(),
  level: HealthLevel,
  thresholds: z.object({ yellow: z.number(), red: z.number(), direction: z.enum(['above', 'below']) }),
  window: z.string(),
  /** Up to 20 problem events, tasks or runs that crossed the threshold. */
  reasons: z.array(HealthReason).max(20),
  /** Why the signal is `unknown`, or the way it was measured when that is not obvious. */
  note: z.string().nullable().default(null),
  /** True when this build, this provider or the settings make the signal impossible to measure. Not a fault: it never ages into yellow. */
  unavailable: z.boolean().default(false),
  computedAt: z.string(),
});
export type HealthScoreSignal = z.infer<typeof HealthScoreSignal>;

export const HealthModuleReport = z.object({ level: HealthLevel, score: z.number().nullable(), signals: z.array(HealthScoreSignal) });

export const HealthReport = z.object({
  overall: z.object({ level: HealthLevel, score: z.number().nullable() }),
  modules: z.record(z.string(), HealthModuleReport),
  computedAt: z.string(),
});
export type HealthReport = z.infer<typeof HealthReport>;

/** Read only: the score is derived every time, nothing is stored (core 4.9). */
export const healthContract = defineContract({
  module: 'health',
  version: '1.0.0',
  commands: {},
  queries: {
    report: { req: z.object({}).default({}), res: HealthReport },
    signal: { req: z.object({ id: z.string() }), res: HealthScoreSignal.nullable() },
  },
});
