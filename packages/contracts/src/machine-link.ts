import { z } from 'zod';
import type { PluginContext } from './provider.js';
import type { ProcessState } from './proc.js';

// The `machine-link` slot (docs/architecture/machine-transport.md, section 1): the one way the sessions module reaches the machine
// a run works on. A link moves files and starts or stops one process; it never streams. `link-local` implements it with `fs` and
// `child_process`, a remote kind (ssh) is a plugin and touches no core code.

/** `unreachable`: the machine could not be reached (nothing was asserted). `failed`: the operation ran and did not complete. */
export type LinkErrorKind = 'unreachable' | 'failed';

/** The longest excerpt of remote output a link error or trace event carries. */
export const LINK_EXCERPT_MAX = 500;

/** `lock-held`: a launch of the same run is in progress (it may still create the process, so the caller must not assume it did not). */
export type LinkErrorCode = 'lock-held' | 'script-error';

export class LinkError extends Error {
  override name = 'LinkError';
  readonly excerpt: string | undefined;
  constructor(
    readonly kind: LinkErrorKind,
    message: string,
    excerpt?: string,
    readonly code?: LinkErrorCode,
  ) {
    super(message);
    this.excerpt = excerpt === undefined ? undefined : excerpt.slice(0, LINK_EXCERPT_MAX);
  }
}

// ---- Names and paths (section 1.1) ----------------------------------------------------------------

/** A `workRoot` on a remote machine: relative to the remote user's home, no drive, no leading slash, no `..`. A local link takes an absolute folder instead. */
export const REMOTE_WORK_ROOT = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

/** One file or run folder name: a single path segment of safe characters. */
const SAFE_NAME = /^[A-Za-z0-9._-]{1,128}$/;

/** The run id of the server (a ULID). `removeRun` accepts nothing else. */
export const RUN_ID_ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

const isDots = (s: string): boolean => s === '.' || s === '..';

/** A `workRoot` that a remote link accepts, or the problem. Checked at load, before any connection. */
export function checkRemoteWorkRoot(value: unknown): string {
  if (typeof value !== 'string' || !REMOTE_WORK_ROOT.test(value) || value.split('/').some(isDots)) {
    throw new LinkError('failed', 'workRoot must be a folder relative to the remote home: letters, digits, dot, underscore and dash, segments joined by "/", no "." or ".." segment');
  }
  return value;
}

/** `remoteRel` (a folder relative to `workRoot`), checked lexically on the server before any connection. */
export function checkRemoteRel(value: unknown): string {
  if (typeof value !== 'string' || !REMOTE_WORK_ROOT.test(value) || value.split('/').some(isDots)) {
    throw new LinkError('failed', `remoteRel is not a plain relative folder: ${typeof value === 'string' ? JSON.stringify(value.slice(0, 80)) : typeof value}`);
  }
  return value;
}

/** An absolute path on a target: POSIX (starts with a slash) or a Windows drive path (a letter, a colon, then a slash or backslash). */
export function isAbsoluteTargetPath(value: unknown): value is string {
  return typeof value === 'string' && (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value));
}

/** A file name for `put` and `get`: one segment, never a path. */
export function checkLinkFileName(value: unknown): string {
  if (typeof value !== 'string' || !SAFE_NAME.test(value) || isDots(value)) throw new LinkError('failed', `not a plain file name: ${typeof value === 'string' ? JSON.stringify(value.slice(0, 80)) : typeof value}`);
  return value;
}

/** A run id as a folder name (any server-made id: one safe segment). */
export function checkLinkRunId(value: unknown): string {
  if (typeof value !== 'string' || !SAFE_NAME.test(value) || isDots(value)) throw new LinkError('failed', `not a run id: ${typeof value === 'string' ? JSON.stringify(value.slice(0, 80)) : typeof value}`);
  return value;
}

/** The run id `removeRun` takes: a ULID, never a path. */
export function checkRemovableRunId(value: unknown): string {
  if (typeof value !== 'string' || !RUN_ID_ULID.test(value)) throw new LinkError('failed', 'removeRun takes a run id (a ULID), not a path');
  return value;
}

