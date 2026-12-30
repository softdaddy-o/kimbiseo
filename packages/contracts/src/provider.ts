import { z } from 'zod';
import { ResultKindSchema } from './result-kind.js';
import type { Logger, Clock } from './util.js';
import type { Storage } from './storage.js';
import { TrackerManifestSchema } from './tracker.js';
import { PolicyManifestSchema } from './policy.js';
import { CONTEXT_ITEMS } from './profile.js';
import { WorkspaceManifestSchema } from './workspace.js';
import { RunConflictResultSchema } from './vcs-conflicts.js';
import { AbilitySchema } from './abilities.js';
import type { ContextItem, Instructions, ProfileContext } from './profile.js';
import { ResourceManifestSchema } from './resource.js';
import { JudgmentManifestSchema } from './judgment.js';
import { ChannelManifestSchema, SecretsManifestSchema } from './channel.js';
import { MachineLinkManifestSchema } from './machine-link.js';
import { MediaStoreManifestSchema } from './media.js';
import type { MachineLink } from './machine-link.js';

// ---- Provider plugin interface -------------------------------------------------------------

export interface Enforces {
  hooks: boolean;
  denyCommands: boolean;
  allowTools: boolean;
  allowModels: boolean;
}

export interface ProviderCapabilities {
  structuredOutput: 'native' | 'validated' | 'none';
  sessionId: boolean;
  resume: boolean;
  reportsCostUsd: boolean;
  hooks: 'command' | 'http' | 'none';
  enforces: Enforces;
  /** Names of the budget windows this provider reports. */
  windows: string[];
  /** Start-context items this provider can convert from a profile (core 4.2). An item not listed cannot be changed. */
  context: ContextItem[];
  /**
   * The command needs no server path and no server secret, so the run can be placed on a linked machine (machine-transport.md, 3).
   * Absent means false.
   */
  remote?: boolean;
  /** A judgment run with this provider can read files outside its own folder: its sandbox stops writing, not reading. `kim plugin list` says so. Absent means false. */
  judgmentReadsFiles?: boolean;
}

/**
 * Where a run executes when that is another machine (machine-transport.md, 3). `home`, `tmp` and `nodePath` come from the probe of a process
 * started the way the run will be; `runDir` is the run folder there. Absent for a local run, whose provider uses this process's own values.
 */
export interface RunTarget {
  os: string;
  home: string;
  tmp: string;
  nodePath: string;
  runDir: string;
}

/** A file the command line names that the server holds: staged into `<runDir>/bundle/<name>` on the target, and the command uses that path. */
export interface RunFile {
  /** Path on the server. */
  source: string;
  /** One file name (no folder) inside the run's `bundle` folder. */
  name: string;
}

export interface Guards {
  hooks: string[];
  allowTools: string[];
  denyCommands: string[];
  allowModels: string[];
}

export interface RunSpec {
  prompt: string;
  cwd: string;
  model: string;
  profile: string;
  guards: Guards;
  timeoutSec: number;
  runId: string;
  effort?: string;
  resumeSessionId?: string;
  /** Core role of the profile: `judgment` runs are read-only. Absent means `worker`. */
  role?: 'worker' | 'judgment';
  /** Instructions the run carries (core 4.15.13). Absent means `inherit`. */
  instructions?: Instructions;
  /** Start-context settings of the profile (core 4.2). */
  context?: ProfileContext;
  /** A JSON Schema subset the structured result must satisfy (see `validateAgainstSchema`). */
  schema?: Record<string, unknown>;
  /** Start-context budget in tokens (the profile's `startBudget`). Reported, never enforced. */
  startBudget?: number;
  /** Set only for a run on a linked machine. A provider with `capabilities.remote` builds its command from it instead of from this process's paths. */
  target?: RunTarget;
  /** Sizes of the task history the dispatcher put into `prompt` (MG3). The provider ignores it; `sessions.run.context` records it. */
  taskContext?: { entries: number; artifacts: number; bytes: number; cap: number; truncated: boolean };
}

export interface CommandSpec {
  /** Executable name or path. The sessions module resolves it. */
  file: string;
  args: string[];
  env: Record<string, string>;
  stdin?: string;
  /** Files of the server that the command line names; set only when the spec had a `target`. Every path in `args` that points at one is already the bundle path. */
  runFiles?: RunFile[];
}

export interface Usage {
  input: number;
  cachedInput: number;
  output: number;
  costUsd?: number;
}

export interface ParsedRun {
  /** Final text answer, empty when none was produced. */
  text: string;
  sessionId?: string;
  /** Model names that actually appeared in the output (includes automatic fallbacks). */
  modelsUsed: string[];
  usage?: Usage;
  /** The structured result when the provider produced one (native) or it was extracted from the text (validated). */
  structured?: unknown;
  /** What the provider reports it actually loaded for this run. Absent when the provider does not report it. */
  loaded?: { hooks: string[]; tools: string[]; mcp: string[] };
  /** Present when the provider itself reported a failed run. `reason` names what `classifyError` must not guess from the message. */
  error?: { message: string; status?: number; reason?: 'confinement' };
}

/** `confinement`: the program does not know the limits a judgment run is started with, so it refused to start: nothing ran and nothing was read. */
export type ErrorClass = 'quota' | 'rate' | 'auth' | 'api' | 'tool' | 'confinement' | 'crash' | 'none';

export interface Provider {
  /** Opaque plugin id chosen in the plugin list. Core code never branches on it. */
  id: string;
  capabilities: ProviderCapabilities;
  command(spec: RunSpec): CommandSpec;
  parse(stdout: string, stderr: string, exitCode: number): ParsedRun;
  classifyError(p: ParsedRun, exitCode: number): { class: ErrorClass; retryAfterSec?: number };
}

