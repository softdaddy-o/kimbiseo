import { z } from 'zod';
import { FORMAT_VERSIONS } from './version.js';
import type { PluginContext } from './provider.js';
import { LinkError } from './machine-link.js';
import type { MachineLink } from './machine-link.js';
import { MachineId } from './modules/runner-v2.js';
import { ConflictKind, VcsConflictSchema, VcsName } from './vcs-conflicts.js';
import type { MadeUnit, OwnedUnit, UnitType, VcsConflict } from './vcs-conflicts.js';

// The workspace slot (core 4.15.1): where a run does its work. A workspace is a property of a machine, so the one
// source of truth is `machines.json`, keyed by (machine id, project id). Tasks and projects have no folder field.

export interface TaskRef {
  id: string | null;
  project: string | null;
  /** The units the task owns on this machine and project (vcs-conflicts.md 5), for a plugin that declares `capabilities.conflicts.adopt`. */
  units?: OwnedUnit[];
}

export interface RunRef {
  id: string;
}

export type WorkspaceOutcome = 'done' | 'next' | 'wait' | 'fail' | 'conflict';

/** Thrown by `prepare`, and rebuilt by `callRemoteWorkspace` from `{ ok: false, error, conflicts }`. Every other error stays a plain failure. */
export class WorkspaceConflictError extends Error {
  override readonly name = 'WorkspaceConflict';
  constructor(readonly conflicts: VcsConflict[]) {
    super(`workspace conflict: ${conflicts.map((c) => `${c.kind} ${c.resource.id}`).join('; ')}`);
  }
}

export interface InspectResult {
  /** What the run did that it must not have. Non-empty: the run ends `policy`, as `verify` today. Fail-closed. */
  violations: string[];
  /** Conflicts confirmed for the run's claim. Empty when there was no claim. */
  conflicts: VcsConflict[];
  /** Facts that block nothing, for one thread entry. */
  notes: string[];
  /** The units the run worked in and how many files are opened in each, for the run-end registration (vcs-conflicts.md 5). Optional: a plugin that does not know leaves it out. */
  units?: MadeUnit[];
}

/** A pending change list of the owner's workspace, as a read-only listing shows it (the owner submits it; nothing here writes). */
export interface PendingChange {
  change: string;
  /** The first line of the description. */
  description: string;
  files: number;
  /** Opened files, no shelved copy and nothing left to resolve. */
  ready: boolean;
  /** Why it is not ready: `no-files`, `shelved`, `unresolved`, or `check-failed` when a p4 call failed. */
  notReady: string[];
  /** Where the owner submits it, from the plugin option `submitLink` (`{change}` is replaced); null without the option. */
  link: string | null;
}

/**
 * What a run is known to have done, read from its own record. A folder shared by several sessions cannot be judged by its state alone:
 * a plugin uses this to tell the run's work from another session's.
 */
export interface RunActivity {
  /** The run's session ids, as its provider reported them. */
  sessions: string[];
  /** The shell commands the run started. */
  commands: string[];
  /** The files the run wrote with an editing tool. */
  edited: string[];
}

/**
 * Work of a run that was not found on the base branch of the source, or could not be looked for. Derived on every read from the plugin's own record of the landing and the
 * repository; nothing of it is stored a second time.
 */
export interface PendingLanding {
  /** fetched: the commit waits in `ref`; rejected: the landing failed a check; unknown: the check could not run, for `reasons`. */
  state: 'fetched' | 'rejected' | 'unknown';
  sha: string | null;
  ref: string | null;
  reasons: string[];
}

