import { z } from 'zod';
import { defineContract } from '../contract.js';
import { ModelPermission } from '../models.js';
import { traceOutboxOps } from '../trace.js';

const isoTime = z.string().refine((s) => !Number.isNaN(Date.parse(s)), { message: 'must be a time like 2030-01-01T00:00:00Z' });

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

/** The state of one window of one account, as the decision sees it. */
export const WindowStatus = z.object({
  kind: z.string(),
  /** `measured`: a usable value. `bound`: too old, but its reset time is ahead, so it serves as a lower bound. `stale`: too old, no reset time. `reset`: its window has reset. `none`: never measured. */
  state: z.enum(['measured', 'bound', 'stale', 'reset', 'none']),
  usedPct: z.number().nullable(),
  resetAt: z.string().nullable(),
  source: z.string().nullable(),
  observedAt: z.string().nullable(),
  /** Reserved (held) tokens as a percent of the window. */
  heldPct: z.number(),
  /** Percent of the window still available under `ceilingPct`, never below 0. Null when not measured. */
  headroomPct: z.number().nullable(),
});

export const AccountStatus = z.object({
  account: z.string(),
  provider: z.string(),
  status: z.enum(['available', 'limited', 'disabled']),
  ceilingPct: z.number(),
  windows: z.array(WindowStatus),
});
export type AccountStatus = z.infer<typeof AccountStatus>;

export const tokensContract = defineContract({
  module: 'tokens',
  version: '1.1.0',
  commands: {
    reserve: {
      req: z.object({
        commandId: z.string(),
        runKey: z.string(),
        taskId: z.string().nullable().default(null),
        provider: z.string(),
        tier: z.enum(['small', 'large']),
        estimate: z.number().int().min(0),
        /** Accounts that must not be used (for example the author of the work under review). */
        excludeAccounts: z.array(z.string()).default([]),
        /** The model the run will use. With `allowModels` it is checked (core 4.15.6). */
        model: z.string().optional(),
        project: z.string().nullable().default(null),
        allowModels: z.array(ModelPermission).optional(),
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
    /**
     * Puts a measurement of an account window in (core 4.15.15). It converges derived state from an outside fact,
     * and the merge rule (4.15.16) makes a replay harmless, so it carries no commandId.
     */
    observe: {
      naturallyIdempotent: true,
      req: z.object({
        account: z.string(),
        kind: z.string().min(1),
        usedPct: z.number().min(0).max(100),
        resetAt: isoTime.nullable().default(null),
        source: z.string().min(1),
        /** When it was measured. Defaults to now. */
        at: isoTime.optional(),
      }),
      res: z.object({ ok: z.boolean(), applied: z.boolean(), reason: z.enum(['applied', 'older', 'future', 'unknown-account']) }),
    },
    /** Reads the account's windows through a usage reader (core 4.15.16) and merges them like `observe`. */
    refresh: {
      naturallyIdempotent: true,
      req: z.object({ account: z.string() }),
      res: z.object({
        ok: z.boolean(),
        reader: z.string().nullable(),
        read: z.number().int(),
        applied: z.number().int(),
        reason: z.enum(['ok', 'unknown-account', 'no-reader', 'failed', 'empty']),
      }),
    },
    ...traceOutboxOps.commands,
  },
  queries: {
    usage: {
      req: z.object({ runId: z.string().optional(), taskId: z.string().optional() }),
      res: z.array(UsageRow),
    },
    status: {
      req: z.object({ account: z.string().optional() }),
      res: z.array(AccountStatus),
    },
    /** The post-run check: which of the models a run really used were not allowed (core 4.15.6). */
    checkModels: {
      req: z.object({
        models: z.array(z.string()),
        taskId: z.string().nullable().default(null),
        project: z.string().nullable().default(null),
        allowModels: z.array(ModelPermission),
      }),
      res: z.object({ violations: z.array(z.object({ model: z.string(), reason: z.string() })) }),
    },
    ...traceOutboxOps.queries,
  },
});
