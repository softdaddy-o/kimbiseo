// Small process helpers: liveness with identity (pid + start time), command line search, tree kill.
// Nothing here ever kills by name. Windows helpers run hidden.
import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const IS_WIN = process.platform === 'win32';
/**
 * Two start-time readings of the same process may differ by this much (OS reading versus the process's own
 * estimate, loaded machine). A recycled pid starts long after the original process did, so this stays safe.
 */
export const START_TOLERANCE_MS = 10_000;

/**
 * Put first in every powershell command whose output holds text of the system (a command line, a path). Powershell writes in the code page of the
 * console otherwise, and a character that page has not is replaced, and the won sign becomes a plain backslash (code page 949), which breaks JSON; the readers here decode UTF-8.
 */
export const POWERSHELL_UTF8 = 'try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }; ';

function run(file: string, args: string[], timeoutMs = 15000): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      resolve({ ok: !err, stdout: String(stdout ?? '') });
    });
  });
}

/**
 * An OS reading (start time, command line list) starts powershell, which takes many seconds on a loaded PC (the integration level of a land runs next to an editor and other builds).
 * A reading that times out says nothing about the process, but a caller that takes it for "no such process" marks a live run lost or stores no start time. So the timeout is long
 * and a failed reading is tried once more; only a reading that failed twice is reported as failed.
 */
export const OS_READ_TIMEOUT_MS = 60_000;
export const OS_READ_TRIES = 2;

/** Calls `attempt` until it answers ok or `tries` is used; answers the last answer. */
export async function readWithRetry(attempt: () => Promise<{ ok: boolean; stdout: string }>, tries: number = OS_READ_TRIES): Promise<{ ok: boolean; stdout: string }> {
  let last: { ok: boolean; stdout: string } = { ok: false, stdout: '' };
  for (let i = 0; i < Math.max(1, tries); i++) {
    last = await attempt();
    if (last.ok) return last;
  }
  return last;
}

function powershell(command: string): Promise<{ ok: boolean; stdout: string }> {
  return readWithRetry(() => run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', POWERSHELL_UTF8 + command], OS_READ_TIMEOUT_MS));
}

/** True when a process with this pid exists (signal 0 probe). */
export function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Process start time as epoch milliseconds, or null when it cannot be read. */
export async function processStartTime(pid: number): Promise<number | null> {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (IS_WIN) {
    const r = await powershell(
      `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if ($p) { $p.StartTime.ToUniversalTime().ToString('o') }`,
    );
    const t = Date.parse(r.stdout.trim());
    return r.ok && Number.isFinite(t) ? t : null;
  }
  const r = await run('ps', ['-o', 'etimes=', '-p', String(pid)]);
  const secs = Number.parseInt(r.stdout.trim(), 10);
  return r.ok && Number.isFinite(secs) ? Date.now() - secs * 1000 : null;
}

export type ProcessState = 'alive' | 'dead' | 'unknown';

/**
 * Is the process (pid, bornAt) still the same live process?
 * `dead` is positive evidence (no such pid, or the pid now belongs to a different process).
 * `unknown` means the evidence is missing (start time not recorded or not readable); callers must not treat
 * it as dead and must not kill on it.
 */
export async function processState(pid: number, bornAtMs: number | null): Promise<ProcessState> {
  if (!pidExists(pid)) return 'dead';
  if (bornAtMs === null) return 'unknown';
  const started = await processStartTime(pid);
  if (started === null) return pidExists(pid) ? 'unknown' : 'dead';
  return Math.abs(started - bornAtMs) <= START_TOLERANCE_MS ? 'alive' : 'dead';
}

export interface FoundProcess {
  pid: number;
  startedAt: number | null;
}

/** True when `needle` occurs in `line` and is followed by the end of the line, a space, or a quote. */
function endsAtBoundary(line: string, needle: string): boolean {
  for (let i = line.indexOf(needle); i >= 0; i = line.indexOf(needle, i + 1)) {
    const next = line[i + needle.length];
    if (next === undefined || next === ' ' || next === '"' || next === "'") return true;
  }
  return false;
}

/** Finds processes of the current runtime whose command line contains `needle` as a whole argument ending (a plain substring followed by the end of the line, a space or a quote, so `run-1` does not match `run-10`). Null when the list is unavailable. */
export async function findNodeProcessesByCommandLine(needle: string): Promise<FoundProcess[] | null> {
  if (!needle || /[\x00-\x1f]/.test(needle)) throw new Error('needle must be a non-empty single line');
  if (IS_WIN) {
    const name = basename(process.execPath);
    const r = await powershell(
      `Get-CimInstance Win32_Process -Filter "Name='${name}'" | Where-Object { $_.CommandLine -and $_.CommandLine.Contains('${needle.replace(/'/g, "''")}') -and $_.ProcessId -ne ${process.pid} } | ForEach-Object { "$($_.ProcessId) $($_.CreationDate.ToUniversalTime().ToString('o')) $($_.CommandLine)" }`,
    );
    if (!r.ok) return null;
    return r.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .filter((l) => endsAtBoundary(l.split(' ').slice(2).join(' '), needle))
      .map((l) => {
        const [pid, when] = l.split(' ');
        const t = Date.parse(when ?? '');
        return { pid: Number(pid), startedAt: Number.isFinite(t) ? t : null };
      });
  }
  const r = await run('ps', ['-wweo', 'pid=,args=']);
  if (!r.ok) return null;
  const out: FoundProcess[] = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m || !endsAtBoundary(m[2], needle) || !m[2].includes(basename(process.execPath)) || Number(m[1]) === process.pid) continue;
    out.push({ pid: Number(m[1]), startedAt: await processStartTime(Number(m[1])) });
  }
  return out;
}

