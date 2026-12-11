import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, rmdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { PORTABLE_TASK_SCHEMA, PORTABLE_TASK_VERSION, validatePortableTask } from '@kimbiseo/contracts';
import type { Backend } from './backend.js';

/**
 * `kim export --since <iso> --out <folder>` (roadmap MG5 open item O2): writes the work done in the ledger since a time, as portable task files
 * (version 2), so a private adapter can hand it back to the system it was imported from. It reads the ledger only; it changes nothing (the
 * command opens the ledger read-only: no queued command is sent, no folder or log file is made).
 *
 * Which tasks: a task is in the export when, at or after `since`, it has a ledger event that is work, a thread entry (a post writes no event), or
 * a registered report file. Events written by an import (actor `import:...`, the `task.imported` and `spec.draft_imported` events) are not work.
 * Per task: its current state, the thread entries and the report files since `since`. `body.export` says why the task is in the folder.
 * Source: the `source` and `sourceId` of the import event of the task; a task that KimBiseo made itself has source `kimbiseo` and its own id.
 * States: `running` and `waiting` have no portable state; they are written as `ready` and a `system` thread entry names the original state.
 * Outcome of a done task: from its last transition to done. A close (rule V17) is `cancelled`; a task that was imported and finished there keeps the
 * outcome it was imported with; a task KimBiseo finished itself has none.
 * Files: the top-level `*.json` files are the tasks (the layout of `kim import dir`); report files are under `files/`, the summary under `meta/`.
 * The folder is written under a temporary name and renamed at the end, so a failure never leaves a half-written export.
 */

const PAGE = 1000;
const MAX_THREAD = 2000;
const MAX_ARTIFACTS = 500;
const ARTIFACT_KINDS = ['result', 'report', 'evidence'] as const;
const NOT_WORK_EVENTS = new Set(['task.imported', 'spec.draft_imported']);

export interface ExportSinceResult {
  ok: boolean;
  since: string;
  written: number;
  invalid: number;
  newTasks: number;
  changedTasks: number;
  threadEntries: number;
  artifacts: number;
  files: string[];
  warnings: string[];
}

const timeOf = (s: string): number => Date.parse(s);
/** A file-name part: letters, digits, dot, dash and underscore only; never empty and never only dots. */
const safeName = (s: string): string => {
  const n = s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120);
  return n === '' || /^\.+$/.test(n) ? '_' : n;
};

/** An ISO-8601 time with a zone that is a real calendar time (the engine would roll Feb 30 or 24:00 over silently). */
export function parseSince(s: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-](\d{2}):(\d{2}))$/.exec(s);
  if (!m || !Number.isFinite(timeOf(s))) return null;
  const [y, mo, d, h, mi, sec, oh, om] = [m[1], m[2], m[3], m[4], m[5], m[6] ?? '0', m[7] ?? '0', m[8] ?? '0'].map(Number) as [number, number, number, number, number, number, number, number];
  const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  if (mo < 1 || mo > 12 || d < 1 || d > days || h > 23 || mi > 59 || sec > 59 || oh > 23 || om > 59) return null;
  return new Date(timeOf(s)).toISOString();
}

/** Why an output folder cannot be used, or null: it must not exist, or be an empty folder. */
export function outFolderProblem(dir: string): string | null {
  if (!existsSync(dir)) return null;
  if (!statSync(dir).isDirectory()) return `${dir} is not a folder`;
  return readdirSync(dir).length > 0 ? `${dir} is not empty; use a new or empty folder` : null;
}

