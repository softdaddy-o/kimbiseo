import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DISK_FREE_OP,
  LINK_EXCERPT_MAX,
  LinkError,
  REMOTE_WORK_ROOT,
  checkLinkFileName,
  checkLinkRunId,
  checkRemovableRunId,
  checkRemoteRel,
  killTree,
  parseLinkResult,
} from '@kimbiseo/contracts';
import type {
  ExecOptions,
  ExecResult,
  LinkErrorCode,
  LinkProbe,
  LinkProbeOptions,
  LinkRunStatus,
  LinkStatusOptions,
  MachineLink,
  MachineLinkPlugin,
  PluginContext,
  SpawnInput,
  SpawnResult,
  StopHint,
} from '@kimbiseo/contracts';

// `link-ssh` (docs/architecture/machine-transport.md, section 4): another machine reached with `ssh` and `scp`, with nothing installed on it. Every
// operation is one file copy and one ssh command line made only of generated relative paths: the operation and its values travel as a JSON file next to
// the script, never in the command line. The script is one bundle of `link-local`'s own code (`target-ops.cjs`), run by the target's own `node`.

export const manifest: MachineLinkPlugin['manifest'] = {
  slot: 'machine-link',
  apiVersion: '1.0.0',
  capabilities: { remote: true },
};

export interface SshLinkOptions {
  /** An ssh host alias or `user@address`. */
  host?: string;
  /** `cmd` or `powershell` (Windows PowerShell 5.1) or `sh`: what the account's login shell on the target is. */
  shell?: string;
  /** The work folder on the target, relative to the home of the user. */
  workRoot?: string;
  /** Full paths of the OpenSSH client programs (a bare name may resolve to another program). */
  sshPath?: string;
  scpPath?: string;
  connectTimeoutSec?: number;
  /** How `node` is named on the target's command line (default `node`): letters, digits, dot, dash, underscore and slash only. */
  nodePath?: string;
  /** `node`: a detached child (a POSIX target). `wmi`: Win32_Process.Create (a Windows target). Default by `shell`. */
  detach?: string;
  /** TEST HOOKS (refused unless KIMBISEO_LINK_SSH_TEST_HOOKS=1): arguments placed before the ssh and scp options, such as the fake pair of the tests. */
  sshPrefixArgs?: string[];
  scpPrefixArgs?: string[];
  /** TEST HOOK: the ops bundle to copy to the target (default: the one built next to this module). */
  opsBundle?: string;
}

const HOST = /^[A-Za-z0-9][A-Za-z0-9._@-]*$/;
const NODE_NAME = /^[A-Za-z0-9._/-]+$/;
// `programdata`: Windows OpenSSH ends at once with 255 and no message when it is missing (measured), so every link looked unreachable.
const ENV_ALLOW = new Set(['systemroot', 'userprofile', 'home', 'path', 'temp', 'tmp', 'programdata']);
const OUTPUT_CAP = 4 * 1024 * 1024;
const OPS_TIMEOUT_SEC = 90;
const COPY_TIMEOUT_SEC = 120;
const DEFAULT_OPS_BUNDLE = fileURLToPath(new URL('./bundle/target-ops.cjs', import.meta.url));

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** The environment ssh and scp get: the few variables they need, so an ssh `SendEnv` setting cannot forward a secret of the server. */
function allowedEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && ENV_ALLOW.has(k.toLowerCase())) env[k] = v;
  return env;
}

function runProgram(file: string, args: string[], cwd: string, timeoutSec: number): Promise<Ran> {
  return new Promise<Ran>((resolveRun, reject) => {
    let child;
    try {
      child = spawn(file, args, { cwd, env: allowedEnv(), windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      reject(e);
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    child.stdout.setEncoding('utf8').on('data', (d: string) => (stdout = (stdout + d).slice(-OUTPUT_CAP)));
    child.stderr.setEncoding('utf8').on('data', (d: string) => (stderr = (stderr + d).slice(-OUTPUT_CAP)));
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, timeoutSec * 1000);
    child.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolveRun({ code: code ?? -1, stdout, stderr, timedOut });
    });
  });
}

const excerptOf = (...parts: string[]): string => parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, LINK_EXCERPT_MAX);

