import { describe, expect, it } from 'vitest';
import { runnerV2Contract } from '../src/index.js';

describe('runner contract 2.0.0 (resident-runner.md, section 4)', () => {
  const hello = runnerV2Contract.commands.hello!;
  const sync = runnerV2Contract.commands.sync!;

  it('is module runner at version 2.0.0 with hello and sync, both repeatable by their own keys', () => {
    expect([runnerV2Contract.module, runnerV2Contract.version]).toEqual(['runner', '2.0.0']);
    expect(Object.keys(runnerV2Contract.commands).sort()).toEqual(['hello', 'sync']);
    expect(hello.naturallyIdempotent).toBe(true);
    expect(sync.naturallyIdempotent).toBe(true);
  });

  it('checks the machine id, the held runs and the slot count of a hello and a sync', () => {
    const ok = { machineId: 'mac', bundleVersion: '1', os: 'darwin', node: '22.15.1', maxRuns: 1 };
    expect(hello.req.safeParse(ok).success).toBe(true);
    expect(hello.req.safeParse({ ...ok, machineId: 'Mac' }).success).toBe(false);
    expect(hello.req.safeParse({ ...ok, runs: [{ runId: 'r', local: 'running', reportedSeq: 0 }] }).success).toBe(true);
    expect(hello.req.safeParse({ ...ok, runs: [{ runId: 'r', local: 'dead', reportedSeq: 0 }] }).success).toBe(false);
    expect(sync.req.safeParse({ machineId: 'mac', epoch: 1, freeSlots: 1 }).success).toBe(true);
    expect(sync.req.safeParse({ machineId: 'mac', epoch: 0, freeSlots: 1 }).success).toBe(false);
    expect(sync.req.safeParse({ machineId: 'mac', epoch: 1, freeSlots: 1, reports: [{ runId: 'r', seq: 0, kind: 'status', at: 't', body: {} }] }).success).toBe(false);
  });

  it('carries only MachineLink operations in a command, and always says whether a repeat is harmless', () => {
    const base = { id: 'c', runId: 'r', claimEpoch: 1, idempotent: false, payload: {} };
    const res = sync.res.parse({ commands: [{ ...base, op: 'spawnDetached' }], ackReports: { r: 3 }, drain: false });
    expect(res.commands[0]?.op).toBe('spawnDetached');
    expect(sync.res.safeParse({ commands: [{ ...base, op: 'rm' }], ackReports: {}, drain: false }).success).toBe(false);
    expect(sync.res.safeParse({ commands: [{ id: 'c', runId: null, op: 'status', claimEpoch: 1, payload: {} }], ackReports: {}, drain: false }).success).toBe(false);
  });
});
