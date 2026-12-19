import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { killTree } from '@kimbiseo/contracts';
import type { RunningJob } from './grant-run.js';

// The process handling of `kim grant run`, apart from the table in grant-run.ts.

export const osSignals: Record<string, number> = constants.signals as unknown as Record<string, number>;

/** Sleeps `ms`, or less when `wake` settles first; the timer is cleared, so a command that ended does not keep this process alive for the rest of an interval. */
export function sleepOrWake(ms: number, wake?: Promise<unknown>): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    void wake?.then(() => {
      clearTimeout(t);
      resolve();
    });
  });
}

/** Starts the command with no shell, hidden, its output going where this process's goes. `stop` ends it and its children by its own pid while it still runs. */
export function spawnJob(file: string, args: string[], start: typeof spawn = spawn): RunningJob & { pid: number | null; stop: () => void } {
  let settle!: (v: { code: number | null; signal: string | null; error?: string }) => void;
  const exited = new Promise<{ code: number | null; signal: string | null; error?: string }>((r) => (settle = r));
  let ended = false;
  // Off Windows the child leads its own process group (`detached`), because `killTree` signals the group (`-pid`); without it a stop would miss the child's children. Not unref'd: this process waits for it, and the stdio is inherited.
  const child = start(file, args, { stdio: 'inherit', windowsHide: true, shell: false, detached: process.platform !== 'win32' });
  child.once('error', (e) => {
    ended = true;
    settle({ code: null, signal: null, error: e.message });
  });
  child.once('exit', (code, signal) => {
    ended = true;
    settle({ code, signal });
  });
  return {
    exited,
    pid: child.pid ?? null,
    stop: () => {
      if (!ended && child.pid) killTree(child.pid);
    },
  };
}
