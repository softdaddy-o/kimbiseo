import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { portableTaskToImportRequest, validatePortableTask } from '@kimbiseo/contracts';
import type { PortableTask, PortableTaskError } from '@kimbiseo/contracts';
import type { Backend } from './backend.js';

/**
 * The importer of `kim import task|dir` (roadmap MG2b). It reads portable task files (schema in `contracts`), checks every file and
 * every report path before anything is written, copies the report files under `<home>/reports/<key>/` and sends one
 * `ledger.importTask` per file. The ledger holds the data; this module holds the file handling.
 *
 * Schema of what it decides on (all structured, no text is read for a decision):
 *   file problem   = { file, field, message }       field is a dotted path inside the file ('' for the whole file)
 *   prepared file  = { file, task, reports[] }       reports[] = { field, file, abs, hash, size, stored }
 *   stored         = `reports/<key>/<file>` relative to the home, `/` separators; key = f(source, sourceId), so a re-run lands on the same path
 *   outcome        = refused (file problems, nothing written) | dry-run (counts) | imported | rejected (ledger reason)
 *
 * Transitions: read -> validate -> resolve reports (inside the file's folder, regular files, hash checked) -> [dry run stops here]
 *   -> copy new report files -> importTask. A ledger refusal removes the files this run copied. A batch checks all files first; one bad
 *   file means no file of the batch is imported.
 */

export interface FileProblem {
  file: string;
  field: string;
  message: string;
}

export interface PreparedReport {
  /** Dotted path of the artifact in the file, for example `artifacts.0.file`. */
  field: string;
  file: string;
  abs: string;
  /** `sha256:<hex>` of the file content. */
  hash: string;
  size: number;
  /** The stored path relative to the home. */
  stored: string;
}

export interface PreparedFile {
  file: string;
  task: PortableTask;
  reports: PreparedReport[];
  /** Things that did not stop the import but that the user should see. */
  warnings: FileProblem[];
}

export type Prepared = { ok: true; value: PreparedFile } | { ok: false; problems: FileProblem[] };

const SHA256 = /^(?:sha256:)?([0-9a-fA-F]{64})$/;

const slug = (s: string, max: number): string => {
  const t = s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+/, '').slice(0, max);
  return t === '' ? 'x' : t;
};

/** The folder name of a task's reports: readable, safe on every file system, and the same for the same source key. */
export function reportsKey(source: string, sourceId: string): string {
  const h = createHash('sha256').update(JSON.stringify([source, sourceId])).digest('hex').slice(0, 8);
  return `${slug(source, 24)}-${slug(sourceId, 48)}-${h}`;
}

const sha256File = (p: string): string => `sha256:${createHash('sha256').update(readFileSync(p)).digest('hex')}`;

/** Reads, validates and resolves one task file. Writes nothing. */
export function prepareFile(file: string): Prepared {
  const abs = resolve(file);
  let doc: unknown;
  try {
    doc = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, problems: [{ file, field: '', message: code === 'ENOENT' ? 'the file does not exist' : code ? `cannot read the file (${code})` : `not valid JSON: ${(e as Error).message}` }] };
  }
  const v = validatePortableTask(doc);
  if (!v.ok) return { ok: false, problems: v.errors.map((e: PortableTaskError) => ({ file, field: e.field, message: e.message })) };
  const task = v.value;
  const base = realpathSync(dirname(abs));
  const key = reportsKey(task.source, task.sourceId);
  const problems: FileProblem[] = [];
  const reports: PreparedReport[] = [];
  const warnings: FileProblem[] = [];
  task.artifacts.forEach((a, i) => {
    const field = `artifacts.${i}.file`;
    let real: string;
    try {
      real = realpathSync(join(base, ...a.file.split('/')));
    } catch {
      problems.push({ file, field, message: `the report file does not exist: ${a.file}` });
      return;
    }
    // A link that leads out of the folder is refused too: the real location decides, not the written path.
    if (!real.startsWith(base + sep)) {
      problems.push({ file, field, message: `the path leaves the folder of the task file: ${a.file}` });
      return;
    }
    if (!statSync(real).isFile()) {
      problems.push({ file, field, message: `the path is not a regular file: ${a.file}` });
      return;
    }
    const hash = sha256File(real);
    if (a.hash !== '') {
      const m = SHA256.exec(a.hash);
      // A declared value that is not a full sha256 cannot be checked; the computed hash is stored and the importer says so.
      if (!m) warnings.push({ file, field: `artifacts.${i}.hash`, message: `is not a full sha256, so it was not checked; the computed ${hash} is stored` });
      else if (`sha256:${(m[1] as string).toLowerCase()}` !== hash) problems.push({ file, field: `artifacts.${i}.hash`, message: `does not match the content of ${a.file} (the file has ${hash})` });
    }
    reports.push({ field, file: a.file, abs: real, hash, size: statSync(real).size, stored: `reports/${key}/${a.file}` });
  });
  // The same stored name for two different contents inside one file cannot be told apart later.
  const byStored = new Map<string, string>();
  reports.forEach((r, i) => {
    const prev = byStored.get(r.stored);
    if (prev !== undefined && prev !== r.hash) problems.push({ file, field: `artifacts.${i}.file`, message: `${r.file} appears twice with different content` });
    byStored.set(r.stored, r.hash);
  });
  return problems.length > 0 ? { ok: false, problems } : { ok: true, value: { file, task, reports, warnings } };
}

