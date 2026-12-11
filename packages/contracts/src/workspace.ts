import { z } from 'zod';
import { FORMAT_VERSIONS } from './version.js';
import type { PluginContext } from './provider.js';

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
  }),
});

export interface WorkspacePlugin {
  manifest: z.infer<typeof WorkspaceManifestSchema>;
  create(ctx: PluginContext): Promise<WorkspaceInstance> | WorkspaceInstance;
}

/** Opens a workspace plugin by id with the options a `machines.json` entry gives. */
export interface WorkspaceLookup {
  open(id: string, options: Record<string, unknown>): Promise<WorkspaceInstance | undefined>;
}

// ---- machines.json -------------------------------------------------------------------------------

export const MachineWorkspaceEntrySchema = z.object({ plugin: z.string().min(1), options: z.record(z.string(), z.unknown()).default({}) }).strict();
export type MachineWorkspaceEntry = z.infer<typeof MachineWorkspaceEntrySchema>;

/** `machines.json`: machine id -> project id (or `*` for tasks without a project) -> the default workspace there. */
export const MachinesFileSchema = z
  .object({
    /** Format version of this file (09 4.18). */
    schemaVersion: z.literal(FORMAT_VERSIONS.config),
    machines: z.record(z.string().min(1), z.record(z.string().min(1), MachineWorkspaceEntrySchema)).default({}),
  })
  .strict();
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
  const forMachine = file.machines[machineId] ?? {};
  const entry = forMachine[project ?? '*'];
  if (entry) return { kind: 'mapped', entry };
  if (project === null) return { kind: 'default' };
  return { kind: 'unmapped', machineId, project };
}
