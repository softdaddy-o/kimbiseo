import { describe, expect, it } from 'vitest';
import { boot, get } from './helpers.js';
import type { H } from './helpers.js';

// ledger.verifyImport (roadmap MG4): what a source task says and what the ledger stored are compared with typed differences.

const KINDS = ['comment', 'note', 'system', 'decision', 'question', 'answer', 'result'] as const;
type Kind = (typeof KINDS)[number];
type Req = {
  source: string;
  sourceId: string;
  title: string;
  state: 'backlog' | 'ready' | 'held' | 'done';
  portableVersion: 1 | 2;
  importOutcome: 'succeeded' | 'failed' | 'cancelled' | 'abandoned' | null;
  createdAt: string;
  updatedAt: string;
  thread: Array<{ at: string; by: string; kind: Kind; text: string }>;
  artifacts: Array<{ kind: 'result' | 'report' | 'evidence'; path: string; hash: string; at: string }>;
};

/** Four groups: open V2, open V1, finished V2 (history), finished V1 (full). */
function task(i: number): Req {
  const group = i % 4;
  const v2 = group === 0 || group === 2;
  const done = group >= 2;
  const kinds: Kind[] = v2 ? [...KINDS] : ['comment', 'note', 'system'];
  const thread = Array.from({ length: 9 }, (_, n) => ({
    at: new Date(Date.UTC(2029, 5, 1, 9, n)).toISOString(),
    by: n % 2 ? 'worker' : 'user',
    kind: kinds[n % kinds.length] as Kind,
    text: `t${i} entry ${n}`,
  }));
  return {
    source: 'legacy',
    sourceId: `L-${i}`,
    title: `Task ${i}`,
    state: done ? 'done' : group === 0 ? 'ready' : 'backlog',
    portableVersion: v2 ? 2 : 1,
    importOutcome: done && v2 ? 'succeeded' : null,
    createdAt: '2029-05-01T08:00:00.000Z',
    updatedAt: '2029-06-02T10:00:00.000Z',
    thread,
    artifacts: [
      { kind: 'report', path: `reports/L-${i}/summary.md`, hash: `sha256:r${i}`, at: '2029-06-02T09:50:00.000Z' },
      { kind: 'evidence', path: `reports/L-${i}/log.txt`, hash: `sha256:e${i}`, at: '2029-06-02T09:51:00.000Z' },
    ],
  };
}

const N = 200;
const tasks = Array.from({ length: N }, (_, i) => task(i));
const isHistory = (r: Req): boolean => r.portableVersion === 2 && r.state === 'done';
const importAll = async (h: H) => {
  for (const t of tasks) expect(await h.c.importTask({ ...t, commandId: h.cid() })).toMatchObject({ ok: true });
};
const verify = (h: H, t: Req) => h.c.verifyImport(t);

