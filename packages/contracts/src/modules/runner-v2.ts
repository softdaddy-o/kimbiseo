import { z } from 'zod';
import { defineContract } from '../contract.js';

// What a resident runner and the server say to each other (docs/architecture/resident-runner.md, sections 3 and 4).
// The runner always calls; the server never calls into a machine. Both calls are repeatable: a result is keyed by its
// command id and a report by its run and sequence number, so a call repeated after a cut connection changes nothing.
// File transfer (`/blobs`, output chunks, `/bundle`) is plain HTTP, not a module call.
//
// This file stands next to the first form (`runner.ts`, used by the old `apps/runner`) until the runner program is rewritten
// (step 3 of the order of work); then the first form is deleted and this one is renamed `runnerContract`.

/** The MachineLink operations a command can carry (the methods of the `MachineLink` contract). */
export const RunnerOp = z.enum(['put', 'get', 'exec', 'spawnDetached', 'status', 'stop', 'removeRun']);
export type RunnerOp = z.infer<typeof RunnerOp>;

/** The machine id: the key of its entry in machines.json. */
export const MachineId = z.string().regex(/^[a-z0-9-]{1,40}$/);

/** Where a run is on the machine, from the runner's own files (resident-runner.md, section 4, local run states). */
export const RunnerLocalState = z.enum(['staged', 'launching', 'running', 'exited', 'reported', 'removed']);

export const RunnerHeldRun = z.object({ runId: z.string().min(1), local: RunnerLocalState, reportedSeq: z.number().int().min(0) });

export const RunnerCommand = z.object({
  id: z.string().min(1),
  runId: z.string().nullable(),
  op: RunnerOp,
  /** The command is already `claimed` for this epoch when the runner receives it. */
  claimEpoch: z.number().int().min(1),
  /** Whether a repeat has the same effect as one run; the server never hands a non-idempotent command out twice. */
  idempotent: z.boolean(),
  payload: z.record(z.string(), z.unknown()),
});
export type RunnerCommand = z.infer<typeof RunnerCommand>;

export const RunnerCommandResult = z.object({
  commandId: z.string().min(1),
  ok: z.boolean(),
  /** Up to 64 KB; a larger result is uploaded as a blob and named here by its hash. */
  result: z.record(z.string(), z.unknown()).optional(),
  error: z.object({ kind: z.enum(['failed', 'unreachable', 'expired']), message: z.string().max(500) }).optional(),
});
export type RunnerCommandResult = z.infer<typeof RunnerCommandResult>;

/** What the machine says about a run. `seq` grows by 1 per run; the server keeps the highest contiguous one. */
export const RunnerReport = z.object({
  runId: z.string().min(1),
  seq: z.number().int().min(1),
  kind: z.enum(['status', 'exit', 'output']),
  /** The machine's clock; compared on the machine only. */
  at: z.string(),
  body: z.record(z.string(), z.unknown()),
});
export type RunnerReport = z.infer<typeof RunnerReport>;

export const runnerV2Contract = defineContract({
  module: 'runner',
  version: '2.0.0',
  commands: {
    /** Start: the runner says what it is and which runs it holds. Raises the machine's epoch by 1. */
    hello: {
      req: z.object({
        machineId: MachineId,
        bundleVersion: z.string().min(1),
        os: z.string().min(1),
        node: z.string().min(1),
        executables: z.record(z.string(), z.string()).default({}),
        maxRuns: z.number().int().min(1).max(64),
        runs: z.array(RunnerHeldRun).default([]),
      }),
      res: z.object({
        epoch: z.number().int().min(1),
        serverTime: z.string(),
        bundle: z.object({ version: z.string(), sha256: z.string().regex(/^[0-9a-f]{64}$/) }),
      }),
      naturallyIdempotent: true,
    },
    /** The long poll: results and reports go up, claimed commands come down. The server may hold the call up to 25 seconds. */
    sync: {
      req: z.object({
        machineId: MachineId,
        epoch: z.number().int().min(1),
        results: z.array(RunnerCommandResult).default([]),
        reports: z.array(RunnerReport).default([]),
        freeSlots: z.number().int().min(0).max(64),
      }),
      res: z.object({
        commands: z.array(RunnerCommand),
        /** Per run, the highest contiguous report `seq` the server has stored. */
        ackReports: z.record(z.string(), z.number().int().min(0)),
        drain: z.boolean(),
      }),
      naturallyIdempotent: true,
    },
  },
  queries: {},
});
