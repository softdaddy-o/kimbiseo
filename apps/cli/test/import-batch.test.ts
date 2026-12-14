import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { batchStatePath, importBatch, loadBatchState } from '../src/import-batch.js';
import { prepareFile } from '../src/import.js';
import type { PreparedFile } from '../src/import.js';
import { pickSample, seededRandom, verifyFiles } from '../src/import-verify.js';

// The batch state of `kim import dir --resume` and the sampling and difference reporting of `kim import verify` (roadmap MG4), against a
// ledger fake, so no server or process is needed. The ledger's own comparison is tested in packages/core/ledger.

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'kb-batch-'));
  dirs.push(d);
  return d;
};

const task = (i: number, state: 'ready' | 'done' = 'ready') => ({
  schema: 'kimbiseo.portable-task',
  version: 2,
  source: 'legacy',
  sourceId: `L-${i}`,
  title: `Task ${i}`,
  state,
  importOutcome: state === 'done' ? 'succeeded' : null,
  createdAt: '2029-05-01T08:00:00.000Z',
  updatedAt: '2029-06-02T10:00:00.000Z',
  thread: [{ at: '2029-05-01T08:00:00.000Z', by: 'user', kind: 'decision', text: `decide ${i}` }],
  artifacts: [{ kind: 'report', file: `r${i}.md`, hash: '', at: '2029-06-02T09:50:00.000Z' }],
});

function folderOf(n: number, doneEvery = 3): { folder: string; files: string[] } {
  const folder = tmp();
  const files: string[] = [];
  for (let i = 0; i < n; i++) {
    writeFileSync(join(folder, `r${i}.md`), `report ${i}\n`);
    const f = join(folder, `L-${String(i).padStart(3, '0')}.json`);
    writeFileSync(f, JSON.stringify(task(i, i % doneEvery === 0 ? 'done' : 'ready')));
    files.push(f);
  }
  return { folder, files };
}
const prepare = (files: string[]): PreparedFile[] =>
  files.map((f) => {
    const r = prepareFile(f);
    if (!r.ok) throw new Error(JSON.stringify(r.problems));
    return r.value;
  });

/** A ledger that records the tasks it was asked to import, like the real one: the same source key is the same task. */
function fakeLedger(failOn?: string) {
  const known = new Map<string, string>();
  const calls: string[] = [];
  return {
    known,
    calls,
    ledger: {
      importTask: async (req: { source: string; sourceId: string }) => {
        calls.push(req.sourceId);
        if (req.sourceId === failOn) return { ok: false as const, reason: 'no-such-project' };
        const id = known.get(req.sourceId) ?? `task-${known.size + 1}`;
        const created = !known.has(req.sourceId);
        known.set(req.sourceId, id);
        return { ok: true as const, id, created, state: 'ready', stateApplied: false, threadAdded: created ? 1 : 0, artifactsAdded: created ? 1 : 0, profile: 'full' };
      },
    },
  };
}

