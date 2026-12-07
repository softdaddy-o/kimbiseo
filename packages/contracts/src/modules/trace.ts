import { z } from 'zod';
import { defineContract } from '../contract.js';
import { TraceEventSchema, TraceKind } from '../trace.js';

export const traceContract = defineContract({
  module: 'trace',
  version: '1.2.0',
  commands: {
    /** Pulls every module outbox into the trace log. Cursor based, so replays are harmless. */
    pull: {
      req: z.object({}).default({}),
      res: z.object({ pulled: z.number().int() }),
      naturallyIdempotent: true,
    },
    /** Retention: drops the oldest events recorded before `olderThan`. Safe to repeat. */
    prune: {
      req: z.object({ olderThan: z.string() }),
      res: z.object({ removed: z.number().int() }),
      naturallyIdempotent: true,
    },
  },
  queries: {
    query: {
      req: z.object({
        taskId: z.string().optional(),
        runId: z.string().optional(),
        component: z.string().optional(),
        kind: TraceKind.optional(),
        /** Only events of this name (the windows of one hour are found this way). */
        name: z.string().optional(),
        /** Only events recorded at or after this time. */
        since: z.string().optional(),
        limit: z.number().int().min(1).max(5000).default(1000),
      }),
      res: z.array(TraceEventSchema),
    },
  },
});