export interface WorkspaceInstance {
  /**
   * Before a run: prepare a folder (a worktree, a change list) and return where the run starts. `ref` is kept as it is for `finalize`.
   * `env` (optional) is added to the run's environment, for example to pin git to the prepared repository and give the run its own
   * HOME. It must not carry secrets: the run folder keeps it. `unsetEnv` (optional) names variables the run must not inherit from the
   * server (exact names, or a prefix ending in `*`), for example the git location variables and credential tokens.
   */
  prepare(task: TaskRef, run: RunRef): Promise<{ cwd: string; ref: unknown; env?: Record<string, string>; unsetEnv?: string[] }>;
  /** After a run: clean up or keep. Never an irreversible clean-up: leftovers are only reported by `classify`. */
  finalize(ref: unknown, outcome: WorkspaceOutcome): Promise<{ kept: boolean; detail?: unknown }>;
  /**
   * Optional, after a run and before its outcome is decided: what the run changed that it must not have (a rewritten or pushed branch,
   * edited hooks or config). A non-empty list ends the run as a policy outcome and blocks integration. This is the one fail-closed check:
   * a check that cannot run counts as a violation, because an isolated worker that may have escaped must not be taken as clean.
   */
  verify?(ref: unknown): Promise<string[]>;
  /** After a run, for a plugin that declares `conflicts`: `verify` plus the confirmation of the run's `conflict` claim (vcs-conflicts.md 3.1). */
  inspect?(ref: unknown, claim: { paths: string[]; units: string[] } | null, activity?: RunActivity | null): Promise<InspectResult>;
  /** Outside any run: is each conflict still held? Reads only; never opens, locks, reverts or deletes. */
  recheck?(conflicts: VcsConflict[]): Promise<Array<{ key: string; state: 'held' | 'cleared' | 'unknown' }>>;
  /** Outside any run: the facts of a unit, to validate a claim or an adoption. `submitted` also covers a change renumbered on submit. */
  describeUnit?(unit: { type: UnitType; ref: string }): Promise<{ unitKey: string; exists: boolean; state: 'pending' | 'submitted' | 'gone'; sameIdentity: boolean; files: number }>;
  /** Outside any run, on the dispatcher's request only: a new empty pending unit for a task. */
  createUnit?(task: TaskRef): Promise<{ type: UnitType; ref: string; unitKey: string }>;
  /** Outside any run, on the dispatcher's request only: takes back a unit `createUnit` made when its registration failed. Only an empty unit KimBiseo made; a unit with files or a foreign description is refused (an error). */
  discardUnit?(unit: { type: UnitType; ref: string }): Promise<void>;
  /**
   * Optional and read-only: the pending change lists of the owner in this workspace whose description starts with the plugin option `descriptionPrefix`
   * (all when the option is absent), each with its readiness. Never opens, shelves, resolves or submits anything.
   */
  pending?(): Promise<PendingChange[]>;
  /** Optional and read-only, for a plugin that hands work back: what of this run's work was not found on the base branch or could not be checked, or null. */
  pendingLanding?(ref: unknown): Promise<PendingLanding | null>;
  /** Classifies leftover workspaces. A person confirms before anything is deleted. */
  classify(): Promise<Array<{ ref: unknown; state: 'active' | 'idle' | 'orphan' }>>;
}

export const WorkspaceManifestSchema = z.object({
  slot: z.literal('workspace'),
  apiVersion: z.string(),
  capabilities: z.object({
    /** The run gets its own folder (so two runs do not share files). */
    isolated: z.boolean(),
    /** The plugin needs the `repo` option, a git repository. */
    needsGit: z.boolean(),
    /**
     * The run's folder is a repository of its own (its own `.git`: refs, config, hooks, stash), so nothing git does in it reaches the
     * source repository or another run. A git worktree shares all of these with its repository, so it is not. Missing means no.
     */
    ownRepository: z.boolean().optional(),
    /** The plugin can work on a linked machine: with `ctx.link` set, `prepare`, `finalize`, `verify` and `classify` run through the link (machine-transport.md, 2). Missing means no. */
    remote: z.boolean().optional(),
    /** The plugin reports typed conflicts: it implements `inspect`, `recheck`, `describeUnit` and `createUnit`, and with `adopt: true` honours `TaskRef.units`. */
    conflicts: z.object({ kinds: z.array(ConflictKind), adopt: z.boolean(), /** The version-control system the plugin works with; a unit claimed through `kim task own` is registered with it. */ vcs: VcsName.optional() }).optional(),
  }),
});

