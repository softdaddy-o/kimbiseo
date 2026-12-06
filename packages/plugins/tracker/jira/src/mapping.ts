import { z } from 'zod';
import type { MappedTaskState } from '@kimbiseo/contracts';

// The mapping table of the Jira plugin (core 4.10, 4.18). Everything that depends on how one Jira site is set up is data
// in this table, so a site changes a value and not code. The shipped `jira` pack carries the same values as a preset;
// a test pins the two together.

/** The version of the mapping file format. A file with a higher version is refused; there are no older versions yet. */
export const MAPPING_SCHEMA_VERSION = 1;

const level = z.number().int().min(0).max(1000);

export const JiraMappingSchema = z.object({
  schemaVersion: z.number().int(),
  /** Local task state to the Jira status name to move the issue to. Null: leave the status and write only the summary comment. */
  states: z.object({
    backlog: z.string().min(1).nullable(),
    ready: z.string().min(1).nullable(),
    running: z.string().min(1).nullable(),
    waiting: z.string().min(1).nullable(),
    held: z.string().min(1).nullable(),
    done: z.string().min(1).nullable(),
  }),
  /** Status names an issue may have when it is handed over by chat assignment (compared without regard to case). */
  assignableStatuses: z.array(z.string().min(1)),
  /** Jira priority name to the 0 to 1000 priority of the ledger. */
  priorities: z.record(z.string().min(1), level),
  /** For a priority name that the table does not know. */
  defaultPriority: level,
  /** Resolution names that mean the request was cancelled and not done. */
  cancelledResolutions: z.array(z.string().min(1)),
});
export type JiraMapping = z.infer<typeof JiraMappingSchema>;

export const DEFAULT_MAPPING: JiraMapping = {
  schemaVersion: MAPPING_SCHEMA_VERSION,
  states: { backlog: 'To Do', ready: 'To Do', running: 'In Progress', waiting: null, held: null, done: 'Done' },
  assignableStatuses: ['To Do', 'Backlog', 'Open', 'Selected for Development'],
  priorities: { Highest: 900, High: 700, Medium: 500, Low: 300, Lowest: 100 },
  defaultPriority: 500,
  cancelledResolutions: ["Won't Do", "Won't Fix", 'Duplicate', 'Cannot Reproduce', 'Declined', 'Cancelled'],
};

/** The task states, in the order of the table (for tests and docs). */
export const MAPPED_STATES: readonly MappedTaskState[] = ['backlog', 'ready', 'running', 'waiting', 'held', 'done'];

/**
 * The mapping a plugin instance uses: the built-in table, with the given overlay put on top of it (`states` and `priorities` are
 * merged key by key, every other key replaces). An overlay must carry its `schemaVersion`; a higher version is refused.
 */
export function resolveMapping(overlay: unknown): JiraMapping {
  if (overlay === undefined || overlay === null) return structuredClone(DEFAULT_MAPPING);
  if (typeof overlay !== 'object' || Array.isArray(overlay)) throw new Error('the mapping must be an object');
  const o = overlay as Record<string, unknown>;
  if (typeof o.schemaVersion !== 'number') throw new Error('the mapping has no schemaVersion');
  if (!Number.isInteger(o.schemaVersion) || o.schemaVersion < 1) throw new Error('the mapping has an invalid schemaVersion');
  if (o.schemaVersion > MAPPING_SCHEMA_VERSION) throw new Error(`the mapping has schemaVersion ${o.schemaVersion}; this plugin reads up to ${MAPPING_SCHEMA_VERSION}`);
  const merged = {
    ...structuredClone(DEFAULT_MAPPING),
    ...o,
    states: { ...DEFAULT_MAPPING.states, ...((o.states as object | undefined) ?? {}) },
    priorities: { ...DEFAULT_MAPPING.priorities, ...((o.priorities as object | undefined) ?? {}) },
    schemaVersion: MAPPING_SCHEMA_VERSION,
  };
  return JiraMappingSchema.parse(merged);
}

const norm = (s: string): string => s.trim().toLowerCase();

export const sameName = (a: string, b: string): boolean => norm(a) === norm(b);

/** The ledger priority of a Jira priority name. */
export function priorityOf(mapping: JiraMapping, name: string | null | undefined): number {
  if (!name) return mapping.defaultPriority;
  const hit = Object.entries(mapping.priorities).find(([k]) => sameName(k, name));
  return hit ? hit[1] : mapping.defaultPriority;
}

/** The Jira priority name closest to a ledger priority (the lower one on a tie); used only by the contract-test seed. */
export function priorityName(mapping: JiraMapping, value: number): string {
  const rows = Object.entries(mapping.priorities).sort((a, b) => a[1] - b[1]);
  if (rows.length === 0) throw new Error('the mapping has no priorities');
  return rows.reduce((best, row) => (Math.abs(row[1] - value) < Math.abs(best[1] - value) ? row : best))[0];
}

/** The distinct priority values the table can produce (the plugin's `priorityLevels`). */
export function priorityLevelsOf(mapping: JiraMapping): number[] {
  return [...new Set([...Object.values(mapping.priorities), mapping.defaultPriority])].sort((a, b) => a - b);
}

/** Whether a status name can be handed over by chat assignment. */
export const isAssignable = (mapping: JiraMapping, status: string): boolean => mapping.assignableStatuses.some((s) => sameName(s, status));

/** `done` unless the resolution says the request was cancelled. */
export const closureOf = (mapping: JiraMapping, resolution: string | null | undefined): 'done' | 'cancelled' => (resolution && mapping.cancelledResolutions.some((r) => sameName(r, resolution)) ? 'cancelled' : 'done');
