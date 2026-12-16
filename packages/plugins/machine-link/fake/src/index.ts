import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  FORMAT_VERSIONS,
  DISK_FREE_OP,
  LINK_CONFORMANCE_COMMANDS,
  LinkError,
  RUN_FOLDER_FILES,
  WRAPPER_LOCK_STALE_SEC,
  checkLinkFileName,
  checkLinkRunId,
  checkRemovableRunId,
  checkRemoteRel,
  combineProcessState,
} from '@kimbiseo/contracts';
import type {
  ExecOptions,
  ExecResult,
  LaunchRecord,
  LinkErrorKind,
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

// A scripted machine link: the run folders are an in-memory map and a process is a row in a table, so a test starts nothing and
// opens nothing. It behaves like a remote link (the run folder is `runs/<id>`, nothing is shared with the server's disk) and fails
// on request: `world.failNext` makes the next call of an operation fail, and `world.reachable = false` makes every call unreachable.

export const manifest: MachineLinkPlugin['manifest'] = {
  slot: 'machine-link',
  apiVersion: '1.0.0',
  capabilities: { remote: true },
};

export type FakeOp = 'probe' | 'exec' | 'put' | 'get' | 'spawnDetached' | 'status' | 'stop' | 'removeRun';

export interface FakeProcess {
  runId: string;
  role: 'wrapper' | 'child';
  alive: boolean;
}

export interface FakeLinkWorld {
  /** The run folders: path under `workRoot` to file text. */
  files: Map<string, string>;
  /** Process table: pid to process. A test may add a row (a child) or end one. */
  processes: Map<number, FakeProcess>;
  /** The next call of each listed op fails as scripted (consumed in order). */
  failNext: Array<{ op: FakeOp; kind: LinkErrorKind; message?: string; code?: 'lock-held' | 'script-error' }>;
  /** False: every call fails as unreachable. */
  reachable: boolean;
  /** Every call, in order (`op` and the run or folder it named). */
  calls: Array<{ op: FakeOp; target?: string }>;
  /** What `probe` reports about the machine (the fields a test wants to change). */
  probe: Partial<LinkProbe>;
  /** Every plugin script run through `exec`, with its values. */
  scripts: Array<{ op: string; name: string; values: Record<string, unknown> }>;
  /** What a plugin script answers (its JSON result). Without it the answer is `{ ok: true }`. */
  script?: (call: { op: string; name: string; values: Record<string, unknown> }) => unknown;
  /** What the op `disk-free` answers (the stopgap disk measurement); without it the machine has no drive. */
  diskFree?: { drives: Array<{ drive: string; freeBytes: number; totalBytes: number }> };
  nextPid: number;
}

export function createFakeWorld(): FakeLinkWorld {
  return { files: new Map(), processes: new Map(), failNext: [], reachable: true, calls: [], probe: {}, scripts: [], nextPid: 4000 };
}

/** The pid that a fake wrapper of `runId` has, or undefined. */
export const wrapperPidOf = (w: FakeLinkWorld, runId: string): number | undefined => [...w.processes.entries()].find(([, p]) => p.runId === runId && p.role === 'wrapper')?.[0];

/** Ends the process table rows of a run (what a wrapper that finished leaves behind). */
export function endProcesses(w: FakeLinkWorld, runId: string): void {
  for (const p of w.processes.values()) if (p.runId === runId) p.alive = false;
}

export interface FakeLinkOptions {
  workRoot?: string;
  world?: FakeLinkWorld;
}

const F = RUN_FOLDER_FILES;

export function create(ctx: PluginContext): MachineLink & { world: FakeLinkWorld } {
  const o = ctx.options as FakeLinkOptions;
  const world = o.world ?? createFakeWorld();
  const now = (): string => new Date().toISOString();

  /** Counts the call and applies the scripted failure and the reachability. */
  function enter(op: FakeOp, target?: string): void {
    world.calls.push({ op, ...(target !== undefined ? { target } : {}) });
    if (!world.reachable) throw new LinkError('unreachable', 'the machine cannot be reached');
    const i = world.failNext.findIndex((f) => f.op === op);
    if (i >= 0) {
      const f = world.failNext.splice(i, 1)[0] as FakeLinkWorld['failNext'][number];
      throw new LinkError(f.kind, f.message ?? `scripted ${f.kind} of ${op}`, undefined, f.code);
    }
  }

  const relOf = (runId: string): string => `runs/${checkLinkRunId(runId)}`;
  const path = (runId: string, name: string): string => `${relOf(runId)}/${name}`;
  const text = (runId: string, name: string): string | undefined => world.files.get(path(runId, name));
  const folderExists = (runId: string): boolean => [...world.files.keys()].some((k) => k.startsWith(`${relOf(runId)}/`));

  function json<T>(runId: string, name: string): T | null {
    const t = text(runId, name);
    if (t === undefined) return null;
    try {
      return JSON.parse(t) as T;
    } catch {
      return null;
    }
  }

  const stateOfPid = (pid: number | null | undefined): ProcessState | null => {
    if (typeof pid !== 'number') return null;
    const p = world.processes.get(pid);
    return p ? (p.alive ? 'alive' : 'dead') : 'dead';
  };

  function launchOf(runId: string): LaunchRecord | null {
    const d = json<Partial<LaunchRecord>>(runId, F.launch);
    if (!d || (d.state !== 'creating' && d.state !== 'created') || typeof d.attemptAt !== 'string') return null;
    return { formatVersion: FORMAT_VERSIONS.runFile, state: d.state, attemptAt: d.attemptAt, pid: d.pid ?? null, bornAt: d.bornAt ?? null, deadlineAt: d.deadlineAt ?? null };
  }

  const lockHeld = (runId: string): boolean => {
    const t = text(runId, F.lock);
    return t !== undefined && (Date.now() - Number(t)) / 1000 < WRAPPER_LOCK_STALE_SEC;
  };

  const link: MachineLink = {
    runRel: relOf,

    async probe(po: LinkProbeOptions = {}): Promise<LinkProbe> {
      try {
        enter('probe');
      } catch (e) {
        return { reachable: false, os: '', 'shell': '', home: '', tmp: '', workRoot: '', node: null, workRootWritable: false, canSpawnDetached: false, spawnEnvNames: [], executables: {}, limits: [(e as Error).message], latencyMs: 0 };
      }
      const executables: Record<string, string> = {};
      for (const n of po.executables ?? []) executables[n] = 'not found';
      return { reachable: true, os: 'fakeos', 'shell': 'sh', home: '/home/fake', tmp: '/tmp', workRoot: '/srv/fake/work', node: { path: '/usr/bin/node', version: 'v0.0.0' }, workRootWritable: true, canSpawnDetached: true, spawnEnvNames: ['HOME', 'PATH'], executables, limits: [], latencyMs: 1, ...world.probe };
    },

    async exec(op: string, values: Record<string, unknown>, eo: ExecOptions): Promise<ExecResult> {
      enter('exec', op);
      if (!Number.isInteger(eo?.timeoutSec) || eo.timeoutSec < 1) throw new LinkError('failed', 'exec needs a timeoutSec of at least 1');
      if (eo.script) {
        const copy = JSON.parse(JSON.stringify(values)) as Record<string, unknown>;
        world.scripts.push({ op, name: eo.script.name, values: copy });
        return { exitCode: 0, result: world.script ? world.script({ op, name: eo.script.name, values: copy }) : { ok: true }, timedOut: false };
      }
      if (op === 'echo') return { exitCode: 0, result: JSON.parse(JSON.stringify(values)) as unknown, timedOut: false };
      if (op === DISK_FREE_OP) return { exitCode: 0, result: JSON.parse(JSON.stringify(world.diskFree ?? { drives: [] })) as unknown, timedOut: false };
      throw new LinkError('failed', `the fake link has no op "${String(op).slice(0, 40)}"`);
    },

    async put(localFiles: string[], remoteRel: string): Promise<{ bytes: number }> {
      const rel = checkRemoteRel(remoteRel);
      enter('put', rel);
      let bytes = 0;
      for (const file of localFiles) {
        const name = checkLinkFileName(basename(file));
        let body: string;
        try {
          body = readFileSync(file, 'utf8');
        } catch (e) {
          throw new LinkError('failed', `put failed: ${(e as Error).message}`);
        }
        world.files.set(`${rel}/${name}`, body);
        bytes += Buffer.byteLength(body);
      }
      return { bytes };
    },

    async get(remoteRel: string, localDir: string, names: string[]): Promise<{ bytes: number }> {
      const rel = checkRemoteRel(remoteRel);
      enter('get', rel);
      let bytes = 0;
      mkdirSync(localDir, { recursive: true });
      for (const raw of names) {
        const name = checkLinkFileName(raw);
        const body = world.files.get(`${rel}/${name}`);
        if (body === undefined) throw new LinkError('failed', `get failed: no file ${name}`);
        const to = join(localDir, name);
        writeFileSync(to, body);
        bytes += Buffer.byteLength(body);
      }
      return { bytes };
    },

    async spawnDetached(input: SpawnInput): Promise<SpawnResult> {
      const runId = checkLinkRunId(input.runId);
      enter('spawnDetached', runId);
      if (!folderExists(runId)) throw new LinkError('failed', 'the run folder does not exist: stage the run before launching it');
      if (text(runId, F.cancel) !== undefined) return { state: 'cancelled' };
      if (lockHeld(runId)) throw new LinkError('failed', 'a launch of this run is in progress', undefined, 'lock-held');
      const earlier = launchOf(runId);
      if (earlier) {
        if (earlier.state === 'creating') return { state: 'creating', attemptAt: earlier.attemptAt };
        return { state: 'created', pid: earlier.pid as number, bornAt: earlier.bornAt, attemptAt: earlier.attemptAt, deadlineAt: earlier.deadlineAt, existing: true };
      }
      if (input.expired || (input.remainingSec !== undefined && input.remainingSec <= 0)) return { state: 'expired' };
      if (input.env && Object.keys(input.env).length > 0) throw new LinkError('failed', 'a remote link starts a process with no added environment');
      let deadlineAt: string | null = null;
      if (input.remainingSec !== undefined) {
        const spec = json<{ timeoutSec?: number }>(runId, F.spec) ?? {};
        const timeoutSec = Math.min(typeof spec.timeoutSec === 'number' ? spec.timeoutSec : input.remainingSec, input.remainingSec);
        world.files.set(path(runId, F.spec), JSON.stringify({ ...spec, timeoutSec }));
        deadlineAt = new Date(Date.now() + timeoutSec * 1000).toISOString();
      }
      const attemptAt = now();
      const pid = world.nextPid++;
      // The conformance suite's long command stays alive; anything else ends at once (a process that ran and finished).
      const alive = input.args.join(' ') === LINK_CONFORMANCE_COMMANDS.long.args.join(' ');
      world.processes.set(pid, { runId, role: 'wrapper', alive });
      const bornAt = now();
      world.files.set(path(runId, F.launch), JSON.stringify({ formatVersion: FORMAT_VERSIONS.runFile, state: 'created', attemptAt, pid, bornAt, deadlineAt }));
      return { state: 'created', pid, bornAt, attemptAt, deadlineAt, existing: false };
    },

    async status(runs: Array<{ runId: string }>, so: LinkStatusOptions = {}): Promise<LinkRunStatus[]> {
      enter('status', runs.map((r) => r.runId).join(','));
      return runs.map((r): LinkRunStatus => {
        const runId = checkLinkRunId(r.runId);
        if (!folderExists(runId)) return { runId, folder: false, lockHeld: false, launch: null, wrapper: null, child: null, proc: null, receipt: { present: false }, exit: { present: false }, heartbeatAgeSec: null, verdict: null };
        const launch = launchOf(runId);
        const receiptDoc = json<{ wrapperPid?: number; childPid?: number | null }>(runId, F.receipt);
        const wrapper = stateOfPid(launch?.state === 'created' ? launch.pid : receiptDoc?.wrapperPid);
        const child = stateOfPid(receiptDoc?.childPid ?? null);
        const exitDoc = text(runId, F.exit);
        const hb = text(runId, F.heartbeat);
        const held = lockHeld(runId);
        let verdict: LinkRunStatus['verdict'] = null;
        if (!launch && !held) verdict = text(runId, F.cancel) !== undefined ? 'cancelledBeforeLaunch' : 'neverLaunched';
        else if (launch?.state === 'creating' && !held && !receiptDoc && exitDoc === undefined && (Date.now() - Date.parse(launch.attemptAt)) / 1000 > (so.receiptTimeoutSec ?? 120)) verdict = 'notStarted';
        return {
          runId,
          folder: true,
          lockHeld: held,
          launch,
          wrapper,
          child,
          proc: combineProcessState(wrapper, child, receiptDoc !== null),
          receipt: receiptDoc ? { present: true, content: receiptDoc } : { present: text(runId, F.receipt) !== undefined },
          exit: exitDoc !== undefined ? { present: true, content: safeParse(exitDoc) } : { present: false },
          heartbeatAgeSec: hb === undefined ? null : Math.max(0, Math.floor((Date.now() - (Number(hb) || Date.now())) / 1000)),
          verdict,
        };
      });
    },

    async stop(runId: string, _hint?: StopHint): Promise<{ stopped: boolean }> {
      checkLinkRunId(runId);
      enter('stop', runId);
      let stopped = false;
      for (const p of world.processes.values()) {
        if (p.runId === runId && p.alive) {
          p.alive = false;
          stopped = true;
        }
      }
      return { stopped };
    },

    async removeRun(runId: string): Promise<void> {
      checkRemovableRunId(runId);
      enter('removeRun', runId);
      for (const k of [...world.files.keys()]) if (k.startsWith(`${relOf(runId)}/`)) world.files.delete(k);
    },
  };
  // The world is reachable from the link, so a test that gets the link through the registry can read and script it.
  return Object.assign(link, { world });
}

function safeParse(t: string): unknown {
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return undefined;
  }
}