// ---- Plugin manifests ------------------------------------------------------------------------

export const API_VERSION_MAJOR = '1';

const enforcesSchema = z.object({
  hooks: z.boolean(),
  denyCommands: z.boolean(),
  allowTools: z.boolean(),
  allowModels: z.boolean(),
});

export const ProviderManifestSchema = z.object({
  slot: z.literal('provider'),
  apiVersion: z.string(),
  capabilities: z.object({
    structuredOutput: z.enum(['native', 'validated', 'none']),
    sessionId: z.boolean(),
    resume: z.boolean(),
    reportsCostUsd: z.boolean(),
    hooks: z.enum(['command', 'http', 'none']),
    enforces: enforcesSchema,
    windows: z.array(z.string()),
    context: z.array(z.enum(CONTEXT_ITEMS)),
    remote: z.boolean().optional(),
    judgmentReadsFiles: z.boolean().optional(),
  }),
});

export const StorageManifestSchema = z.object({
  slot: z.literal('storage'),
  apiVersion: z.string(),
  capabilities: z.object({ durable: z.boolean(), exclusiveLock: z.boolean(), readOnly: z.boolean() }),
});

export const TransportManifestSchema = z.object({
  slot: z.literal('transport'),
  apiVersion: z.string(),
  capabilities: z.object({ crossProcess: z.boolean(), events: z.boolean(), zeroCopy: z.boolean() }),
});

export const UsageManifestSchema = z.object({
  slot: z.literal('usage'),
  apiVersion: z.string(),
  capabilities: z.object({
    /** Provider plugin ids whose accounts this reader can read (opaque names). */
    providers: z.array(z.string().min(1)).min(1),
    /** Window kinds it reports. */
    windows: z.array(z.string().min(1)),
  }),
});

export const ManifestSchema = z.discriminatedUnion('slot', [ProviderManifestSchema, StorageManifestSchema, TransportManifestSchema, TrackerManifestSchema, PolicyManifestSchema, WorkspaceManifestSchema, ResourceManifestSchema, UsageManifestSchema, JudgmentManifestSchema, ChannelManifestSchema, SecretsManifestSchema, MachineLinkManifestSchema, MediaStoreManifestSchema]);
export type Manifest = z.infer<typeof ManifestSchema>;

export interface PluginContext {
  id: string;
  options: Record<string, unknown>;
  clock: Clock;
  logger: Logger;
  /** Set only when a workspace plugin is opened for a linked machine: the plugin then works on that machine through it (machine-transport.md, 2). */
  link?: MachineLink;
}

export interface ProviderPlugin {
  manifest: z.infer<typeof ProviderManifestSchema>;
  create(ctx: PluginContext): Promise<Provider> | Provider;
}

export interface StoragePlugin {
  manifest: z.infer<typeof StorageManifestSchema>;
  create(ctx: PluginContext): Promise<Storage>;
}

export interface ProviderCatalogEntry {
  id: string;
  capabilities: ProviderCapabilities;
}

/** Looks up a loaded provider by its plugin id. */
export interface ProviderLookup {
  get(id: string): Provider | undefined;
  list(): ProviderCatalogEntry[];
}

// ---- Run outcome (what a finished run reports) ---------------------------------------------------

/** `unknown`: a run on a linked machine that cannot be reached. Nothing is asserted about it and it still counts as live (machine-transport.md, section 5). */
export const RunStatus = z.enum(['reserved', 'launching', 'running', 'unknown', 'ended', 'lost', 'cancelled']);
export type RunStatus = z.infer<typeof RunStatus>;
/** The statuses of a run that has not finished. Every list of live statuses is derived from this one. */
export const ACTIVE_RUN_STATUSES: RunStatus[] = ['reserved', 'launching', 'running', 'unknown'];
/** Where a run on a linked machine is in its steps; empty for a run on the local machine. `unknown` keeps the step it came from. */
export const RunStep = z.enum(['staging', 'spawning', 'awaiting-receipt', 'collecting', 'finalizing']);
export type RunStep = z.infer<typeof RunStep>;

export const RunOutcomeKind = z.enum(['result', 'next', 'wait', 'ask', 'fail', 'invalid', 'policy', 'conflict']);
export type RunOutcomeKind = z.infer<typeof RunOutcomeKind>;

export const RunResultSchema = z.object({
  summary: z.string(),
  text: z.string(),
  artifact: z.string().nullable().default(null),
  ack: z.enum(['user', 'auto']).default('auto'),
  /** What the run concludes, as a normalized kind (workflow-config.md 5.4); the owner's message is rendered from it. */
  kind: ResultKindSchema.default('unstated'),
  /** The abilities the run said it lacked (abilities.md); the dispatcher turns a claim that its profile cannot explain back into an ordinary result. */
  abilities: z.array(AbilitySchema).optional(),
  /** A worker outside the dispatcher that parks its task: the wait the run ends with (outcome `wait`, V8). */
  wait: z.object({ kind: z.enum(['time', 'task']), on: z.record(z.string(), z.unknown()), until: z.string().optional(), label: z.string().optional() }).optional(),
  /** A hand-back that also names the next assignees (A5): the set is applied in the same ledger step that ends the run, so no other claim can come between the two. `null` inherits the project's set. */
  assignTo: z.object({ assignees: z.array(z.string()).nullable() }).optional(),
});

export { RunConflictResultSchema };

export const RunFailSchema = z.object({
  reason: z.enum(['quota', 'rate', 'auth', 'api', 'tool', 'confinement', 'crash', 'timeout', 'policy', 'other']),
  retryable: z.boolean(),
  detail: z.string(),
});