// ---- Operations -----------------------------------------------------------------------------------

export interface LinkProbeOptions {
  /** Executable names (a provider's command) to resolve in the environment a run will have. */
  executables?: string[];
}

export interface LinkProbe {
  reachable: boolean;
  os: string;
  'shell': string; // quoted: the boundary check reads an unquoted shell key as a shell option
  home: string;
  tmp: string;
  /** The absolute path of `workRoot` on the target; a run folder is `<workRoot>/<runRel>`. */
  workRoot: string;
  node: { path: string; version: string } | null;
  workRootWritable: boolean;
  canSpawnDetached: boolean;
  /** Names (never values) of the environment variables a detached process receives. */
  spawnEnvNames: string[];
  /** Each requested executable: the path it resolves to, or the reason it does not. */
  executables: Record<string, string>;
  /** Conditions that make the machine unfit, such as an execution policy or a restricted language mode. Empty when none. */
  limits: string[];
  latencyMs: number;
  /** When the probe could not be made: `unreachable` (no connection) or `failed` (the connection worked and the operation did not). Absent otherwise. */
  failure?: 'unreachable' | 'failed';
}

/**
 * A script a plugin ships for its own operations on a machine (a remote workspace, for example). It is one CommonJS file that the machine's own `node`
 * runs as `node <file> <values.json>`: node is on every target that can run sessions, so one script serves every shell. The link copies it once (named
 * by the hash of its text), runs it with the working folder `workRoot`, and returns what it printed between `LINK_RESULT_BEGIN` and `LINK_RESULT_END`.
 */
export interface ExecScript {
  /** A short name for logs. */
  name: string;
  /** The text of the script. At most `EXEC_SCRIPT_MAX` characters. */
  node: string;
}

export const EXEC_SCRIPT_MAX = 512 * 1024;

/**
 * STOPGAP: cause: the resident runner (resident-runner.md) is not built, so the server has no sanctioned way to measure another machine's disk.
 * Why the root fix is late: the runner is a large unit sequenced in the KimBiseo roadmap behind the current assignees units. Removal condition: delete this op
 * and its collector when the runner sends disk signals for the machine. Owning task: #2003.
 *
 * The one read-only op `disk-free` of a link's own script set: the free and total bytes of each fixed drive of the machine.
 */
export const DISK_FREE_OP = 'disk-free';

/** One fixed drive in the answer of `disk-free`: `drive` is a Windows drive letter (`C`) or, on mac and linux, `root` for `/` and otherwise `<last part>_<4 hex of the full mount path>`. */
export interface DiskFreeDrive {
  drive: string;
  freeBytes: number;
  totalBytes: number;
}
export const LINK_RESULT_BEGIN = '@@KB-RESULT-BEGIN@@';
export const LINK_RESULT_END = '@@KB-RESULT-END@@';

/**
 * The result a script printed: the JSON between the last whole line `LINK_RESULT_BEGIN` and the next whole line `LINK_RESULT_END`. A marker counts only as
 * a whole line, so marker text inside the payload or in other output (a login banner) is never taken for one. Null when there is no complete, valid pair.
 */
export function parseLinkResult(output: string): unknown {
  const text = `\n${output.replace(/\r\n/g, '\n')}`;
  const beginMark = `\n${LINK_RESULT_BEGIN}\n`;
  const endMark = `\n${LINK_RESULT_END}`;
  const begin = text.lastIndexOf(beginMark);
  if (begin < 0) return null;
  let end = -1;
  for (let from = begin + beginMark.length - 1; ; ) {
    const at = text.indexOf(endMark, from);
    if (at < 0) break;
    const after = text.charAt(at + endMark.length);
    if (after === '' || after === '\n') {
      end = at;
      break;
    }
    from = at + 1;
  }
  if (end < begin) return null;
  try {
    return JSON.parse(text.slice(begin + beginMark.length, end)) as unknown;
  } catch {
    return null;
  }
}