describe('ledger.verifyImport on a fixture of 200 tasks', () => {
  it('reports zero differences after the import, for open tasks in full and for history entries on the reduced mapping', async () => {
    const h = await boot();
    await importAll(h);
    let history = 0;
    for (const t of tasks) {
      const r = await verify(h, t);
      expect(r, t.sourceId).toMatchObject({ found: true, differences: [], moved: false });
      expect(r.profile).toBe(isHistory(t) ? 'history' : 'full');
      if (isHistory(t)) {
        history += 1;
        expect(r.counts.entriesStored).toBe(4);
        expect(r.counts.artifactsStored).toBe(1);
      } else expect(r.counts).toMatchObject({ entriesExpected: 9, entriesStored: 9, artifactsExpected: 2, artifactsStored: 2 });
    }
    expect(history).toBe(N / 4);
  }, 120_000);

  it('a second import changes nothing and verify still reports zero differences', async () => {
    const h = await boot();
    await importAll(h);
    for (const t of tasks.slice(0, 40)) expect(await h.c.importTask({ ...t, commandId: h.cid() })).toMatchObject({ created: false, threadAdded: 0, artifactsAdded: 0 });
    expect(await verify(h, tasks[7]!)).toMatchObject({ differences: [] });
  }, 120_000);

  it('names an open task when one of its thread entries is missing in the ledger or removed from the source', async () => {
    const h = await boot();
    await importAll(h);
    // The first imported task is open (group 0) and its first entry has seq 1: trimming up to 1 removes exactly that stored row.
    await h.storage.namespace('ledger').transaction((tx) => tx.trim('thread', 1));
    const missing = await verify(h, tasks[0]!);
    expect(missing.differences).toEqual([{ code: 'entry-missing-row', ref: tasks[0]!.thread[0]!.at }]);
    expect((await verify(h, tasks[1]!)).differences).toEqual([]);

    const fromSource = { ...tasks[4]!, thread: tasks[4]!.thread.filter((_, n) => n !== 3) };
    const gone = await verify(h, fromSource);
    expect(gone.differences).toHaveLength(1);
    expect(gone.differences[0]).toMatchObject({ code: 'entry-not-in-file' });
  }, 120_000);

  it('names a history entry when one selected entry is removed, and ignores entries the table does not select', async () => {
    const h = await boot();
    await importAll(h);
    const t = tasks[2]!;
    expect(isHistory(t)).toBe(true);
    const selected = t.thread.filter((e) => ['decision', 'question', 'answer', 'result'].includes(e.kind));
    expect(selected.length).toBeGreaterThan(0);
    const dropSelected = { ...t, thread: t.thread.filter((e) => e !== selected[0]) };
    expect((await verify(h, dropSelected)).differences).toMatchObject([{ code: 'entry-not-in-file' }]);
    const dropNoise = { ...t, thread: t.thread.filter((e) => !['comment', 'note', 'system'].includes(e.kind)) };
    expect((await verify(h, dropNoise)).differences).toEqual([]);
    const addNoise = { ...t, thread: [...t.thread, { at: '2029-07-01T00:00:00.000Z', by: 'user', kind: 'comment' as const, text: 'a new comment' }] };
    expect((await verify(h, addNoise)).differences).toEqual([]);
    const addSelected = { ...t, thread: [...t.thread, { at: '2029-07-01T00:00:00.000Z', by: 'worker', kind: 'decision' as const, text: 'a new decision' }] };
    expect((await verify(h, addSelected)).differences).toMatchObject([{ code: 'entry-not-imported' }]);
  }, 120_000);

  it('compares title, outcome, files and state, and leaves the state alone once the task moved on here', async () => {
    const h = await boot();
    await h.c.importTask({ ...tasks[0]!, commandId: h.cid() });
    await h.c.importTask({ ...tasks[2]!, commandId: h.cid() });
    expect((await verify(h, { ...tasks[0]!, title: 'Renamed' })).differences).toEqual([{ code: 'title', ref: null }]);
    expect((await verify(h, { ...tasks[2]!, importOutcome: 'failed' })).differences).toEqual([{ code: 'outcome', ref: 'file=failed stored=succeeded' }]);
    expect((await verify(h, { ...tasks[0]!, state: 'backlog' })).differences).toEqual([{ code: 'state', ref: 'file=backlog stored=ready' }]);
    expect((await verify(h, { ...tasks[0]!, artifacts: [...tasks[0]!.artifacts, { kind: 'report', path: 'x', hash: 'sha256:other', at: '2029-06-02T09:52:00.000Z' }] })).differences).toEqual([{ code: 'artifact-missing', ref: 'report|sha256:other' }]);
    // an evidence file is not expected for a history entry
    expect((await verify(h, { ...tasks[2]!, artifacts: [...tasks[2]!.artifacts, { kind: 'evidence', path: 'y', hash: 'sha256:more', at: '2029-06-02T09:52:00.000Z' }] })).differences).toEqual([]);

    const id = (await h.c.find({ states: ['ready'] }))[0]!.id;
    const t = await get(h, id);
    await h.c.transition({ commandId: h.cid(), taskId: id, event: 'hold', rev: t.rev, actor: 'user', evidence: { reason: 'local decision' } });
    const r = await verify(h, tasks[0]!);
    expect(r).toMatchObject({ moved: true, differences: [] });
  }, 60_000);

  it('says not-imported for a task the ledger does not know', async () => {
    const h = await boot();
    expect(await verify(h, tasks[0]!)).toMatchObject({ found: false, taskId: null, differences: [{ code: 'not-imported', ref: null }] });
  });
});
