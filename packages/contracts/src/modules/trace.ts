import { z } from 'zod';
import { defineContract } from '../contract.js';
import { TraceEventSchema, TraceKind } from '../trace.js';

export const traceContract = defineContract({
  module: 'trace',
  version: '1.0.0',
  commands: {
    /** Pulls every module outbox into the trace log. Cursor based, so replays are harmless. */
    pull: {
      req: z.object({}).default({}),
      res: z.object({ pulled: z.number().int() }),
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
        limit: z.number().int().min(1).max(5000).default(1000),
      }),
      res: z.array(TraceEventSchema),
    },
  },
});
