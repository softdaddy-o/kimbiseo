import { readFileSync } from 'node:fs';
import { isHumanActor, portableTaskToImportRequest, validatePortableTask } from '@kimbiseo/contracts';
import type { PortableTask } from '@kimbiseo/contracts';
import type { Backend } from './backend.js';

/**
 * Selection of the finished tasks that have history value (roadmap MG6). Pure and data driven: the decision of a file is made from typed
 * fields of the portable file, the exceptions file and the references; no text is read.
 *
 * Schema and decision table: roadmap, unit MG6. In short, for a finished candidate the first matching row wins:
 *   0 the task was already imported (the ledger knows it) -> import (already-imported): a task that finishes after its first import must keep its updates
 *   1 exceptions exclude -> skip (forced-exclude)      2 exceptions include -> import (forced-include)
 *   3 referenced -> import (referenced)                4 class idle-report | auto-alert | duplicate -> skip (noise:<class>)
 *   5 a result artifact -> import (result-file)        6 a user decision or answer -> import (user-decision)
 *   7 outcome cancelled | abandoned -> skip (cancelled-no-result)    8 otherwise -> skip (no-history-value)
 * An open file (state other than done) is never a candidate: it is always imported (reason `open`).
 */

export const NOISE_CLASSES = ['idle-report', 'auto-alert', 'duplicate'] as const;
export type NoiseClass = (typeof NOISE_CLASSES)[number];

export type SelectReason = 'open' | 'already-imported' | 'forced-exclude' | 'forced-include' | 'referenced' | `noise:${NoiseClass}` | 'result-file' | 'user-decision' | 'cancelled-no-result' | 'no-history-value';

export interface SelectItem {
  file: string;
  task: PortableTask;
}

export interface Decision {
  file: string;
  source: string;
  sourceId: string;
  title: string;
  group: 'open' | 'finished';
  decision: 'import' | 'skip';
  reason: SelectReason;
}

export interface Exceptions {
  include: Set<string>;
  exclude: Set<string>;
}
/** legacy id -> who refers to it */
export type References = Map<string, string[]>;

const keyOf = (source: string, sourceId: string): string => JSON.stringify([source, sourceId]);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strictKeys = (o: Record<string, unknown>, allowed: string[], where: string): string | null => {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  return extra.length > 0 ? `${where}: unknown key ${extra.join(', ')}` : null;
};
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** The exceptions file: { schema: 'kimbiseo.import-exceptions', version: 1, include: [{source, sourceId, reason?}], exclude: [...] }. Strict. */
export function parseExceptions(doc: unknown): { ok: true; value: Exceptions } | { ok: false; error: string } {
  if (!isObj(doc)) return { ok: false, error: 'file: must be a JSON object' };
  const bad = strictKeys(doc, ['schema', 'version', 'include', 'exclude'], 'file');
  if (bad) return { ok: false, error: bad };
  if (doc.schema !== 'kimbiseo.import-exceptions' || doc.version !== 1) return { ok: false, error: 'file: schema must be kimbiseo.import-exceptions, version 1' };
  const read = (name: 'include' | 'exclude'): { set: Set<string> } | { error: string } => {
    const list = doc[name] ?? [];
    if (!Array.isArray(list)) return { error: `${name}: must be a list` };
    const set = new Set<string>();
    for (const [i, x] of list.entries()) {
      if (!isObj(x) || !nonEmpty(x.source) || !nonEmpty(x.sourceId) || (x.reason !== undefined && typeof x.reason !== 'string')) return { error: `${name}.${i}: needs source and sourceId (and an optional reason)` };
      const extra = strictKeys(x, ['source', 'sourceId', 'reason'], `${name}.${i}`);
      if (extra) return { error: extra };
      set.add(keyOf(x.source, x.sourceId));
    }
    return { set };
  };
  const inc = read('include');
  if ('error' in inc) return { ok: false, error: inc.error };
  const exc = read('exclude');
  if ('error' in exc) return { ok: false, error: exc.error };
  const both = [...inc.set].filter((k) => exc.set.has(k));
  if (both.length > 0) return { ok: false, error: `in both lists: ${both.map((k) => (JSON.parse(k) as string[]).join(':')).join(', ')}` };
  return { ok: true, value: { include: inc.set, exclude: exc.set } };
}

