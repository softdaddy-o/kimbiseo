import { z } from 'zod';
import { defineContract } from '../contract.js';
import { traceOutboxOps } from '../trace.js';

export const UsageRow = z.object({
  runId: z.string(),
  taskId: z.string().nullable(),
  account: z.string(),
  provider: z.string(),
  model: z.string(),
  input: z.number().int(),
  cachedInput: z.number().int(),
  output: z.number().int(),
  costUsd: z.number().nullable(),
  costBasis: z.enum(['reported', 'priced', 'none']),
  at: z.string(),
});
export type UsageRow = z.infer<typeof UsageRow>;

export const ReserveRes = z.object({
  allow: z.boolean(),
  account: z.string().nullable(),
  reservationId: z.string().nullable(),
  reasonCode: z.string(),
  retryAt: z.string().nullable(),
});

export const tokensContract = defineContract({
  module: 'tokens',
  version: '1.0.0',
  commands: {
    reserve: {
      req: z.object({
        commandId: z.string(),
        runKey: z.string(),
        taskId: z.string().nullable().default(null),
        provider: z.string(),
        tier: z.enum(['small', 'large']),
        estimate: z.number().int().min(0),
      }),
      res: ReserveRes,
    },
    record: {
      req: z.object({
        commandId: z.string(),
        runId: z.string(),
        taskId: z.string().nullable().default(null),
        reservationId: z.string().nullable().default(null),
        provider: z.string(),
        model: z.string(),
        account: z.string().default('default'),
        usage: z.object({ input: z.number().int(), cachedInput: z.number().int(), output: z.number().int(), costUsd: z.number().optional() }).nullable(),
      }),
      res: z.object({ ok: z.boolean(), recorded: z.boolean() }),
    },
    release: {
      req: z.object({ commandId: z.string(), reservationId: z.string() }),
      res: z.object({ ok: z.boolean() }),
    },
    ...traceOutboxOps.commands,
  },
  queries: {
    usage: {
      req: z.object({ runId: z.string().optional(), taskId: z.string().optional() }),
      res: z.array(UsageRow),
    },
    ...traceOutboxOps.queries,
  },
});
