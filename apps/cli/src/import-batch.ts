import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { Backend } from './backend.js';
import { importPrepared } from './import.js';
import type { ImportOutcome, PreparedFile } from './import.js';

/**
 * Resumable batch state of `kim import dir --resume` (roadmap MG4).
 *
 * The truth of what was imported is the ledger's import record (`imports`); a re-import adds only what is new, so an interrupted batch is
 * always safe to run again. This file is a progress cache next to it and holds nothing the ledger does not: it only lets a resumed
 * batch skip the files that were finished: no copy of the report files and no call to the ledger for them (every file is still read and its
 * report files are still hashed by `prepareFile`). Deleting it costs time and nothing else.
 *
 * Schema: { schema: 'kimbiseo.import-batch', version: 1, folder, updatedAt, files: { <file name>: { hash, taskId } } }
 *   hash   = sha256 over the task file's own sha256 and the name and sha256 of each of its report files when it was imported; a file whose
 *            content, or the content of one of its report files, changed is imported again (as the ledger would take it: a new file hash
 *            is a new artifact).
 * Transitions: start (no --resume) = state emptied -> each imported file is added and the state is written (atomically) after it ->
 *   --resume = a file with the same name and hash is skipped. A refusal stops the batch; the files before it stay recorded.
 */
export const BATCH_SCHEMA = 'kimbiseo.import-batch';

export interface BatchState {
  schema: typeof BATCH_SCHEMA;
  version: 1;
  folder: string;
  updatedAt: string;
  files: Record<string, { hash: string; taskId: string }>;
}

/** The state file of a folder, under the home (not in the folder: the folder belongs to the adapter). */
export function batchStatePath(home: string, folder: string): string {
  const key = createHash('sha1').update(resolve(folder)).digest('hex').slice(0, 16);
  return join(home, 'import-batches', `${key}.json`);
}

function emptyState(folder: string): BatchState {
  return { schema: BATCH_SCHEMA, version: 1, folder: resolve(folder), updatedAt: new Date(0).toISOString(), files: {} };
}

export function loadBatchState(path: string, folder: string): BatchState {
  if (!existsSync(path)) return emptyState(folder);
  try {
    const s = JSON.parse(readFileSync(path, 'utf8')) as Partial<BatchState>;
    if (s.schema === BATCH_SCHEMA && s.version === 1 && s.files && typeof s.files === 'object') return { ...emptyState(folder), ...s, files: s.files } as BatchState;
  } catch {
    // an unreadable cache is an empty cache
  }
  return emptyState(folder);
}

function saveBatchState(path: string, s: BatchState): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(s, null, 2)}\n`);
  renameSync(tmp, path);
}

const sha256Of = (file: string): string => `sha256:${createHash('sha256').update(readFileSync(file)).digest('hex')}`;
/** The progress hash of a prepared file: the task file and its report files, so a change in either is a change. */
function progressHash(p: PreparedFile): string {
  const reports = p.reports.map((r) => `${r.file}=${r.hash}`).sort().join('\n');
  return `sha256:${createHash('sha256').update(`${sha256Of(p.file)}\n${reports}`).digest('hex')}`;
}
const nameOf = (file: string): string => file.replace(/\\/g, '/').split('/').pop() as string;

export interface BatchOptions {
  folder: string;
  resume: boolean;
  newCommandId: (prefix: string) => string;
  /** Test hook: stop after this many files were imported, as if the process was interrupted. */
  stopAfter?: number;
}

export interface BatchResult {
  results: ImportOutcome[];
  skipped: string[];
  /** True when `stopAfter` ended the loop. */
  interrupted: boolean;
}

/** Imports the prepared files one after the other, keeping the progress state. Stops at the first refusal. */
export async function importBatch(b: Pick<Backend, 'home' | 'ledger'>, prepared: PreparedFile[], o: BatchOptions): Promise<BatchResult> {
  const path = batchStatePath(b.home, o.folder);
  const state = o.resume ? loadBatchState(path, o.folder) : emptyState(o.folder);
  const results: ImportOutcome[] = [];
  const skipped: string[] = [];
  let imported = 0;
  for (const p of prepared) {
    const name = nameOf(p.file);
    const hash = progressHash(p);
    const done = state.files[name];
    if (o.resume && done && done.hash === hash) {
      skipped.push(p.file);
      continue;
    }
    if (o.stopAfter !== undefined && imported >= o.stopAfter) return { results, skipped, interrupted: true };
    const r = await importPrepared(b, p, o.newCommandId);
    results.push(r);
    if (!r.ok) break;
    state.files[name] = { hash, taskId: r.taskId as string };
    state.updatedAt = new Date().toISOString();
    saveBatchState(path, state);
    imported += 1;
  }
  return { results, skipped, interrupted: false };
}
