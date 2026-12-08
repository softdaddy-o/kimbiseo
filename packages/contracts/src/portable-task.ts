import { z } from 'zod';
import { ImportOutcome, ThreadKind } from './modules/ledger.js';
import type { ImportProfile } from './modules/ledger.js';

/**
 * The portable task file (roadmap MG2a): one versioned JSON file describes one task of another system, so that
 * `ledger.importTask` can store it with its history. A private adapter writes these files; the importer reads them.
 *
 * Legacy states. The ledger creates only `backlog`, `ready`, `held` and `done` tasks and never a run, a wait or a question.
 * The adapter therefore maps a source state before it writes the file:
 * - a task that was running or waiting becomes `ready` (or `held`, with `heldFrom`, when it must not run),
 * - the original state and the reason are written as one thread entry of kind `system`,
 * - a source dependency list is written as text in the thread (`blockedBy` is not imported).
 */

export const PORTABLE_TASK_SCHEMA = 'kimbiseo.portable-task';
/** The newest version this build writes and reads. Version 1 files are still read (every entry kept, 5.1 profile `full`). */
export const PORTABLE_TASK_VERSION = 2;
export const PORTABLE_TASK_VERSIONS = [1, 2] as const;

const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/** The fields must be a real calendar time: the engine rolls Feb 30 or 24:00 over silently, so the parts are checked directly. */
function isRealTime(t: string): boolean {
  const m = ISO_TIME.exec(t);
  if (!m || !Number.isFinite(Date.parse(t))) return false;
  const [y, mo, d, h, mi, s, oh, om] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '0', m[7] ?? '0', m[8] ?? '0'].map(Number) as [number, number, number, number, number, number, number, number];
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return mo >= 1 && mo <= 12 && d >= 1 && d <= daysInMonth && h <= 23 && mi <= 59 && s <= 59 && oh <= 23 && om <= 59;
}

const time = z.string().refine((t) => isRealTime(t), { message: 'not an ISO-8601 time with a zone, for example 2029-06-02T10:00:00Z' });

/** A path inside the folder of the file: relative, with `/` separators and no `.` or `..` segment. */
const relativeFile = z.string().refine(
  (p) => p.length > 0 && !p.startsWith('/') && !p.includes('\\') && !p.includes(':') && !p.includes('\0') && p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..'),
  { message: 'must be a relative path inside the folder of the file (no drive, no leading slash, no backslash, no `.` or `..` segment)' },
);

const json = z.record(z.string(), z.unknown());

const threadEntryShape = {
  at: time,
  /** The author as a role (`user`, `worker`, `system`, a reviewer role), not a person's name. */
  by: z.string().min(1),
  text: z.string().min(1),
  ref: json.nullable().default(null),
};
/** Version 1 knows three kinds. */
export const PortableThreadEntryV1 = z.object({ ...threadEntryShape, kind: z.enum(['comment', 'note', 'system']).default('comment') }).strict();
/** Version 2 adds `decision`, `question`, `answer` and `result`; the adapter sets the kind from the legacy entry type, never from text. */
export const PortableThreadEntry = z.object({ ...threadEntryShape, kind: ThreadKind.default('comment') }).strict();

export const PortableArtifact = z
  .object({
    kind: z.enum(['result', 'report', 'evidence']),
    /** The file, relative to the folder of the task file. The importer copies it and records the stored path. */
    file: relativeFile,
    hash: z.string().default(''),
    meta: json.default({}),
    at: time,
  })
  .strict();

const taskShape = {
  schema: z.literal(PORTABLE_TASK_SCHEMA),
  source: z.string().min(1).max(64),
  sourceId: z.string().min(1).max(200),
  title: z.string().refine((s) => s.trim().length > 0, { message: 'is empty' }),
  body: json.default({}),
  state: z.enum(['backlog', 'ready', 'held', 'done']),
  priority: z.number().int().min(0).max(1000).default(500),
  tier: z.enum(['small', 'large']).default('small'),
  ack: z.enum(['auto', 'user']).default('user'),
  project: z.string().nullable().default(null),
  heldFrom: z.enum(['backlog', 'ready']).default('ready'),
  heldAt: time.optional(),
  createdAt: time,
  updatedAt: time,
  artifacts: z.array(PortableArtifact).max(500).default([]),
};

function checkTask(t: { createdAt: string; updatedAt: string; state: string; heldAt?: string | undefined; importOutcome?: string | null }, ctx: z.RefinementCtx): void {
  if (Date.parse(t.updatedAt) < Date.parse(t.createdAt)) ctx.addIssue({ code: 'custom', path: ['updatedAt'], message: 'is earlier than createdAt' });
  if (t.state === 'held' && !t.heldAt) ctx.addIssue({ code: 'custom', path: ['heldAt'], message: 'is required for a held task' });
  if (t.importOutcome != null && t.state !== 'done') ctx.addIssue({ code: 'custom', path: ['importOutcome'], message: 'is allowed only for a task whose state is done' });
}

export const PortableTaskV1 = z
  .object({ ...taskShape, version: z.literal(1), thread: z.array(PortableThreadEntryV1).max(2000).default([]) })
  .strict()
  .superRefine(checkTask);

