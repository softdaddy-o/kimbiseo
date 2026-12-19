import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { jobStateReader } from '../src/keepalive.js';

// lease-reclaim.md 6.3: the job probe of `kim grant keepalive` against real processes (integration level: it starts processes).

describe('jobStateReader (the real process probe)', () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('a live process reads alive; once it has exited it reads dead (real process, real start time)', async () => {
    const job = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore', windowsHide: true });
    try {
      const read = await jobStateReader(job.pid!);
      expect(await read()).toBe('alive');
      job.kill();
      for (let i = 0; i < 50 && (await read()) !== 'dead'; i++) await wait(100);
      expect(await read()).toBe('dead');
    } finally {
      job.kill();
    }
  });

  it('a start time that cannot be read at the start reads unknown for a live process, never dead; a pid that exists with another start time reads dead (pid reuse)', async () => {
    const job = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore', windowsHide: true });
    try {
      const unreadable = await jobStateReader(job.pid!, { startTime: async () => null, state: (await import('@kimbiseo/contracts')).processState });
      expect(await unreadable()).toBe('unknown');
      const hour = 3_600_000;
      let calls = 0;
      const reused = await jobStateReader(job.pid!, { startTime: async () => (++calls === 1 ? Date.now() - hour : Date.now()), state: (await import('@kimbiseo/contracts')).processState });
      expect(await reused()).toBe('dead');
    } finally {
      job.kill();
    }
  });
});
