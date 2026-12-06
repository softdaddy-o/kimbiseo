import { z } from 'zod';
import { defineContract } from '../contract.js';

/** What the resident server reports about itself (`kim status`, health checks, the upgrade check). */
export const ServerInfo = z.object({
  pid: z.number().int(),
  version: z.string(),
  startedAt: z.string(),
  home: z.string(),
  /** Rounds run since start, and how many of them threw. */
  rounds: z.number().int(),
  roundErrors: z.number().int(),
  lastRoundAt: z.string().nullable(),
  lastRoundMs: z.number().nullable(),
  /** 95th percentile of the last 200 round durations; null before the first round. */
  roundP95Ms: z.number().nullable(),
  lastRoundError: z.string().nullable(),
  /** True while the server accepts no new runs (a manual upgrade is in progress). */
  draining: z.boolean(),
});
export type ServerInfo = z.infer<typeof ServerInfo>;

/** The module the resident server itself implements: control and metrics, never task data. */
export const serverContract = defineContract({
  module: 'server',
  version: '1.0.0',
  commands: {
    /** Asks for a round soon (a client just wrote something). Harmless to repeat. */
    wake: { req: z.object({}).default({}), res: z.object({ ok: z.literal(true) }), naturallyIdempotent: true },
    /** Stops starting new runs; running runs keep going and a new server re-attaches to them. */
    drain: { req: z.object({ commandId: z.string() }), res: z.object({ ok: z.literal(true) }) },
    /** Stops the server after the current round. Running runs are not killed. */
    stop: { req: z.object({ commandId: z.string() }), res: z.object({ ok: z.literal(true) }) },
  },
  queries: {
    info: { req: z.object({}).default({}), res: ServerInfo },
  },
});