/**
 * Version 2 (MG2c): the thread entry kinds `decision`, `question`, `answer` and `result`, and `importOutcome`. The file carries no import
 * profile: a `profile` key is an unknown key of the strict schema and is refused. The profile is derived by `ledger.importTask`.
 */
export const PortableTaskV2 = z
  .object({
    ...taskShape,
    version: z.literal(2),
    /** How the source ended the task, from its legacy state (a cancelled task is `done` with `cancelled`); null when the source has none. */
    importOutcome: ImportOutcome.nullable().default(null),
    thread: z.array(PortableThreadEntry).max(2000).default([]),
  })
  .strict()
  .superRefine(checkTask);

/** A validated file of either version, normalised: a version 1 file has `importOutcome` null. `version` tells which one it was. */
export type PortableTask = Omit<z.infer<typeof PortableTaskV2>, 'version'> & { version: 1 | 2 };

/** The key-entry table (MG2c): the kinds a `history` import keeps. `comment`, `note` and `system` are not selected. */
export const KEY_ENTRY_KINDS: readonly ThreadKind[] = ['decision', 'question', 'answer', 'result'];

/** Applies the key-entry table: keeps exactly the entries of the four selected kinds, in their original order. Pure; reads the typed `kind` only. */
export function selectKeyEntries<T extends { kind: ThreadKind }>(entries: readonly T[]): T[] {
  return entries.filter((e) => KEY_ENTRY_KINDS.includes(e.kind));
}

/** The profile rule (MG2c): `history` only for a version 2 file whose state is `done`; every other import, and every version 1 file, is `full`. */
export function importProfileOf(portableVersion: 1 | 2, state: string): ImportProfile {
  return portableVersion === 2 && state === 'done' ? 'history' : 'full';
}

export interface PortableTaskError {
  /** Dotted path of the field, for example `thread.3.at`. Empty for the whole document. */
  field: string;
  message: string;
}
export type PortableTaskResult = { ok: true; value: PortableTask } | { ok: false; errors: PortableTaskError[] };

/** Validates a parsed JSON document. Every problem names its field. */
export function validatePortableTask(doc: unknown): PortableTaskResult {
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) return { ok: false, errors: [{ field: '', message: 'the document must be a JSON object' }] };
  const v = (doc as { version?: unknown }).version;
  if (v !== undefined && v !== 1 && v !== 2) {
    return { ok: false, errors: [{ field: 'version', message: `unsupported portable-task version ${JSON.stringify(v)}; this build reads versions ${PORTABLE_TASK_VERSIONS.join(' and ')}` }] };
  }
  const r = v === 1 ? PortableTaskV1.safeParse(doc) : PortableTaskV2.safeParse(doc);
  if (r.success) return { ok: true, value: { ...r.data, importOutcome: 'importOutcome' in r.data ? r.data.importOutcome : null } as PortableTask };
  return { ok: false, errors: r.error.issues.map((i) => ({ field: i.path.map(String).join('.'), message: i.message })) };
}

/** The request of `ledger.importTask` that a validated file stands for. */
export interface ImportTaskRequestFromFile {
  commandId: string;
  source: string;
  sourceId: string;
  title: string;
  body: Record<string, unknown>;
  state: 'backlog' | 'ready' | 'held' | 'done';
  portableVersion: 1 | 2;
  importOutcome: ImportOutcome | null;
  priority: number;
  tier: 'small' | 'large';
  ack: 'auto' | 'user';
  project: string | null;
  heldFrom: 'backlog' | 'ready';
  heldAt?: string;
  createdAt: string;
  updatedAt: string;
  thread: Array<{ at: string; by: string; kind: ThreadKind; text: string; ref: Record<string, unknown> | null }>;
  artifacts: Array<{ kind: 'result' | 'report' | 'evidence'; path: string; hash: string; meta: Record<string, unknown>; at: string }>;
}

/**
 * Converts a validated file into an `importTask` request. `artifactPath` turns the relative `file` of each artifact into the path
 * the ledger stores (the importer decides where it copied the file to).
 */
export function portableTaskToImportRequest(t: PortableTask, o: { commandId: string; artifactPath: (file: string) => string }): ImportTaskRequestFromFile {
  return {
    commandId: o.commandId,
    source: t.source,
    sourceId: t.sourceId,
    title: t.title,
    body: t.body,
    state: t.state,
    portableVersion: t.version,
    importOutcome: t.importOutcome,
    priority: t.priority,
    tier: t.tier,
    ack: t.ack,
    project: t.project,
    heldFrom: t.heldFrom,
    ...(t.heldAt ? { heldAt: t.heldAt } : {}),
    createdAt: t.createdAt,
    updatedAt: t.updatedAt,
    thread: t.thread.map((e) => ({ at: e.at, by: e.by, kind: e.kind, text: e.text, ref: e.ref })),
    artifacts: t.artifacts.map((a) => ({ kind: a.kind, path: o.artifactPath(a.file), hash: a.hash, meta: a.meta, at: a.at })),
  };
}
