import { createHash } from 'node:crypto';
import type { CollectionSchema, LinkState } from '@kimbiseo/contracts';
import { traceOutboxSchema } from '@kimbiseo/contracts';

// Everything the synchronization decides is a row in one of the tables below. The engine reads the rows;
// a test exists for every row.

// ---- Per-field source of truth (core 4.10) -------------------------------------------------------

export type Authority = 'external' | 'local' | 'writer';
export type Direction = 'pull' | 'push' | 'both';

export interface FieldRule {
  /** The fact. */
  field: string;
  /** Who is the source of truth. `writer`: the side that wrote it. */
  authority: Authority;
  direction: Direction;
  /** What the other side holds. */
  opposite: 'read-only-copy' | 'projection' | 'copy';
}

export const FIELD_RULES: readonly FieldRule[] = [
  { field: 'title', authority: 'external', direction: 'pull', opposite: 'read-only-copy' },
  { field: 'body', authority: 'external', direction: 'pull', opposite: 'read-only-copy' },
  // Three-way: a pull writes the external priority only when it differs from the value pulled last time (`fieldHashes.priority`), so an owner's V24 stays until the tracker changes the value again.
  { field: 'priority', authority: 'external', direction: 'pull', opposite: 'read-only-copy' },
  { field: 'closure', authority: 'external', direction: 'pull', opposite: 'projection' },
  { field: 'state', authority: 'local', direction: 'push', opposite: 'projection' },
  { field: 'answer', authority: 'local', direction: 'pull', opposite: 'copy' },
  { field: 'comments', authority: 'writer', direction: 'both', opposite: 'copy' },
  { field: 'deliverables', authority: 'local', direction: 'push', opposite: 'projection' },
] as const;

export const ruleOf = (field: string): FieldRule | undefined => FIELD_RULES.find((r) => r.field === field);
/** The engine copies a field from the external side only when its row says `pull` or `both`. */
export const pulls = (field: string): boolean => {
  const d = ruleOf(field)?.direction;
  return d === 'pull' || d === 'both';
};
/** The engine writes a field to the external side only when its row says `push` or `both`. */
export const pushes = (field: string): boolean => {
  const d = ruleOf(field)?.direction;
  return d === 'push' || d === 'both';
};

// ---- Link state transitions ----------------------------------------------------------------------

export type LinkEvent = 'sync-lagging' | 'sync-recovered' | 'overwrite-cap' | 'mark-removed' | 'release' | 'relink';

export interface LinkTransition {
  from: LinkState;
  event: LinkEvent;
  to: LinkState;
}

/** The whole state machine of `links.syncState`. An event not listed for a state changes nothing. */
export const LINK_TRANSITIONS: readonly LinkTransition[] = [
  { from: 'ok', event: 'sync-lagging', to: 'lagging' },
  { from: 'lagging', event: 'sync-recovered', to: 'ok' },
  { from: 'ok', event: 'overwrite-cap', to: 'conflict' },
  { from: 'lagging', event: 'overwrite-cap', to: 'conflict' },
  { from: 'ok', event: 'mark-removed', to: 'unlinked' },
  { from: 'lagging', event: 'mark-removed', to: 'unlinked' },
  { from: 'ok', event: 'release', to: 'unlinked' },
  { from: 'lagging', event: 'release', to: 'unlinked' },
  { from: 'conflict', event: 'release', to: 'unlinked' },
  { from: 'conflict', event: 'relink', to: 'ok' },
  { from: 'unlinked', event: 'relink', to: 'ok' },
];

/** The state after an event, or null when the table has no such row. */
export function nextLinkState(from: LinkState, event: LinkEvent): LinkState | null {
  return LINK_TRANSITIONS.find((t) => t.from === from && t.event === event)?.to ?? null;
}

/** Link states in which the engine synchronizes. `conflict` and `unlinked` are stopped until a person acts. */
export const ACTIVE_LINK_STATES: readonly LinkState[] = ['ok', 'lagging'];

// ---- Timing and caps (data) ----------------------------------------------------------------------

export interface TrackerTimings {
  /** Poll period of a linked issue. */
  pullIntervalMs: number;
  /** Retry backoff after a plugin failure: `baseMs * 2^(attempts-1)`, never above `capMs`. */
  backoffBaseMs: number;
  backoffCapMs: number;
  /** A link that has been failing this long is `lagging`. */
  lagAfterMs: number;
  /** Overwriting the same link and field more than `overwriteMax` times inside `overwriteWindowMs` sets `conflict`. */
  overwriteMax: number;
  overwriteWindowMs: number;
  /** A plugin call that takes longer than this counts as a failure. */
  pluginTimeoutMs: number;
}