/** The references file: { schema: 'kimbiseo.import-references', version: 1, references: [{legacyId, by}] }. Strict. */
export function parseReferences(doc: unknown): { ok: true; value: References } | { ok: false; error: string } {
  if (!isObj(doc)) return { ok: false, error: 'file: must be a JSON object' };
  const bad = strictKeys(doc, ['schema', 'version', 'references'], 'file');
  if (bad) return { ok: false, error: bad };
  if (doc.schema !== 'kimbiseo.import-references' || doc.version !== 1) return { ok: false, error: 'file: schema must be kimbiseo.import-references, version 1' };
  const list = doc.references ?? [];
  if (!Array.isArray(list)) return { ok: false, error: 'references: must be a list' };
  const m: References = new Map();
  for (const [i, x] of list.entries()) {
    if (!isObj(x) || !nonEmpty(x.legacyId) || !nonEmpty(x.by)) return { ok: false, error: `references.${i}: needs legacyId and by` };
    const extra = strictKeys(x, ['legacyId', 'by'], `references.${i}`);
    if (extra) return { ok: false, error: extra };
    m.set(x.legacyId, [...(m.get(x.legacyId) ?? []), x.by]);
  }
  return { ok: true, value: m };
}

export function readJsonFile(path: string): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(readFileSync(path, 'utf8')) };
  } catch (e) {
    return { ok: false, error: `cannot read ${path}: ${(e as Error).message}` };
  }
}

/** The legacy ids that the open files name: a thread entry `ref.legacyId` (string) or `ref.legacyIds` (string list). Legacy ids match the `sourceId` of a file. */
export function referencesFromOpen(items: readonly SelectItem[], warnings: string[] = []): References {
  const m: References = new Map();
  for (const { file, task } of items) {
    if (task.state === 'done') continue;
    const by = `task:${task.sourceId}`;
    for (const e of task.thread) {
      const ref = e.ref;
      if (!ref) continue;
      const ids: string[] = [];
      const take = (v: unknown, field: string): void => {
        if (typeof v === 'string') ids.push(v);
        else warnings.push(`${file}: ${field} is not a string and was ignored`);
      };
      if (ref.legacyId !== undefined) take(ref.legacyId, 'ref.legacyId');
      if (ref.legacyIds !== undefined) {
        if (Array.isArray(ref.legacyIds)) for (const x of ref.legacyIds) take(x, 'ref.legacyIds entry');
        else warnings.push(`${file}: ref.legacyIds is not a list and was ignored`);
      }
      for (const id of ids) if (!(m.get(id) ?? []).includes(by)) m.set(id, [...(m.get(id) ?? []), by]);
    }
  }
  return m;
}

const noiseOf = (t: PortableTask): NoiseClass | null => {
  const c = t.body.legacyClass;
  return typeof c === 'string' && (NOISE_CLASSES as readonly string[]).includes(c) ? (c as NoiseClass) : null;
};

/** The decision for one file. */
export function decide(item: SelectItem, ex: Exceptions, refs: References, imported: ReadonlySet<string> = new Set()): Decision {
  const t = item.task;
  const base = { file: item.file, source: t.source, sourceId: t.sourceId, title: t.title };
  if (t.state !== 'done') return { ...base, group: 'open', decision: 'import', reason: 'open' };
  const out = (decision: 'import' | 'skip', reason: SelectReason): Decision => ({ ...base, group: 'finished', decision, reason });
  const k = keyOf(t.source, t.sourceId);
  if (imported.has(k)) return out('import', 'already-imported');
  if (ex.exclude.has(k)) return out('skip', 'forced-exclude');
  if (ex.include.has(k)) return out('import', 'forced-include');
  if ((refs.get(t.sourceId) ?? []).length > 0) return out('import', 'referenced');
  const noise = noiseOf(t);
  if (noise) return out('skip', `noise:${noise}`);
  if (t.artifacts.some((a) => a.kind === 'result')) return out('import', 'result-file');
  if (t.thread.some((e) => isHumanActor(e.by) && (e.kind === 'decision' || e.kind === 'answer'))) return out('import', 'user-decision');
  if (t.importOutcome === 'cancelled' || t.importOutcome === 'abandoned') return out('skip', 'cancelled-no-result');
  return out('skip', 'no-history-value');
}