describe('import batch state (--resume)', () => {
  it('an interrupted batch resumes with the files that are left, without importing any file twice', async () => {
    const { folder, files } = folderOf(10);
    const home = tmp();
    const fake = fakeLedger();
    const b = { home, ledger: fake.ledger } as never;
    const first = await importBatch(b, prepare(files), { folder, resume: false, newCommandId: (p) => `${p}-1`, stopAfter: 4 });
    expect(first.interrupted).toBe(true);
    expect(first.results).toHaveLength(4);
    expect(Object.keys(loadBatchState(batchStatePath(home, folder), folder).files)).toHaveLength(4);

    const second = await importBatch(b, prepare(files), { folder, resume: true, newCommandId: (p) => `${p}-2` });
    expect(second.skipped).toHaveLength(4);
    expect(second.results).toHaveLength(6);
    expect(second.results.every((r) => r.ok)).toBe(true);
    // each of the ten files went to the ledger exactly once
    expect([...fake.calls].sort()).toEqual(Array.from({ length: 10 }, (_, i) => `L-${i}`).sort());
    expect(fake.known.size).toBe(10);
  });

  it('a finished batch resumed again imports nothing', async () => {
    const { folder, files } = folderOf(5);
    const home = tmp();
    const fake = fakeLedger();
    const b = { home, ledger: fake.ledger } as never;
    await importBatch(b, prepare(files), { folder, resume: false, newCommandId: (p) => p });
    const again = await importBatch(b, prepare(files), { folder, resume: true, newCommandId: (p) => p });
    expect(again).toMatchObject({ results: [], interrupted: false });
    expect(again.skipped).toHaveLength(5);
    expect(fake.calls).toHaveLength(5);
  });

  it('without --resume every file goes to the ledger again (it adds nothing new there) and the state starts over', async () => {
    const { folder, files } = folderOf(3);
    const home = tmp();
    const fake = fakeLedger();
    const b = { home, ledger: fake.ledger } as never;
    await importBatch(b, prepare(files), { folder, resume: false, newCommandId: (p) => p });
    const again = await importBatch(b, prepare(files), { folder, resume: false, newCommandId: (p) => p });
    expect(again.results).toHaveLength(3);
    expect(again.results.every((r) => r.created === false)).toBe(true);
    expect(fake.known.size).toBe(3);
  });

  it('a file whose content changed is imported again on resume; an unreadable state counts as empty', async () => {
    const { folder, files } = folderOf(3);
    const home = tmp();
    const fake = fakeLedger();
    const b = { home, ledger: fake.ledger } as never;
    await importBatch(b, prepare(files), { folder, resume: false, newCommandId: (p) => p });
    const changed = JSON.parse(readFileSync(files[1] as string, 'utf8'));
    changed.thread.push({ at: '2029-05-02T08:00:00.000Z', by: 'user', kind: 'answer', text: 'late answer' });
    writeFileSync(files[1] as string, JSON.stringify(changed));
    const r = await importBatch(b, prepare(files), { folder, resume: true, newCommandId: (p) => p });
    expect(r.results.map((x) => x.file)).toEqual([files[1]]);
    expect(r.skipped).toHaveLength(2);

    writeFileSync(batchStatePath(home, folder), '{ not json');
    mkdirSync(join(home, 'import-batches'), { recursive: true });
    const all = await importBatch(b, prepare(files), { folder, resume: true, newCommandId: (p) => p });
    expect(all.skipped).toHaveLength(0);
    expect(all.results).toHaveLength(3);
  });

  it('a report file whose content changed (the task file did not) is imported again on resume', async () => {
    const { folder, files } = folderOf(3);
    const home = tmp();
    const fake = fakeLedger();
    const b = { home, ledger: fake.ledger } as never;
    await importBatch(b, prepare(files), { folder, resume: false, newCommandId: (p) => p });
    writeFileSync(join(folder, 'r1.md'), 'report 1 was corrected\n');
    const r = await importBatch(b, prepare(files), { folder, resume: true, newCommandId: (p) => p });
    expect(r.results.map((x) => x.file)).toEqual([files[1]]);
    expect(r.skipped).toHaveLength(2);
  });

  it('a refusal stops the batch and keeps the files before it recorded', async () => {
    const { folder, files } = folderOf(6);
    const home = tmp();
    const fake = fakeLedger('L-3');
    const b = { home, ledger: fake.ledger } as never;
    const r = await importBatch(b, prepare(files), { folder, resume: false, newCommandId: (p) => p });
    expect(r.results.map((x) => x.ok)).toEqual([true, true, true, false]);
    expect(Object.keys(loadBatchState(batchStatePath(home, folder), folder).files)).toHaveLength(3);
  });
});

