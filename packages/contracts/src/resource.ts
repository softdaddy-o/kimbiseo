// The `resource` plugin slot (core 4.6, 4.12, 4.15.2, 4.15.3): what a resource plugin is and how a resource is declared.
import { z } from 'zod';
import { FORMAT_VERSIONS } from './version.js';

/**
 * One resource as written in `resources.d/*.json`: one file, one resource. Only `id` and `plugin` are needed;
 * the capacity properties are required (G2); everything else has a default, so a new process resource is one small file and no code.
 */
export const ResourceDefSchema = z
  .object({
    /** Format version of the file (core 4.18); not part of the resource, so the loader drops it. */
    schemaVersion: z.literal(FORMAT_VERSIONS.config),
    id: z.string().min(1),
    /** Kind of the resource plugin that knows this resource (opaque to the core), for example `process`. */
    plugin: z.string().min(1),
    enabled: z.boolean().default(true),
    /** What the plugin looks for. Its shape belongs to the plugin (the process plugin reads `name` and `commandLine`). */
    match: z.record(z.string(), z.unknown()).optional(),
    /** How many write leases may be held at once on this resource: the instance limit. Required: it is set when the resource is added, there is no default (grant-decisions.md G2). */
    capacity: z.number().int().min(1),
    /** How many read leases may be held at once. Required, no default. */
    readCapacity: z.number().int().min(1),
    /** Minutes a grant may stay unused before it is revoked as `not-started`; `null` means no limit and is written out. Required, no default. */
    startWithinMin: z.number().int().min(1).nullable(),
    /** True for a resource the system must never bring down (an editor with unsaved work). */
    userProtected: z.boolean().default(false),
    /** Machine that owns the resource. When set, this server must hold the lease authority of that machine. */
    machine: z.string().min(1).optional(),
    /** Group name for `needs: [{kind}]`. Defaults to the plugin kind. */
    kind: z.string().min(1).optional(),
    /** Resources that must not be leased while this one is leased, and the other way round. */
    exclusiveWith: z.array(z.string().min(1)).default([]),
    /** Resources whose `available` must be true before this one is leased (for example the presence resource of the PC the editor runs on). */
    gatedBy: z.array(z.string().min(1)).default([]),
    /** The registered minimums that admission keeps free after a request's declared need (R4). Absent: admission does not look at memory and disk of this resource. */
    minimum: z.object({ memGiB: z.number().min(0), diskGiB: z.number().min(0) }).strict().optional(),
    /** R11 for this resource (lease-reclaim.md 7): `off` never reclaims, `warn` computes the decision and only says what it would do, `on` reclaims. Absent: `on`. */
    reclaimMode: z.enum(['off', 'warn', 'on']).optional(),
    /** Removed: one fact, one field. A file that still has it is refused with the replacement named. */
    reclaimable: z.never({ error: 'reclaimable was replaced by reclaimMode ("off" for false, "on" for true); run `kim config migrate` to rewrite the files' }).optional(),
    /** Minutes without evidence of use after which a present holder reads `idle` (resource-liveness.md). Absent: 5. */
    quietMin: z.number().int().min(1).optional(),
    options: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
/** Rewrites the removed `reclaimable` of a resource file to `reclaimMode` (true: on, false: off); null when the file has none. `reclaimMode` already present wins (lease-reclaim.md 7.3). */
export function migrateReclaimable(doc: unknown): Record<string, unknown> | null {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !('reclaimable' in doc)) return null;
  const { reclaimable, ...rest } = doc as Record<string, unknown>;
  if (typeof reclaimable !== 'boolean') return null; // not a boolean: the schema names the problem
  return 'reclaimMode' in rest ? rest : { ...rest, reclaimMode: reclaimable ? 'on' : 'off' };
}

export type ResourceDef = Omit<z.infer<typeof ResourceDefSchema>, 'schemaVersion'>;

export interface ResourceObservation {
  /** The resource is up. */
  present: boolean;
  /** Can it be used now. Absent means yes. False while the user is using it (core 4.15.3). */
  available?: boolean;
  busyReason?: string;
  pids?: number[];
  detail?: unknown;
  /** Free memory and disk of the machine, null for a value that could not be read (R4, R5). Absent: the plugin reports none. */
  free?: { memGiB: number | null; diskGiB: number | null };
  /** The workspace revision of the machine and the head it is compared with; null for a value that could not be read (R6). */
  workspace?: { revision: number | null; head: number | null };
  /** The prepare step of the machine (R6). Absent means done. */
  prepare?: 'done' | 'pending' | 'unknown';
  /** The registered time window of the resource is open now (R7). Absent means open. */
  windowOpen?: boolean;
  /** Newest activity per process (R11). The module reads only the entries of the pids in a lease's own process record (D6); `lastAt` null when it could not be read. Absent: the plugin reports none. */
  activity?: Array<{ pid: number; /** Start time of the process (ISO, UTC), so that a recycled pid is told from the lease's own process (grant-decisions.md 9.2). Absent: the plugin cannot say. */ bornAt?: string; lastAt: string | null }>;
}

/** The lease a binding is produced for. */
export interface LeaseRef {
  leaseId: string;
  resourceId: string;
  mode: 'exclusive' | 'read' | 'write';
  holder: string;
  runId: string | null;
}

export interface DirectiveRef {
  directiveId: string;
  resourceId: string;
  reason: string;
}

/** The lease a liveness reading is about. */
export interface LivenessSubject {
  /** The lease's own process record (pid and start time); empty: no activity is counted, only presence is looked at. */
  processes: Array<{ pid: number; bornAt: string }>;
  /** The grant time: evidence older than this is not the holder's. */
  since: string;
}

/**
 * Facts a plugin reports about the use of a resource (docs/architecture/resource-liveness.md). The plugin never says "idle" or "gone": the module derives that
 * state from these facts with one table (`livenessState`), so two plugins cannot disagree on what a word means.
 * `process`: `present` and `absent` only when the check ran (an unreachable machine or a failed read is `unreadable`, never `absent`).
 */
export interface LivenessReading {
  process: 'present' | 'absent' | 'unreadable';
  /** At least one use signal could be read. */
  useReadable: boolean;
  /** Newest use evidence (ISO UTC) among the readable signals; null: none seen. */
  lastUseAt: string | null;
  /** Each signal read, for the trace and for the owner. `direct`: the holder's own action; `proxy`: a load or file time that only suggests use. */
  signals: Array<{ name: string; readable: boolean; at: string | null; kind: 'direct' | 'proxy' }>;
}

export interface ResourcePlugin {
  /** Kind this plugin serves (`process`, `app-editor`, ...). */
  kind: string;
  observe(def: ResourceDef): Promise<ResourceObservation>;
  /** Optional: the facts of use of one lease. Without it the module reads the plugin's `observe` (`livenessFromObservation`). */
  liveness?(def: ResourceDef, subject: LivenessSubject): Promise<LivenessReading>;
  /** Optional: connection details a run needs (an editor tool port, ...). Carried as `RunSpec.binding`. */
  bind?(def: ResourceDef, lease: LeaseRef): Promise<{ env: Record<string, string>; contextLines: string[] }>;
  /** Optional: brings the resource down itself. Never called for a `userProtected` resource. */
  stop?(def: ResourceDef, d: DirectiveRef): Promise<{ done: boolean; detail?: unknown }>;
}

export const ResourceManifestSchema = z.object({
  slot: z.literal('resource'),
  apiVersion: z.string(),
  capabilities: z.object({
    /** The plugin implements `bind`. */
    bind: z.boolean(),
    /** The plugin implements `stop`. */
    stop: z.boolean(),
    /** `observe` also fills `available` and `busyReason`. */
    availability: z.boolean(),
  }),
});

export interface ResourcePluginObject {
  manifest: z.infer<typeof ResourceManifestSchema>;
  create(ctx: { id: string; options: Record<string, unknown> }): Promise<ResourcePlugin> | ResourcePlugin;
}

/** How a module finds the plugin for a resource. `kind` is the `plugin` field of the resource file. */
export interface ResourcePluginLookup {
  get(kind: string): ResourcePlugin | undefined;
}

/** Two dotted resource paths overlap when they are equal or one is an ancestor of the other, compared by whole segments. */
export function pathsOverlap(a: string, b: string): boolean {
  const x = a.split('.');
  const y = b.split('.');
  const n = Math.min(x.length, y.length);
  for (let i = 0; i < n; i++) if (x[i] !== y[i]) return false;
  return true;
}