export interface WorkspacePlugin {
  manifest: z.infer<typeof WorkspaceManifestSchema>;
  create(ctx: PluginContext): Promise<WorkspaceInstance> | WorkspaceInstance;
}

/** A linked machine a workspace is opened for: its id in `machines.json` and the link that reaches it. */
export interface WorkspaceMachine {
  id: string;
  link: MachineLink;
}

/**
 * Opens a workspace plugin by id with the options a `machines.json` entry gives. With `machine`, the plugin works on that machine through its link;
 * a plugin that does not declare `remote: true` is not opened then (undefined), so nothing is ever prepared on a target by a plugin that thinks it is local.
 */
export interface WorkspaceLookup {
  open(id: string, options: Record<string, unknown>, machine?: WorkspaceMachine): Promise<WorkspaceInstance | undefined>;
  /** The `conflicts` capability of a plugin's manifest (vcs-conflicts.md 3.1), or undefined for a plugin that does not declare it. */
  conflictsOf?(id: string): { kinds: ConflictKind[]; adopt: boolean; vcs?: VcsConflict['vcs'] } | undefined;
}

/** How long one operation of a remote workspace script may run on the target. */
export const REMOTE_WORKSPACE_TIMEOUT_SEC = 120;

/**
 * One operation of a workspace plugin on a linked machine: the plugin's own script runs there (`link.exec` with `script`), gets `{ op, ...values }`, and
 * answers `{ ok: true, value }` or `{ ok: false, error }`. A failure to reach the machine is the link's `unreachable` error and passes through; anything
 * else the script reports, or fails to report, is an ordinary error with the script's own message (a prepare that cannot be completed must not look done).
 */
export async function callRemoteWorkspace(link: MachineLink, plugin: { name: string; script: string }, op: string, values: Record<string, unknown>): Promise<unknown> {
  const res = await link.exec(`${plugin.name}.${op}`, { op, ...values }, { timeoutSec: REMOTE_WORKSPACE_TIMEOUT_SEC, script: { name: plugin.name, node: plugin.script } });
  if (res.timedOut) throw new LinkError('failed', `${plugin.name} ${op} timed out on the machine`);
  const r = res.result as { ok?: unknown; value?: unknown; error?: unknown; conflicts?: unknown } | null;
  if (r && r.ok === false && Array.isArray(r.conflicts) && r.conflicts.length > 0) {
    // A schema-valid, non-empty `conflicts` is an expected value; anything else stays the plain error below.
    const parsed = z.array(VcsConflictSchema).safeParse(r.conflicts);
    if (parsed.success) throw new WorkspaceConflictError(parsed.data);
  }
  if (res.exitCode !== 0 || !r || r.ok !== true) {
    throw new Error(`${plugin.name} ${op} failed on the machine: ${typeof r?.error === 'string' ? r.error : `exit code ${res.exitCode}, no result`}${res.stderrTail ? ` (stderr: ${res.stderrTail.trim()})` : ''}`);
  }
  return r.value;
}

// ---- machines.json -------------------------------------------------------------------------------

export const MachineWorkspaceEntrySchema = z
  .object({
    plugin: z.string().min(1),
    options: z.record(z.string(), z.unknown()).default({}),
    /** The profile suffix for the projects this entry serves: `<tier>@<profile>` is used when it exists (and no `<tier>@<project>` does). A file name cannot hold a `*`, so a group of projects names its profile here. */
    profile: z.string().min(1).optional(),
  })
  .strict();
export type MachineWorkspaceEntry = z.infer<typeof MachineWorkspaceEntrySchema>;

/** The link of a machine (machine-transport.md, 4.1): a machine-link plugin id and its options. A machine without one is the local machine. */
export const MachineLinkEntrySchema = z.object({ plugin: z.string().min(1), options: z.record(z.string(), z.unknown()).default({}) }).strict();
export type MachineLinkEntry = z.infer<typeof MachineLinkEntrySchema>;