export interface Selection {
  decisions: Decision[];
  counts: { files: number; open: number; finished: number; import: number; skip: number; byReason: Record<string, number> };
  /** Things the selection ignored or could not match: shown to the user, never a refusal. */
  warnings: string[];
}

/**
 * The decisions for a set of files, with the counts. The references of the open files are added to the given ones. `imported` holds the
 * keys (`importedKey`) of the tasks the ledger already knows: such a task is always imported again (it may have finished since).
 */
export function selectFinished(items: readonly SelectItem[], ex: Exceptions = { include: new Set(), exclude: new Set() }, given: References = new Map(), imported: ReadonlySet<string> = new Set()): Selection {
  const warnings: string[] = [];
  const refs: References = new Map(given);
  for (const [id, by] of referencesFromOpen(items, warnings)) refs.set(id, [...(refs.get(id) ?? []), ...by]);
  const present = new Set(items.map((i) => keyOf(i.task.source, i.task.sourceId)));
  for (const [list, set] of [['include', ex.include], ['exclude', ex.exclude]] as const) {
    for (const k of [...set].sort()) if (!present.has(k)) warnings.push(`exceptions ${list}: ${(JSON.parse(k) as string[]).join(':')} matches no task of the folder`);
  }
  const decisions = items.map((i) => decide(i, ex, refs, imported));
  const counted: Record<string, number> = {};
  for (const d of decisions) counted[d.reason] = (counted[d.reason] ?? 0) + 1;
  const byReason: Record<string, number> = {};
  for (const r of Object.keys(counted).sort()) byReason[r] = counted[r] as number;
  return {
    decisions,
    counts: {
      files: decisions.length,
      open: decisions.filter((d) => d.group === 'open').length,
      finished: decisions.filter((d) => d.group === 'finished').length,
      import: decisions.filter((d) => d.decision === 'import').length,
      skip: decisions.filter((d) => d.decision === 'skip').length,
      byReason,
    },
    warnings,
  };
}

export const importedKey = keyOf;

/** The keys of the finished tasks of the list that the ledger already knows (an earlier import of the same source and id). */
export async function importedKeys(b: Pick<Backend, 'ledger'>, items: readonly SelectItem[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (const { task } of items) {
    if (task.state !== 'done') continue;
    const { commandId: _c, ...fields } = portableTaskToImportRequest(task, { commandId: 'select', artifactPath: (f) => f });
    if ((await b.ledger.verifyImport(fields)).found) found.add(keyOf(task.source, task.sourceId));
  }
  return found;
}

/** Reads the task files of a list (files that do not pass the schema are left out: the import and verify report them themselves). */
export function readItems(files: readonly string[]): SelectItem[] {
  const items: SelectItem[] = [];
  for (const file of files) {
    try {
      const r = validatePortableTask(JSON.parse(readFileSync(file, 'utf8')));
      if (r.ok) items.push({ file, task: r.value });
    } catch {
      // an unreadable file is reported by the importer
    }
  }
  return items;
}

/** Loads the optional exceptions and references files named on the command line. */
export function loadSelectOptions(o: { exceptions?: string | undefined; references?: string | undefined }): { ok: true; exceptions: Exceptions; references: References } | { ok: false; error: string } {
  let exceptions: Exceptions = { include: new Set(), exclude: new Set() };
  let references: References = new Map();
  if (o.exceptions !== undefined) {
    const j = readJsonFile(o.exceptions);
    if (!j.ok) return j;
    const p = parseExceptions(j.value);
    if (!p.ok) return { ok: false, error: `${o.exceptions}: ${p.error}` };
    exceptions = p.value;
  }
  if (o.references !== undefined) {
    const j = readJsonFile(o.references);
    if (!j.ok) return j;
    const p = parseReferences(j.value);
    if (!p.ok) return { ok: false, error: `${o.references}: ${p.error}` };
    references = p.value;
  }
  return { ok: true, exceptions, references };
}

/** The files to import (or verify): every file except the finished ones the selector skips. A file that is not readable stays in. */
export function keptFiles(files: readonly string[], sel: Selection): string[] {
  const skipped = new Set(sel.decisions.filter((d) => d.decision === 'skip').map((d) => d.file));
  return files.filter((f) => !skipped.has(f));
}