export function create(ctx: PluginContext): MachineLink {
  const o = ctx.options as SshLinkOptions;
  const bad = (what: string): never => {
    throw new LinkError('failed', `link-ssh option ${what}`);
  };
  if (typeof o.host !== 'string' || !HOST.test(o.host)) bad('host must be an ssh host alias or user@address');
  const host = o.host as string;
  const shell = o.shell;
  if (shell !== 'cmd' && shell !== 'powershell' && shell !== 'sh') bad('shell must be cmd, powershell or sh');
  if (typeof o.workRoot !== 'string' || !REMOTE_WORK_ROOT.test(o.workRoot) || o.workRoot.split('/').some((s) => s === '.' || s === '..')) bad('workRoot must be a plain folder path relative to the home of the user on the target');
  const workRoot = o.workRoot as string;
  if (typeof o.sshPath !== 'string' || !isAbsolute(o.sshPath)) bad('sshPath must be the full path of the ssh program');
  if (typeof o.scpPath !== 'string' || !isAbsolute(o.scpPath)) bad('scpPath must be the full path of the scp program');
  const sshPath = o.sshPath as string;
  const scpPath = o.scpPath as string;
  const connectTimeoutSec = o.connectTimeoutSec ?? 10;
  if (!Number.isInteger(connectTimeoutSec) || connectTimeoutSec < 1 || connectTimeoutSec > 120) bad('connectTimeoutSec must be a whole number from 1 to 120');
  const nodeName = o.nodePath ?? 'node';
  if (typeof nodeName !== 'string' || !NODE_NAME.test(nodeName)) bad('nodePath may only hold letters, digits, dot, dash, underscore and slash');
  const detach = o.detach === undefined ? (shell === 'sh' ? 'node' : 'wmi') : o.detach;
  if (detach !== 'node' && detach !== 'wmi') bad('detach must be node or wmi');
  // Arguments before the pinned options could override them (`-o BatchMode`, `-o ProxyCommand`): they exist only as a hook for the tests (a fake ssh and
  // scp), and are refused unless the process was started with the test switch.
  const hooksAllowed = process.env.KIMBISEO_LINK_SSH_TEST_HOOKS === '1';
  if ((o.sshPrefixArgs !== undefined || o.scpPrefixArgs !== undefined || o.opsBundle !== undefined) && !hooksAllowed) bad('sshPrefixArgs, scpPrefixArgs and opsBundle are test hooks and are not accepted here');
  const sshPrefix = Array.isArray(o.sshPrefixArgs) ? o.sshPrefixArgs.map(String) : [];
  const scpPrefix = Array.isArray(o.scpPrefixArgs) ? o.scpPrefixArgs.map(String) : [];
  const opsBundlePath = o.opsBundle ?? DEFAULT_OPS_BUNDLE;

  const connectOptions = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', `ConnectTimeout=${connectTimeoutSec}`, '-o', 'ClearAllForwardings=yes', '-o', 'ForwardAgent=no'];
  const sshArgs = (command: string): string[] => [...sshPrefix, '-n', '-T', ...connectOptions, '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2', '--', host, command];

  /** What the program says when it ends with the ssh exit code 255 (no connection) or does not start. */
  const fromRan = (r: Ran, what: string): LinkError => new LinkError(r.code === 255 || r.timedOut ? 'unreachable' : 'failed', `${what} failed`, excerptOf(r.stderr, r.stdout));
  const start = async (file: string, args: string[], cwd: string, timeoutSec: number, what: string): Promise<Ran> => {
    try {
      return await runProgram(file, args, cwd, timeoutSec);
    } catch (e) {
      throw new LinkError('failed', `${what} could not be started: ${(e as Error).message}`.slice(0, LINK_EXCERPT_MAX));
    }
  };

  const remotePath = (rel: string): string => `${workRoot}/${rel}`;
  const scratch = (): string => mkdtempSync(join(tmpdir(), 'kb-link-ssh-'));
  const dropScratch = (dir: string): void => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // left in the temp folder
    }
  };

  /** Copies named local files into one folder on the target (relative to the home of the user). The folder must exist. */
  async function copyTo(files: string[], remoteDir: string, timeoutSec = COPY_TIMEOUT_SEC): Promise<void> {
    const dir = scratch();
    try {
      const names: string[] = [];
      for (const f of files) {
        const name = checkLinkFileName(basename(f));
        copyFileSync(f, join(dir, name));
        names.push(name);
      }
      // The names are plain and the program runs in their folder, so a drive letter in a local path is never read as a host.
      const r = await start(scpPath, [...scpPrefix, '-q', '-B', ...connectOptions, '--', ...names, `${host}:${remoteDir}/`], dir, timeoutSec, 'scp');
      if (r.code !== 0 || r.timedOut) throw fromRan(r, 'copying to the machine');
    } finally {
      dropScratch(dir);
    }
  }

  const shellMkdir = (rel: string): string => (shell === 'sh' ? `umask 077 && mkdir -p ${rel}` : shell === 'cmd' ? `mkdir ${rel.replace(/\//g, '\\')}` : `mkdir -Force ${rel}`);

  let opsName: string | null = null;
  const opsText = (): string => {
    try {
      return readFileSync(opsBundlePath, 'utf8');
    } catch {
      throw new LinkError('failed', 'the ops bundle of link-ssh is missing; run the build (node tools/build-bundles.mjs)');
    }
  };

  /** The ops script is on the target under `<workRoot>/ops/<hash>.cjs`: copied when this link has not put it there yet. */
  async function ensureOps(force: boolean): Promise<string> {
    if (opsName && !force) return opsName;
    const text = opsText();
    const name = `${createHash('sha256').update(text).digest('hex').slice(0, 32)}.cjs`;
    const dir = scratch();
    try {
      // The folder is made by a fixed command (a failure of it is judged by the copy that follows: the folder may exist already).
      const made = await start(sshPath, sshArgs(shellMkdir(remotePath('ops'))), dir, 60, 'ssh');
      if (made.code === 255 || made.timedOut) throw fromRan(made, 'reaching the machine');
      const file = join(dir, name);
      writeFileSync(file, text);
      await copyTo([file], remotePath('ops'));
    } finally {
      dropScratch(dir);
    }
    opsName = name;
    return name;
  }

  /** One operation on the target: the values file is copied, `node <ops> <values>` runs, and the answer is read from between the sentinel lines. */
  async function operate(op: string, values: Record<string, unknown>, timeoutSec = OPS_TIMEOUT_SEC): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      const name = await ensureOps(attempt > 0);
      const dir = scratch();
      let r: Ran;
      try {
        const valuesName = `v-${randomUUID()}.json`;
        const file = join(dir, valuesName);
        writeFileSync(file, JSON.stringify({ ...values, op, workRoot, detach, limitSec: Math.max(5, timeoutSec - 10) }));
        await copyTo([file], remotePath('ops'));
        r = await start(sshPath, sshArgs(`${nodeName} ${remotePath(`ops/${name}`)} ${remotePath(`ops/${valuesName}`)}`), dir, timeoutSec, 'ssh');
      } finally {
        dropScratch(dir);
      }
      const answer = parseLinkResult(r.stdout) as { ok?: unknown; value?: unknown; error?: { kind?: unknown; message?: unknown; code?: unknown; excerpt?: unknown } } | null;
      if (!answer || typeof answer !== 'object') {
        if (r.code === 255 || r.timedOut) throw fromRan(r, `the ${op} operation`);
        // No answer from a call that ran: the script file may be gone from the target (cleaned by hand). Copy it again and ask once more.
        if (attempt === 0) continue;
        throw new LinkError('failed', `the ${op} operation gave no result (exit code ${r.code})`, excerptOf(r.stderr, r.stdout));
      }
      if (answer.ok === true) return answer.value;
      const e = answer.error ?? {};
      throw new LinkError(e.kind === 'unreachable' ? 'unreachable' : 'failed', String(e.message ?? 'the operation failed').slice(0, LINK_EXCERPT_MAX), typeof e.excerpt === 'string' ? e.excerpt : undefined, typeof e.code === 'string' ? (e.code as LinkErrorCode) : undefined);
    }
  }

  const runRel = (runId: string): string => `runs/${checkLinkRunId(runId)}`;

  return {
    runRel,

    async probe(po: LinkProbeOptions = {}): Promise<LinkProbe> {
      const started = Date.now();
      try {
        const p = (await operate('probe', { options: po }, 120)) as LinkProbe;
        return { ...p, reachable: true, latencyMs: Date.now() - started };
      } catch (e) {
        return {
          reachable: false,
          os: '',
          'shell': shell as string,
          home: '',
          tmp: '',
          workRoot: '',
          node: null,
          workRootWritable: false,
          canSpawnDetached: false,
          spawnEnvNames: [],
          executables: {},
          limits: [(e as Error).message],
          latencyMs: Date.now() - started,
          failure: (e as LinkError).kind === 'unreachable' ? 'unreachable' : 'failed',
        };
      }
    },

    async exec(op: string, values: Record<string, unknown>, eo: ExecOptions): Promise<ExecResult> {
      if (!Number.isInteger(eo?.timeoutSec) || eo.timeoutSec < 1) throw new LinkError('failed', 'exec needs a timeoutSec of at least 1');
      const copy = JSON.parse(JSON.stringify(values)) as Record<string, unknown>;
      if (eo.script) {
        // The script's own limit (inside the target) is the timeout asked for; the ssh call gets a margin on top of it.
        return (await operate('script', { name: eo.script.name, node: eo.script.node, values: copy, timeoutSec: eo.timeoutSec }, eo.timeoutSec + 60)) as ExecResult;
      }
      // STOPGAP (local/src/disk-free.ts): one read-only op that returns the free and total bytes of each fixed drive of the target.
      if (op === DISK_FREE_OP) return { exitCode: 0, result: (await operate(DISK_FREE_OP, {}, Math.max(eo.timeoutSec, 30))) ?? null, timedOut: false };
      if (op !== 'echo') throw new LinkError('failed', `link-ssh has no op "${String(op).slice(0, 40)}"`);
      return { exitCode: 0, result: (await operate('echo', { values: copy }, Math.max(eo.timeoutSec, 5))) ?? null, timedOut: false };
    },

    async put(localFiles: string[], remoteRel: string): Promise<{ bytes: number }> {
      const rel = checkRemoteRel(remoteRel);
      let bytes = 0;
      for (const f of localFiles) {
        checkLinkFileName(basename(f));
        try {
          bytes += readFileSync(f).length;
        } catch (e) {
          throw new LinkError('failed', `put failed: ${(e as Error).message}`.slice(0, LINK_EXCERPT_MAX));
        }
      }
      await operate('mkdir', { rel });
      await copyTo(localFiles, remotePath(rel));
      return { bytes };
    },

    async get(remoteRel: string, localDir: string, names: string[]): Promise<{ bytes: number }> {
      const rel = checkRemoteRel(remoteRel);
      const checked = names.map((n) => checkLinkFileName(n));
      if (checked.length === 0) return { bytes: 0 };
      mkdirSync(localDir, { recursive: true });
      const r = await start(scpPath, [...scpPrefix, '-q', '-B', ...connectOptions, '--', ...checked.map((n) => `${host}:${remotePath(rel)}/${n}`), '.'], localDir, COPY_TIMEOUT_SEC, 'scp');
      if (r.code !== 0 || r.timedOut) throw fromRan(r, 'copying from the machine');
      let bytes = 0;
      for (const n of checked) {
        const p = join(localDir, n);
        if (!existsSync(p)) throw new LinkError('failed', `get failed: ${n} was not copied`);
        bytes += readFileSync(p).length;
      }
      return { bytes };
    },

    async spawnDetached(input: SpawnInput): Promise<SpawnResult> {
      checkLinkRunId(input.runId);
      // Nothing secret travels to a target: a remote link refuses an environment to add, and a variable to remove means nothing there.
      if (input.env && Object.keys(input.env).length > 0) throw new LinkError('failed', 'a remote link does not accept an environment for a launch');
      const { env: _env, unsetEnv: _unset, ...rest } = input;
      return (await operate('spawn', { input: rest })) as SpawnResult;
    },

    async status(runs: Array<{ runId: string }>, so: LinkStatusOptions = {}): Promise<LinkRunStatus[]> {
      for (const r of runs) checkLinkRunId(r.runId);
      return (await operate('status', { runs, options: so })) as LinkRunStatus[];
    },

    async stop(runId: string, hint?: StopHint): Promise<{ stopped: boolean }> {
      checkLinkRunId(runId);
      // The run folder the caller recorded is a path on the server: it means nothing on the target, which finds the run folder itself.
      const sent = hint ? { ...hint, runDir: null } : undefined;
      return (await operate('stop', { runId, ...(sent ? { hint: sent } : {}) })) as { stopped: boolean };
    },

    async removeRun(runId: string): Promise<void> {
      checkRemovableRunId(runId);
      await operate('remove', { runId });
    },
  };
}
