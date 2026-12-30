import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADOPT_UNVERSIONED, stepText, workerOf, checkLinkFileName, isAbsoluteTargetPath, SCHEMA_VERSIONS, FORMAT_VERSIONS, checkVersion, ensureSchema, requireTaskIdColumns, TASK_ID_COLUMNS, sessionsContract as sessionsContractDef, WorkspaceConflictError, readConflictClaim, readCapabilityClaim, readOutcome, OUTCOME_MARK } from '@kimbiseo/contracts';
import type {
  Clock,
  CollectionSchema,
  Handlers,
  IdFactory,
  Logger,
  ParsedRun,
  Provider,
  RunSpec,
  RunTarget,
  WorkspaceLookup,
  ProviderLookup,
  Rec,
  Storage,
  Tx,
  TraceInput,
} from '@kimbiseo/contracts';
import {
  ACTIVE_RUN_STATUSES,
  extractJson,
  modelAllowed,
  validateAgainstSchema,
  createOutbox,
  findNodeProcessesByCommandLine,
  iso,
  killTree,
  newId,
  nullLogger,
  pidExists,
  processStartTime,
  START_TOLERANCE_MS,
  processState,
  sleep,
  systemClock,
  traceOutboxSchema,
  withoutNames,
} from '@kimbiseo/contracts';
import type { MadeUnit, OwnedUnit, RunConflictClaim, VcsConflict, DbMigration, LinkError, LinkRunStatus, MachineLink, MachineLinks, ResultKind, RunLanding, RunView, SpawnResult, sessionsContract } from '@kimbiseo/contracts';
import { runActivity } from './activity.js';
import { ExecutableNotFound, resolveExecutable } from './exe.js';

export { resolveExecutable, ExecutableNotFound } from './exe.js';
export { withoutNames };

/** 1 -> 2: task ids are integers (docs/architecture/task-ids.md); only `kim migrate task-ids` converts an existing database. */
export const SESSIONS_MIGRATIONS: ReadonlyArray<DbMigration> = [
  ADOPT_UNVERSIONED,
  { from: 1, to: 2, name: 'task ids are integers', check: requireTaskIdColumns(TASK_ID_COLUMNS.sessions!), run: async () => {} },
  // 2 -> 3: runs on linked machines (machine-transport.md, section 5). The status `unknown` and the columns `machine`, `step` and `pendingCancel` are added
  // by `define`; a row written before reads as a local run with no step. The bump makes an older reader refuse the database instead of misreading a row.
  { from: 2, to: 3, name: 'runs on linked machines: unknown status, machine, step, pendingCancel', run: async () => {} },
  // 3 -> 4: runs of kind `external` (dual-execution.md section 13): the kind value and the columns `claimedBy`, `workerKind` and `workerId` are added by `define`;
  // a row written before reads as a process run with no worker.
  { from: 3, to: 4, name: 'external runs: kind, claimedBy, workerKind, workerId', run: async () => {} },
  // 4 -> 5: the column `endCause` (a cancel that is not a failed start) is added by `define`; a row written before reads as null.
  { from: 4, to: 5, name: 'runs: endCause', run: async () => {} },
];

export const sessionsSchema: CollectionSchema[] = [
  {
    name: 'runs',
    fields: {
      taskId: { type: 'intid', nullable: true },
      taskRev: { type: 'int' },
      runKey: { type: 'string' },
      kind: { type: 'string', enum: ['work', 'judgment', 'external'] },
      claimedBy: { type: 'string', nullable: true },
      workerKind: { type: 'string', nullable: true, enum: ['session', 'person', 'owner', 'llm'] },
      workerId: { type: 'string', nullable: true },
      status: { type: 'string', enum: ['reserved', 'launching', 'running', 'unknown', 'ended', 'lost', 'cancelled'] },
      provider: { type: 'string' },
      model: { type: 'string' },
      profile: { type: 'string' },
      account: { type: 'string', nullable: true },
      reservationId: { type: 'string', nullable: true },
      runDir: { type: 'string' },
      spec: { type: 'json' },
      pid: { type: 'int', nullable: true },
      childPid: { type: 'int', nullable: true },
      bornAt: { type: 'timestamp', nullable: true },
      childBornAt: { type: 'timestamp', nullable: true },
      attempt: { type: 'int' },
      outcome: { type: 'string', nullable: true, enum: ['result', 'next', 'wait', 'ask', 'fail', 'invalid', 'policy', 'conflict'] },
      result: { type: 'json', nullable: true },
      usage: { type: 'json', nullable: true },
      modelsUsed: { type: 'json' },
      sessionId: { type: 'string', nullable: true },
      reservedAt: { type: 'timestamp' },
      startedAt: { type: 'timestamp', nullable: true },
      heartbeatAt: { type: 'timestamp', nullable: true },
      endedAt: { type: 'timestamp', nullable: true },
      machine: { type: 'string', nullable: true },
      step: { type: 'string', nullable: true, enum: ['staging', 'spawning', 'awaiting-receipt', 'collecting', 'finalizing'] },
      pendingCancel: { type: 'bool', nullable: true },
      endCause: { type: 'string', nullable: true, enum: ['workspace-busy', 'workspace-lease-ended', 'start-refused'] },
    },
    unique: [['runKey']],
    indexes: [['status'], ['taskId']],
  },
  { name: 'commands', fields: { result: { type: 'json' }, at: { type: 'timestamp' } } },
  traceOutboxSchema,
];

/**
 * The credential a run's agent acts with (caller-identity.md, ID1d). The host injects it; this module cannot import the host. Without it a run
 * starts with no credential and nothing fails.
 */
export interface WorkerCredentials {
  /** Issues the credential of a run (subject: the run id) that lives `ttlSec` seconds; returns the token, shown once. Replaces an earlier live one of the same run. */
  issue(runId: string, ttlSec: number): Promise<string>;
  /** Revokes every live credential of the run. Idempotent. */
  revoke(runId: string): Promise<void>;
}

/** A hand-off of the wrapper's start. A test passes its own to run without a process. */
export type WrapperLauncher = (a: { runId: string; runDir: string; wrapperPath: string; env: NodeJS.ProcessEnv }) => { exited: () => boolean };

export interface SessionsOptions {
  storage: Storage;
  providers: ProviderLookup;
  /** Folder that holds one sub-folder per run. */
  runRoot: string;
  clock?: Clock;
  ids?: IdFactory;
  logger?: Logger;
  /** How long `start` waits for the wrapper's receipt. */
  receiptTimeoutMs?: number;
  /** Override the wrapper script (defaults to the one next to this file). */
  wrapperPath?: string;
  /** The provider program on a linked machine (`providers.<plugin id>.executable` of its `machines.json` entry), or undefined for the provider's own name. */
  machineExecutable?: (machine: string, provider: string) => string | undefined;
  /** True when a run of up to `timeoutSec` seconds, launched now on the machine (null: this one), would be alive in its quiet hours (placement.md 2b). Absent: there are none. */
  quiet?: (machine: string | null, timeoutSec: number) => boolean;
  /** The single-file wrapper staged to linked machines. Defaults to the one built next to this module. */
  wrapperBundlePath?: string;
  /** Opens workspace plugins for runs that name one. Without it a run that names a workspace cannot start. */
  workspaces?: WorkspaceLookup;
  /** A running run with no new output for this long gets one `sessions.run.idle` event for that stretch. Default 10 minutes. */
  idleAfterMs?: number;
  /** Gives each run its own credential (kind `worker`), carried to the run's agent as `KIM_TOKEN` and revoked when the run ends. */
  workerCredentials?: WorkerCredentials;
  /** Test hand-off of the wrapper's start on the local machine. Without it the local machine's link starts the wrapper. */
  launcher?: WrapperLauncher;
  /**
   * The link of the local machine (`link-local`, whose work folder is `runRoot`): where the wrapper of a local run is started and stopped. Without
   * it a run cannot start there.
   */
  link?: MachineLink;
  /** The links of the linked machines by machine id. Without one a run placed on that machine cannot start. */
  links?: MachineLinks;
  /** How often a machine's status is asked for (one call per machine). A refresh within this time reads the last answer. Default 30 seconds. */
  linkPollMs?: number;
  /** How long a run on a linked machine may take to show its receipt after its launch. Default 120 seconds. */
  linkReceiptTimeoutMs?: number;
  /** How long a cancel waits for the wrapper to end by itself before `stop` is called on the machine. Default 10 seconds. */
  cancelGraceMs?: number;
}

interface RunRow extends Rec {
  id: string;
  status: RunView['status'];
}

const baseToView = (r: Rec): RunView => {
  const { spec: _spec, ...rest } = r;
  const ext = r.kind === 'external' ? ((r.spec ?? {}) as { leaseTtlSec?: number | null; due?: string | null }) : {};
  // A row written before the columns of linked machines reads as a local run with no step.
  const ws = (r.spec as { workspace?: { plugin: string; project?: string | null; units?: unknown[]; made?: unknown[] } | null } | null | undefined)?.workspace;
  return { ...rest, workspace: ws ? { plugin: ws.plugin, project: ws.project ?? null, units: ws.units ?? [], made: ws.made ?? [] } : null, leaseTtlSec: ext.leaseTtlSec ?? null, due: ext.due ?? null, claimedBy: r.claimedBy ?? null, workerKind: r.workerKind ?? null, workerId: r.workerId ?? null, machine: r.machine ?? null, step: r.step ?? null, pendingCancel: r.pendingCancel === true, endCause: r.endCause ?? null, linkState: null, lastSeenAt: null } as unknown as RunView;
};

/** The latest status poll of one linked machine (kept in memory; machine-transport.md, 4.5). */
interface MachinePoll {
  /** When it finished (this process's clock); 0 before the first poll. */
  at: number;
  ok: boolean;
  byRun: Map<string, LinkRunStatus>;
  /** Counts the polls that finished: an answer is applied to a run once (a cached answer must not repeat a step it already caused). */
  seq: number;
  lastSeenAt: string | null;
  inflight: Promise<void> | null;
}

/** The statuses of a run that was started (every live status but `reserved`), derived from the one list of live statuses. */
const STARTED_STATUSES: RunView['status'][] = ACTIVE_RUN_STATUSES.filter((x) => x !== 'reserved');

/** What the workspace check answers when the machine cannot be reached: not a violation, the run is held and the check made again. */
const HOLD: unique symbol = Symbol('hold');

/**
 * Reads a run file. A missing `formatVersion` is an older file and is read as it is. A file of a newer version
 * (written by a newer wrapper or server) is not interpreted: it reads as absent here, and `refreshRow` leaves such a
 * run as it is (unknown) instead of judging it lost, so it is never started again on a guess.
 */
/** A text that is only a tool call written out (the model's call markup), not an answer. */
export function isToolCallMarkup(text: string): boolean {
  return /^\s*<\/?(?:invoke|parameter|function_calls|antml:[a-z_]+)\b/i.test(text);
}

/** The rule for the worker fields of an `external` run: a session has no stored id (it is `claimedBy`), a person is `person:<name>`, a local model is `llm:<label>`, the owner is `owner`. */
function externalWorkerProblem(kind: string, id: string | null): string | null {
  if (kind === 'session') return id === null ? null : 'a session run stores no workerId';
  if (kind === 'llm') return id !== null && /^llm:\S{1,64}$/.test(id) ? null : 'an llm run has a workerId llm:<label> (1 to 64 characters, no spaces)';
  if (kind === 'owner') return id === 'owner' ? null : 'an owner run has the workerId "owner"';
  return id !== null && /^person:\S{1,64}$/.test(id) ? null : 'a person run has a workerId person:<name> (1 to 64 characters, no spaces)';
}

/** True when the file exists and is a run file of a version this program cannot interpret (newer, or not a version at all). */
function isUnreadableVersion(path: string): boolean {
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
    if (!doc || typeof doc !== 'object') return false;
    const status = checkVersion(doc.formatVersion, FORMAT_VERSIONS.runFile).status;
    return status === 'newer' || status === 'invalid';
  } catch {
    return false;
  }
}

function readJson<T>(path: string): T | null {
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
    const status = doc && typeof doc === 'object' ? checkVersion(doc.formatVersion, FORMAT_VERSIONS.runFile).status : 'current';
    if (status === 'newer' || status === 'invalid') return null;
    return doc as T;
  } catch {
    return null;
  }
}

