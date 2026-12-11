// Supervising wrapper. Runs detached from the server, with no console window, and owns one provider CLI run.
// It has no dependencies on other packages so it stays tiny and always starts.
//
// Files in <run-dir> (all written atomically):
//   Every JSON file carries formatVersion (this wrapper has no imports, so the number is written here too;
//   a test keeps it equal to FORMAT_VERSIONS.runFile). A missing one is read as 0.
//   spec.json      (input)  { file, args, env, unsetEnv?, cwd, stdin?, timeoutSec }
//                  unsetEnv: variables the child does not inherit from this process (a name, or a prefix ending in `*`)
//   receipt.json   { runId, wrapperPid, wrapperBornAt, childPid, childBornAt, startedAt }
//   cancel         (input, optional) marker written by the server: stop the child and exit
//   heartbeat      mtime refreshed every few seconds
//   stdout.jsonl / stderr.log   the child's streams, connected as files so a dead server never breaks the pipe
//   exit.json      { code, signal, endedAt, timedOut, error? }  written last
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Newest run file version this wrapper reads and writes. */
const RUN_FILE_VERSION = 1;

interface Spec {
  formatVersion?: number;
  file: string;
  args: string[];
  env: Record<string, string>;
  unsetEnv?: string[];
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

// Own start time, estimated from uptime. The server prefers an OS reading and falls back to this one.
const wrapperBornAt = new Date(Date.now() - process.uptime() * 1000).toISOString();
const runId = arg('--run-id');
const dir = arg('--run-dir');
const spec = JSON.parse(readFileSync(join(dir, 'spec.json'), 'utf8')) as Spec;

function atomicWrite(name: string, value: Record<string, unknown>): void {
  const tmp = join(dir, `${name}.tmp`);
  writeFileSync(tmp, JSON.stringify({ formatVersion: RUN_FILE_VERSION, ...value }));
  renameSync(tmp, join(dir, name));
}

// A spec written by a newer server is not guessed at: say so in exit.json and stop before anything runs.
if (typeof spec.formatVersion === 'number' && spec.formatVersion > RUN_FILE_VERSION) {
  atomicWrite('exit.json', { code: null, signal: null, endedAt: new Date().toISOString(), timedOut: false, error: `spec.json is version ${spec.formatVersion}; this wrapper reads up to ${RUN_FILE_VERSION}` });
  process.exit(3);
}

const outFd = openSync(join(dir, 'stdout.jsonl'), 'a');
const errFd = openSync(join(dir, 'stderr.log'), 'a');
let timedOut = false;
let finished = false;
let heartbeat: NodeJS.Timeout | undefined;
let timer: NodeJS.Timeout | undefined;
let cancelWatch: NodeJS.Timeout | undefined;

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
  if (cancelWatch) clearInterval(cancelWatch);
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

const cancelled = (): boolean => existsSync(join(dir, 'cancel'));

if (cancelled()) {
  // Cancelled before the provider was started: never start it.
  finish({ code: -1, error: 'cancelled' });
}

beat();
heartbeat = setInterval(beat, 5000);

/** This process's environment without the names the spec unsets (compared without case, as Windows does), then the spec's own. */
function childEnv(): Record<string, string | undefined> {
  const drop = (spec.unsetEnv ?? []).map((n) => n.toUpperCase());
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    const K = k.toUpperCase();
    if (drop.some((d) => (d.endsWith('*') ? K.startsWith(d.slice(0, -1)) : K === d))) continue;
    out[k] = v;
  }
  return { ...out, ...spec.env };
}

let child: ReturnType<typeof spawn>;
try {
  child = spawn(spec.file, spec.args, {
    cwd: spec.cwd,
    env: childEnv(),
    stdio: [spec.stdin !== undefined ? 'pipe' : 'ignore', outFd, errFd],
    windowsHide: true,
  });
} catch (e) {
  finish({ code: -1, error: (e as Error).message });
  throw e;
}

child.once('error', (e) => finish({ code: -1, error: e.message }));
let childBornAt: string | null = null;
child.once('spawn', () => {
  childBornAt = new Date().toISOString();
  atomicWrite('receipt.json', { runId, wrapperPid: process.pid, wrapperBornAt, childPid: child.pid ?? null, childBornAt, startedAt: childBornAt });
  if (spec.stdin !== undefined && child.stdin) {
    child.stdin.on('error', () => {});
    child.stdin.end(spec.stdin);
  }
});
child.once('exit', (code, signal) => finish({ code, signal }));

function killChild(): void {
  if (!child.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  else child.kill('SIGKILL');
}

// The server asks for a stop by writing the `cancel` marker (it may not know our pid yet).
cancelWatch = setInterval(() => {
  if (!finished && cancelled()) {
    killChild();
    finish({ code: -1, error: 'cancelled' });
  }
}, 1000);

timer = setTimeout(() => {
  timedOut = true;
  killChild();
}, spec.timeoutSec * 1000);
