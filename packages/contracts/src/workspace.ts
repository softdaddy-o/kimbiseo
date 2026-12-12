import { z } from 'zod';
import { FORMAT_VERSIONS } from './version.js';
import type { PluginContext } from './provider.js';
import { LinkError } from './machine-link.js';
import type { MachineLink } from './machine-link.js';
import { MachineId } from './modules/runner-v2.js';

// The workspace slot (core 4.15.1): where a run does its work. A workspace is a property of a machine, so the one
// source of truth is `machines.json`, keyed by (machine id, project id). Tasks and projects have no folder field.

export interface TaskRef {
  id: string | null;
  project: string | null;
}

export interface RunRef {
  id: string;
}

export type WorkspaceOutcome = 'done' | 'next' | 'wait' | 'fail';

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
  /**
   * Optional and read-only: the pending change lists of the owner in this workspace whose description starts with the plugin option `descriptionPrefix`
   * (all when the option is absent), each with its readiness. Never opens, shelves, resolves or submits anything.
   */
  pending?(): Promise<PendingChange[]>;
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
  const r = res.result as { ok?: unknown; value?: unknown; error?: unknown } | null;
  if (res.exitCode !== 0 || !r || r.ok !== true) {
    throw new Error(`${plugin.name} ${op} failed on the machine: ${typeof r?.error === 'string' ? r.error : `exit code ${res.exitCode}, no result`}${res.stderrTail ? ` (stderr: ${res.stderrTail.trim()})` : ''}`);
  }
  return r.value;
}

// ---- machines.json -------------------------------------------------------------------------------

export const MachineWorkspaceEntrySchema = z.object({ plugin: z.string().min(1), options: z.record(z.string(), z.unknown()).default({}) }).strict();
export type MachineWorkspaceEntry = z.infer<typeof MachineWorkspaceEntrySchema>;

/** The link of a machine (machine-transport.md, 4.1): a machine-link plugin id and its options. A machine without one is the local machine. */
export const MachineLinkEntrySchema = z.object({ plugin: z.string().min(1), options: z.record(z.string(), z.unknown()).default({}) }).strict();
export type MachineLinkEntry = z.infer<typeof MachineLinkEntrySchema>;

/** Per-machine provider settings. Only the executable is accepted in this version: where the provider program is on that machine. */
export const MachineProviderSettingSchema = z.object({ executable: z.string().min(1) }).strict();

/** The machine runs work through a resident runner that pulls from the server (resident-runner.md). No options yet: the token is a credential of kind `runner` for this machine id. */
export const MachineRunnerEntrySchema = z.object({}).strict();
export type MachineRunnerEntry = z.infer<typeof MachineRunnerEntrySchema>;

export const MachineEntrySchema = z
  .object({
    link: MachineLinkEntrySchema.optional(),
    /** A machine reached by a resident runner. Exclusive with `link`; `link` is accepted until `link-ssh` is removed. */
    runner: MachineRunnerEntrySchema.optional(),
    /** The most runs live on this machine at once. Absent: no cap on the local machine, 1 on a linked machine. */
    maxRuns: z.number().int().min(1).optional(),
    /** Project id (or `*` for tasks without a project) -> the default workspace there. */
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
  })
  .strict()
  .superRefine((f, ctx) => {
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

/** Decided by code, never by a model (core 4.15.1). */
export function resolveWorkspace(file: MachinesFile, machineId: string, project: string | null): WorkspaceResolution {
  const forMachine = file.machines[machineId]?.workspaces ?? {};
  const entry = forMachine[project ?? '*'];
  if (entry) return { kind: 'mapped', entry };
  if (project === null) return { kind: 'default' };
  return { kind: 'unmapped', machineId, project };
}
