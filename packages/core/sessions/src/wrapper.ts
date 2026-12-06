// Supervising wrapper. Runs detached from the server, with no console window, and owns one provider CLI run.
// It has no dependencies on other packages so it stays tiny and always starts.
//
// Files in <run-dir> (all written atomically):
//   spec.json      (input)  { file, args, env, cwd, stdin?, timeoutSec }
//   receipt.json   { runId, wrapperPid, childPid, startedAt }
//   heartbeat      mtime refreshed every few seconds
//   stdout.jsonl / stderr.log   the child's streams, connected as files so a dead server never breaks the pipe
//   exit.json      { code, signal, endedAt, timedOut, error? }  written last
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

interface Spec {
  file: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  stdin?: string;
  timeoutSec: number;
}

function arg(name: string): string {
  const i = process.argv.indexOf(name);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (!v) {
    process.stderr.write(`missing ${name}\n`);
    process.exit(2);
  }
  return v;
}

const runId = arg('--run-id');
const dir = arg('--run-dir');
const spec = JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8')) as Spec;

function atomicWrite(name: string, value: unknown): void {
  const tmp = join(dir, `${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(value));
  renameSync(tmp, join(dir, name));
}

const outFd = openSync(join(dir, 'stdout.jsonl'), 'a');
const errFd = openSync(join(dir, 'stderr.log'), 'a');
let timedOut = false;
let finished = false;
let heartbeat: NodeJS.Timeout | undefined;
let timer: NodeJS.Timeout | undefined;

function beat(): void {
  try {
    writeFileSync(join(dir, 'heartbeat'), String(Date.now()));
  } catch {
    // heartbeat is informational
  }
}

function finish(info: { code: number | null; signal?: string | null; error?: string }): void {
  if (finished) return;
  finished = true;
  if (heartbeat) clearInterval(heartbeat);
  if (timer) clearTimeout(timer);
  atomicWrite('exit.json', {
    code: info.code,
    signal: info.signal ?? null,
    endedAt: new Date().toISOString(),
    timedOut,
    ...(info.error ? { error: info.error } : {}),
  });
  try {
    closeSync(outFd);
    closeSync(errFd);
  } catch {
    // ignore
  }
  process.exit(0);
}

beat();
heartbeat = setInterval(beat, 5000);

let child: ReturnType<typeof spawn>;
try {
  child = spawn(spec.file, spec.args, {
    cwd: spec.cwd,
    env: { ...process.env, ...spec.env },
    stdio: [spec.stdin !== undefined ? 'pipe' : 'ignore', outFd, errFd],
    windowsHide: true,
  });
} catch (e) {
  finish({ code: -1, error: (e as Error).message });
  throw e;
}

child.once('error', (e) => finish({ code: -1, error: e.message }));
child.once('spawn', () => {
  atomicWrite('receipt.json', { runId, wrapperPid: process.pid, childPid: child.pid ?? null, startedAt: new Date().toISOString() });
  if (spec.stdin !== undefined && child.stdin) {
    child.stdin.on('error', () => {});
    child.stdin.end(spec.stdin);
  }
});
child.once('exit', (code, signal) => finish({ code, signal }));

timer = setTimeout(() => {
  timedOut = true;
  if (child.pid) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else child.kill('SIGKILL');
  }
}, spec.timeoutSec * 1000);
