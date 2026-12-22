import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

const PREFIX = 'kb-run-';
const MARKER = '.kim-test-run';

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/**
 * Every temporary folder of a test run is made inside one folder of its own, removed when the run ends. A run that was stopped leaves
 * its folder behind, named after its process: the next run removes those of processes that are gone.
 */
export default function setup(): () => void {
  const base = tmpdir();
  // A second project of the same run: its folders already lie in the run's folder.
  if (basename(base).startsWith(`${PREFIX}${process.pid}-`)) return () => undefined;
  for (const name of readdirSync(base)) {
    if (!name.startsWith(PREFIX)) continue;
    // Only a folder that carries the marker a run writes at creation is ever removed: a name alone is not proof it is ours.
    let pid = 0;
    try {
      pid = Number((JSON.parse(readFileSync(join(base, name, MARKER), 'utf8')) as { pid: number }).pid);
    } catch {
      continue;
    }
    // A live process (also a reused number) keeps the folder.
    if (!pid || alive(pid)) continue;
    try {
      rmSync(join(base, name), { recursive: true, force: true });
    } catch {
      // still held by a process the stopped run started: a later run removes it
    }
  }
  const dir = mkdtempSync(join(base, `${PREFIX}${process.pid}-`));
  writeFileSync(join(dir, MARKER), JSON.stringify({ pid: process.pid, startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString() }));
  const before = { TEMP: process.env.TEMP, TMP: process.env.TMP, TMPDIR: process.env.TMPDIR };
  process.env.TEMP = process.env.TMP = process.env.TMPDIR = dir;
  return () => {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // removed by the next run
    }
  };
}