export interface ExecOptions {
  timeoutSec: number;
  /** When given, `op` is only a label and the link runs this script with the values; without it `op` is one of the link's own ops. */
  script?: ExecScript;
}

export interface ExecResult {
  exitCode: number;
  /** The JSON the script printed between its two sentinel lines (`null` when it printed none). */
  result: unknown;
  timedOut: boolean;
  /** The last 2 KB the script wrote to stderr, for an error message (absent when it wrote none). */
  stderrTail?: string;
}

export interface SpawnInput {
  runId: string;
  /** What to start: a program and its arguments, run with the run folder as its working folder. */
  file: string;
  args: string[];
  /**
   * Variables added to the start environment, and names (or `PREFIX*`) the process must not inherit. Local links only: a remote link
   * refuses a non-empty `env` (nothing secret travels to a target, and no value is written to a file there) and ignores `unsetEnv`.
   */
  env?: Record<string, string>;
  unsetEnv?: string[];
  /** The lease cap (section 5): the launch is refused when `expired`, or when `remainingSec` is 0 or less; otherwise `spec.json` gets `min(timeoutSec, remainingSec)`. */
  expired?: boolean;
  remainingSec?: number;
}

/** `launch.json` of a run folder. `creating` has no pid yet: the process may or may not exist. */
export interface LaunchRecord {
  formatVersion: number;
  state: 'creating' | 'created';
  attemptAt: string;
  pid: number | null;
  bornAt: string | null;
  /** When a lease cap applies: the deadline (the clock of the machine that wrote it). */
  deadlineAt: string | null;
}

export type SpawnResult =
  | { state: 'created'; pid: number; bornAt: string | null; attemptAt: string; deadlineAt: string | null; existing: boolean }
  /** An earlier launch left `creating`: no pid is known, so the caller must treat the run as `unknown` until a status call decides. */
  | { state: 'creating'; attemptAt: string }
  | { state: 'cancelled' }
  | { state: 'expired' };

export type StatusVerdict = 'notStarted' | 'neverLaunched' | 'cancelledBeforeLaunch';

/** One run in a `status` answer (section 4.5). Process states are read before `exit.json`, so a wrapper that exits between the reads is seen as ended, not lost. */
export interface LinkRunStatus {
  runId: string;
  /** False when the run folder does not exist (the other fields are then empty). */
  folder: boolean;
  /** `wrapper.lock` exists and is not stale. */
  lockHeld: boolean;
  launch: LaunchRecord | null;
  wrapper: ProcessState | null;
  child: ProcessState | null;
  /** The run's process state: `dead` only when the wrapper and the child are, or the wrapper is dead and no receipt exists. A dead wrapper with a live child is `alive`. Null with no launch record. */
  proc: ProcessState | null;
  receipt: { present: boolean; content?: unknown };
  exit: { present: boolean; content?: unknown };
  /** Age of the `heartbeat` file in whole seconds, computed on the machine; null when there is none. */
  heartbeatAgeSec: number | null;
  /** What the status shows about a launch that never reached `created`; null otherwise. */
  verdict: StatusVerdict | null;
}

export interface LinkStatusOptions {
  /** The receipt timeout, used to tell `notStarted` from a launch still in progress. Default 120 seconds. */
  receiptTimeoutSec?: number;
}

/** The process identity of a run as the caller recorded it. A null pid means no wrapper was ever seen (the run folder's command line is searched). */
export interface StopHint {
  wrapperPid: number | null;
  wrapperBornAt: string | null;
  childPid: number | null;
  childBornAt: string | null;
  /** The run folder the caller recorded (local link only); the no-pid search uses it, so a changed runs folder setting still finds the run. */
  runDir?: string | null;
}

