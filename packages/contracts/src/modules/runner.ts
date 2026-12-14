import { z } from 'zod';
import { defineContract } from '../contract.js';
import { RunView, sessionsContract } from './sessions.js';

// What a remote runner (`apps/runner`, core section 9) and the server say to each other.
// The runner always asks; the server never calls into a machine. Every call carries the runner id, so
// the server knows which runner answers for the liveness of a run (`runs.host`).
//
// Status: first form, written with the runner (M7) before the server side exists (M4). The M4 server owner
// adopts it or replaces it; the runner only depends on this file.

/** A run the server wants started on the runner's machine: the same fields `sessions.reserveRun` takes. */
export const RunAssignment = sessionsContract.commands.reserveRun!.req.omit({ commandId: true, machine: true });

export const RunnerLiveness = z.enum(['alive', 'dead', 'unknown']);

export const runnerContract = defineContract({
  module: 'runner',
  version: '1.0.0',
  commands: {
    /** The runner says it is up. Safe to repeat; the server keeps the last time as the connection evidence. */
    hello: {
      req: z.object({ commandId: z.string(), runnerId: z.string().min(1), machineId: z.string().min(1) }),
      res: z.object({ ok: z.boolean() }),
    },
    /** The runner asks for work. The answer also lists the runs the server wants cancelled. */
    claim: {
      req: z.object({ commandId: z.string(), runnerId: z.string().min(1), max: z.number().int().min(0).max(64) }),
      res: z.object({ assignments: z.array(RunAssignment), cancel: z.array(z.string()) }),
    },
    /** The wrapper of a run came up (receipt.json). */
    receipt: {
      req: z.object({ commandId: z.string(), runnerId: z.string().min(1), run: RunView }),
      res: z.object({ ok: z.boolean() }),
    },
    /** The run is alive according to the machine's own pid and start time check. `unknown` is "could not decide", never "dead". */
    heartbeat: {
      req: z.object({ runnerId: z.string().min(1), runId: z.string(), liveness: RunnerLiveness, at: z.string() }),
      res: z.object({ ok: z.boolean() }),
      naturallyIdempotent: true,
    },
    /** The run is over (ended, lost or cancelled), with what the run folder holds. */
    result: {
      req: z.object({ commandId: z.string(), runnerId: z.string().min(1), run: RunView }),
      res: z.object({ ok: z.boolean() }),
    },
  },
  queries: {},
});