describe('import verify: spot-check sample and difference report', () => {
  it('the same seed gives the same sample, which is distinct, within the group and as large as asked', () => {
    const items = Array.from({ length: 100 }, (_, i) => i);
    const a = pickSample(items, 7, seededRandom('s1'));
    expect(a).toEqual(pickSample(items, 7, seededRandom('s1')));
    expect(a).not.toEqual(pickSample(items, 7, seededRandom('s2')));
    expect(new Set(a).size).toBe(7);
    expect(pickSample(items, 500, seededRandom('x'))).toHaveLength(100);
    expect(pickSample(items, 0, seededRandom('x'))).toEqual([]);
    expect(pickSample([], 3, seededRandom('x'))).toEqual([]);
  });

  it('samples both groups, names the file and task id of each, and reports the stored report files that are gone or changed', async () => {
    const { folder, files } = folderOf(12);
    const home = tmp();
    const stored = new Map<string, { id: string; path: string; hash: string }>();
    const ledger = {
      verifyImport: async (req: { sourceId: string; artifacts: Array<{ hash: string }> }) => ({ found: true, taskId: `task-${req.sourceId}`, profile: 'full' as const, moved: false, counts: { entriesExpected: 1, entriesStored: 1, artifactsExpected: 1, artifactsStored: 1 }, differences: [] as Array<{ code: string; ref: string | null }> }),
      artifactsList: async ({ taskId }: { taskId: string }) => {
        const s = stored.get(taskId);
        return s ? [{ id: 'a', taskId, runId: null, kind: 'report', path: s.path, hash: s.hash, meta: {}, registeredAt: '2029-06-02T09:50:00.000Z' }] : [];
      },
    };
    // store a copy of every report under the home as the importer would
    for (const f of prepare(files)) {
      const rel = `reports/${f.task.sourceId}/${f.reports[0]!.file}`;
      mkdirSync(join(home, 'reports', f.task.sourceId), { recursive: true });
      writeFileSync(join(home, ...rel.split('/')), readFileSync(f.reports[0]!.abs));
      stored.set(`task-${f.task.sourceId}`, { id: 'a', path: rel, hash: f.reports[0]!.hash });
    }
    const b = { home, ledger } as never;
    const clean = await verifyFiles(b, files, { sample: 3, seed: 'fixed' });
    expect(clean).toMatchObject({ ok: true, totals: { files: 12, open: 8, history: 4, withDifferences: 0, differences: 0 } });
    expect(clean.spotCheck.open).toHaveLength(3);
    expect(clean.spotCheck.history).toHaveLength(3);
    for (const s of clean.spotCheck.open) expect(s).toMatchObject({ file: expect.stringMatching(/L-\d+\.json$/), taskId: expect.stringMatching(/^task-L-/), title: expect.stringMatching(/^Task /) });
    expect(new Set(clean.spotCheck.history.map((s) => s.file)).size).toBe(3);
    // each finished file is in the history group (i % 3 === 0)
    for (const s of clean.spotCheck.history) expect(Number(/L-(\d+)\.json$/.exec(s.file)![1]) % 3).toBe(0);
    expect((await verifyFiles(b, files, { sample: 3, seed: 'fixed' })).spotCheck).toEqual(clean.spotCheck);

    // a stored report is gone, and another one was changed
    const rm = (await import('node:fs')).rmSync;
    rm(join(home, 'reports', 'L-1', 'r1.md'));
    writeFileSync(join(home, 'reports', 'L-2', 'r2.md'), 'tampered');
    const bad = await verifyFiles(b, files, { sample: 0, seed: 'fixed' });
    expect(bad.ok).toBe(false);
    expect(bad.results.filter((r) => r.differences.length > 0).map((r) => [r.sourceId, r.differences[0]!.code])).toEqual([
      ['L-1', 'report-file-missing'],
      ['L-2', 'report-file-changed'],
    ]);
    expect(bad.spotCheck).toMatchObject({ open: [], history: [] });
  });

  it('reports a file that does not pass the schema as a difference instead of stopping', async () => {
    const { folder, files } = folderOf(2);
    writeFileSync(files[1] as string, JSON.stringify({ ...task(1), surprise: true }));
    const ledger = { verifyImport: async () => ({ found: true, taskId: 't', profile: 'full' as const, moved: false, counts: { entriesExpected: 0, entriesStored: 0, artifactsExpected: 0, artifactsStored: 0 }, differences: [] }), artifactsList: async () => [] };
    const r = await verifyFiles({ home: tmp(), ledger } as never, files, { sample: 1, seed: 'a' });
    expect(r.results[1]!.differences[0]).toMatchObject({ code: 'file-invalid' });
    expect(r.totals.withDifferences).toBeGreaterThanOrEqual(1);
    expect(folder).toBeTruthy();
  });
});