/** The `.json` files directly inside a folder, in name order. */
export function listTaskFiles(folder: string): { files: string[] } | { error: string } {
  let names: string[];
  try {
    names = readdirSync(folder, { withFileTypes: true })
      .filter((d) => d.isFile() && d.name.toLowerCase().endsWith('.json'))
      .map((d) => d.name)
      .sort();
  } catch {
    return { error: `cannot read the folder ${folder}` };
  }
  if (names.length === 0) return { error: `no .json task files in ${folder}` };
  return { files: names.map((n) => join(folder, n)) };
}

export interface DryRunFile {
  file: string;
  source: string;
  sourceId: string;
  state: string;
  thread: number;
  reports: number;
  bytes: number;
}

/** Fields the schema does not know: the file is refused and names them (the dry run lists them as unmapped). */
export const isUnmapped = (p: FileProblem): boolean => /^Unrecognized key/i.test(p.message);

export function dryRunFile(p: PreparedFile): DryRunFile {
  return { file: p.file, source: p.task.source, sourceId: p.task.sourceId, state: p.task.state, thread: p.task.thread.length, reports: p.reports.length, bytes: p.reports.reduce((n, r) => n + r.size, 0) };
}

/** Where a report is stored: the planned path, or one under its hash when another content already sits there. */
function storedFor(home: string, r: PreparedReport): { stored: string; copy: boolean } {
  const dest = join(home, ...r.stored.split('/'));
  if (!existsSync(dest)) return { stored: r.stored, copy: true };
  if (sha256File(dest) === r.hash) return { stored: r.stored, copy: false };
  const hex = r.hash.slice('sha256:'.length, 'sha256:'.length + 8);
  const parts = r.stored.split('/');
  const name = parts.pop() as string;
  const alt = [...parts, hex, name].join('/');
  const altDest = join(home, ...alt.split('/'));
  return { stored: alt, copy: !existsSync(altDest) };
}

export interface ImportOutcome {
  file: string;
  ok: boolean;
  /** The ledger's reason when it refused. */
  reason?: string;
  taskId?: string;
  created?: boolean;
  state?: string;
  stateApplied?: boolean;
  threadAdded?: number;
  artifactsAdded?: number;
  reportsCopied?: number;
}

/** Copies the reports (atomically per file) and imports one prepared file. */
export async function importPrepared(b: Pick<Backend, 'home' | 'ledger'>, p: PreparedFile, newCommandId: (prefix: string) => string): Promise<ImportOutcome> {
  const copied: string[] = [];
  const storedOf = new Map<string, string>();
  try {
    for (const r of p.reports) {
      const t = storedFor(b.home, r);
      storedOf.set(r.file, t.stored);
      if (!t.copy) continue;
      const dest = join(b.home, ...t.stored.split('/'));
      mkdirSync(dirname(dest), { recursive: true });
      const tmp = join(dirname(dest), `.${basename(dest)}.${process.pid}.tmp`);
      copyFileSync(r.abs, tmp);
      renameSync(tmp, dest);
      copied.push(dest);
    }
    const hashOf = new Map(p.reports.map((r) => [r.file, r.hash]));
    const req = portableTaskToImportRequest(p.task, { commandId: newCommandId('import'), artifactPath: (f) => storedOf.get(f) ?? f });
    req.artifacts = req.artifacts.map((a, i) => ({ ...a, hash: hashOf.get((p.task.artifacts[i] as { file: string }).file) ?? a.hash }));
    const r = await b.ledger.importTask(req);
    if (!r.ok) {
      for (const f of copied) unlinkSync(f);
      return { file: p.file, ok: false, reason: r.reason };
    }
    return { file: p.file, ok: true, taskId: r.id, created: r.created, state: r.state, stateApplied: r.stateApplied, threadAdded: r.threadAdded, artifactsAdded: r.artifactsAdded, reportsCopied: copied.length };
  } catch (e) {
    for (const f of copied) {
      try {
        unlinkSync(f);
      } catch {
        // already gone
      }
    }
    throw e;
  }
}
