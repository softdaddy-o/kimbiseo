import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, chmodSync, closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path';
import {
  DISK_FREE_OP,
  EXEC_SCRIPT_MAX,
  FORMAT_VERSIONS,
  LINK_RESULT_BEGIN,
  LINK_RESULT_END,
  LinkError,
  RUN_FOLDER_FILES,
  WRAPPER_LOCK_STALE_SEC,
  checkLinkFileName,
  checkLinkRunId,
  checkRemovableRunId,
  checkRemoteRel,
  combineProcessState,
  findNodeProcessesByCommandLine,
  iso,
  killTree,
  parseLinkResult,
  processState,
  runProgram,
  sleep,
  withoutNames,
} from '@kimbiseo/contracts';
import { readDiskFree } from './disk-free.js';
import type {
  ExecOptions,
  ExecResult,
  LaunchRecord,
  LinkProbe,
  LinkProbeOptions,
  LinkRunStatus,
  LinkStatusOptions,
  MachineLink,
  StopHint,
  MachineLinkPlugin,
  PluginContext,
  ProcessState,
  SpawnInput,
  SpawnResult,
} from '@kimbiseo/contracts';

export const manifest: MachineLinkPlugin['manifest'] = {
  slot: 'machine-link',
  apiVersion: '1.0.0',
  capabilities: { remote: false },
};

export interface LocalLinkOptions {
  /** The folder that holds one folder per run: the server's runs folder (an absolute path). */
  workRoot?: string;
  /**
   * `flat` (the default): a run folder is `<workRoot>/<runId>`, as the server's runs folder is laid out. `runs`: `<workRoot>/runs/<runId>`, the layout on a
   * remote machine; the same code then runs there as the operations of `link-ssh` (`target-main.ts`).
   */
  layout?: 'flat' | 'runs';
  /**
   * How a launch detaches. `node` (the default): a detached child of this process. `wmi`: `Win32_Process.Create` called by a short PowerShell script, so the
   * process is a child of the WMI host and survives the end of an ssh session on Windows, and has no window (machine-transport.md, 4.4).
   */
  detach?: 'node' | 'wmi';
}

/** The PowerShell that starts one process through WMI: it reads its values file (UTF-8, no BOM), and answers the process id between the result markers. */
const WMI_LAUNCH_SCRIPT = [
  'param([string]$Values)',
  "$ProgressPreference = 'SilentlyContinue'",
  "$ErrorActionPreference = 'Stop'",
  '$v = [IO.File]::ReadAllText($Values, [Text.UTF8Encoding]::new($false)) | ConvertFrom-Json',
  "$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }",
  '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $v.commandLine; CurrentDirectory = $v.cwd; ProcessStartupInformation = $startup }',
  'if ($r.ReturnValue -ne 0) { throw "Win32_Process.Create returned $($r.ReturnValue)" }',
  '[Console]::Out.Write("`n' + LINK_RESULT_BEGIN + '`n" + (@{ pid = [int]$r.ProcessId } | ConvertTo-Json -Compress) + "`n' + LINK_RESULT_END + '`n")',
  '',
].join('\r\n');