export const DEFAULT_TIMINGS: TrackerTimings = {
  pullIntervalMs: 2 * 60_000,
  backoffBaseMs: 5_000,
  backoffCapMs: 15 * 60_000,
  lagAfterMs: 10 * 60_000,
  overwriteMax: 2,
  overwriteWindowMs: 60 * 60_000,
  pluginTimeoutMs: 30_000,
};

/** Delay before the next try after `attempts` failures in a row (1 for the first). */
export function backoffMs(attempts: number, t: Pick<TrackerTimings, 'backoffBaseMs' | 'backoffCapMs'> = DEFAULT_TIMINGS): number {
  const n = Math.max(1, attempts);
  return Math.min(t.backoffCapMs, t.backoffBaseMs * 2 ** Math.min(n - 1, 30));
}

export interface OverwriteDecision {
  /** True when this overwrite may go ahead. */
  allowed: boolean;
  /** The history to store: old entries dropped, and this one added when allowed. */
  history: string[];
}

/** The feedback-loop cap: at most `overwriteMax` overwrites of one field inside the window; the next one is refused. */
export function overwriteGate(history: readonly string[], nowMs: number, t: Pick<TrackerTimings, 'overwriteMax' | 'overwriteWindowMs'> = DEFAULT_TIMINGS): OverwriteDecision {
  const kept = history.filter((at) => nowMs - Date.parse(at) < t.overwriteWindowMs);
  if (kept.length >= t.overwriteMax) return { allowed: false, history: kept };
  return { allowed: true, history: [...kept, new Date(nowMs).toISOString()] };
}

// ---- Hashing -------------------------------------------------------------------------------------

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** Short stable hash of a value: equal values give equal hashes whatever their key order. */
export function hashValue(v: unknown): string {
  return createHash('sha256').update(stable(v)).digest('hex').slice(0, 16);
}

// ---- Commands inside external comments -----------------------------------------------------------

/** `/answer <option>` on the first line of an external comment. Only this counts as an answer. */
export function parseAnswerCommand(text: string): string | null {
  const m = /^\s*\/answer\s+(.+?)\s*$/i.exec(text.split(/\r?\n/, 1)[0] ?? '');
  return m ? (m[1] as string) : null;
}

// ---- Collections ---------------------------------------------------------------------------------

export const LINK_STATES: readonly string[] = ['ok', 'lagging', 'conflict', 'unlinked'];

export const trackerSchema: CollectionSchema[] = [
  {
    name: 'links',
    fields: {
      taskId: { type: 'string' },
      tracker: { type: 'string' },
      externalId: { type: 'string' },
      externalUrl: { type: 'string', nullable: true },
      linkedAt: { type: 'timestamp' },
      remoteVersion: { type: 'string', nullable: true },
      fieldHashes: { type: 'json' },
      syncState: { type: 'string', enum: LINK_STATES },
      lastPullAt: { type: 'timestamp', nullable: true },
      lastPushAt: { type: 'timestamp', nullable: true },
      conflictCount: { type: 'int' },
      error: { type: 'string', nullable: true },
      overwrites: { type: 'json' },
      attempts: { type: 'int' },
      failingSince: { type: 'timestamp', nullable: true },
      nextAttemptAt: { type: 'timestamp', nullable: true },
      mark: { type: 'string', nullable: true },
      dirty: { type: 'bool' },
      threadSeq: { type: 'int' },
      commentPairs: { type: 'json' },
    },
    unique: [['tracker', 'externalId'], ['taskId', 'tracker']],
    indexes: [['syncState']],
  },
  { name: 'cursors', fields: { afterSeq: { type: 'int' } } },
  {
    name: 'assignments',
    fields: {
      commandId: { type: 'string' },
      tracker: { type: 'string' },
      externalId: { type: 'string' },
      via: { type: 'string' },
      state: { type: 'string', enum: ['assigning', 'done', 'cancelled'] },
      at: { type: 'timestamp' },
      taskId: { type: 'string', nullable: true },
      reason: { type: 'string', nullable: true },
    },
    unique: [['commandId']],
    indexes: [['state']],
  },
  {
    name: 'policyHolds',
    fields: {
      key: { type: 'string' },
      taskId: { type: 'string' },
      action: { type: 'string' },
      field: { type: 'string' },
      payloadHash: { type: 'string' },
      state: { type: 'string', enum: ['pending', 'allowed', 'denied'] },
      at: { type: 'timestamp' },
      reason: { type: 'string' },
    },
    unique: [['key']],
    indexes: [['state']],
  },
  traceOutboxSchema,
];