/** Per-machine provider settings. Only the executable is accepted in this version: where the provider program is on that machine. */
export const MachineProviderSettingSchema = z.object({ executable: z.string().min(1) }).strict();

const TimeOfDay = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be a time of day as HH:MM');
/**
 * A daily time span in the local time of the server; `to` earlier than `from` means it ends the next day.
 * `until` is the date on which the last span begins. It is required: hours in which nothing runs must not go on for ever because nobody took them out.
 */
export const QuietHoursSchema = z.object({ from: TimeOfDay, to: TimeOfDay, until: z.iso.date('must be a date as YYYY-MM-DD') }).strict().refine((q) => q.from !== q.to, { message: '`from` and `to` must differ' });
export type QuietHours = z.infer<typeof QuietHoursSchema>;

/** Seconds added to the time limit of a run for its start and its end. */
const QUIET_MARGIN_SEC = 120;

/** True when a run that starts at `now` and uses its whole time limit would be alive at some moment of the quiet hours. */
export function reachesQuietHours(quiet: QuietHours | undefined, now: Date, timeoutSec: number): boolean {
  if (!quiet) return false;
  const end = now.getTime() + (timeoutSec + QUIET_MARGIN_SEC) * 1000;
  const at = (day: number, time: string): number => {
    const [h, m] = time.split(':').map(Number) as [number, number];
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + day, h, m).getTime();
  };
  const [y, mo, d] = quiet.until.split('-').map(Number) as [number, number, number];
  const last = new Date(y, mo - 1, d + 1).getTime(); // the end of the day on which the last span begins
  const overnight = quiet.to < quiet.from ? 1 : 0;
  for (let day = -1; at(day, quiet.from) <= end && at(day, quiet.from) < last; day++) if (now.getTime() < at(day + overnight, quiet.to)) return true;
  return false;
}

/** The machine runs work through a resident runner that pulls from the server (resident-runner.md). No options yet: the token is a credential of kind `runner` for this machine id. */
export const MachineRunnerEntrySchema = z.object({}).strict();
export type MachineRunnerEntry = z.infer<typeof MachineRunnerEntrySchema>;

/** The most live runs of one provider on all machines together. */
export const ProviderLimitSchema = z.object({ maxRuns: z.number().int().min(1) }).strict();
export type ProviderLimit = z.infer<typeof ProviderLimitSchema>;

/** A workspace or profile key: `*` alone, or text with at most one `*`, as its last character, after a non-empty prefix. */
export function isProjectKey(key: string): boolean {
  const star = key.indexOf('*');
  return star === -1 || key === '*' || (star === key.length - 1 && star > 0);
}

/**
 * The key that serves a project (placement.md 1): the exact key, else the pattern `<prefix>*` with the longest prefix of the project id. Never the bare `*`
 * (that one is for tasks without a project). Undefined when no key serves it.
 */
export function matchProjectKey(keys: Iterable<string>, project: string): string | undefined {
  let best: string | undefined;
  for (const k of keys) {
    if (k === project) return k;
    if (k.length > 1 && k.endsWith('*') && project.startsWith(k.slice(0, -1)) && (best === undefined || k.length > best.length)) best = k;
  }
  return best;
}

export const MachineEntrySchema = z
  .object({
    link: MachineLinkEntrySchema.optional(),
    /** A machine reached by a resident runner. Exclusive with `link`; `link` is accepted until `link-ssh` is removed. */
    runner: MachineRunnerEntrySchema.optional(),
    /** The most runs live on this machine at once. Absent: no cap on the local machine, 1 on a linked machine. */
    maxRuns: z.number().int().min(1).optional(),
    /** The time of day in which no run of KimBiseo is alive on this machine (placement.md 2b). Absent: none. A value that cannot be read is also none (the host warns): work must not stop, nor the server refuse to start, because of it. */
    quietHours: QuietHoursSchema.optional().catch(undefined),
    /** Project id, a prefix pattern `<prefix>*` (placement.md 1), or `*` for tasks without a project -> the default workspace there. */
    workspaces: z.record(z.string().min(1), MachineWorkspaceEntrySchema).default({}),
    /** Provider plugin id -> its settings on this machine. */
    providers: z.record(z.string().min(1), MachineProviderSettingSchema).optional(),
  })
  .strict()
  .refine((m) => !(m.link && m.runner), { message: 'a machine has either `link` or `runner`, not both', path: ['runner'] });