/** One argument as CreateProcess reads it back (the rules of the C runtime): quoted when it has a space, tab or quote, with quotes and trailing backslashes escaped. */
function quoteWinArg(a: string): string {
  if (a.length > 0 && !/[\s"]/.test(a)) return a;
  return `"${a.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
}

/** The longest run file whose content a status answer carries. */
const SMALL_FILE_BYTES = 16 * 1024;
/** How long a run's child may outlive its wrapper past the deadline before status ends it (the wrapper's own timer is gone). */
const KILL_GRACE_SEC = 60;
const DEFAULT_RECEIPT_TIMEOUT_SEC = 120;
const PROBE_WAIT_MS = 10_000;

const F = RUN_FOLDER_FILES;

interface SmallFile {
  present: boolean;
  content?: unknown;
}

function readSmall(path: string): SmallFile {
  try {
    if (statSync(path).size > SMALL_FILE_BYTES) return { present: true };
    return { present: true, content: JSON.parse(readFileSync(path, 'utf8')) as unknown };
  } catch (e) {
    return { present: existsSync(path) && (e as NodeJS.ErrnoException).code !== 'ENOENT' };
  }
}

function readLaunch(path: string): LaunchRecord | null {
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8')) as Partial<LaunchRecord> | null;
    if (!doc || typeof doc !== 'object' || (doc.state !== 'creating' && doc.state !== 'created') || typeof doc.attemptAt !== 'string') return null;
    return {
      formatVersion: typeof doc.formatVersion === 'number' ? doc.formatVersion : FORMAT_VERSIONS.runFile,
      state: doc.state,
      attemptAt: doc.attemptAt,
      pid: typeof doc.pid === 'number' ? doc.pid : null,
      bornAt: typeof doc.bornAt === 'string' ? doc.bornAt : null,
      deadlineAt: typeof doc.deadlineAt === 'string' ? doc.deadlineAt : null,
    };
  } catch {
    return null;
  }
}

/** Writes a file whole or not at all (a reader never sees half of it). */
function writeAtomic(path: string, text: string): void {
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

const ageSec = (mtimeMs: number): number => Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));

const isFile = (p: string): boolean => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** What a command name resolves to on this machine (a path), or why it does not. Batch files do not qualify. */
function resolveCommand(file: string): string {
  const win = process.platform === 'win32';
  const hasDir = file.includes('/') || file.includes('\\');
  const exts = win ? (process.env.PATHEXT ?? '.COM;.EXE').split(';').filter(Boolean) : [''];
  const dirs = hasDir || isAbsolute(file) ? [''] : (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(Boolean);
  for (const d of dirs) {
    const base = d ? join(d, file) : file;
    const candidates = win && /\.[A-Za-z0-9]+$/.test(file) ? [base] : exts.flatMap((e) => [base + e.toLowerCase(), base + e]);
    for (const c of candidates) {
      if (!isFile(c)) continue;
      if (win && /\.(cmd|bat)$/i.test(c)) return `resolves to a batch file (${c}), which does not qualify`;
      if (!win) {
        try {
          accessSync(c, constants.X_OK);
        } catch {
          continue;
        }
      }
      return c;
    }
  }
  return 'not found';
}

/** Removes a folder and what is in it without ever following a link or junction: a link is deleted as an entry, never entered. */
function removeTree(dir: string): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    const st = lstatSync(path);
    if (st.isSymbolicLink()) {
      removeEntry(path, true);
    } else if (st.isDirectory()) {
      removeTree(path);
    } else {
      removeEntry(path, false);
    }
  }
  rmdirSync(dir);
}

function removeEntry(path: string, link: boolean): void {
  try {
    unlinkSync(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (link && (code === 'EISDIR' || code === 'EPERM')) {
      rmdirSync(path); // a directory junction or link: removes the link itself
      return;
    }
    if (code !== 'EPERM' && code !== 'EACCES') throw e;
    chmodSync(path, 0o666);
    unlinkSync(path);
  }
}

export function create(ctx: PluginContext): MachineLink {
  const options = ctx.options as LocalLinkOptions;
  if (typeof options.workRoot !== 'string' || !isAbsolute(options.workRoot)) throw new LinkError('failed', 'link-local needs the option workRoot: the absolute folder that holds the run folders');
  const workRoot = resolve(options.workRoot);
  const layout = options.layout === 'runs' ? 'runs' : 'flat';
  const detach = options.detach === 'wmi' ? 'wmi' : 'node';

  const runRel = (runId: string): string => (layout === 'runs' ? `runs/${checkLinkRunId(runId)}` : checkLinkRunId(runId));
  const runDirOf = (runId: string): string => join(workRoot, ...runRel(runId).split('/'));
  const folderOf = (rel: string): string => join(workRoot, ...checkRemoteRel(rel).split('/'));
  const fail = (e: unknown, what: string): never => {
    if (e instanceof LinkError) throw e;
    throw new LinkError('failed', `${what}: ${(e as Error).message}`);
  };

  /** The identity of the wrapper that a stop or a status judges: the launch record when it names a created process, else the receipt. */
  function wrapperIdentity(launch: LaunchRecord | null, receipt: SmallFile): { pid: number; bornAtMs: number | null } | null {
    if (launch?.state === 'created' && launch.pid) return { pid: launch.pid, bornAtMs: launch.bornAt ? Date.parse(launch.bornAt) : null };
    const r = receipt.content as { wrapperPid?: unknown; wrapperBornAt?: unknown } | undefined;
    if (r && typeof r.wrapperPid === 'number') return { pid: r.wrapperPid, bornAtMs: typeof r.wrapperBornAt === 'string' ? Date.parse(r.wrapperBornAt) : null };
    return null;
  }

  function childIdentity(receipt: SmallFile): { pid: number; bornAtMs: number | null } | null {
    const r = receipt.content as { childPid?: unknown; childBornAt?: unknown } | undefined;
    if (r && typeof r.childPid === 'number' && r.childPid > 0) return { pid: r.childPid, bornAtMs: typeof r.childBornAt === 'string' ? Date.parse(r.childBornAt) : null };
    return null;
  }

  const stateOf = (id: { pid: number; bornAtMs: number | null } | null): Promise<ProcessState | null> => (id ? processState(id.pid, Number.isFinite(id.bornAtMs) ? id.bornAtMs : null) : Promise.resolve(null));

  async function statusOne(runId: string, o: LinkStatusOptions): Promise<LinkRunStatus> {
    const dir = runDirOf(runId);
    const empty: LinkRunStatus = { runId, folder: false, lockHeld: false, launch: null, wrapper: null, child: null, proc: null, receipt: { present: false }, exit: { present: false }, heartbeatAgeSec: null, verdict: null };
    if (!existsSync(dir)) return empty;
    let launch = readLaunch(join(dir, F.launch));
    let lockHeld = false;
    try {
      lockHeld = ageSec(statSync(join(dir, F.lock)).mtimeMs) < WRAPPER_LOCK_STALE_SEC;
    } catch {
      // no lock
    }
    let receipt = readSmall(join(dir, F.receipt));

    // A launch left `creating` while the lock is free: finish it from the receipt, else from the command line. Read-only: nothing is started.
    if (launch?.state === 'creating' && !lockHeld) {
      const w = wrapperIdentity(null, receipt);
      if (w) {
        launch = completeLaunch(dir, launch, w.pid, w.bornAtMs === null ? null : iso(new Date(w.bornAtMs)));
      } else {
        const found = await findNodeProcessesByCommandLine(dir).catch(() => null);
        const mine = found?.[0];
        if (mine) launch = completeLaunch(dir, launch, mine.pid, mine.startedAt === null ? null : iso(new Date(mine.startedAt)));
      }
    }

    // The states are read before `exit.json`, so a wrapper that writes it and exits between the reads is seen as ended, not lost.
    const wid = wrapperIdentity(launch, receipt);
    const cid = childIdentity(receipt);
    const wrapper = await stateOf(wid);
    let child = await stateOf(cid);
    const exit = readSmall(join(dir, F.exit));
    if (!receipt.present) receipt = readSmall(join(dir, F.receipt));

    // The wrapper's own timer can no longer end an orphan child: past the deadline, status ends it (identity matched, by pid only).
    if (wrapper === 'dead' && child === 'alive' && cid && orphanOverdue(dir, launch)) {
      if (killTree(cid.pid)) child = 'dead';
    }

    let verdict: LinkRunStatus['verdict'] = null;
    if (!launch && !lockHeld) verdict = existsSync(join(dir, F.cancel)) ? 'cancelledBeforeLaunch' : 'neverLaunched';
    else if (launch?.state === 'creating' && !lockHeld && !receipt.present && !exit.present) {
      const waitedSec = (Date.now() - Date.parse(launch.attemptAt)) / 1000;
      if (waitedSec > (o.receiptTimeoutSec ?? DEFAULT_RECEIPT_TIMEOUT_SEC)) verdict = 'notStarted';
    }
    let heartbeatAgeSec: number | null = null;
    try {
      heartbeatAgeSec = ageSec(statSync(join(dir, F.heartbeat)).mtimeMs);
    } catch {
      // no heartbeat
    }
    return { runId, folder: true, lockHeld, launch, wrapper, child, proc: combineProcessState(wrapper, child, receipt.present), receipt, exit, heartbeatAgeSec, verdict };
  }

  /** Starts a process through `Win32_Process.Create` (the launch script of 4.4) and returns its process id. */
  async function startThroughWmi(file: string, args: string[], cwd: string): Promise<number> {
    const opsDir = join(workRoot, 'ops');
    mkdirSync(opsDir, { recursive: true });
    const script = join(opsDir, `launch-wmi-${createHash('sha256').update(WMI_LAUNCH_SCRIPT).digest('hex').slice(0, 16)}.ps1`);
    if (!existsSync(script)) writeAtomic(script, `\uFEFF${WMI_LAUNCH_SCRIPT}`);
    const valuesFile = join(opsDir, `v-${randomUUID()}.json`);
    writeFileSync(valuesFile, JSON.stringify({ commandLine: [file, ...args].map(quoteWinArg).join(' '), cwd }));
    try {
      // The real program of Windows PowerShell (never a bare name), run with no shell and no window.
      const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
      if (!systemRoot) throw new Error('SystemRoot is not set, so Windows PowerShell cannot be found');
      const ps = join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const ran = await runProgram(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Values', valuesFile], { timeoutMs: 30_000 });
      if (ran.code !== 0) throw new Error(`the WMI launch script failed (exit code ${ran.code}): ${ran.stderr.trim().slice(0, 200)}`);
      const out = ran.stdout;
      const answer = parseLinkResult(out) as { pid?: unknown } | null;
      if (!answer || typeof answer.pid !== 'number' || answer.pid <= 0) throw new Error('the WMI launch script gave no process id');
      return answer.pid;
    } finally {
      try {
        unlinkSync(valuesFile);
      } catch {
        // already gone
      }
    }
  }

  function completeLaunch(dir: string, from: LaunchRecord, pid: number, bornAt: string | null): LaunchRecord {
    const done: LaunchRecord = { ...from, state: 'created', pid, bornAt };
    try {
      writeAtomic(join(dir, F.launch), JSON.stringify(done));
    } catch {
      // the answer still carries the identity; the next call completes the file
    }
    return done;
  }

  /** True when the run's own time is over: the deadline of a capped launch, else the run's timeout plus the kill grace. */
  function orphanOverdue(dir: string, launch: LaunchRecord | null): boolean {
    if (launch?.deadlineAt) return Date.now() > Date.parse(launch.deadlineAt);
    let timeoutSec = 0;
    try {
      timeoutSec = Number((JSON.parse(readFileSync(join(dir, F.spec), 'utf8')) as { timeoutSec?: unknown }).timeoutSec) || 0;
    } catch {
      return false; // the time of the run is not known: do not end anything
    }
    const startedMs = launch?.bornAt ? Date.parse(launch.bornAt) : launch ? Date.parse(launch.attemptAt) : NaN;
    return Number.isFinite(startedMs) && Date.now() > startedMs + (timeoutSec + KILL_GRACE_SEC) * 1000;
  }

  /**
   * A plugin script (machine-transport.md, 4.2): copied once under `<workRoot>/ops/` by the hash of its text, run by this machine's `node` with
   * the work folder as its working folder and the values file as its one argument, and read back from between the two sentinel lines.
   */
  async function runScript(script: NonNullable<ExecOptions['script']>, values: Record<string, unknown>, timeoutSec: number): Promise<ExecResult> {
    if (typeof script?.node !== 'string' || script.node.length === 0 || script.node.length > EXEC_SCRIPT_MAX) throw new LinkError('failed', 'the script is empty or too large');
    const opsDir = join(workRoot, 'ops');
    const file = join(opsDir, `${createHash('sha256').update(script.node).digest('hex').slice(0, 32)}.cjs`);
    const valuesFile = join(opsDir, `v-${randomUUID()}.json`);
    try {
      mkdirSync(opsDir, { recursive: true });
      if (!existsSync(file)) {
        const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
        writeFileSync(tmp, script.node);
        renameSync(tmp, file);
      }
      writeFileSync(valuesFile, JSON.stringify(values));
    } catch (e) {
      fail(e, 'staging a script failed');
    }
    try {
      return await new Promise<ExecResult>((resolveRun) => {
        const child = spawn(process.execPath, [file, valuesFile], { cwd: workRoot, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let timedOut = false;
        const cap = (s: string): string => (s.length > 4 * 1024 * 1024 ? s.slice(0, 4 * 1024 * 1024) : s);
        child.stdout.setEncoding('utf8').on('data', (d: string) => (out = cap(out + d)));
        let errTail = '';
        child.stderr.setEncoding('utf8').on('data', (d: string) => (errTail = (errTail + d).slice(-2048)));
        const timer = setTimeout(() => {
          timedOut = true;
          if (child.pid) killTree(child.pid);
        }, timeoutSec * 1000);
        const done = (exitCode: number): void => {
          clearTimeout(timer);
          const result = parseLinkResult(out);
          resolveRun({ exitCode, result, timedOut, ...(errTail ? { stderrTail: errTail } : {}) });
        };
        child.once('error', () => done(-1));
        child.once('close', (code) => done(code ?? -1));
      });
    } finally {
      try {
        unlinkSync(valuesFile);
      } catch {
        // already gone
      }
    }
  }

  return {
    runRel,

    async probe(po: LinkProbeOptions = {}): Promise<LinkProbe> {
      const started = Date.now();
      const base: LinkProbe = {
        reachable: true,
        os: process.platform,
        'shell': process.platform === 'win32' ? 'powershell' : 'sh',
        home: homedir(),
        tmp: tmpdir(),
        workRoot,
        node: { path: process.execPath, version: process.version },
        workRootWritable: false,
        canSpawnDetached: false,
        spawnEnvNames: [],
        executables: {},
        limits: [],
        latencyMs: 0,
      };
      try {
        mkdirSync(workRoot, { recursive: true });
        const probeFile = join(workRoot, `.probe-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
        writeFileSync(probeFile, 'x');
        unlinkSync(probeFile);
        base.workRootWritable = true;
      } catch (e) {
        base.limits.push(`workRoot is not writable: ${(e as Error).message}`);
      }
      // A short process started the way a run is started reports what it receives.
      try {
        const out = join(tmpdir(), `kb-link-probe-${process.pid}-${Math.random().toString(36).slice(2, 8)}.json`);
        const child = spawn(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], JSON.stringify(Object.keys(process.env)))', out], { detached: true, windowsHide: true, stdio: 'ignore', shell: false });
        const spawned = new Promise<void>((res, rej) => {
          child.once('spawn', () => res());
          child.once('error', rej);
        });
        await spawned;
        child.unref();
        const end = Date.now() + PROBE_WAIT_MS;
        while (!existsSync(out) && Date.now() < end) await sleep(25);
        if (existsSync(out)) {
          await sleep(25);
          base.spawnEnvNames = (JSON.parse(readFileSync(out, 'utf8')) as string[]).sort();
          base.canSpawnDetached = true;
          try {
            unlinkSync(out);
          } catch {
            // left in the temp folder
          }
        } else base.limits.push('a detached process did not report within the probe time');
      } catch (e) {
        base.limits.push(`a detached process could not be started: ${(e as Error).message}`);
      }
      for (const name of po.executables ?? []) base.executables[name] = resolveCommand(name);
      base.latencyMs = Date.now() - started;
      return base;
    },

    async exec(op: string, values: Record<string, unknown>, eo: ExecOptions): Promise<ExecResult> {
      if (!Number.isInteger(eo?.timeoutSec) || eo.timeoutSec < 1) throw new LinkError('failed', 'exec needs a timeoutSec of at least 1');
      // The script set of this link is one op. The values are copied through JSON, as a remote link would carry them.
      const copy = JSON.parse(JSON.stringify(values)) as Record<string, unknown>;
      if (eo.script) return runScript(eo.script, copy, eo.timeoutSec);
      if (op === 'echo') return { exitCode: 0, result: copy, timedOut: false };
      // STOPGAP (disk-free.ts): the one read-only op that measures the disks of this machine.
      if (op === DISK_FREE_OP) return { exitCode: 0, result: await readDiskFree(eo.timeoutSec), timedOut: false };
      throw new LinkError('failed', `link-local has no op "${String(op).slice(0, 40)}"`);
    },

    async put(localFiles: string[], remoteRel: string): Promise<{ bytes: number }> {
      const folder = folderOf(remoteRel);
      let bytes = 0;
      try {
        mkdirSync(folder, { recursive: true });
        for (const file of localFiles) {
          const name = checkLinkFileName(basename(file));
          const target = join(folder, name);
          if (resolve(file) === resolve(target)) continue;
          const tmp = `${target}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
          copyFileSync(file, tmp);
          renameSync(tmp, target);
          bytes += statSync(target).size;
        }
      } catch (e) {
        fail(e, 'put failed');
      }
      return { bytes };
    },

    async get(remoteRel: string, localDir: string, names: string[]): Promise<{ bytes: number }> {
      const folder = folderOf(remoteRel);
      let bytes = 0;
      try {
        mkdirSync(localDir, { recursive: true });
        for (const raw of names) {
          const name = checkLinkFileName(raw);
          const from = join(folder, name);
          const to = join(localDir, name);
          if (resolve(from) === resolve(to)) continue;
          copyFileSync(from, to);
          bytes += statSync(to).size;
        }
      } catch (e) {
        fail(e, 'get failed');
      }
      return { bytes };
    },

    async spawnDetached(input: SpawnInput): Promise<SpawnResult> {
      const dir = runDirOf(input.runId);
      if (!existsSync(dir)) throw new LinkError('failed', 'the run folder does not exist: stage the run before launching it');
      if (existsSync(join(dir, F.cancel))) return { state: 'cancelled' };
      // Exclusive create: two launches of one run never both go on. A lock older than the launch time limit is free.
      const lock = join(dir, F.lock);
      for (let attempt = 0; ; attempt++) {
        try {
          closeSync(openSync(lock, 'wx'));
          break;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') fail(e, 'launch lock failed');
          let stale = false;
          try {
            stale = ageSec(statSync(lock).mtimeMs) >= WRAPPER_LOCK_STALE_SEC;
          } catch {
            stale = true; // gone between the two calls
          }
          if (attempt > 0 || !stale) throw new LinkError('failed', 'a launch of this run is in progress', undefined, 'lock-held');
          try {
            unlinkSync(lock);
          } catch {
            // taken over by another call: the next create decides
          }
        }
      }
      const releaseLock = (): void => {
        try {
          unlinkSync(lock);
        } catch {
          // already gone
        }
      };
      try {
        const launchPath = join(dir, F.launch);
        const earlier = readLaunch(launchPath);
        if (earlier) {
          if (earlier.state === 'creating') return { state: 'creating', attemptAt: earlier.attemptAt };
          return { state: 'created', pid: earlier.pid as number, bornAt: earlier.bornAt, attemptAt: earlier.attemptAt, deadlineAt: earlier.deadlineAt, existing: true };
        }
        if (input.expired || (input.remainingSec !== undefined && input.remainingSec <= 0)) return { state: 'expired' };
        let deadlineAt: string | null = null;
        if (input.remainingSec !== undefined) {
          try {
            const specPath = join(dir, F.spec);
            const spec = JSON.parse(readFileSync(specPath, 'utf8')) as { timeoutSec?: number };
            const timeoutSec = Math.min(typeof spec.timeoutSec === 'number' ? spec.timeoutSec : input.remainingSec, input.remainingSec);
            writeAtomic(specPath, JSON.stringify({ ...spec, timeoutSec }));
            deadlineAt = iso(new Date(Date.now() + timeoutSec * 1000));
          } catch (e) {
            fail(e, 'the lease cap could not be applied to spec.json');
          }
        }
        const attemptAt = iso(new Date());
        writeAtomic(launchPath, JSON.stringify({ formatVersion: FORMAT_VERSIONS.runFile, state: 'creating', attemptAt, pid: null, bornAt: null, deadlineAt } satisfies LaunchRecord));
        const env = { ...withoutNames(process.env, input.unsetEnv ?? []), ...(input.env ?? {}) };
        let pid: number;
        try {
          // On a remote machine (layout `runs`) the program `node` is this process's own node, and a file of the run folder is named by its absolute path,
          // so the command line carries the run folder and a status call can find the process by it (4.3).
          const file = layout === 'runs' && input.file === 'node' ? process.execPath : input.file;
          const args = layout === 'runs' ? input.args.map((a) => (a !== '' && !isAbsolute(a) && existsSync(join(dir, a)) ? join(dir, a) : a)) : input.args;
          if (detach === 'wmi') {
            pid = await startThroughWmi(file, args, dir);
          } else {
            const child = spawn(file, args, { detached: true, windowsHide: true, stdio: 'ignore', cwd: dir, env, shell: false });
            await new Promise<void>((res, rej) => {
              child.once('spawn', () => res());
              child.once('error', rej);
            });
            child.unref();
            pid = child.pid as number;
          }
        } catch (e) {
          // The process was not created, which is known here: the record goes, so the launch can be asked again.
          try {
            unlinkSync(launchPath);
          } catch {
            // none written
          }
          return fail(e, 'the process could not be started');
        }
        // The start time recorded is this clock's reading at creation: within START_TOLERANCE_MS of what the OS says, and cheap.
        const bornAt = iso(new Date());
        writeAtomic(launchPath, JSON.stringify({ formatVersion: FORMAT_VERSIONS.runFile, state: 'created', attemptAt, pid, bornAt, deadlineAt } satisfies LaunchRecord));
        return { state: 'created', pid, bornAt, attemptAt, deadlineAt, existing: false };
      } finally {
        releaseLock();
      }
    },

    async status(runs: Array<{ runId: string }>, so: LinkStatusOptions = {}): Promise<LinkRunStatus[]> {
      const out: LinkRunStatus[] = [];
      for (const r of runs) out.push(await statusOne(checkLinkRunId(r.runId), so));
      return out;
    },

    async stop(runId: string, hint?: StopHint): Promise<{ stopped: boolean }> {
      const dir = runDirOf(runId);
      if (hint) {
        // The caller's own record decides, exactly as the sessions module did before the link: only a verified identity is ended.
        let ended = false;
        if (hint.wrapperPid) {
          const born = hint.wrapperBornAt ? Date.parse(hint.wrapperBornAt) : null;
          const w = await processState(hint.wrapperPid, Number.isFinite(born) ? born : null);
          if (w === 'alive') ended = killTree(hint.wrapperPid);
          else if (w === 'dead' && hint.childPid) {
            const cb = hint.childBornAt ? Date.parse(hint.childBornAt) : null;
            if ((await processState(hint.childPid, Number.isFinite(cb) ? cb : null)) === 'alive') ended = killTree(hint.childPid);
          }
        } else {
          for (const p of (await findNodeProcessesByCommandLine(hint.runDir ?? dir).catch(() => null)) ?? []) ended = killTree(p.pid) || ended;
        }
        return { stopped: ended };
      }
      if (!existsSync(dir)) return { stopped: false };
      const launch = readLaunch(join(dir, F.launch));
      const receipt = readSmall(join(dir, F.receipt));
      const wid = wrapperIdentity(launch, receipt);
      let stopped = false;
      if (wid) {
        const w = await processState(wid.pid, Number.isFinite(wid.bornAtMs) ? wid.bornAtMs : null);
        if (w === 'alive') stopped = killTree(wid.pid);
        else if (w === 'unknown') {
          // The start time cannot be judged; the run folder in the command line says the pid is this run's wrapper.
          const found = await findNodeProcessesByCommandLine(dir).catch(() => null);
          if (found?.some((p) => p.pid === wid.pid)) stopped = killTree(wid.pid);
        } else {
          const cid = childIdentity(receipt);
          if (cid && (await processState(cid.pid, Number.isFinite(cid.bornAtMs) ? cid.bornAtMs : null)) === 'alive') stopped = killTree(cid.pid);
        }
      } else {
        // No identity was recorded (a launch that was cut short): the wrapper is found by the run folder on its command line.
        for (const p of (await findNodeProcessesByCommandLine(dir).catch(() => null)) ?? []) stopped = killTree(p.pid) || stopped;
      }
      return { stopped };
    },

    async removeRun(runId: string): Promise<void> {
      checkRemovableRunId(runId);
      const dir = runDirOf(runId);
      // workRoot and the run folder must be real folders, not links: nothing outside them is ever touched.
      let rootStat;
      try {
        rootStat = lstatSync(workRoot);
      } catch {
        return;
      }
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new LinkError('failed', 'workRoot is not a real folder');
      let st;
      try {
        st = lstatSync(dir);
      } catch {
        return; // already gone
      }
      if (st.isSymbolicLink() || !st.isDirectory()) throw new LinkError('failed', 'the run folder is not a real folder');
      try {
        removeTree(dir);
      } catch (e) {
        fail(e, 'removeRun failed');
      }
    },
  };
}
