import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { portableTaskToImportRequest } from '@kimbiseo/contracts';
import type { Backend } from './backend.js';
import { prepareFile, reportsKey } from './import.js';
import type { FileProblem } from './import.js';

/**
 * `kim import verify <folder>` (roadmap MG4): compares each portable task file of a folder with what the ledger stored.
 *
 * Schema of the result (all typed, no text is read for a decision):
 *   file result = { file, source, sourceId, taskId, group, profile, moved, differences[] }
 *     group      = `open` (the file's state is not done) | `history` (done); the profile is the one recorded at the first import
 *     difference = { code, ref } from `ledger.verifyImport` (title, state, outcome, entry-*, artifact-missing, not-imported), or
 *                  `file-invalid` (the file does not pass the schema), `report-file-missing` / `report-file-changed` (the stored copy under the home)
 *   totals      = { files, open, history, withDifferences, differences }
 *   spotCheck   = { seed, open: [{ file, taskId, sourceId, title }], history: [...] }   a random sample of each group, repeatable with the seed
 * A history entry is checked against the reduced mapping: the entries of the key-entry table and the result and report files. An entry
 * that the table does not select is never a difference.
 */
export interface VerifyDifference {
  code: string;
  ref: string | null;
}
export interface VerifyFileResult {
  file: string;
  source: string | null;
  sourceId: string | null;
  taskId: string | null;
  group: 'open' | 'history' | null;
  profile: 'full' | 'history' | null;
  moved: boolean;
  differences: VerifyDifference[];
}
export interface SpotItem {
  file: string;
  taskId: string | null;
  sourceId: string | null;
  title: string;
}
export interface VerifyReport {
  ok: boolean;
  totals: { files: number; open: number; history: number; withDifferences: number; differences: number };
  results: VerifyFileResult[];
  spotCheck: { seed: string; open: SpotItem[]; history: SpotItem[] };
}

/** A small seeded generator (mulberry32 over a hash of the seed), so a spot-check list can be asked for again. */
export function seededRandom(seed: string): () => number {
  let a = createHash('sha256').update(seed).digest().readUInt32LE(0);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `n` distinct items chosen at random, in the order of the input (a partial Fisher-Yates over the indices). */
export function pickSample<T>(items: readonly T[], n: number, rand: () => number): T[] {
  const idx = items.map((_, i) => i);
  const k = Math.max(0, Math.min(n, items.length));
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rand() * (idx.length - i));
    [idx[i], idx[j]] = [idx[j] as number, idx[i] as number];
  }
  return idx
    .slice(0, k)
    .sort((x, y) => x - y)
    .map((i) => items[i] as T);
}

const sha256File = (p: string): string => `sha256:${createHash('sha256').update(readFileSync(p)).digest('hex')}`;

export async function verifyFiles(b: Pick<Backend, 'home' | 'ledger'>, files: string[], o: { sample: number; seed: string }): Promise<VerifyReport> {
  const results: VerifyFileResult[] = [];
  const titles = new Map<string, string>();
  for (const file of files) {
    const prepared = prepareFile(file);
    if (!prepared.ok) {
      results.push({ file, source: null, sourceId: null, taskId: null, group: null, profile: null, moved: false, differences: prepared.problems.map((p: FileProblem) => ({ code: 'file-invalid', ref: `${p.field}: ${p.message}` })) });
      continue;
    }
    const p = prepared.value;
    const t = p.task;
    const hashOf = new Map(p.reports.map((r) => [r.file, r.hash]));
    const req = portableTaskToImportRequest(t, { commandId: 'verify', artifactPath: (f) => `reports/${reportsKey(t.source, t.sourceId)}/${f}` });
    const { commandId: _commandId, ...fields } = req;
    fields.artifacts = fields.artifacts.map((a, i) => ({ ...a, hash: hashOf.get((t.artifacts[i] as { file: string }).file) ?? a.hash }));
    const v = await b.ledger.verifyImport(fields);
    const differences: VerifyDifference[] = [...v.differences];
    if (v.found && v.taskId) {
      // The stored copy of each report file: it exists under the home and still has the hash that was recorded.
      const stored = await b.ledger.artifactsList({ taskId: v.taskId, limit: 1000 });
      for (const r of p.reports) {
        const art = stored.find((a) => a.hash === r.hash);
        if (!art) continue; // a missing record is already an `artifact-missing` (or the file is not expected for a history entry)
        const abs = join(b.home, ...art.path.split('/'));
        if (!existsSync(abs)) differences.push({ code: 'report-file-missing', ref: art.path });
        else if (sha256File(abs) !== r.hash) differences.push({ code: 'report-file-changed', ref: art.path });
      }
    }
    titles.set(file, t.title);
    results.push({ file, source: t.source, sourceId: t.sourceId, taskId: v.taskId, group: t.state === 'done' ? 'history' : 'open', profile: v.profile, moved: v.moved, differences });
  }
  const rand = seededRandom(o.seed);
  const item = (r: VerifyFileResult): SpotItem => ({ file: r.file, taskId: r.taskId, sourceId: r.sourceId, title: titles.get(r.file) ?? '' });
  const group = (g: 'open' | 'history'): SpotItem[] => pickSample(results.filter((r) => r.group === g), o.sample, rand).map(item);
  const spotOpen = group('open');
  const spotHistory = group('history');
  const withDifferences = results.filter((r) => r.differences.length > 0).length;
  return {
    ok: withDifferences === 0,
    totals: { files: results.length, open: results.filter((r) => r.group === 'open').length, history: results.filter((r) => r.group === 'history').length, withDifferences, differences: results.reduce((n, r) => n + r.differences.length, 0) },
    results,
    spotCheck: { seed: o.seed, open: spotOpen, history: spotHistory },
  };
}