export type MachineEntry = z.infer<typeof MachineEntrySchema>;

/** `machines.json` version 3: machine id (in file order) -> the machine. Version 1 had `project -> workspace` directly under the machine; `upgradeMachinesDoc` reads it. */
export const MachinesFileSchema = z
  .object({
    /** Format version of this file (09 4.18): its own number, `FORMAT_VERSIONS.machines`. */
    schemaVersion: z.literal(FORMAT_VERSIONS.machines),
    machines: z.record(z.string().min(1), MachineEntrySchema).default({}),
    /** Provider id -> the most live runs of that provider on all machines together (placement.md 1). Absent provider: no cap. */
    providerLimits: z.record(z.string().min(1), ProviderLimitSchema).optional(),
  })
  .strict()
  .superRefine((f, ctx) => {
    for (const [id, m] of Object.entries(f.machines)) {
      for (const key of Object.keys(m.workspaces)) {
        if (!isProjectKey(key)) ctx.addIssue({ code: 'custom', path: ['machines', id, 'workspaces', key], message: 'a key is a project id, a prefix pattern ending in one * (P-acme-*), or * alone' });
      }
    }
    // A runner credential is issued for a machine id of this form (credentials.ts); an entry under another key could never get one.
    for (const [id, m] of Object.entries(f.machines)) {
      if (m.runner && !MachineId.safeParse(id).success) ctx.addIssue({ code: 'custom', path: ['machines', id, 'runner'], message: 'a machine with a runner needs an id of 1 to 40 characters from a-z, 0-9 and -' });
    }
  });
export type MachinesFile = z.infer<typeof MachinesFileSchema>;

export type WorkspaceResolution =
  /** `machines.json` names the workspace for this machine and project. */
  | { kind: 'mapped'; entry: MachineWorkspaceEntry }
  /** No project and no `*` entry: the run folder (`workspace-none`). */
  | { kind: 'default' }
  /** A project is set and this machine has no entry for it: this machine is not a candidate, nothing starts in a guessed folder. */
  | { kind: 'unmapped'; machineId: string; project: string };

/** `*`, or a pattern that names no family of projects (`P-*` is every project id). */
const isCatchAll = (key: string): boolean => key === '*' || key === 'P-*';
/** True when the entry puts a run into one named repository. */
const namesRepository = (entry: MachineWorkspaceEntry | undefined): boolean => typeof entry?.options.repo === 'string';

/** The workspace entry that serves a project in one machine's `workspaces`; a task without a project uses `*`. */
export function workspaceEntryFor(workspaces: Record<string, MachineWorkspaceEntry>, project: string | null): MachineWorkspaceEntry | undefined {
  if (project === null) return namesRepository(workspaces['*']) ? undefined : workspaces['*'];
  const key = matchProjectKey(Object.keys(workspaces).filter((k) => !(isCatchAll(k) && namesRepository(workspaces[k]))), project);
  return key === undefined ? undefined : workspaces[key];
}

/** Decided by code, never by a model (core 4.15.1). */
export function resolveWorkspace(file: MachinesFile, machineId: string, project: string | null): WorkspaceResolution {
  const forMachine = file.machines[machineId]?.workspaces ?? {};
  const entry = workspaceEntryFor(forMachine, project);
  if (entry) return { kind: 'mapped', entry };
  if (project === null) return { kind: 'default' };
  return { kind: 'unmapped', machineId, project };
}
