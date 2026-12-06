import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ContractError,
  defineContract,
  findNodeProcessesByCommandLine,
  killTree,
  monotonicClock,
  pidExists,
  processState,
  processStartTime,
  redact,
  selfBornAt,
} from '@kimbiseo/contracts';

describe('contracts', () => {
  it('refuses a command that has no commandId', () => {
    expect(() =>
      defineContract({ module: 'x', version: '1.0.0', commands: { bad: { req: z.object({ n: z.number() }), res: z.object({}) } }, queries: {} }),
    ).toThrow(ContractError);
  });
});

describe('utilities', () => {
  it('never repeats a millisecond on the monotonic clock', () => {
    const c = monotonicClock({ now: () => new Date('2030-01-01T00:00:00.000Z') });
    const times = [c.now().getTime(), c.now().getTime(), c.now().getTime()];
    expect(new Set(times).size).toBe(3);
  });

  it('masks secret keys and token-like values', () => {
    expect(redact({ password: 'p', nested: { text: 'use sk-aaaaaaaaaaaaaaaaaaaaaaaa now' }, ok: 1 })).toEqual({
      password: '[redacted]',
      nested: { text: 'use [redacted] now' },
      ok: 1,
    });
  });
});

describe('process helpers', () => {
  it('knows its own process is alive and a made-up pid is dead', async () => {
    expect(pidExists(process.pid)).toBe(true);
    expect(await processState(process.pid, await selfBornAt())).toBe('alive');
    expect(await processState(2 ** 22 - 3, null)).toBe('dead');
    // Without a recorded start time a live pid is not verified: unknown, never alive and never dead.
    expect(await processState(process.pid, null)).toBe('unknown');
  });

  it('treats a pid with a different start time as a different process', async () => {
    const born = await processStartTime(process.pid);
    expect(born).not.toBeNull();
    expect(await processState(process.pid, (born as number) - 3_600_000)).toBe('dead');
  });

  it('finds a runtime process by command line token and ends it by pid', async (ctx) => {
    // Listing processes needs permission that some sandboxes withhold; without it there is nothing to test.
    if ((await findNodeProcessesByCommandLine('kbprobe')) === null) ctx.skip();
    const token = `kbtoken${Date.now().toString(36)}`;
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)', token], { windowsHide: true, stdio: 'ignore' });
    try {
      let found = await findNodeProcessesByCommandLine(token);
      for (let i = 0; i < 40 && !found?.length; i++) {
        await new Promise((r) => setTimeout(r, 250));
        found = await findNodeProcessesByCommandLine(token);
      }
      expect(found?.map((f) => f.pid)).toContain(child.pid);
      expect(killTree(child.pid as number)).toBe(true);
      await new Promise<void>((r) => child.once('exit', () => r()));
      expect(pidExists(child.pid as number)).toBe(false);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  });
});

describe('finding a process by its command line', () => {
  it('does not match a longer argument that starts with the same text', async () => {
    const { spawn } = await import('node:child_process');
    const { findNodeProcessesByCommandLine, killTree } = await import('@kimbiseo/contracts');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', '--', 'kbprefix-10000'], { stdio: 'ignore', windowsHide: true });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const hit = await findNodeProcessesByCommandLine('kbprefix-10000');
      if (hit === null) return; // the process list is not readable here
      expect(hit.map((p) => p.pid)).toContain(child.pid);
      expect(await findNodeProcessesByCommandLine('kbprefix-1000')).toEqual([]);
    } finally {
      killTree(child.pid as number);
    }
  });

  it('matches a path that contains a space, and still refuses a longer path that starts the same', async () => {
    const { spawn } = await import('node:child_process');
    const { findNodeProcessesByCommandLine, killTree } = await import('@kimbiseo/contracts');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', '--', 'kb dir/run-1000'], { stdio: 'ignore', windowsHide: true });
    try {
      await new Promise((r) => setTimeout(r, 300));
      const hit = await findNodeProcessesByCommandLine('kb dir/run-1000');
      if (hit === null) return; // the process list is not readable here
      expect(hit.map((p) => p.pid)).toContain(child.pid);
      expect(await findNodeProcessesByCommandLine('kb dir/run-100')).toEqual([]);
    } finally {
      killTree(child.pid as number);
    }
  });
});