/** Ends a process and its children by pid. Never by name. Returns false when nothing could be signalled. */
export function killTree(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (IS_WIN) {
    const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return r.status === 0;
  }
  try {
    process.kill(-pid, 'SIGKILL');
    return true;
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
      return true;
    } catch {
      return false;
    }
  }
}

let selfBorn: Promise<number> | undefined;
/** Start time of the current process (OS reading when available, otherwise an uptime estimate). */
export function selfBornAt(): Promise<number> {
  selfBorn ??= processStartTime(process.pid).then((t) => t ?? Math.round(Date.now() - process.uptime() * 1000));
  return selfBorn;
}

// ---------------------------------------------------------------------------------------------
// Running a program (the one place that does it for fetching, installing and registering). Never through a shell;
// the arguments go to the program as they are, so text from a pack, a spec or a path cannot become a second command.

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/** Runs `file args` with no shell and no console window. Never throws for a non-zero exit; a program that cannot start gives code 127. */
export function runProgram(file: string, args: string[], o: RunOptions = {}): Promise<RunResult> {
  return new Promise((done) => {
    execFile(
      file,
      args,
      { windowsHide: true, shell: false, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.env ? { env: o.env } : {}), ...(o.timeoutMs ? { timeout: o.timeoutMs } : {}) },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
        const code = !e ? 0 : typeof e.code === 'number' ? e.code : 127;
        done({ code, stdout: String(stdout ?? ''), stderr: String(stderr || (e ? e.message : '')) });
      },
    );
  });
}

/**
 * One reading at a time for many callers. A caller that comes while a reading is on its way does not get that one, which began before the question: it shares the next one
 * with everybody else who waits. So no result is older than its question, and any number of callers costs at most two readings in a row.
 */
export function shareNext<T>(read: () => Promise<T>): () => Promise<T> {
  let running: Promise<T> | null = null;
  let next: Promise<T> | null = null;
  const begin = (): Promise<T> => {
    const p = Promise.resolve().then(read);
    running = p;
    const over = (): void => {
      if (running === p) running = null;
    };
    p.then(over, over);
    return p;
  };
  return () => {
    // The shared next reading keeps its turn until it begins, also in the moment after the running one has ended.
    if (next) return next;
    if (!running) return begin();
    next = running.then(
      () => undefined,
      () => undefined,
    ).then(() => {
      next = null;
      return begin();
    });
    return next;
  };
}

/**
 * `read` with a time limit, for calls that cannot be stopped (the file system). A call that ran over its limit goes on; until it ends every further reading fails at once, so a
 * file that hangs costs one call and one waiting handler, however often it is asked for.
 */
export function readWithin<T>(read: () => Promise<T>, ms: number): () => Promise<T> {
  let hanging = false;
  return () =>
    new Promise<T>((resolve, reject) => {
      if (hanging) {
        reject(new Error('an earlier reading has still not ended'));
        return;
      }
      const timer = setTimeout(() => {
        hanging = true;
        reject(new Error(`no answer after ${ms} ms`));
      }, ms);
      const over = (): void => {
        hanging = false;
        clearTimeout(timer);
      };
      Promise.resolve()
        .then(read)
        .then(
          (v) => {
            over();
            resolve(v);
          },
          (e: unknown) => {
            over();
            reject(e instanceof Error ? e : new Error(String(e)));
          },
        );
    });
}

/** Synchronous variant for the few places that cannot wait (file permissions while writing a file). */
export function runProgramSync(file: string, args: string[]): RunResult {
  const r = spawnSync(file, args, { windowsHide: true, shell: false, encoding: 'utf8' });
  return { code: r.status ?? 127, stdout: String(r.stdout ?? ''), stderr: String(r.stderr || r.error?.message || '') };
}

/**
 * How to start npm without a shell. On Windows `npm` is `npm.cmd`, which Node refuses to start without a shell, so node runs
 * npm's own script (`npm-cli.js` next to node, or the one that started this process).
 */
export function npmCommand(): { file: string; prefix: string[] } | null {
  if (process.platform !== 'win32') return { file: 'npm', prefix: [] };
  const candidates = [process.env.npm_execpath ?? '', join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')];
  for (const c of candidates) if (c.endsWith('npm-cli.js') && existsSync(c)) return { file: process.execPath, prefix: [c] };
  return null;
}

/**
 * Splits a command line the user typed into a program and its arguments (double quotes group words; no variable or
 * operator is interpreted). `npm install -g "@x/y@1.2.3"` becomes ['npm','install','-g','@x/y@1.2.3'].
 */
export function splitCommandLine(text: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[1] ?? (m[2] as string));
  return out;
}

/** A copy of `env` without the names in `names` (compared without case, as Windows does). A name ending in `*` is a prefix. */
export function withoutNames(env: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv {
  const drop = names.map((n) => n.toUpperCase());
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) {
    const K = k.toUpperCase();
    if (drop.some((d) => (d.endsWith('*') ? K.startsWith(d.slice(0, -1)) : K === d))) continue;
    out[k] = v;
  }
  return out;
}
