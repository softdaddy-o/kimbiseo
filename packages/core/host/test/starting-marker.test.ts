import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { STARTING_MAX_AGE_MS, readStarting, removeStarting, startingFilePath, writeStarting } from '@kimbiseo/host';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const home = () => {
  const d = mkdtempSync(join(tmpdir(), 'kb-start-'));
  dirs.push(d);
  return d;
};
/** A process id that is certainly not running: a child that has already exited. */
const deadPid = (): number => spawnSync(process.execPath, ['-e', '0']).pid as number;

describe('the starting marker of a server that waits for the database lock', () => {
  it('a fresh marker of a live process is read back', () => {
    const h = home();
    writeStarting(h, process.pid, 1_000);
    expect(readStarting(h, { nowMs: 1_000 + STARTING_MAX_AGE_MS })).toEqual({ pid: process.pid, at: 1_000 });
  });

  it('a stale marker, a marker of a dead process, a broken file and no file all read as nobody waiting (fail-open)', () => {
    const h = home();
    expect(readStarting(h)).toBeNull();
    writeStarting(h, process.pid, 1_000);
    expect(readStarting(h, { nowMs: 1_000 + STARTING_MAX_AGE_MS + 1 })).toBeNull();
    writeStarting(h, deadPid());
    expect(readStarting(h)).toBeNull();
    writeFileSync(startingFilePath(h), '{not json');
    expect(readStarting(h)).toBeNull();
    writeFileSync(startingFilePath(h), JSON.stringify({ pid: 'x', at: 1 }));
    expect(readStarting(h)).toBeNull();
  });

  it('a marker from the future (a clock that went back) is stale, and a write that cannot be done throws (the server catches it)', () => {
    const h = home();
    writeStarting(h, process.pid, Date.now() + 10 * STARTING_MAX_AGE_MS);
    expect(readStarting(h)).toBeNull();
    writeStarting(h, process.pid, Date.now() + 1000);
    expect(readStarting(h)).not.toBeNull(); // a little ahead is only clock jitter
    const blocker = join(h, 'file');
    writeFileSync(blocker, 'x');
    expect(() => writeStarting(join(blocker, 'sub'), process.pid)).toThrow();
  });

  it('renewing moves the time forward, and only the owner removes the marker', () => {
    const h = home();
    writeStarting(h, process.pid, 1_000);
    writeStarting(h, process.pid, 2_000);
    expect(readStarting(h, { nowMs: 2_000 })?.at).toBe(2_000);
    removeStarting(h, process.pid + 1);
    expect(existsSync(startingFilePath(h))).toBe(true);
    removeStarting(h, process.pid);
    expect(existsSync(startingFilePath(h))).toBe(false);
    removeStarting(h);
  });
});