function firstLine(text: string, max: number): string {
  const line = text.trim().split(/\r?\n/)[0] ?? '';
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

interface ExitFile {
  code: number | null;
  signal: string | null;
  endedAt: string;
  timedOut: boolean;
  error?: string;
}

/**
 * The part of a workspace's environment a run takes: only the variables that pin where the run works and which git configuration
 * and home it reads. Anything else (a secret by mistake, a variable that changes what a program does) is dropped, because the run
 * folder keeps this record.
 */
export const WORKSPACE_ENV_KEYS: readonly string[] = ['GIT_CEILING_DIRECTORIES', 'HOME', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT'];
export function confinementEnv(env: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of WORKSPACE_ENV_KEYS) if (typeof env?.[k] === 'string' && env[k]) out[k] = env[k] as string;
  return out;
}

/** The names a workspace asks the run not to inherit: a variable name, or a prefix ending in `*`. Anything else is dropped. */
export function confinementUnset(names: unknown): string[] {
  if (!Array.isArray(names)) return [];
  return [...new Set(names.filter((n): n is string => typeof n === 'string' && /^[A-Za-z_][A-Za-z0-9_]*\*?$/.test(n)))];
}

/**
 * The variable that carries a run's credential from this process to its wrapper, in the wrapper's start environment only. The wrapper moves
 * it to the agent as `KIM_TOKEN` and removes it from its own environment. It is never written to a file.
 */
export const WORKER_HANDOFF_ENV = 'KIM_RUN_CREDENTIAL';

/**
 * What a run's agent does not inherit from the server: its own secrets and its own identity. The worker `KIM_TOKEN` is added by the wrapper
 * after this list is applied. A name, or a prefix ending in `*`.
 */
export const RUN_UNSET_ENV: readonly string[] = ['KIM_HTTP_TOKEN', 'KIM_TELEGRAM_*', 'KIM_TOKEN', 'KIM_SESSION_ID', WORKER_HANDOFF_ENV];

/** The unset list of a run: the server's names, then what the workspace asked for. */
export const runUnset = (workspaceUnset: readonly string[]): string[] => [...new Set([...RUN_UNSET_ENV, ...workspaceUnset])];

/** A worker credential outlives its run's timeout by this much (the orphan check waits a minute past the timeout). */
const WORKER_TTL_SLACK_SEC = 120;

interface WorkspaceRecord {
  formatVersion: number;
  plugin: string;
  options: Record<string, unknown>;
  ref: unknown;
  cwd: string;
  /** What the workspace added to the run's environment (no secrets). */
  env?: Record<string, string>;
  /** The variables the run does not inherit from the server (names or `PREFIX*`). */
  unsetEnv?: string[];
}

/** What the workspace is told when a run ends: `conflict` keeps the unit, like a wait (vcs-conflicts.md 3.1). */
type FinalizeOutcome = 'done' | 'fail' | 'conflict';

interface RunWorkspace {
  plugin: string;
  options: Record<string, unknown>;
  project: string | null;
  units?: OwnedUnit[];
}

const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

/** Name, size and hash of each instruction source of a run (the body is never recorded; core 4.4). */
function instructionSources(spec: RunSpec): Array<{ name: string; bytes: number | null; hash: string | null }> {
  const names = [spec.context?.systemAppend, ...(Array.isArray(spec.instructions) ? spec.instructions : []), ...(spec.context?.mandatoryReads ?? [])].filter((n): n is string => typeof n === 'string');
  return names.map((name) => {
    try {
      const data = readFileSync(isAbsolute(name) ? name : resolve(spec.cwd, name));
      return { name, bytes: data.length, hash: sha256(data) };
    } catch {
      return { name, bytes: null, hash: null };
    }
  });
}

/** A model outside the allowed list that was seen running. This is an observed violation, so it counts even when the run then failed. */
export function modelViolation(spec: RunSpec, parsed: ParsedRun): string | null {
  const g = spec.guards;
  const bad = parsed.modelsUsed.filter((m) => !modelAllowed(m, g.allowModels));
  return g.allowModels.length && bad.length ? `a model outside the allowed list ran: ${bad.join(', ')}` : null;
}

/** A hook guard that cannot be shown to have held. Only meaningful for a run that finished normally: a crashed run reports nothing. */
export function hookViolation(spec: RunSpec, parsed: ParsedRun): string | null {
  const g = spec.guards;
  if (g.hooks.length) {
    // No report of what was loaded counts as a violation: the guard cannot be shown to have held.
    const loaded = parsed.loaded?.hooks ?? [];
    const missing = g.hooks.filter((h) => !loaded.some((l) => l === h || l.includes(h)));
    if (missing.length) return `guard hooks did not run: ${missing.join(', ')}`;
  }
  return null;
}

/** What the guards say about a run that finished normally, or null when it complies. */
export function policyViolation(spec: RunSpec, parsed: ParsedRun): string | null {
  return modelViolation(spec, parsed) ?? hookViolation(spec, parsed);
}

export async function createSessions(opts: SessionsOptions): Promise<{ handlers: Handlers<typeof sessionsContract>; retryPendingFinalize: () => Promise<void> }> {
  const { storage, providers, runRoot } = opts;
  const clock = opts.clock ?? systemClock;
  const ids = opts.ids ?? newId;
  const logger = opts.logger ?? nullLogger;
  const receiptTimeoutMs = opts.receiptTimeoutMs ?? 30_000;
  const linkPollMs = opts.linkPollMs ?? 30_000;
  const linkReceiptTimeoutMs = opts.linkReceiptTimeoutMs ?? 120_000;
  const cancelGraceMs = opts.cancelGraceMs ?? 10_000;
  const polls = new Map<string, MachinePoll>();
  /** What the poll of a machine last said is shown with the run: whether the machine answered, and when it last did. */
  const toView = (r: Rec): RunView => {
    const v = baseToView(r);
    if (!r.machine) return v;
    const p = polls.get(String(r.machine));
    return { ...v, linkState: p && p.at > 0 ? (p.ok ? 'reachable' : 'unreachable') : null, lastSeenAt: p?.lastSeenAt ?? null };
  };
  const idleAfterMs = opts.idleAfterMs ?? 600_000;
  const wrapperPath = opts.wrapperPath ?? fileURLToPath(new URL('./wrapper.js', import.meta.url));
  // The wrapper as one file for a machine that has nothing of this repository (built with the package, `tools/build-bundles.mjs`).
  const wrapperBundle = opts.wrapperBundlePath ?? fileURLToPath(new URL('./bundle/wrapper.cjs', import.meta.url));
  await storage.define(sessionsSchema);
  await ensureSchema({ storage: storage, namespace: 'sessions', migrations: SESSIONS_MIGRATIONS, current: SCHEMA_VERSIONS.sessions!, appVersion: sessionsContractDef.version, now: () => clock.now() });
  const outbox = createOutbox(storage, clock);

  const getRow = (id: string): Promise<RunRow | null> =>
    storage.transaction((tx) => tx.get('runs', id)) as Promise<RunRow | null>;

  /** Updates a run only while it is still in `expect` status, and records a trace event with the update. */
  async function advance(runId: string, expect: RunView['status'][], patch: Rec, trace?: TraceInput): Promise<RunRow | null> {
    return storage.transaction(async (tx: Tx) => {
      const row = (await tx.get('runs', runId)) as RunRow | null;
      if (!row || !expect.includes(row.status)) return null;
      await tx.update('runs', runId, patch, { status: row.status });
      if (trace) await outbox.record(tx, trace);
      return { ...row, ...patch } as RunRow;
    });
  }

  const traceFor = (row: Rec, t: Omit<TraceInput, 'component' | 'actor' | 'taskId' | 'runId'> & { actor?: string }): TraceInput => ({
    component: 'sessions',
    actor: t.actor ?? 'sessions',
    taskId: (row.taskId as string | null) ?? null,
    runId: row.id as string,
    ...t,
  });

  /** The link a run's machine is reached by: the local machine's, or the linked machine's. */
  function linkOf(row: Rec): MachineLink | undefined {
    const machine = (row.machine as string | null | undefined) ?? null;
    return machine === null ? opts.link : opts.links?.get(machine);
  }

  /**
   * Starts the supervising wrapper of a run on the local machine through its link: detached and hidden (measured: no console window opens on
   * Windows). The wrapper does not get the server's secrets either; the run's credential rides in its start environment and nowhere else.
   * Throws when the process could not be started.
   */
  async function launchWrapper(runId: string, runDir: string, token?: string): Promise<{ answer: SpawnResult | null; exited: () => boolean }> {
    if (opts.launcher) {
      const env = withoutNames(process.env, RUN_UNSET_ENV);
      if (token) env[WORKER_HANDOFF_ENV] = token;
      return { answer: null, exited: opts.launcher({ runId, runDir, wrapperPath, env }).exited };
    }
    if (!opts.link) throw new Error('sessions has no link for the local machine');
    const answer = await opts.link.spawnDetached({ runId, file: process.execPath, args: [wrapperPath, '--run-id', runId, '--run-dir', runDir], unsetEnv: [...RUN_UNSET_ENV], ...(token ? { env: { [WORKER_HANDOFF_ENV]: token } } : {}) });
    const pid = answer.state === 'created' ? answer.pid : null;
    return { answer, exited: () => pid !== null && !pidExists(pid) };
  }

  /** The credential of a run, or undefined: no interface, or the store failed (a run never fails for want of a credential). */
  async function issueWorker(runId: string, timeoutSec: number): Promise<string | undefined> {
    if (!opts.workerCredentials) return undefined;
    try {
      return await opts.workerCredentials.issue(runId, timeoutSec + WORKER_TTL_SLACK_SEC);
    } catch (e) {
      logger.warn('the worker credential of a run could not be issued; the run starts without one', { event: 'sessions.run.credential-failed', runId, error: (e as Error).message });
      return undefined;
    }
  }

  async function revokeWorker(runId: string): Promise<void> {
    if (!opts.workerCredentials) return;
    try {
      await opts.workerCredentials.revoke(runId);
    } catch (e) {
      // The expiry bounds a credential that could not be revoked now, and the sweep at the next start revokes it.
      logger.warn('the worker credential of a run could not be revoked', { event: 'sessions.run.credential-failed', runId, error: (e as Error).message });
    }
  }

  /** A run is over, however it ended: its credential is revoked first, then the workspace is closed. */
  /**
   * Quiet hours (placement.md 2b): undoes a run that has no process yet, instead of launching it. This module is the only one that launches a run, so the
   * rule holds here for every caller and however long the preparation took; what a caller asks before is only to avoid the work.
   */
  async function undoQuiet(row: RunRow): Promise<{ ok: false; reason: string; run: RunView }> {
    const cur = await advance(row.id, ['reserved'], { status: 'cancelled', endCause: 'start-refused', endedAt: iso(clock.now()) }, traceFor(row, { kind: 'decision', name: 'sessions.run.cancelled', reason: 'machine-quiet', outcome: 'cancelled' }));
    if (cur) await runEnded(row, 'fail');
    return { ok: false, reason: 'machine-quiet', run: toView((cur ?? (await getRow(row.id)) ?? row) as Rec) };
  }

  async function runEnded(row: Rec, outcome: FinalizeOutcome): Promise<void> {
    // An external run has no credential, workspace or process to close.
    if (row.kind === 'external') return;
    await revokeWorker(row.id as string);
    await closeWorkspace(row, outcome);
    if (row.machine) await cleanLinkedRun(row);
  }

  /**
   * A workspace finalize of an ended run on a machine that could not be reached is kept on disk, one small file per run (its outcome as the text), so a
   * restart does not forget it: `retryPendingFinalize` asks again at each poll that reaches the machine and at the host's periodic sweep.
   */
  const pendingDir = join(runRoot, '.finalize-pending');
  const setPending = (runId: string, outcome: FinalizeOutcome): void => {
    try {
      mkdirSync(pendingDir, { recursive: true });
      writeFileSync(join(pendingDir, runId), outcome);
    } catch (e) {
      logger.warn('a pending workspace finalize could not be recorded', { runId, error: (e as Error).message });
    }
  };
  const clearPending = (runId: string): void => {
    try {
      unlinkSync(join(pendingDir, runId));
    } catch {
      // not pending
    }
  };
  const pendingRuns = (): Array<{ runId: string; outcome: FinalizeOutcome }> => {
    try {
      return readdirSync(pendingDir).map((runId) => {
        const text = readFileSync(join(pendingDir, runId), 'utf8');
        return { runId, outcome: text === 'done' || text === 'conflict' ? text : ('fail' as const) };
      });
    } catch {
      return [];
    }
  };

  /**
   * The folder of an ended run on a linked machine is removed once its workspace is finalized (4.3, clean). A failure is only logged: the leftover is
   * reported by the workspace `classify`, and a later call removes it.
   */
  async function cleanLinkedRun(row: Rec): Promise<void> {
    const rec = readJson<WorkspaceRecord>(join(row.runDir as string, 'workspace.json'));
    // A run that never reached staging left nothing on the machine; one whose workspace is not finalized yet keeps its folder until it is.
    if (!row.startedAt) return;
    if (rec && !existsSync(join(row.runDir as string, 'workspace.finalized'))) return;
    try {
      await linkOf(row)?.removeRun(row.id as string);
    } catch (e) {
      logger.warn('the run folder on the linked machine could not be removed; it stays for the next call', { runId: row.id as string, error: (e as Error).message });
    }
  }

  type ConflictCaps = { supportsRecheck: boolean; adopt: boolean };
  const NO_CAPS: ConflictCaps = { supportsRecheck: false, adopt: false };
  /** What the dispatcher needs to choose between a wait and a question: whether `recheck` works on the machine the run was on, and whether the plugin adopts a holder unit. */
  const conflictCaps = (plugin: string, inst: { recheck?: unknown } | undefined): ConflictCaps => ({ supportsRecheck: typeof inst?.recheck === 'function', adopt: opts.workspaces?.conflictsOf?.(plugin)?.adopt === true });

  /**
   * The workspace plugin of a run, opened for the machine the run is on: a run on a linked machine gets the instance that works through that
   * machine's link (a plugin without `remote` is not opened then), never the local one, which would act on this machine's folders.
   */
  async function openWorkspace(row: Rec, plugin: string, options: Record<string, unknown>): Promise<ReturnType<NonNullable<typeof opts.workspaces>['open']>> {
    if (!opts.workspaces) return undefined;
    if (!row.machine) return opts.workspaces.open(plugin, options);
    const link = linkOf(row as RunRow);
    return link ? opts.workspaces.open(plugin, options, { id: String(row.machine), link }) : undefined;
  }

  /** Runs whose workspace finalize is in progress: the poll retry and the host timer can reach the same run at once, and a landing must not be applied twice. */
  const finalizingNow = new Set<string>();

  /** Tells the workspace plugin the run is over (once). Never deletes anything: leftovers are classified, not removed. */
  async function closeWorkspace(row: Rec, outcome: FinalizeOutcome): Promise<void> {
    const runDir = row.runDir as string;
    const rec = readJson<WorkspaceRecord>(join(runDir, 'workspace.json'));
    if (!rec || existsSync(join(runDir, 'workspace.finalized'))) return;
    const id = row.id as string;
    if (finalizingNow.has(id)) return;
    finalizingNow.add(id);
    try {
      const inst = await openWorkspace(row, rec.plugin, rec.options);
      if (!inst) return;
      const r = await inst.finalize(rec.ref, outcome);
      writeFileSync(join(runDir, 'workspace.finalized'), String(Date.now()));
      // A workspace that hands the run's work back (a landing) reports its state in `detail.landing`; the trace carries a copy.
      const landing = (r.detail as { landing?: unknown } | undefined)?.landing;
      await storage.transaction((tx) => outbox.record(tx, traceFor(row, { kind: 'action', name: 'sessions.workspace.finalized', reason: outcome, inputs: { plugin: rec.plugin, kept: r.kept, ...(landing !== undefined ? { landing } : {}) }, outcome: r.kept ? 'kept' : 'cleaned' })));
      clearPending(row.id as string);
    } catch (e) {
      logger.warn('workspace finalize failed', { runId: row.id as string, error: (e as Error).message });
      // On a machine that did not answer, the finalize is asked again at the next poll (4.3, finalize).
      if (row.machine) setPending(row.id as string, outcome);
    } finally {
      finalizingNow.delete(id);
    }
  }

  /** Asks the workspace plugin what the run changed that it must not have. Fail-closed on purpose: a check that cannot run is a violation. */
  async function workspaceViolation(row: Rec, claim: RunConflictClaim | null = null): Promise<{ bad: string | null; conflicts: VcsConflict[]; notes: string[]; caps: ConflictCaps; units: MadeUnit[] } | typeof HOLD> {
    const clean = { bad: null, conflicts: [] as VcsConflict[], notes: [] as string[], caps: NO_CAPS, units: [] as MadeUnit[] };
    const rec = readJson<WorkspaceRecord>(join(row.runDir as string, 'workspace.json'));
    if (!rec) return clean;
    try {
      const inst = await openWorkspace(row, rec.plugin, rec.options);
      // A run on a machine whose link is gone has nothing to check it with: that is a violation, not a pass.
      if (!inst && row.machine) return { ...clean, bad: `workspace integrity: the machine ${String(row.machine)} has no usable link or remote workspace plugin to check the run with` };
      // `inspect` is `verify` plus the confirmation of the claim (vcs-conflicts.md 3.1); a plugin without it keeps `verify`, and a claim then stays unconfirmed.
      if (inst?.inspect) {
        const r = await inst.inspect(rec.ref, claim ? { paths: claim.paths, units: claim.units } : null, runActivity(row.runDir as string));
        return { bad: r.violations.length ? `workspace integrity: ${r.violations.join('; ')}` : null, conflicts: r.conflicts, notes: r.notes, caps: conflictCaps(rec.plugin, inst), units: r.violations.length ? [] : (r.units ?? []) };
      }
      if (!inst?.verify) return clean;
      const bad = await inst.verify(rec.ref);
      return { ...clean, bad: bad.length ? `workspace integrity: ${bad.join('; ')}` : null };
    } catch (e) {
      // A machine that cannot be reached is not a violation: the check is retried (the caller holds the run).
      if (row.machine && (e as { kind?: string }).kind === 'unreachable') return HOLD;
      return { ...clean, bad: `workspace integrity: the check failed to run: ${(e as Error).message}` };
    }
  }

  interface Receipt {
    wrapperPid: number;
    childPid: number | null;
    /** The wrapper's own estimate of its start time. */
    wrapperBornAt?: string | null;
    childBornAt?: string | null;
    startedAt?: string;
  }

  function readReceipt(runDir: string): Receipt | null {
    return readJson(join(runDir, 'receipt.json'));
  }

  const validIso = (v: string | null | undefined): string | null => (v && Number.isFinite(Date.parse(v)) ? iso(new Date(Date.parse(v))) : null);

  /**
   * Checks a claimed start time (from the receipt) against the OS reading of that pid.
   * 'match' and 'unverified' keep the claim; 'mismatch' means the pid now belongs to another process.
   */
  async function checkIdentity(pid: number, claimed: string | null): Promise<{ result: 'match' | 'mismatch' | 'unverified'; bornAt: string | null }> {
    const os = await processStartTime(pid);
    if (claimed === null) return { result: 'unverified', bornAt: os !== null ? iso(new Date(os)) : null };
    if (os === null) return { result: 'unverified', bornAt: claimed };
    return Math.abs(os - Date.parse(claimed)) <= START_TOLERANCE_MS ? { result: 'match', bornAt: claimed } : { result: 'mismatch', bornAt: claimed };
  }

  /**
   * Records the receipt on the run. The identity in the receipt (pid and the start time the wrapper reported)
   * is kept and only cross-checked with the OS: a pid that now has a different start time is not adopted, and a
   * start time is never replaced by whatever the pid looks like now or made up. With no evidence it stays null.
   * Returns null when the pid belongs to another process.
   */
  async function adoptReceipt(row: RunRow, receipt: Receipt, how: string, opts: { force?: boolean; trustOs?: boolean; osBornAtMs?: number | null } = {}): Promise<RunRow | null> {
    // `osBornAtMs` is the creation time the command-line search already read for this pid: it is used as it is, so the adoption does not depend on a second OS reading that may fail on a loaded machine.
    const wrapper = opts.trustOs && typeof opts.osBornAtMs === 'number' ? { result: 'unverified' as const, bornAt: iso(new Date(opts.osBornAtMs)) } : await checkIdentity(receipt.wrapperPid, opts.trustOs ? null : validIso(receipt.wrapperBornAt));
    if (wrapper.result === 'mismatch' && !opts.force) return null;
    const child = receipt.childPid ? await checkIdentity(receipt.childPid, validIso(receipt.childBornAt)) : { result: 'unverified' as const, bornAt: null };
    const hb = heartbeatAt(row.runDir as string);
    return advance(
      row.id,
      ['launching', 'reserved'],
      { status: 'running', pid: receipt.wrapperPid, childPid: receipt.childPid, bornAt: wrapper.bornAt, childBornAt: child.bornAt, heartbeatAt: hb },
      traceFor(row, {
        kind: 'action',
        name: how === 'receipt' ? 'sessions.run.started' : 'sessions.run.adopted',
        reason: how,
        inputs: { wrapperPid: receipt.wrapperPid, childPid: receipt.childPid, provider: row.provider, model: row.model, profile: row.profile, reservedToStartMs: Math.max(0, clock.now().getTime() - Date.parse(row.reservedAt as string)), bornAtKnown: wrapper.bornAt !== null, identity: wrapper.result },
        outcome: 'running',
      }),
    );
  }

  /**
   * Adopts a receipt whose start time disagrees with the OS only when the pid's command line names this run
   * (the wrapper's own estimate can be off on a loaded machine). Otherwise the pid belongs to another process.
   */
  async function adoptOrLost(row: RunRow, receipt: Receipt): Promise<{ row: RunRow | null; lost: boolean }> {
    const adopted = await adoptReceipt(row, receipt, 'receipt');
    if (adopted) return { row: adopted, lost: false };
    const found = await findNodeProcessesByCommandLine(row.runDir as string);
    const hit = found?.find((p) => p.pid === receipt.wrapperPid);
    if (hit) {
      const byCommandLine = await adoptReceipt(row, receipt, 'command-line', { trustOs: true, osBornAtMs: hit.startedAt });
      if (byCommandLine) return { row: byCommandLine, lost: false };
      return { row: (await getRow(row.id)) as RunRow, lost: false };
    }
    const lost = await markLost(row, 'receipt-pid-reused');
    return { row: lost ?? ((await getRow(row.id)) as RunRow), lost: true };
  }

  function heartbeatAt(runDir: string): string | null {
    try {
      return iso(statSync(join(runDir, 'heartbeat')).mtime);
    } catch {
      return null;
    }
  }

  /** The run finished (exit file present): parse, classify, write result.json and end the run. */
  async function finalize(row: RunRow, exit: ExitFile): Promise<RunRow | null> {
    const runDir = row.runDir as string;
    const provider = providers.get(row.provider as string) as Provider | undefined;
    let stdout = '';
    let stderr = '';
    try {
      stdout = readFileSync(join(runDir, 'stdout.jsonl'), 'utf8');
    } catch {
      // empty output
    }
    try {
      stderr = readFileSync(join(runDir, 'stderr.log'), 'utf8').slice(-4000);
    } catch {
      // no stderr
    }
    let parsed: ParsedRun | null = null;
    let parseError: string | null = null;
    const spec = row.spec as RunSpec;
    try {
      if (!provider) throw new Error(`provider ${String(row.provider)} is not loaded`);
      parsed = provider.parse(stdout, stderr, exit.code ?? -1);
    } catch (e) {
      parseError = (e as Error).message;
    }

    // A claim of a conflict is read from a run that ended cleanly, before the schema check: a run that says it is blocked has no answer to validate.
    const answered = parsed !== null && !parseError && !parsed.error && exit.code === 0 && !exit.timedOut;
    const claimRead = answered && parsed ? readConflictClaim(parsed.text, parsed.structured) : ({ kind: 'none' } as const);
    const claim = claimRead.kind === 'claim' ? claimRead.claim : null;
    // A run that lacks a tool says so in a form code can read (abilities.md); only the dispatcher decides what the claim means for the task.
    const capRead = answered && parsed ? readCapabilityClaim(parsed.text, parsed.structured) : ({ kind: 'none' } as const);

    // A provider whose structured output is only validated here gets one re-request when the answer does not match the schema.
    let structured: unknown;
    let schemaProblems: string[] | null = null;
    const revalidatedFile = join(runDir, 'revalidated');
    if (provider && parsed && spec.schema && claimRead.kind === 'none' && provider.capabilities.structuredOutput === 'validated' && !exit.timedOut && !exit.error && !parsed.error && exit.code === 0) {
      structured = parsed.structured ?? (parsed.text ? extractJson(parsed.text) : undefined);
      schemaProblems = structured === undefined ? ['no JSON object found in the answer'] : validateAgainstSchema(structured, spec.schema);
      if (schemaProblems.length === 0) schemaProblems = null;
      // A guard violation in the first pass ends the run as policy: a second pass must not hide it.
      // A run on a linked machine gets no second pass (the schema check ends it as `invalid`): the pass reuses a local run folder and launch marker.
      // A second pass is a second launch with its own time limit: none in the quiet hours, the answer of the first pass is then judged as it is.
      else if (!row.machine && !opts.quiet?.(null, spec.timeoutSec) && !existsSync(revalidatedFile) && !policyViolation(spec, parsed)) return rerequest(row, provider, spec, parsed, schemaProblems);
    }
    const firstPass = readJson<{ usage?: { input: number; cachedInput: number; output: number; costUsd?: number }; modelsUsed?: string[] }>(revalidatedFile);
    // The models of both passes count, so the stored list and the guard check cover the whole run.
    if (parsed && firstPass?.modelsUsed?.length) parsed.modelsUsed = [...new Set([...firstPass.modelsUsed, ...parsed.modelsUsed])];
    const modelBad = parsed && !parseError ? modelViolation(spec, parsed) : null;
    const hookBad = parsed && !parseError ? hookViolation(spec, parsed) : null;

    // Checked first and whatever the run reported: a timed-out or failed run may also have escaped its folder.
    // The claim goes to the check with it: only the plugin's `inspect` turns a claim into typed conflicts (vcs-conflicts.md 4.5).
    const checked = await workspaceViolation(row, claim);
    // The machine cannot be reached to check the workspace: the run is held (step `finalizing`) and the check is made again at the next poll.
    if (checked === HOLD) return null;
    const workspaceBad = checked.bad;

    // The verdict line (abilities.md): asked for by the prompt of a worker run, read by code. A claim is its own answer.
    const verdict = answered && parsed && !spec.schema && capRead.kind === 'none' && claimRead.kind === 'none' && spec.prompt.includes(OUTCOME_MARK) ? readOutcome(parsed.text) : null;
    if (verdict && parsed) parsed.text = verdict.text;

    let outcome: RunView['outcome'];
    let result: Rec;
    if (workspaceBad) {
      outcome = 'policy';
      result = { reason: 'policy', retryable: false, detail: workspaceBad };
    } else if (exit.timedOut) {
      outcome = 'fail';
      result = { reason: 'timeout', retryable: true, detail: `timed out after ${(row.spec as { timeoutSec: number }).timeoutSec}s` };
    } else if (exit.error) {
      outcome = 'fail';
      result = { reason: 'tool', retryable: false, detail: exit.error };
    } else if (parseError || !parsed) {
      outcome = 'invalid';
      result = { reason: 'other', retryable: true, detail: parseError ?? stepText('no-parsed-output') };
    } else if (modelBad) {
      // A forbidden model that ran is a policy outcome even when the run then failed: it must not be retried as a plain failure.
      outcome = 'policy';
      result = { reason: 'policy', retryable: false, detail: modelBad };
    } else if (parsed.error || exit.code !== 0) {
      const cls = provider!.classifyError(parsed, exit.code ?? -1);
      outcome = 'fail';
      const reason = cls.class === 'none' ? 'crash' : cls.class;
      result = {
        reason,
        retryable: reason !== 'auth' && reason !== 'tool' && reason !== 'confinement',
        detail: parsed.error?.message ?? (stderr.trim().split(/\r?\n/).pop() || `exit code ${exit.code}`),
      };
    } else if (hookBad) {
      outcome = 'policy';
      result = { reason: 'policy', retryable: false, detail: hookBad };
    } else if (schemaProblems) {
      outcome = 'invalid';
      result = { reason: 'other', retryable: true, detail: `the answer does not match the required schema after one re-request: ${schemaProblems.join('; ')}` };
    } else if (capRead.kind === 'malformed') {
      outcome = 'invalid';
      result = { reason: 'other', retryable: true, detail: `the capability claim is not valid: ${capRead.problem}` };
    } else if (claimRead.kind === 'malformed') {
      // The run meant "blocked" but the claim does not fit: it is not an answer, and it must not complete the task as a result.
      outcome = 'invalid';
      result = { reason: 'other', retryable: true, detail: `the conflict claim is not valid: ${claimRead.problem}` };
    } else if (claim && checked.conflicts.length > 0) {
      outcome = 'conflict';
      result = { summary: stepText('workspace-conflict', { subject: checked.conflicts.slice(0, 3).map((c) => `${c.kind} ${c.resource.id}`).join('; ') }), phase: 'run', conflicts: checked.conflicts, notes: checked.notes, ...checked.caps };
    } else if (claim) {
      // The run said it was blocked and the plugin found no conflict (or has no `inspect`): a model cannot use the claim to skip work. A race that cleared costs one backoff.
      outcome = 'fail';
      result = { reason: 'other', retryable: true, detail: `conflict-unconfirmed: ${claim.note || [...claim.paths, ...claim.units].slice(0, 3).join(', ')}` };
    } else if (!parsed.text.trim()) {
      outcome = 'invalid';
      result = { reason: 'other', retryable: true, detail: 'provider returned no result text' };
    } else if (structured === undefined && isToolCallMarkup(parsed.text)) {
      // A worker that was not given a tool it tried to call answers with the call's markup as text. That is no result: it would be accepted, shown and kept as one.
      // It ends as a tool failure that is not retried: the same profile would lack the tool again, and the task goes to a judgment wait.
      outcome = 'fail';
      result = { reason: 'tool', retryable: false, detail: `the worker answered with a tool call instead of an answer (${firstLine(parsed.text, 80)}); the profile probably lacks a tool the task needs` };
    } else if (verdict?.verdict === 'not-done') {
      // The run says it did not do the work: never a result (nothing to accept, nothing to finish), and the same run would say it again.
      outcome = 'fail';
      result = { reason: 'other', retryable: false, detail: `not done: ${firstLine(parsed.text, 300)}` };
    } else if (verdict?.verdict === 'missing') {
      outcome = 'invalid';
      result = { reason: 'other', retryable: true, detail: `the answer has no "${OUTCOME_MARK}" line` };
    } else {
      outcome = 'result';
      result = capRead.kind === 'claim'
        ? { summary: firstLine(capRead.claim.note || `no tool for: ${capRead.claim.missing.join(', ')}`, 300), text: (capRead.claim.note || `no tool for: ${capRead.claim.missing.join(', ')}`).slice(0, 20_000), artifact: join(runDir, 'result.json'), ack: 'auto', kind: 'blocked' satisfies ResultKind, abilities: capRead.claim.missing }
        : { summary: firstLine(parsed.text, 300), text: parsed.text.slice(0, 20_000), artifact: join(runDir, 'result.json'), ack: 'auto', kind: (verdict?.verdict === 'done' ? 'done' : 'unstated') satisfies ResultKind };
    }

    const last = parsed?.usage ?? null;
    const before = firstPass?.usage ?? null;
    const usage = last && before ? { input: last.input + before.input, cachedInput: last.cachedInput + before.cachedInput, output: last.output + before.output, ...(last.costUsd !== undefined || before.costUsd !== undefined ? { costUsd: (last.costUsd ?? 0) + (before.costUsd ?? 0) } : {}) } : (last ?? before);
    const inputTokens = usage ? usage.input + usage.cachedInput : null;
    const doc = { formatVersion: FORMAT_VERSIONS.runFile, outcome, result, usage, sessionId: parsed?.sessionId ?? null, modelsUsed: parsed?.modelsUsed ?? [], ...(structured !== undefined && !schemaProblems ? { structured } : {}), exit };
    const tmp = join(runDir, 'result.json.tmp');
    writeFileSync(tmp, JSON.stringify(doc, null, 2));
    renameSync(tmp, join(runDir, 'result.json'));

    const ended = await advance(
      row.id,
      STARTED_STATUSES,
      {
        status: 'ended',
        outcome,
        result,
        usage,
        modelsUsed: parsed?.modelsUsed ?? [],
        sessionId: parsed?.sessionId ?? null,
        endedAt: exit.endedAt,
        heartbeatAt: heartbeatAt(runDir),
        // The units the run worked in go on its record, so the dispatcher can register them for the task whatever the outcome (vcs-conflicts.md 5).
        ...(checked.units.length > 0 ? { spec: { ...spec, workspace: { ...((spec as { workspace?: object }).workspace ?? {}), made: checked.units } } } : {}),
      },
      traceFor(row, {
        kind: outcome === 'result' ? 'action' : 'failure',
        name: 'sessions.run.ended',
        reason: outcome === 'result' ? 'exit-file' : outcome === 'conflict' ? 'workspace-conflict' : ((result.reason as string | undefined) ?? 'invalid'),
        inputs: {
          exitCode: exit.code,
          timedOut: exit.timedOut,
          // Time from the start to the end, the share of it without output, how the run ended, and the tokens it used.
          wallMs: row.startedAt ? Math.max(0, Date.parse(exit.endedAt) - Date.parse(row.startedAt as string)) : null,
          idleMs: idleTotal(row.id, Date.parse(exit.endedAt)),
          exit: exit.timedOut ? 'timeout' : outcome === 'policy' ? 'policy' : outcome === 'result' ? 'result' : outcome === 'conflict' ? 'conflict' : 'error',
          // What `inspect` noted besides the outcome; the dispatcher turns it into one thread entry.
          ...(checked.notes.length > 0 ? { workspaceNotes: checked.notes.slice(0, 20) } : {}),
          tokens: usage ? usage.input + usage.output : null,
          usage,
          models: parsed?.modelsUsed ?? [],
          // The size of the start context is derived from the input of the run (the first turn for a single-call run); over budget never blocks.
          inputTokens,
          ...(spec.startBudget !== undefined ? { startBudget: spec.startBudget, overBudget: inputTokens !== null && inputTokens > spec.startBudget } : {}),
        },
        outcome: outcome ?? null,
      }),
    );
    if (ended && outcome === 'policy') {
      // An alert: the run used something its profile forbids. It is not retried and goes to a judgment wait.
      await storage.transaction((tx) => outbox.record(tx, traceFor(row, { kind: 'failure', name: 'sessions.run.policy', reason: 'guard-violated', inputs: { detail: (result as { detail: string }).detail, models: parsed?.modelsUsed ?? [] }, outcome: 'policy' })));
    }
    if (ended) await runEnded(row, outcome === 'result' ? 'done' : outcome === 'conflict' ? 'conflict' : 'fail');
    return ended;
  }

  /** The one re-request after a schema failure: the same run folder gets a second pass, so the run stays one run. */
  async function rerequest(row: RunRow, provider: Provider, spec: RunSpec, first: ParsedRun, problems: string[]): Promise<RunRow | null> {
    const runDir = row.runDir as string;
    const correction = `Your previous answer did not match the required schema:\n${problems.map((x) => `- ${x}`).join('\n')}\nReply again with only a JSON object that matches this schema:\n${JSON.stringify(spec.schema)}`;
    const resume = provider.capabilities.resume && first.sessionId;
    const next: RunSpec = { ...spec, prompt: resume ? correction : `${spec.prompt}\n\n${correction}`, ...(resume ? { resumeSessionId: first.sessionId as string } : {}) };
    let cmd: ReturnType<Provider['command']>;
    let file: string;
    let unsetEnv: string[] = runUnset([]);
    try {
      cmd = provider.command(next);
      // The second pass keeps the environment the workspace pinned for the first one.
      const wsRec = readJson<WorkspaceRecord>(join(runDir, 'workspace.json'));
      const wsEnv = confinementEnv(wsRec?.env);
      if (Object.keys(wsEnv).length) cmd = { ...cmd, env: { ...cmd.env, ...wsEnv } };
      unsetEnv = runUnset(confinementUnset(wsRec?.unsetEnv));
      file = resolveExecutable(cmd.file);
    } catch {
      return markLost(row, 'rerequest-command-failed');
    }
    writeFileSync(join(runDir, 'revalidated'), JSON.stringify({ formatVersion: FORMAT_VERSIONS.runFile, problems, modelsUsed: first.modelsUsed, ...(first.usage ? { usage: first.usage } : {}) }));
    for (const [from, to] of [['stdout.jsonl', 'stdout.1.jsonl'], ['stderr.log', 'stderr.1.log'], ['exit.json', 'exit.1.json'], ['receipt.json', 'receipt.1.json'], ['launch.json', 'launch.1.json']] as const) {
      try {
        renameSync(join(runDir, from), join(runDir, to));
      } catch {
        // a file the first pass never wrote
      }
    }
    writeFileSync(join(runDir, 'spec.json'), JSON.stringify({ formatVersion: FORMAT_VERSIONS.runFile, file, args: cmd.args, env: { ...cmd.env, KIM_RUN_ID: row.id }, unsetEnv, cwd: spec.cwd, ...(cmd.stdin !== undefined ? { stdin: cmd.stdin } : {}), timeoutSec: spec.timeoutSec }));
    const relaunch = await advance(
      row.id,
      STARTED_STATUSES,
      { status: 'launching', startedAt: iso(clock.now()), pid: null, childPid: null, bornAt: null, childBornAt: null, heartbeatAt: null },
      traceFor(row, { kind: 'action', name: 'sessions.run.revalidated', reason: 'schema-mismatch', inputs: { problems, resumed: Boolean(resume) }, outcome: 'rerequested' }),
    );
    if (!relaunch) return (await getRow(row.id)) ?? null;
    // The second pass is a new process: a new token, the first one revoked (the old token is not kept anywhere, so it cannot be handed on).
    await revokeWorker(row.id);
    try {
      await launchWrapper(row.id, runDir, await issueWorker(row.id, spec.timeoutSec));
    } catch {
      return (await markLost(relaunch, 'rerequest-command-failed')) ?? ((await getRow(row.id)) ?? null);
    }
    return relaunch;
  }

  /** The class of a lost run, from the reason code: a process that disappeared, or a start that never got going. */
  function lostClass(reason: string): string {
    return reason === 'wrapper-gone' || reason === 'no-receipt' || reason === 'receipt-pid-reused' ? 'vanished' : 'start-failed';
  }

  // ---- idle stretches: no new output for a while (an in-memory watch; a restart starts a new stretch) --------------------------
  const idleWatch = new Map<string, { outputAt: number; flagged: boolean; idleMs: number }>();

  /** Sum of the idle stretches of a run up to `endMs`, including the one still open. */
  function idleTotal(runId: string, endMs: number): number {
    const w = idleWatch.get(runId);
    idleWatch.delete(runId);
    if (!w) return 0;
    return w.idleMs + (w.flagged ? Math.max(0, endMs - w.outputAt) : 0);
  }

  function lastEventOf(file: string): string {
    try {
      const fd = openSync(file, 'r');
      try {
        const size = statSync(file).size;
        const len = Math.min(size, 4096);
        const buf = Buffer.alloc(len);
        readSync(fd, buf, 0, len, size - len);
        const lines = buf.toString('utf8').split(String.fromCharCode(10)).filter((l) => l.trim());
        const last = lines[lines.length - 1];
        const type = last ? (JSON.parse(last) as { type?: unknown }).type : null;
        return typeof type === 'string' ? type : 'output';
      } finally {
        closeSync(fd);
      }
    } catch {
      return 'output';
    }
  }

  async function watchIdle(row: RunRow, runDir: string): Promise<void> {
    const file = join(runDir, 'stdout.jsonl');
    let at: number;
    try {
      at = statSync(file).mtimeMs;
    } catch {
      at = Date.parse((row.startedAt ?? row.reservedAt) as string);
    }
    const nowMs = clock.now().getTime();
    const w = idleWatch.get(row.id) ?? { outputAt: at, flagged: false, idleMs: 0 };
    idleWatch.set(row.id, w);
    if (at > w.outputAt) {
      if (w.flagged) w.idleMs += at - w.outputAt;
      w.flagged = false;
      w.outputAt = at;
    }
    if (!w.flagged && nowMs - w.outputAt >= idleAfterMs) {
      w.flagged = true;
      // Alone and non-throwing: a recording failure never stops the refresh of the run.
      await outbox.recordAlone(traceFor(row, { kind: 'decision', name: 'sessions.run.idle', reason: 'no-output', inputs: { sinceOutputMs: nowMs - w.outputAt, lastEvent: lastEventOf(file), idleAfterMs }, outcome: 'idle' }));
    }
  }

  async function markLost(row: RunRow, reason: string): Promise<RunRow | null> {
    const lost = await advance(
      row.id,
      ACTIVE_RUN_STATUSES,
      { status: 'lost', outcome: null, endedAt: iso(clock.now()) },
      traceFor(row, {
        kind: 'failure',
        name: 'sessions.run.lost',
        reason,
        inputs: { pid: row.pid ?? null, childPid: row.childPid ?? null, lastHeartbeatMs: row.heartbeatAt ? Math.max(0, clock.now().getTime() - Date.parse(row.heartbeatAt as string)) : null },
        outcome: 'lost',
        error: { class: lostClass(reason), message: reason },
      }),
    );
    idleWatch.delete(row.id);
    if (lost) await runEnded(row, 'fail');
    return lost;
  }

  const verifiedAt = new Map<string, number>();
  const IDENTITY_RECHECK_MS = 30_000;

  /**
   * The lapse is decided inside the transaction that writes it, from the row as it is then: a renewal that was written first wins (renewal and lapse are both
   * writes of one row, so the first writer decides, and an expired lease that was renewed before the lapse was written stays alive).
   */
  async function refreshExternal(row: RunRow): Promise<RunRow> {
    if (row.status !== 'running') return row;
    const out = await storage.transaction(async (tx: Tx) => {
      const cur = (await tx.get('runs', row.id)) as RunRow | null;
      if (!cur || cur.status !== 'running') return cur;
      const ttl = ((cur.spec ?? {}) as { leaseTtlSec?: number | null }).leaseTtlSec ?? null;
      if (ttl === null || cur.heartbeatAt === null) return cur;
      const nowMs = clock.now().getTime();
      if (nowMs <= Date.parse(cur.heartbeatAt as string) + ttl * 1000) return cur;
      const patch = { status: 'lost', outcome: null, endedAt: iso(clock.now()) };
      await tx.update('runs', cur.id, patch, { status: 'running' });
      await outbox.record(tx, traceFor(cur, { kind: 'failure', name: 'sessions.run.lost', reason: 'lease-expired', inputs: { claimedBy: cur.claimedBy ?? null, lastHeartbeatMs: Math.max(0, nowMs - Date.parse(cur.heartbeatAt as string)) }, outcome: 'lost', error: { class: lostClass('lease-expired'), message: 'lease-expired' } }));
      return { ...cur, ...patch } as RunRow;
    });
    return out ?? row;
  }

  async function refreshRow(row: RunRow): Promise<RunRow> {
    if (!ACTIVE_RUN_STATUSES.includes(row.status)) return row;
    // An external run has no files or processes: only a lease can end it, and only a lease that has run out (a person or owner run has none).
    if (row.kind === 'external') return refreshExternal(row);
    const runDir = row.runDir as string;

    if (row.status === 'reserved') return row;
    // A run on a linked machine is judged from that machine's status (section 4.5), not from this machine's files and processes. That poll is
    // not part of this unit: such a run keeps the state `start` left it in, and nothing here may call it lost.
    if (row.machine) return refreshLinked(row);

    // A file written by a newer program cannot be read: the run's outcome is unknown, so it is neither finished nor lost nor retried.
    if (isUnreadableVersion(join(runDir, 'exit.json')) || isUnreadableVersion(join(runDir, 'receipt.json'))) {
      logger.warn('run file has a newer or invalid version; the run is left as it is', { event: 'sessions.run.unknown', runId: row.id });
      return row;
    }

    // 1. A finished run always wins: its exit file is the source of truth.
    const exit = readJson<ExitFile>(join(runDir, 'exit.json'));
    if (exit) {
      let cur = row;
      if (row.status === 'launching') {
        // The run finished before anybody recorded its receipt: record it first, so the run keeps the
        // pid and start times that the ledger's start transition needs.
        const receipt = readReceipt(runDir);
        // The run is over, so the pid is only a record: keep the receipt's identity even if it no longer matches.
        if (receipt) cur = (await adoptReceipt(row, receipt, 'receipt', { force: true })) ?? ((await getRow(row.id)) as RunRow);
      }
      return (await finalize(cur, exit)) ?? ((await getRow(row.id)) as RunRow);
    }

    // 2. Receipt: the wrapper is up.
    if (row.status === 'launching') {
      const receipt = readReceipt(runDir);
      if (receipt) {
        // A pid that does not match the receipt (and is not this run's wrapper by command line) is another process.
        return (await adoptOrLost(row, receipt)).row as RunRow;
      }
      const age = clock.now().getTime() - Date.parse(row.startedAt as string);
      if (age < receiptTimeoutMs) return row;
      // Past the receipt deadline: look for our wrapper by its command line before declaring it lost.
      const found = await findNodeProcessesByCommandLine(row.runDir as string);
      if (found === null) return row; // no evidence either way
      const mine = found[0];
      if (mine) return (await adoptReceipt(row, { wrapperPid: mine.pid, childPid: null, wrapperBornAt: mine.startedAt === null ? null : new Date(mine.startedAt).toISOString() }, 'command-line')) ?? ((await getRow(row.id)) as RunRow);
      return (await markLost(row, 'no-receipt')) ?? ((await getRow(row.id)) as RunRow);
    }

    // 3. Running: is the wrapper still the same live process?
    const pid = row.pid as number;
    const born = row.bornAt ? Date.parse(row.bornAt as string) : null;
    // Reading a start time starts a hidden PowerShell on Windows, so a verified identity is trusted for a while.
    const nowMs = Date.now();
    const trusted = born !== null && pidExists(pid) && nowMs - (verifiedAt.get(row.id) ?? 0) < IDENTITY_RECHECK_MS;
    const state = trusted ? 'alive' : await processState(pid, born);
    if (state === 'alive') {
      if (!trusted) verifiedAt.set(row.id, nowMs);
      await watchIdle(row, runDir);
      const hb = heartbeatAt(runDir);
      if (hb && hb !== row.heartbeatAt) {
        await storage.transaction((tx) => tx.update('runs', row.id, { heartbeatAt: hb }, { status: 'running' }));
      }
      return row;
    }
    if (state === 'unknown') {
      // The process cannot be judged, but it has not been shown gone: a silent run is still reported.
      await watchIdle(row, runDir);
      return row;
    }

    // The wrapper is gone. The exit file may have been written an instant ago.
    const late = readJson<ExitFile>(join(runDir, 'exit.json'));
    if (late) return (await finalize(row, late)) ?? ((await getRow(row.id)) as RunRow);

    // The wrapper is gone. A surviving child of this run is judged by its recorded identity (pid + start time).
    const childPid = row.childPid as number | null;
    if (childPid) {
      const childBorn = row.childBornAt ? Date.parse(row.childBornAt as string) : null;
      const childState = await processState(childPid, childBorn);
      if (childState === 'unknown') return row; // cannot tell whether it is ours: wait, do not guess
      if (childState === 'alive') {
        const ageMs = clock.now().getTime() - Date.parse(row.startedAt as string);
        const timeoutMs = ((row.spec as { timeoutSec: number }).timeoutSec + 60) * 1000;
        if (ageMs < timeoutMs) return row; // child still working, wrapper gone: wait, do not guess
        killTree(childPid); // overdue orphan of our own run, identity verified, ended by pid only
      }
    }
    const recovered = await recoverFromOutput(row);
    if (recovered) return recovered;
    return (await markLost(row, 'wrapper-gone')) ?? ((await getRow(row.id)) as RunRow);
  }

  /**
   * Step (3) of adopt: the wrapper and the child are gone and there is no exit file, but the output may hold the finished
   * answer. Only an output that shows a completed turn (usage is reported only at the end) is applied; anything else is lost.
   */
  async function recoverFromOutput(row: RunRow): Promise<RunRow | null> {
    const runDir = row.runDir as string;
    const provider = providers.get(row.provider as string) as Provider | undefined;
    if (!provider) return null;
    let stdout = '';
    try {
      stdout = readFileSync(join(runDir, 'stdout.jsonl'), 'utf8');
    } catch {
      return null;
    }
    let parsed: ParsedRun;
    try {
      parsed = provider.parse(stdout, '', 0);
    } catch {
      return null;
    }
    if (parsed.error || !parsed.text.trim() || !parsed.usage) return null;
    logger.info('applying the result found in the output of a run whose wrapper is gone', { runId: row.id });
    return finalize(row, { code: 0, signal: null, endedAt: iso(clock.now()), timedOut: false });
  }

  /** What the start context is made of: one event per run, with the size and hash of each instruction source. */
  async function recordStartContext(row: RunRow, commandId: string, spec: RunSpec): Promise<void> {
    await storage.transaction((tx) =>
      outbox.record(
        tx,
        traceFor(row, {
          kind: 'action',
          name: 'sessions.run.context',
          commandId,
          reason: 'start-context',
          inputs: { profile: row.profile, role: spec.role ?? 'worker', instructions: spec.instructions ?? 'inherit', sources: instructionSources(spec), ...(spec.startBudget !== undefined ? { startBudget: spec.startBudget } : {}), ...(spec.taskContext ? { taskContext: spec.taskContext } : {}) },
          outcome: 'recorded',
        }),
      ),
    );
  }

  /**
   * The start of a run placed on a linked machine (machine-transport.md, 4.3 and 5): the files are staged, the process is started detached, and the call
   * returns without waiting for the receipt (the status poll sees it). Every failure that leaves the question "did a process start?" open ends as
   * `unknown`, never as `lost`.
   */
  async function startLinked(row: RunRow, spec: RunSpec, cmd: ReturnType<Provider['command']>, commandId: string): Promise<{ ok: boolean; reason: string | null; run: RunView }> {
    const runId = row.id;
    const runDir = row.runDir as string;
    const machine = String(row.machine);
    const link = linkOf(row);
    if (!link) {
      const lost = await markLost(row, 'link-unavailable');
      return { ok: false, reason: `machine ${machine} has no link`, run: toView((lost ?? row) as Rec) };
    }
    // The local mirror of the run folder: what is staged is first written here. No credential is issued: a remote run never calls the server.
    mkdirSync(runDir, { recursive: true });
    // The wrapper and every file the command line names go over as one folder of single files; none of them needs anything else on the target.
    const bundleDir = join(runDir, 'bundle');
    const bundled: string[] = [];
    if (!existsSync(wrapperBundle)) {
      const lost = await markLost(row, 'bundle-missing');
      return { ok: false, reason: `the wrapper bundle is missing (${wrapperBundle}); run the build`, run: toView((lost ?? row) as Rec) };
    }
    try {
      mkdirSync(bundleDir, { recursive: true });
      copyFileSync(wrapperBundle, join(bundleDir, 'wrapper.cjs'));
      bundled.push(join(bundleDir, 'wrapper.cjs'));
      for (const f of cmd.runFiles ?? []) {
        checkLinkFileName(f.name);
        copyFileSync(f.source, join(bundleDir, f.name));
        bundled.push(join(bundleDir, f.name));
      }
    } catch (e) {
      const lost = await markLost(row, 'command-refused');
      return { ok: false, reason: (e as Error).message, run: toView((lost ?? row) as Rec) };
    }
    writeFileSync(
      join(runDir, 'spec.json'),
      JSON.stringify({ formatVersion: FORMAT_VERSIONS.runFile, file: cmd.file, resolveFile: true, args: cmd.args, env: { ...cmd.env, KIM_RUN_ID: runId }, unsetEnv: runUnset([]), cwd: spec.cwd, ...(cmd.stdin !== undefined ? { stdin: cmd.stdin } : {}), timeoutSec: spec.timeoutSec }),
    );
    const staging = await advance(runId, ['reserved'], { status: 'launching', startedAt: iso(clock.now()), step: 'staging' });
    if (!staging) return { ok: false, reason: 'raced', run: toView(((await getRow(runId)) ?? row) as Rec) };
    await recordStartContext(row, commandId, spec);
    return continueLinked(row, staging);
  }

  /**
   * Stages the files of a run on its machine and starts the wrapper (step `staging` to `awaiting-receipt`), from the local mirror of the run folder:
   * the same code serves a first start and the one repeat after a server restart in the middle of staging (4.3 and 5).
   */
  async function continueLinked(row: RunRow, staging: RunRow): Promise<{ ok: boolean; reason: string | null; run: RunView }> {
    const runId = row.id;
    const runDir = row.runDir as string;
    const machine = String(row.machine);
    const link = linkOf(row) as MachineLink;
    const bundleDir = join(runDir, 'bundle');
    const bundled = existsSync(bundleDir) ? readdirSync(bundleDir).map((n) => join(bundleDir, n)) : [];

    const lostAt = async (reason: string, detail: string): Promise<{ ok: boolean; reason: string | null; run: RunView }> => {
      const lost = await markLost(staging, reason);
      return { ok: false, reason: detail, run: toView((lost ?? staging) as Rec) };
    };

    try {
      await link.put([join(runDir, 'spec.json')], link.runRel(runId));
      await link.put(bundled, `${link.runRel(runId)}/bundle`);
    } catch (e) {
      // Staging starts no process; a leftover folder is removed at the next reachable call.
      return lostAt('start-failed', (e as Error).message);
    }
    // The owner cancelled while the files were going over: nothing is started, and what was put is removed.
    if ((await getRow(runId))?.pendingCancel === true) {
      const cancelled = await advance(runId, ['launching'], { status: 'cancelled', endedAt: iso(clock.now()) }, traceFor(row, { kind: 'action', name: 'sessions.run.cancelled', reason: 'cancel-during-staging', outcome: 'cancelled' }));
      try {
        await link.removeRun(runId);
      } catch {
        // the folder is removed at the next reachable call
      }
      if (cancelled) await runEnded(row, 'fail');
      return { ok: false, reason: 'cancelled', run: toView(((cancelled ?? (await getRow(runId))) ?? staging) as Rec) };
    }
    await advance(runId, ['launching'], { step: 'spawning' });
    return spawnLinked(row, staging);
  }

  /** The launch call of a run on a linked machine and what each answer means (4.3). Safe to repeat: the script returns an earlier launch. */
  async function spawnLinked(row: RunRow, staging: RunRow): Promise<{ ok: boolean; reason: string | null; run: RunView }> {
    const runId = row.id;
    const machine = String(row.machine);
    const link = linkOf(row) as MachineLink;
    const lostAt = async (reason: string, detail: string): Promise<{ ok: boolean; reason: string | null; run: RunView }> => {
      const lost = await markLost(staging, reason);
      return { ok: false, reason: detail, run: toView((lost ?? staging) as Rec) };
    };
    const unknownAt = async (cause: string): Promise<{ ok: boolean; reason: string | null; run: RunView }> => {
      const cur = await advance(runId, ['launching'], { status: 'unknown', step: 'spawning' }, traceFor(row, { kind: 'failure', name: 'sessions.run.unknown', reason: cause, inputs: { machine }, outcome: 'unknown' }));
      return { ok: true, reason: null, run: toView(((cur ?? (await getRow(runId))) ?? staging) as Rec) };
    };

    let answer: SpawnResult;
    try {
      // The program and its paths are placed by the link on the machine (`node` and the run folder there); `bundle/wrapper.cjs` is a name inside the run folder.
      answer = await link.spawnDetached({ runId, file: 'node', args: ['bundle/wrapper.cjs', '--run-id', runId] });
    } catch (e) {
      const code = (e as LinkError).code;
      return unknownAt(code === 'lock-held' ? 'launch-in-progress' : (e as LinkError).kind === 'unreachable' ? 'unreachable' : 'spawn-failed');
    }
    switch (answer.state) {
      case 'cancelled': {
        const cancelled = await advance(runId, ['launching'], { status: 'cancelled', endedAt: iso(clock.now()) }, traceFor(row, { kind: 'action', name: 'sessions.run.cancelled', reason: 'cancel-before-launch', outcome: 'cancelled' }));
        if (cancelled) await runEnded(row, 'fail');
        return { ok: false, reason: 'cancelled', run: toView(((cancelled ?? (await getRow(runId))) ?? staging) as Rec) };
      }
      case 'expired':
        return lostAt('start-failed', 'the lease of the run ended before it was launched');
      case 'creating':
        // An earlier launch left no pid: the process may exist.
        return unknownAt('launch-incomplete');
      case 'created': {
        const cur = await advance(
          runId,
          ['launching'],
          { step: 'awaiting-receipt', pid: answer.pid, bornAt: answer.bornAt },
          traceFor(row, { kind: 'action', name: 'sessions.run.spawned', reason: answer.existing ? 'earlier-launch' : 'spawned', inputs: { machine, pid: answer.pid, provider: row.provider, model: row.model, profile: row.profile }, outcome: 'awaiting-receipt' }),
        );
        return { ok: true, reason: null, run: toView(((cur ?? (await getRow(runId))) ?? staging) as Rec) };
      }
    }
  }

  /**
   * Where a run on a linked machine will execute, from a probe of that machine (4.4): the program, the folders and the run folder there.
   * Nothing has been started or staged at this point, so every refusal is a `lost` run that left nothing behind.
   */
  async function targetOf(row: RunRow, provider: Provider): Promise<{ target: RunTarget } | { lost: { ok: boolean; reason: string | null; run: RunView } }> {
    const refuse = async (reason: string, detail: string) => {
      const lost = await markLost(row, reason);
      return { lost: { ok: false, reason: detail, run: toView((lost ?? row) as Rec) } };
    };
    const link = linkOf(row);
    if (!link) return refuse('link-unavailable', `machine ${String(row.machine)} has no link`);
    if (provider.capabilities.remote !== true) return refuse('provider-not-remote', `provider ${provider.id} cannot run on machine ${String(row.machine)}`);
    const probe = await link.probe();
    if (!probe.reachable) return refuse('machine-unreachable', `machine ${String(row.machine)} did not answer the probe: ${probe.limits.join('; ')}`);
    if (!probe.node) return refuse('no-node-on-target', `machine ${String(row.machine)} has no node`);
    // A relative work folder would be read against whatever directory a process happens to start in: the run folder must be an absolute path.
    if (!isAbsoluteTargetPath(probe.workRoot)) return refuse('machine-unfit', `machine ${String(row.machine)} reports a work folder that is not an absolute path`);
    if (!probe.workRootWritable || !probe.canSpawnDetached) return refuse('machine-unfit', `machine ${String(row.machine)} cannot run a detached process: ${probe.limits.join('; ')}`);
    return { target: { os: probe.os, home: probe.home, tmp: probe.tmp, nodePath: probe.node.path, runDir: `${probe.workRoot.replace(/\\/g, '/').replace(/\/+$/, '')}/${link.runRel(row.id)}` } };
  }

  /**
   * A cancel of a run on a linked machine. The process is on another machine and cannot be seen to stop here, so the run is not cancelled at once:
   * `pendingCancel` is set and the marker is put when the machine answers; `cancelled` follows only from a status call that shows the process gone.
   */
  async function cancelLinked(row: RunRow, reason: string): Promise<{ run: RunView | null }> {
    if (row.status === 'reserved') {
      // Nothing exists on the machine yet.
      const cur = await advance(row.id, ['reserved'], { status: 'cancelled', endedAt: iso(clock.now()) }, traceFor(row, { kind: 'action', name: 'sessions.run.cancelled', reason, outcome: 'cancelled' }));
      if (cur) await runEnded(row, 'fail');
      return { run: toView((cur ?? (await getRow(row.id)) ?? row) as Rec) };
    }
    const cur = row.pendingCancel === true ? row : await advance(row.id, ACTIVE_RUN_STATUSES, { pendingCancel: true }, traceFor(row, { kind: 'action', name: 'sessions.run.cancel-requested', reason, outcome: 'pending' }));
    const link = linkOf(row);
    const runDir = row.runDir as string;
    if (link) {
      try {
        mkdirSync(runDir, { recursive: true });
        writeFileSync(join(runDir, 'cancel'), reason);
        await link.put([join(runDir, 'cancel')], link.runRel(row.id));
      } catch (e) {
        logger.warn('the cancel marker of a run on a linked machine could not be put; it is put again at the next call', { runId: row.id, error: (e as Error).message });
      }
    }
    return { run: toView((cur ?? (await getRow(row.id)) ?? row) as Rec) };
  }

  // ---- Runs on linked machines: the status poll (machine-transport.md, 4.5 and 5) ----------------------------------------------------

  /** Runs whose start is being made by this process right now: the poll leaves them alone (they are not "found mid-staging"). */
  const startingNow = new Set<string>();
  /** The poll (by its number) whose answer was last applied to a run, or that the run's own action made out of date. */
  const appliedSeq = new Map<string, number>();
  /** An action on the machine (a start, a launch repeat, a marker, a stop) makes the answer of a poll that was already taken, or is in flight, out of date for that run. */
  const markActed = (id: string, machine: unknown): void => {
    const p = polls.get(String(machine));
    appliedSeq.set(id, p ? (p.inflight ? p.seq + 1 : p.seq) : 0);
  };
  /** Runs whose staging was repeated once after a restart. */
  const restaged = new Set<string>();
  /** The launch retries of a run whose launch left no `launch.json` (`neverLaunched`): the one repeat, then the cancel marker, then lost. */
  const launchTries = new Map<string, { respawned: boolean; cancelPut: boolean }>();
  /** Runs whose cancel marker is on the machine, and when the cancel was first seen by a poll (the grace time before `stop`). */
  const cancelMarked = new Set<string>();
  const cancelSeenAt = new Map<string, number>();
  const collectFailures = new Map<string, number>();
  const LAUNCH_STEPS: ReadonlyArray<string> = ['staging', 'spawning', 'awaiting-receipt'];
  const COLLECT_FAILURES_SIGNAL = 10;

  /** The status of every live run of one machine, in one call, at most once per `linkPollMs`; concurrent callers share the call. */
  async function pollMachine(machine: string): Promise<MachinePoll | null> {
    const link = opts.links?.get(machine);
    if (!link) return null;
    let p = polls.get(machine);
    if (!p) {
      p = { at: 0, ok: false, byRun: new Map(), lastSeenAt: null, inflight: null, seq: 0 };
      polls.set(machine, p);
    }
    if (p.inflight) {
      await p.inflight;
      return p;
    }
    if (p.at > 0 && clock.now().getTime() - p.at < linkPollMs) return p;
    const poll = p;
    poll.inflight = (async () => {
      const rows = (await storage.transaction((tx) => tx.find('runs', { where: { machine, status: { in: ACTIVE_RUN_STATUSES } } }))) as RunRow[];
      const ids = rows.filter((r) => r.status !== 'reserved').map((r) => ({ runId: r.id }));
      try {
        const out = ids.length > 0 ? await link.status(ids, { receiptTimeoutSec: Math.round(linkReceiptTimeoutMs / 1000) }) : [];
        poll.byRun = new Map(out.map((s) => [s.runId, s]));
        if (ids.length > 0) {
          poll.ok = true;
          poll.lastSeenAt = iso(clock.now());
        }
      } catch (e) {
        // Whatever the failure was, nothing is asserted about the runs: they are `unknown` for this poll (a status call that fails is never "dead").
        poll.ok = false;
        poll.byRun = new Map();
        logger.warn('the status poll of a linked machine failed', { machine, error: (e as Error).message });
      }
      // A run whose start was being made while the poll was taken has a half-staged answer: it is not applied.
      for (const id of startingNow) poll.byRun.delete(id);
      poll.at = clock.now().getTime();
      poll.seq++;
    })().finally(() => {
      poll.inflight = null;
    });
    await poll.inflight;
    if (poll.ok) await retryPendingFinalize(machine);
    return poll;
  }

  /** The workspace finalize that could not be made when a run ended is made again once its machine answers. */
  async function retryPendingFinalize(machine?: string): Promise<void> {
    for (const { runId, outcome } of pendingRuns()) {
      const row = await getRow(runId);
      if (!row) {
        clearPending(runId);
        continue;
      }
      if (!row.machine || (machine !== undefined && row.machine !== machine)) continue;
      await closeWorkspace(row, outcome);
      // Finalized, or nothing left to finalize (no workspace record): the marker goes and the folder on the machine is removed.
      const done = existsSync(join(row.runDir as string, 'workspace.finalized')) || !existsSync(join(row.runDir as string, 'workspace.json'));
      if (!done) continue;
      clearPending(runId);
      await cleanLinkedRun(row);
    }
  }

  async function markUnknown(row: RunRow, cause: string): Promise<RunRow | null> {
    if (row.status === 'unknown') return row;
    return advance(row.id, ['launching', 'running'], { status: 'unknown' }, traceFor(row, { kind: 'failure', name: 'sessions.run.unknown', reason: cause, inputs: { machine: row.machine, step: row.step ?? null }, outcome: 'unknown' }));
  }

  /** Copies named files of a run folder on the machine into the local mirror. A file that is not there fails only when it is required. */
  async function collectFiles(row: RunRow, required: string[], optional: string[]): Promise<void> {
    const link = linkOf(row) as MachineLink;
    const runDir = row.runDir as string;
    mkdirSync(runDir, { recursive: true });
    if (required.length > 0) await link.get(link.runRel(row.id), runDir, required);
    for (const name of optional) {
      try {
        await link.get(link.runRel(row.id), runDir, [name]);
      } catch (e) {
        if ((e as LinkError).kind === 'unreachable') throw e;
        // the file does not exist on the machine (a run that wrote no stderr)
      }
    }
  }

  async function putCancelMarker(row: RunRow): Promise<boolean> {
    if (cancelMarked.has(row.id)) return true;
    const link = linkOf(row);
    if (!link) return false;
    try {
      const runDir = row.runDir as string;
      mkdirSync(runDir, { recursive: true });
      writeFileSync(join(runDir, 'cancel'), 'cancel');
      await link.put([join(runDir, 'cancel')], link.runRel(row.id));
      cancelMarked.add(row.id);
      return true;
    } catch {
      return false;
    }
  }

  /** A run on a linked machine is judged from the poll of its machine (4.5), never from this machine's files and processes. */
  async function refreshLinked(row: RunRow): Promise<RunRow> {
    if (row.status === 'reserved' || startingNow.has(row.id)) return row;
    const poll = await pollMachine(String(row.machine));
    const cur = ((await getRow(row.id)) ?? row) as RunRow;
    if (!ACTIVE_RUN_STATUSES.includes(cur.status) || cur.status === 'reserved' || startingNow.has(cur.id)) return cur;
    // A machine whose link is gone, or that did not answer: nothing is asserted (unknown), and nothing is restarted.
    if (!poll || !poll.ok) return (await markUnknown(cur, poll ? 'unreachable' : 'link-unavailable')) ?? cur;
    const st = poll.byRun.get(cur.id);
    if (!st) return cur; // started after the poll was taken: the next poll sees it
    // One answer is applied once. A refresh inside the poll time reads the same answer again, and repeating a step it already caused (a second launch
    // repeat, a cancel marker after a launch) would act on the machine's old state.
    if (appliedSeq.get(cur.id) === poll.seq) return cur;
    appliedSeq.set(cur.id, poll.seq);
    try {
      return await applyStatus(cur, st);
    } catch (e) {
      // A call to the machine failed in the middle of a step: the step is repeated at the next poll.
      logger.warn('a step of a run on a linked machine could not be completed; it is repeated at the next poll', { runId: cur.id, error: (e as Error).message });
      return ((await getRow(cur.id)) ?? cur) as RunRow;
    }
  }

  /** What one status answer means for one run: the rows of the table in machine-transport.md, section 5, in the order the document checks them. */
  async function applyStatus(row: RunRow, st: LinkRunStatus): Promise<RunRow> {
    const id = row.id;
    const link = linkOf(row) as MachineLink;
    let cur = row;
    const reload = async (): Promise<RunRow> => (cur = ((await getRow(id)) ?? cur) as RunRow);
    const held = cur.step === 'collecting' || cur.step === 'finalizing';

    // The run was found mid-staging by a server that restarted: staging is repeated once from the mirror (put is idempotent), then lost.
    if (cur.status === 'launching' && cur.step === 'staging') {
      if (restaged.has(id)) return (await markLost(cur, 'start-failed')) ?? (await reload());
      restaged.add(id);
      const r = await continueLinked(cur, cur);
      markActed(id, cur.machine);
      return ((await getRow(r.run.id)) ?? cur) as RunRow;
    }

    // The machine answers again: the run returns to the state its step says (a run in a launch step was launching, any other was running).
    if (cur.status === 'unknown') {
      const was = LAUNCH_STEPS.includes(String(cur.step)) ? 'launching' : 'running';
      cur = (await advance(id, ['unknown'], { status: was }, traceFor(cur, { kind: 'action', name: 'sessions.run.reachable', reason: 'status-answered', inputs: { machine: cur.machine, step: cur.step ?? null }, outcome: was }))) ?? (await reload());
    }

    if (!st.folder) {
      // A run that was already being finalized has its files in the local mirror: it finishes from the copy.
      if (cur.step === 'finalizing' && existsSync(join(cur.runDir as string, 'exit.json'))) return collectAndFinalize(cur, st);
      if (cur.step === 'spawning' || cur.step === 'staging') return (await markLost(cur, 'start-failed')) ?? (await reload());
      return (await markLost(cur, 'run-folder-missing')) ?? (await reload());
    }

    // A run that is being collected or finalized goes on whatever else is asked of it: its process has ended.
    if (held || (st.exit.present && cur.pendingCancel !== true)) return collectAndFinalize(cur, st);

    if (cur.pendingCancel === true) return handleLinkedCancel(cur, st);

    // The launch: what the status shows about a launch that did not finish.
    if (st.verdict === 'cancelledBeforeLaunch') {
      const cancelled = await advance(id, ['launching'], { status: 'cancelled', endedAt: iso(clock.now()) }, traceFor(cur, { kind: 'action', name: 'sessions.run.cancelled', reason: 'cancel-before-launch', outcome: 'cancelled' }));
      if (cancelled) await runEnded(cur, 'fail');
      return cancelled ?? (await reload());
    }
    if (st.verdict === 'neverLaunched') {
      const t = launchTries.get(id) ?? { respawned: false, cancelPut: false };
      launchTries.set(id, t);
      if (!t.respawned) {
        // One repeat: safe, because the launch script returns an earlier `launch.json` instead of starting a second process.
        t.respawned = true;
        await spawnLinked(cur, cur);
        markActed(id, cur.machine);
        return reload();
      }
      if (!t.cancelPut) {
        // A delayed launch script then refuses at its first step; the next status call decides.
        if (await putCancelMarker(cur)) t.cancelPut = true;
        markActed(id, cur.machine);
        return reload();
      }
      // The folder on the machine is removed when the run ends (`runEnded`).
      return (await markLost(cur, 'start-failed')) ?? (await reload());
    }
    if (st.verdict === 'notStarted') {
      if (!(await putCancelMarker(cur))) return (await markUnknown(cur, 'cancel-marker-not-put')) ?? (await reload());
      return (await markLost(cur, 'start-failed')) ?? (await reload());
    }

    // A launch that finished: the identity is stored and the run waits for its receipt.
    if (cur.step === 'spawning' && st.launch?.state === 'created') {
      cur = (await advance(id, ['launching'], { step: 'awaiting-receipt', pid: st.launch.pid, bornAt: st.launch.bornAt }, traceFor(cur, { kind: 'action', name: 'sessions.run.spawned', reason: 'launch-record', inputs: { machine: cur.machine, pid: st.launch.pid }, outcome: 'awaiting-receipt' }))) ?? (await reload());
    }

    // The receipt: the wrapper is up.
    if (cur.status === 'launching' && st.receipt.present) {
      const r = (st.receipt.content ?? {}) as { wrapperPid?: unknown; wrapperBornAt?: unknown; childPid?: unknown; childBornAt?: unknown };
      const wrapperPid = typeof r.wrapperPid === 'number' ? r.wrapperPid : (st.launch?.pid ?? null);
      return (
        (await advance(
          id,
          ['launching'],
          {
            status: 'running',
            step: null,
            pid: wrapperPid,
            childPid: typeof r.childPid === 'number' ? r.childPid : null,
            bornAt: typeof r.wrapperBornAt === 'string' ? r.wrapperBornAt : (st.launch?.bornAt ?? null),
            childBornAt: typeof r.childBornAt === 'string' ? r.childBornAt : null,
            heartbeatAt: heartbeatOf(st),
          },
          traceFor(cur, { kind: 'action', name: 'sessions.run.started', reason: 'receipt', inputs: { machine: cur.machine, provider: cur.provider, model: cur.model, profile: cur.profile, reservedToStartMs: Math.max(0, clock.now().getTime() - Date.parse(cur.reservedAt as string)) }, outcome: 'running' }),
        )) ?? (await reload())
      );
    }

    if (cur.status === 'launching') {
      // No receipt yet: past the receipt time, a live process is adopted with the identity of `launch.json`, a dead one ends the run.
      const waited = clock.now().getTime() - Date.parse((cur.startedAt as string | null) ?? (cur.reservedAt as string));
      if (cur.step === 'awaiting-receipt' && waited >= linkReceiptTimeoutMs) {
        if (st.proc === 'alive') {
          return (
            (await advance(id, ['launching'], { status: 'running', step: null, pid: st.launch?.pid ?? cur.pid, bornAt: st.launch?.bornAt ?? cur.bornAt, heartbeatAt: heartbeatOf(st) }, traceFor(cur, { kind: 'action', name: 'sessions.run.adopted', reason: 'receipt-timeout-alive', inputs: { machine: cur.machine }, outcome: 'running' }))) ?? (await reload())
          );
        }
      }
      // Both processes are gone and no exit file was left, before or after the receipt: what the output holds decides (the row of `dead` in section 5).
      if (st.proc === 'dead' && !st.exit.present) return endDeadRun(cur, st);
      return cur;
    }

    // Running.
    if (st.proc === 'dead' && !st.exit.present) return endDeadRun(cur, st);
    const hb = heartbeatOf(st);
    if (hb && hb !== cur.heartbeatAt) {
      await storage.transaction((tx) => tx.update('runs', id, { heartbeatAt: hb }, { status: 'running' }));
      return reload();
    }
    return cur;
  }

  /** Both processes are gone and no exit file was left: the output is collected, and a finished answer in it is applied as for a local run; otherwise the run is lost. */
  async function endDeadRun(row: RunRow, st: LinkRunStatus): Promise<RunRow> {
    try {
      await collectFiles(row, [], ['stdout.jsonl', 'stderr.log']);
    } catch {
      return row; // the machine stopped answering: held
    }
    const recovered = await recoverFromOutput(row);
    if (recovered) return recovered;
    return (await markLost(row, st.receipt.present ? 'wrapper-gone' : 'start-failed')) ?? (((await getRow(row.id)) ?? row) as RunRow);
  }

  /** When the heartbeat file was last written, from its age on the machine (computed there, so the two clocks never meet). */
  function heartbeatOf(st: LinkRunStatus): string | null {
    return st.heartbeatAgeSec === null ? null : iso(new Date(clock.now().getTime() - st.heartbeatAgeSec * 1000));
  }

  /** The run's process ended (exit file seen): its files are copied to the mirror, then the outcome is applied as it is for a local run. */
  async function collectAndFinalize(row: RunRow, st: LinkRunStatus): Promise<RunRow> {
    const id = row.id;
    let cur = row;
    if (cur.step !== 'collecting' && cur.step !== 'finalizing') {
      // The wrapper ended before or without a receipt (executable not found, cancel before start) or while running: the run is `running`, collecting.
      cur = (await advance(id, ['launching', 'unknown', 'running'], { status: 'running', step: 'collecting' }, traceFor(cur, { kind: 'action', name: 'sessions.run.collecting', reason: 'exit-file', inputs: { machine: cur.machine }, outcome: 'collecting' }))) ?? (((await getRow(id)) ?? cur) as RunRow);
    }
    if (cur.step === 'collecting') {
      try {
        await collectFiles(cur, st.receipt.present ? ['exit.json', 'receipt.json'] : ['exit.json'], ['stdout.jsonl', 'stderr.log']);
      } catch (e) {
        const n = (collectFailures.get(id) ?? 0) + 1;
        collectFailures.set(id, n);
        if (n === COLLECT_FAILURES_SIGNAL) {
          logger.error('the files of a finished run could not be collected from its machine', { event: 'link.collect-failed', runId: id, machine: String(cur.machine), failures: n, error: (e as Error).message });
        }
        return cur; // held: the same step is made again at the next poll
      }
      collectFailures.delete(id);
      cur = (await advance(id, ['running'], { step: 'finalizing' })) ?? (((await getRow(id)) ?? cur) as RunRow);
    }
    const exit = readJson<ExitFile>(join(cur.runDir as string, 'exit.json'));
    if (!exit) {
      // The mirror lost the file (cleaned by hand): collect it again.
      await advance(id, ['running'], { step: 'collecting' });
      return (((await getRow(id)) ?? cur) as RunRow);
    }
    const done = await finalize(cur, exit);
    return (done ?? ((await getRow(id)) ?? cur)) as RunRow;
  }

  /**
   * A cancel of a run on a linked machine, completed from the poll: the marker is put, `stop` follows after the grace time, and `cancelled` only when
   * a reachable status shows the process gone (exit file or dead), or that it never started.
   */
  async function handleLinkedCancel(row: RunRow, st: LinkRunStatus): Promise<RunRow> {
    const id = row.id;
    const link = linkOf(row) as MachineLink;
    const nowMs = clock.now().getTime();
    if (!cancelSeenAt.has(id)) cancelSeenAt.set(id, nowMs);
    await putCancelMarker(row);
    const gone = st.exit.present || st.proc === 'dead' || st.verdict === 'neverLaunched' || st.verdict === 'cancelledBeforeLaunch' || (st.launch === null && !st.lockHeld);
    if (gone) {
      const cancelled = await advance(id, ACTIVE_RUN_STATUSES, { status: 'cancelled', endedAt: iso(clock.now()) }, traceFor(row, { kind: 'action', name: 'sessions.run.cancelled', reason: 'cancel-confirmed', inputs: { machine: row.machine }, outcome: 'cancelled' }));
      if (cancelled) {
        cancelSeenAt.delete(id);
        cancelMarked.delete(id);
        await runEnded(row, 'fail');
      }
      return (cancelled ?? ((await getRow(id)) ?? row)) as RunRow;
    }
    if (nowMs - (cancelSeenAt.get(id) as number) >= cancelGraceMs) {
      try {
        await link.stop(id, {
          wrapperPid: (row.pid as number | null) ?? null,
          wrapperBornAt: (row.bornAt as string | null) ?? null,
          childPid: (row.childPid as number | null) ?? null,
          childBornAt: (row.childBornAt as string | null) ?? null,
        });
      } catch (e) {
        logger.warn('a run on a linked machine could not be stopped; it is tried again at the next poll', { runId: id, error: (e as Error).message });
      }
      markActed(id, row.machine);
    }
    return row;
  }

  const handlers: Handlers<typeof sessionsContract> = {
    async reserveRun(req) {
      return storage.transaction(async (tx) => {
        const prev = await tx.get('commands', req.commandId);
        if (prev) return prev.result as never;
        const existing = await tx.find('runs', { where: { runKey: req.runKey }, limit: 1 });
        const at = iso(clock.now());
        let row: Rec;
        let created = false;
        if (!existing[0] && req.taskId !== null) {
          // One run per task, whatever machine it is on: a re-request while a run is live (also an `unknown` one) is refused. Judgment runs have no task.
          const live = await tx.find('runs', { where: { taskId: req.taskId, status: { in: ACTIVE_RUN_STATUSES } }, orderBy: [{ field: 'reservedAt' }], limit: 1 });
          // Not remembered under the command id: the same request is asked again once the live run has ended.
          if (live[0]) return { run: toView(live[0]), created: false, refused: 'task-has-live-run' } as never;
        }
        if (existing[0]) row = existing[0];
        else {
          const id = ids();
          row = {
            id,
            taskId: req.taskId,
            taskRev: req.taskRev,
            runKey: req.runKey,
            kind: req.kind ?? 'work',
            status: 'reserved',
            provider: req.provider,
            model: req.model,
            profile: req.profile,
            account: req.account,
            reservationId: req.reservationId,
            runDir: join(runRoot, id),
            spec: { ...req.spec, runId: id, ...(req.workspace ? { workspace: req.workspace } : {}) },
            pid: null,
            childPid: null,
            bornAt: null,
            childBornAt: null,
            attempt: req.attempt,
            outcome: null,
            result: null,
            usage: null,
            modelsUsed: [],
            sessionId: null,
            reservedAt: at,
            startedAt: null,
            heartbeatAt: null,
            endedAt: null,
            machine: req.machine ?? null,
            step: null,
            pendingCancel: false,
          };
          await tx.insert('runs', row);
          created = true;
          await outbox.record(tx, traceFor(row, { kind: 'action', name: 'sessions.run.reserved', commandId: req.commandId, reason: 'reserved', inputs: { runKey: req.runKey, attempt: req.attempt, provider: req.provider, model: req.model }, outcome: 'reserved' }));
        }
        const result = { run: toView(row), created };
        await tx.insert('commands', { id: req.commandId, result, at });
        return result as never;
      });
    },

    async openExternal(req) {
      return storage.transaction(async (tx) => {
        const prev = await tx.get('commands', req.commandId);
        if (prev) return prev.result as never;
        const bad = externalWorkerProblem(req.workerKind, req.workerId);
        if (bad) throw new Error(`openExternal: ${bad}`);
        const at = iso(clock.now());
        const existing = await tx.find('runs', { where: { runKey: req.runKey }, limit: 1 });
        let row: Rec;
        let created = false;
        if (existing[0]) {
          // The same run key answers the same claim only: same task, claimer and worker, and the run still live. A terminal run is never reused.
          const e = existing[0];
          const same = e.kind === 'external' && String(e.taskId) === String(req.taskId) && e.claimedBy === req.claimedBy && e.workerKind === req.workerKind && ACTIVE_RUN_STATUSES.includes(e.status as never);
          if (!same) return { run: toView(e), created: false, refused: 'run-key-used' } as never;
          row = e;
        } else {
          const live = await tx.find('runs', { where: { taskId: req.taskId, status: { in: ACTIVE_RUN_STATUSES } }, orderBy: [{ field: 'reservedAt' }], limit: 1 });
          if (live[0]) {
            // A repeat of the claim by the same principal gets its own run back (and its lease renewed); anything else is refused, and not remembered.
            if (live[0].kind === 'external' && live[0].claimedBy === req.claimedBy) {
              const spec = (live[0].spec ?? {}) as { leaseTtlSec?: number | null };
              if (spec.leaseTtlSec != null) await tx.update('runs', live[0].id as string, { heartbeatAt: at });
              return { run: toView({ ...live[0], ...(spec.leaseTtlSec != null ? { heartbeatAt: at } : {}) }), created: false } as never;
            }
            return { run: toView(live[0]), created: false, refused: 'task-has-live-run' } as never;
          }
          const id = ids();
          row = {
            id,
            taskId: req.taskId,
            taskRev: req.taskRev,
            runKey: req.runKey,
            kind: 'external',
            claimedBy: req.claimedBy,
            workerKind: req.workerKind,
            workerId: req.workerKind === 'session' ? null : req.workerId,
            status: 'running',
            provider: req.provider,
            model: req.model,
            profile: 'external',
            account: req.account,
            reservationId: null,
            // Never created: an external run has no run folder.
            runDir: join(runRoot, id),
            spec: { leaseTtlSec: req.leaseTtlSec, due: req.due, host: req.host, cwd: req.cwd },
            pid: null,
            childPid: null,
            bornAt: null,
            childBornAt: null,
            attempt: 1,
            outcome: null,
            result: null,
            usage: null,
            modelsUsed: [],
            sessionId: null,
            reservedAt: at,
            startedAt: at,
            heartbeatAt: at,
            endedAt: null,
            machine: null,
            step: null,
            pendingCancel: false,
          };
          await tx.insert('runs', row);
          created = true;
          await outbox.record(tx, traceFor(row, { kind: 'action', name: 'sessions.run.opened', commandId: req.commandId, reason: 'external-claim', inputs: { runKey: req.runKey, claimedBy: req.claimedBy, workerKind: req.workerKind, workerId: workerOf(toView(row)).id, leaseTtlSec: req.leaseTtlSec, due: req.due }, outcome: 'opened' }));
        }
        const result = { run: toView(row), created };
        await tx.insert('commands', { id: req.commandId, result, at });
        return result as never;
      });
    },

    async touch({ claimedBy }) {
      return storage.transaction(async (tx) => {
        const at = iso(clock.now());
        const rows = await tx.find('runs', { where: { status: 'running', kind: 'external', claimedBy } });
        let renewed = 0;
        for (const r of rows) {
          if (((r.spec ?? {}) as { leaseTtlSec?: number | null }).leaseTtlSec == null) continue;
          await tx.update('runs', r.id as string, { heartbeatAt: at }, { status: 'running' });
          renewed++;
        }
        return { renewed };
      });
    },

    async endExternal({ commandId, runId, outcome, result, usage }) {
      return storage.transaction(async (tx) => {
        // A retry of the same command answers what the first answered ("I ended it"), not "a lapse won".
        const prev = await tx.get('commands', commandId);
        if (prev) return prev.result as never;
        const row = (await tx.get('runs', runId)) as RunRow | null;
        if (!row || row.kind !== 'external') return { run: row ? toView(row) : null, ended: false } as never;
        if (row.status !== 'running') return { run: toView(row), ended: false } as never;
        const at = iso(clock.now());
        const patch = { status: 'ended', outcome, result, usage, endedAt: at };
        await tx.update('runs', runId, patch, { status: 'running' });
        await outbox.record(tx, traceFor(row, { kind: 'action', name: 'sessions.run.ended', reason: 'external-submit', inputs: { outcome }, outcome: 'ended' }));
        const out = { run: toView({ ...row, ...patch }), ended: true };
        await tx.insert('commands', { id: commandId, result: out, at });
        return out as never;
      });
    },

    async start({ commandId, runId }) {
      const row = await getRow(runId);
      if (!row) throw new Error(`no such run: ${runId}`);
      if (row.status !== 'reserved') return { ok: STARTED_STATUSES.includes(row.status), reason: `status-${row.status}`, run: toView(row) };
      const provider = providers.get(row.provider as string);
      if (!provider) {
        const lost = await markLost(row, 'provider-not-loaded');
        return { ok: false, reason: 'provider-not-loaded', run: toView((lost ?? row) as Rec) };
      }
      let spec = row.spec as Parameters<Provider['command']>[0];
      const quiet = (): boolean => opts.quiet?.((row.machine as string | null | undefined) ?? null, spec.timeoutSec) ?? false;
      if (quiet()) return undoQuiet(row);
      const runDir = row.runDir as string;
      mkdirSync(runDir, { recursive: true });
      // A run on a linked machine always has a workspace there: without a mapping it uses the shared folder under that machine's work folder, never a server path.
      const ws = (row.spec as { workspace?: RunWorkspace | null }).workspace ?? (row.machine ? { plugin: 'workspace-none', options: {}, project: null } : null);
      let target: RunTarget | undefined;
      if (row.machine) {
        // Before anything is prepared there: a machine or a provider that cannot take the run must leave nothing behind on it.
        const t = await targetOf(row, provider);
        if ('lost' in t) return t.lost;
        target = t.target;
      }
      let workspaceEnv: Record<string, string> = {};
      let workspaceUnset: string[] = [];
      if (ws) {
        // Before the command is built: the run starts in the folder the workspace plugin prepares (core 4.15.1).
        const inst = await openWorkspace(row, ws.plugin, ws.options);
        if (!inst) {
          const lost = await markLost(row, row.machine ? 'workspace-not-remote' : 'workspace-unavailable');
          return { ok: false, reason: row.machine ? `workspace plugin ${ws.plugin} is not loaded or cannot work on machine ${String(row.machine)}` : `workspace plugin ${ws.plugin} is not loaded`, run: toView((lost ?? row) as Rec) };
        }
        try {
          const prepared = await inst.prepare({ id: row.taskId as string | null, project: ws.project, ...(ws.units ? { units: ws.units } : {}) }, { id: row.id });
          spec = { ...spec, cwd: prepared.cwd };
          workspaceEnv = confinementEnv(prepared.env);
          workspaceUnset = confinementUnset(prepared.unsetEnv);
          const record: WorkspaceRecord = {
            formatVersion: FORMAT_VERSIONS.runFile,
            plugin: ws.plugin,
            options: ws.options,
            ref: prepared.ref,
            cwd: prepared.cwd,
            ...(Object.keys(workspaceEnv).length ? { env: workspaceEnv } : {}),
            ...(workspaceUnset.length ? { unsetEnv: workspaceUnset } : {}),
          };
          writeFileSync(join(runDir, 'workspace.json'), JSON.stringify(record));
          await storage.transaction((tx) => outbox.record(tx, traceFor(row, { kind: 'action', name: 'sessions.workspace.prepared', reason: 'prepared', inputs: { plugin: ws.plugin }, outcome: 'prepared' })));
        } catch (e) {
          // An expected conflict (a unit owned by another, busy or gone) is a typed answer, not a failure of the start: nothing was prepared and no process started.
          if (e instanceof WorkspaceConflictError) {
            const result = { summary: e.message.slice(0, 300), phase: 'prepare' as const, conflicts: e.conflicts, notes: [] as string[], ...conflictCaps(ws.plugin, inst) };
            const ended = await advance(row.id, ['reserved'], { status: 'ended', outcome: 'conflict', result, endedAt: iso(clock.now()) }, traceFor(row, { kind: 'failure', name: 'sessions.run.ended', reason: 'workspace-conflict', inputs: { phase: 'prepare', conflicts: e.conflicts.map((c) => ({ kind: c.kind, resource: c.resource.id })) }, outcome: 'conflict' }));
            return { ok: false, reason: 'workspace-conflict', run: toView((ended ?? row) as Rec) };
          }
          const lost = await markLost(row, 'workspace-prepare-failed');
          return { ok: false, reason: (e as Error).message, run: toView((lost ?? row) as Rec) };
        }
      }
      let file: string;
      let cmd: ReturnType<Provider['command']>;
      // The provider builds its command for the machine the run will be on, from what a process started there reports.
      if (target) spec = { ...spec, target };
      try {
        cmd = provider.command(spec);
        // The workspace's environment wins over the provider's: it pins where the run may work.
        if (Object.keys(workspaceEnv).length) cmd = { ...cmd, env: { ...cmd.env, ...workspaceEnv } };
      } catch (e) {
        // The provider refused to assemble the command (for example a guard it cannot keep): nothing is started.
        const lost = await markLost(row, 'command-refused');
        return { ok: false, reason: (e as Error).message, run: toView((lost ?? row) as Rec) };
      }
      if (quiet()) return undoQuiet(row);
      if (row.machine) {
        // The program of this provider on that machine, when `machines.json` says where it is (`providers.<id>.executable`); else the provider's own name, looked up there.
        const executable = opts.machineExecutable?.(String(row.machine), provider.id);
        startingNow.add(runId);
        try {
          return await startLinked(row, spec, executable ? { ...cmd, file: executable } : cmd, commandId);
        } finally {
          startingNow.delete(runId);
          markActed(runId, row.machine);
        }
      }
      try {
        file = resolveExecutable(cmd.file);
      } catch (e) {
        const lost = await markLost(row, e instanceof ExecutableNotFound ? 'executable-not-found' : 'resolve-failed');
        return { ok: false, reason: (e as Error).message, run: toView((lost ?? row) as Rec) };
      }
      mkdirSync(spec.cwd, { recursive: true });
      writeFileSync(
        join(runDir, 'spec.json'),
        JSON.stringify({ formatVersion: FORMAT_VERSIONS.runFile, file, args: cmd.args, env: { ...cmd.env, KIM_RUN_ID: runId }, unsetEnv: runUnset(workspaceUnset), cwd: spec.cwd, ...(cmd.stdin !== undefined ? { stdin: cmd.stdin } : {}), timeoutSec: spec.timeoutSec }),
      );

      const startedAt = iso(clock.now());
      const launching = await advance(runId, ['reserved'], { status: 'launching', startedAt });
      if (!launching) return { ok: false, reason: 'raced', run: toView(((await getRow(runId)) ?? row) as Rec) };

      await recordStartContext(row, commandId, spec);
      let wrapperHandle: { answer: SpawnResult | null; exited: () => boolean };
      try {
        wrapperHandle = await launchWrapper(runId, runDir, await issueWorker(runId, spec.timeoutSec));
      } catch (e) {
        const lost = await markLost(launching, 'spawn-failed');
        return { ok: false, reason: (e as Error).message, run: toView((lost ?? launching) as Rec) };
      }
      if (wrapperHandle.answer?.state === 'cancelled') return { ok: false, reason: 'cancelled', run: toView(((await getRow(runId)) ?? launching) as Rec) };

      const deadline = Date.now() + receiptTimeoutMs;
      let receipt = readReceipt(runDir);
      while (!receipt && Date.now() < deadline) {
        if (wrapperHandle.exited() && existsSync(join(runDir, 'exit.json'))) break;
        await sleep(50);
        receipt = readReceipt(runDir);
      }
      if (receipt) {
        const { row: cur, lost } = await adoptOrLost(launching, receipt);
        if (lost) return { ok: false, reason: 'receipt-pid-reused', run: toView(cur as Rec) };
        logger.info('run started', { runId, pid: receipt.wrapperPid });
        // Another refresh may have moved the run on already; report what it is now.
        return { ok: cur?.status === 'running' || cur?.status === 'ended', reason: null, run: toView(cur as Rec) };
      }
      // No receipt: it may have failed instantly (exit file) or be lost; refresh decides from the evidence.
      const after = await refreshRow((await getRow(runId)) as RunRow);
      const exited = existsSync(join(runDir, 'exit.json'));
      return { ok: exited || after.status === 'running', reason: after.status === 'launching' ? 'no-receipt-yet' : null, run: toView(after) };
    },

    async refresh({ runId }) {
      const row = await getRow(runId);
      if (!row) return { run: null };
      return { run: toView(await refreshRow(row)) };
    },

    async cancel({ runId, reason, cause }) {
      let row = await getRow(runId);
      if (!row) return { run: null };
      if (!ACTIVE_RUN_STATUSES.includes(row.status)) return { run: toView(row) };
      // The cause is stored before the branches below, so it survives a cancel that needs a later status call (a linked machine) and a restart.
      // First write wins: a later or concurrent cancel with another cause never replaces it (checked and written in one transaction).
      if (cause && (row.endCause ?? null) === null) {
        await storage.transaction(async (tx: Tx) => {
          const cur = (await tx.get('runs', runId)) as RunRow | null;
          if (cur && ACTIVE_RUN_STATUSES.includes(cur.status) && (cur.endCause ?? null) === null) await tx.update('runs', runId, { endCause: cause }, { status: cur.status });
        });
        row = (await getRow(runId)) ?? row;
      }
      if (row.kind === 'external') {
        const cur = await advance(runId, ACTIVE_RUN_STATUSES, { status: 'cancelled', endedAt: iso(clock.now()) }, traceFor(row, { kind: 'action', name: 'sessions.run.cancelled', reason, outcome: 'cancelled' }));
        return { run: toView((cur ?? (await getRow(runId)) ?? row) as Rec) };
      }
      if (row.machine) return cancelLinked(row, reason);
      const runDir = row.runDir as string;
      // The marker makes a wrapper that is still starting (or whose pid we cannot verify) stop on its own.
      try {
        if (existsSync(runDir)) writeFileSync(join(runDir, 'cancel'), reason);
      } catch {
        // best effort: the identity checks of the link still apply
      }
      // The link ends only what is positively the recorded process (pid and start time agree), and finds a wrapper that left no identity by its run folder.
      // The row's own record of the processes is the identity: a pid without a verified start time ends nothing, the marker stops that wrapper itself.
      try {
        await opts.link?.stop(runId, {
          wrapperPid: (row.pid as number | null) ?? null,
          wrapperBornAt: (row.bornAt as string | null) ?? null,
          childPid: (row.childPid as number | null) ?? null,
          childBornAt: (row.childBornAt as string | null) ?? null,
          runDir: (row.runDir as string | null) ?? null,
        });
      } catch (e) {
        logger.warn('the processes of a cancelled run could not be stopped through the link', { runId, error: (e as Error).message });
      }
      const cur = await advance(
        runId,
        ACTIVE_RUN_STATUSES,
        { status: 'cancelled', endedAt: iso(clock.now()) },
        traceFor(row, { kind: 'action', name: 'sessions.run.cancelled', reason, outcome: 'cancelled' }),
      );
      if (cur) await runEnded(row, 'fail');
      return { run: toView((cur ?? (await getRow(runId)) ?? row) as Rec) };
    },

    async get({ runId }) {
      const row = await getRow(runId);
      return row ? toView(row) : null;
    },

    async active(f) {
      const rows = await storage.transaction((tx) => tx.find('runs', { where: { status: { in: ACTIVE_RUN_STATUSES } }, orderBy: [{ field: 'reservedAt' }] }));
      let views = rows.map(toView);
      if (f?.kinds) views = views.filter((r) => f.kinds!.includes(r.kind));
      if (f?.workerKind) views = views.filter((r) => workerOf(r).kind === f.workerKind);
      if (f?.workerId) views = views.filter((r) => workerOf(r).id === f.workerId);
      return views;
    },

    async byTask({ taskId }) {
      const rows = await storage.transaction((tx) => tx.find('runs', { where: { taskId }, orderBy: [{ field: 'reservedAt' }] }));
      return rows.map(toView);
    },

    async pendingLandings({ taskId }) {
      const rows = await storage.transaction((tx) => tx.find('runs', { where: { taskId }, orderBy: [{ field: 'reservedAt' }] }));
      const out: RunLanding[] = [];
      for (const row of rows) {
        const rec = row.runDir ? readJson<WorkspaceRecord>(join(row.runDir as string, 'workspace.json')) : null;
        if (!rec) continue;
        try {
          const pending = await (await openWorkspace(row, rec.plugin, rec.options))?.pendingLanding?.(rec.ref);
          if (pending) out.push({ runId: row.id as string, ...pending });
        } catch (e) {
          logger.warn('the landing of a run could not be read', { runId: row.id as string, error: (e as Error).message });
          out.push({ runId: row.id as string, state: 'unknown', sha: null, ref: null, reasons: [(e as Error).message.split('\n')[0]!] });
        }
      }
      return out;
    },

    async traceOutbox({ afterSeq, limit }) {
      return (await outbox.read(afterSeq, limit)) as never;
    },
    async traceAck({ uptoSeq }) {
      return { removed: await outbox.ack(uptoSeq) };
    },
  };

  return { handlers, retryPendingFinalize: () => retryPendingFinalize() };
}