function inside(root: string, file: string): boolean {
  const rel = relative(resolve(root), resolve(file));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export async function exportSince(b: Pick<Backend, 'home' | 'ledger'>, sinceIso: string, outDir: string): Promise<ExportSinceResult> {
  const since = parseSince(sinceIso);
  const res: ExportSinceResult = { ok: false, since: sinceIso, written: 0, invalid: 0, newTasks: 0, changedTasks: 0, threadEntries: 0, artifacts: 0, files: [], warnings: [] };
  if (!since) {
    res.warnings.push('--since must be an ISO-8601 time with a zone, for example 2029-06-02T10:00:00Z');
    return res;
  }
  const problem = outFolderProblem(outDir);
  if (problem) {
    res.warnings.push(problem);
    return res;
  }
  res.since = since;
  const sinceMs = timeOf(since);

  // 1. Which tasks. The events (without the import's own), the thread entries (a post writes no event) and the report files.
  const touched = new Set<string>();
  const sourceOf = new Map<string, { source: string; sourceId: string }>();
  for (let seq = 0; ; ) {
    const rows = await b.ledger.events({ afterSeq: seq, limit: PAGE });
    for (const e of rows) {
      seq = e.seq;
      if (e.type === 'task.imported') {
        const p = e.payload as { source?: unknown; sourceId?: unknown };
        if (typeof p.source === 'string' && typeof p.sourceId === 'string') sourceOf.set(e.taskId, { source: p.source, sourceId: p.sourceId });
      }
      if (NOT_WORK_EVENTS.has(e.type) || e.actor.startsWith('import:')) continue;
      if (timeOf(e.at) >= sinceMs) touched.add(e.taskId);
    }
    if (rows.length < PAGE) break;
  }
  for (let seq = 0; ; ) {
    const rows = await b.ledger.threadSince({ since, afterSeq: seq, limit: PAGE });
    for (const e of rows) {
      seq = e.seq;
      touched.add(e.taskId);
    }
    if (rows.length < PAGE) break;
  }
  const newest = await b.ledger.artifactsList({ since, limit: PAGE });
  // A report of a project (no task) is not part of a task file.
  for (const a of newest) if (a.taskId !== null) touched.add(a.taskId);
  if (newest.length >= PAGE) res.warnings.push(`${PAGE} or more report files were registered since ${since}; the events and thread entries name the tasks, so none is lost, but check the count`);

  // The folder is written under a temporary name and renamed at the end.
  const stage = `${resolve(outDir)}.partial-${process.pid}`;
  mkdirSync(join(stage, 'meta'), { recursive: true });
  const taken = new Set<string>();
  try {
    for (const id of [...touched].sort()) {
      const task = await b.ledger.get({ id });
      if (!task) continue; // an event of something that is not a task (an inbox entry, a judgment)
      const origin = sourceOf.get(id) ?? { source: 'kimbiseo', sourceId: id };

      const thread: Array<{ at: string; by: string; kind: string; text: string; ref: Record<string, unknown> | null }> = [];
      let blank = 0;
      for (let after = 0; ; ) {
        const rows = await b.ledger.thread({ taskId: id, afterSeq: after, limit: PAGE });
        for (const e of rows) {
          after = e.seq;
          if (timeOf(e.at) < sinceMs) continue;
          if (e.text.trim()) thread.push({ at: e.at, by: e.by, kind: e.kind, text: e.text, ref: e.ref });
          else blank++;
        }
        if (rows.length < PAGE) break;
      }
      if (blank) res.warnings.push(`${id}: ${blank} thread entries with no text were not exported`);
      if (task.state === 'running' || task.state === 'waiting') {
        const last = thread.reduce((m, e) => (timeOf(e.at) > m ? timeOf(e.at) : m), timeOf(task.updatedAt));
        thread.push({ at: new Date(last).toISOString(), by: 'system', kind: 'system', text: `KimBiseo state at export: ${task.state}. The legacy ledger has no ${task.state} state, so the task is written as ready.`, ref: null });
      }
      const kept = thread.length > MAX_THREAD ? thread.slice(-MAX_THREAD) : thread;
      if (kept.length < thread.length) res.warnings.push(`${id}: ${thread.length - kept.length} older entries were not exported (limit ${MAX_THREAD})`);

      const all = await b.ledger.artifactsList({ taskId: id, since, limit: PAGE });
      if (all.length >= PAGE) res.warnings.push(`${id}: ${PAGE} or more report files since ${since}; only the first ${MAX_ARTIFACTS} are exported`);
      else if (all.length > MAX_ARTIFACTS) res.warnings.push(`${id}: ${all.length - MAX_ARTIFACTS} report files over the limit of ${MAX_ARTIFACTS} were not exported`);
      const arts = all.slice(0, MAX_ARTIFACTS);
      const dir = safeName(`${origin.source}--${origin.sourceId}`);
      const artifacts: Array<{ kind: string; file: string; hash: string; meta: Record<string, unknown>; at: string }> = [];
      for (const a of arts) {
        if (!(ARTIFACT_KINDS as readonly string[]).includes(a.kind)) {
          res.warnings.push(`${id}: artifact ${a.id} has kind ${a.kind}, which the portable file does not carry, skipped`);
          continue;
        }
        const src = join(b.home, ...a.path.split('/'));
        if (!inside(b.home, src)) {
          res.warnings.push(`${id}: artifact path leaves the home, skipped: ${a.path}`);
          continue;
        }
        if (!existsSync(src) || !statSync(src).isFile()) {
          res.warnings.push(`${id}: artifact file missing, skipped: ${a.path}`);
          continue;
        }
        const rel = `files/${dir}/${safeName(a.id)}/${safeName(basename(a.path))}`;
        mkdirSync(join(stage, dirname(rel)), { recursive: true });
        copyFileSync(src, join(stage, ...rel.split('/')));
        artifacts.push({ kind: a.kind, file: rel, hash: a.hash, meta: a.meta, at: a.registeredAt });
      }

      const createdInWindow = timeOf(task.createdAt) >= sinceMs;
      const state = task.state === 'running' || task.state === 'waiting' ? 'ready' : task.state;
      let importOutcome: string | null = null;
      let lastDone: { rule: string; event: string } | null = null;
      if (state === 'done') {
        const rows = await b.ledger.transitions({ taskId: id });
        for (const r of rows) if (r.to === 'done') lastDone = { rule: r.rule, event: r.event };
        if (lastDone?.rule === 'V17' || lastDone?.event === 'close') importOutcome = 'cancelled';
        else if (lastDone?.rule === 'import' || lastDone?.event === 'import' || lastDone?.event === 'import-sync') importOutcome = task.importOutcome;
      }
      const doc: Record<string, unknown> = {
        schema: PORTABLE_TASK_SCHEMA,
        version: PORTABLE_TASK_VERSION,
        source: origin.source,
        sourceId: origin.sourceId,
        title: task.title,
        body: { ...task.body, export: { since, taskId: task.id, rev: task.rev, kimbiseoState: task.state, createdInWindow, ...(lastDone ? { lastDoneRule: lastDone.rule } : {}) } },
        state,
        priority: Math.max(0, Math.min(1000, task.priority)),
        tier: task.tier,
        ack: task.ack,
        project: task.project,
        createdAt: task.createdAt,
        updatedAt: timeOf(task.updatedAt) < timeOf(task.createdAt) ? task.createdAt : task.updatedAt,
        importOutcome,
        thread: kept,
        artifacts,
      };
      if (state === 'held') {
        doc.heldFrom = task.heldFrom === 'backlog' ? 'backlog' : 'ready';
        doc.heldAt = task.heldAt ?? task.updatedAt;
      }
      const checked = validatePortableTask(doc);
      if (!checked.ok) {
        res.invalid++;
        res.warnings.push(`${id}: not a valid portable task, not written (${checked.errors.slice(0, 3).map((e) => `${e.field}: ${e.message}`).join('; ')})`);
        continue;
      }
      let name = `${dir}.json`;
      for (let n = 2; taken.has(name); n++) name = `${dir}-${n}.json`;
      taken.add(name);
      writeFileSync(join(stage, name), `${JSON.stringify(doc, null, 2)}\n`);
      res.files.push(name);
      res.written++;
      if (createdInWindow) res.newTasks++;
      else res.changedTasks++;
      res.threadEntries += kept.length;
      res.artifacts += artifacts.length;
    }
    res.ok = true;
    writeFileSync(join(stage, 'meta', 'export-since.json'), `${JSON.stringify(res, null, 2)}\n`);
    if (existsSync(outDir)) rmdirSync(outDir); // empty by the check above
    mkdirSync(dirname(resolve(outDir)), { recursive: true });
    renameSync(stage, outDir);
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    throw e;
  }
  return res;
}