export interface MachineLink {
  /** The folder of a run, relative to `workRoot` (`link-local`: the run id; a remote link: `runs/<runId>`). Pure. */
  runRel(runId: string): string;
  /** Never throws. */
  probe(options?: LinkProbeOptions): Promise<LinkProbe>;
  /** Runs one op of the link's own script set (every link has the op `echo`, which prints its values back), or the plugin script in `options.script`. */
  exec(op: string, values: Record<string, unknown>, options: ExecOptions): Promise<ExecResult>;
  /** Copies named local files into one folder under `workRoot` (never a recursive folder copy). */
  put(localFiles: string[], remoteRel: string): Promise<{ bytes: number }>;
  /** Copies named files of one folder under `workRoot` into a local folder. */
  get(remoteRel: string, localDir: string, names: string[]): Promise<{ bytes: number }>;
  spawnDetached(input: SpawnInput): Promise<SpawnResult>;
  /** One call for any number of runs of this machine. Results come in the order asked. */
  status(runs: Array<{ runId: string }>, options?: LinkStatusOptions): Promise<LinkRunStatus[]>;
  /**
   * Ends the run's processes: the wrapper, and the child when the wrapper is gone, each by pid and only after its identity matched. Never by name.
   * `hint` is an identity the caller verified elsewhere (the sessions row); when given it replaces the run folder's own record, and a wrapper
   * pid whose start time is missing or cannot be judged ends nothing.
   */
  stop(runId: string, hint?: StopHint): Promise<{ stopped: boolean }>;
  /** Removes the run folder (without following links). Takes a run id (a ULID). */
  removeRun(runId: string): Promise<void>;
}

// ---- Plugin ---------------------------------------------------------------------------------------

export const MachineLinkManifestSchema = z.object({
  slot: z.literal('machine-link'),
  apiVersion: z.string(),
  capabilities: z.object({
    /** True when the link reaches another machine (a failure to connect is then possible). */
    remote: z.boolean(),
  }),
});

export interface MachineLinkPlugin {
  manifest: z.infer<typeof MachineLinkManifestSchema>;
  create(ctx: PluginContext): Promise<MachineLink> | MachineLink;
}

/** Opens a link plugin by id with its options (`workRoot` and the plugin's own settings). */
export interface MachineLinkLookup {
  open(id: string, options: Record<string, unknown>): Promise<MachineLink | undefined>;
}

/** The links the sessions module reaches machines by: the machine id of `machines.json` to its link. */
export interface MachineLinks {
  get(machine: string): MachineLink | undefined;
}

/** `launch.json` and the other run files stay in the run folder under these names (section 4.3). */
export const RUN_FOLDER_FILES = { spec: 'spec.json', launch: 'launch.json', receipt: 'receipt.json', exit: 'exit.json', heartbeat: 'heartbeat', cancel: 'cancel', lock: 'wrapper.lock', stdout: 'stdout.jsonl', stderr: 'stderr.log' } as const;

/** A `wrapper.lock` older than this is free (the launch script's own time limit, section 4.3). */
export const WRAPPER_LOCK_STALE_SEC = 60;

/**
 * The run's process state from the states of its wrapper and child (section 4.5). `dead` only when the wrapper and the child are dead, or the
 * wrapper is dead and the run has no receipt; a dead wrapper with a live child is `alive` (an orphan child keeps working). Null when no
 * wrapper identity is known.
 */
export function combineProcessState(wrapper: ProcessState | null, child: ProcessState | null, receiptPresent: boolean): ProcessState | null {
  if (wrapper === null) return null;
  if (wrapper === 'alive') return 'alive';
  if (wrapper === 'dead') {
    if (child === 'alive') return 'alive';
    if (child === 'unknown') return 'unknown';
    return child === 'dead' || !receiptPresent || child === null ? 'dead' : 'unknown';
  }
  return child === 'alive' ? 'alive' : 'unknown';
}

/**
 * Two commands the conformance suite starts through `spawnDetached`: one that stays alive until it is stopped and one that ends at once.
 * A fake link recognizes them by their arguments instead of starting a process.
 */
export const LINK_CONFORMANCE_COMMANDS = {
  long: { file: process.execPath, args: ['-e', 'setInterval(function(){},1000)'] },
  short: { file: process.execPath, args: ['-e', '0'] },
} as const;
