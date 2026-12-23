import { noPackCommands } from './helpers.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validatePortableTask } from '@kimbiseo/contracts';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { exportSince, outFolderProblem, parseSince } from '../src/export-since.js';
import { main } from '../src/main.js';
import type { OpenOptions } from '../src/backend.js';

// `kim export --since` (MG5 O2): the work since a time as portable task files. A fake ledger answers; nothing real is opened.

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'kb-export-'));
  dirs.push(d);
  return d;
};
/** A folder name that does not exist yet (the export makes it). */
const fresh = (): string => join(tmp(), 'out');

const SINCE = '2029-06-10T00:00:00.000Z';
interface FakeTask { id: string; state: string; createdAt: string; updatedAt: string; title?: string; heldFrom?: string | null; heldAt?: string | null; importOutcome?: string | null }
interface FakeEvent { type: string; taskId: string; at: string; actor?: string; payload?: Record<string, unknown> }
interface FakeThread { at: string; by: string; kind: string; text: string }
interface FakeTransition { to: string; rule: string; event: string }
interface FakeOptions {
  tasks: FakeTask[];
  events: FakeEvent[];
  thread?: Record<string, FakeThread[]>;
  artifacts?: Record<string, Array<{ id: string; kind: string; path: string; hash: string; at: string }>>;
  transitions?: Record<string, FakeTransition[]>;
}

function fakeLedger(o: FakeOptions) {
  const events = o.events.map((e, i) => ({ seq: i + 1, type: e.type, taskId: e.taskId, actor: e.actor ?? 'user', payload: e.payload ?? {}, at: e.at }));
  // one global thread sequence, as the real ledger has
  const rows = Object.entries(o.thread ?? {}).flatMap(([taskId, list]) => list.map((e) => ({ taskId, runId: null, ref: null, ...e })));
  const thread = rows.map((r, i) => ({ seq: i + 1, ...r }));
  return {
    events: async ({ afterSeq, limit }: { afterSeq: number; limit: number }) => events.filter((e) => e.seq > afterSeq).slice(0, limit),
    get: async ({ id }: { id: string }) => {
      const t = o.tasks.find((x) => x.id === id);
      return t ? { id, state: t.state, rev: 3, priority: 500, title: t.title ?? `Task ${id}`, body: {}, ack: 'user', tier: 'small', project: null, heldFrom: t.heldFrom ?? null, heldAt: t.heldAt ?? null, importOutcome: t.importOutcome ?? null, createdAt: t.createdAt, updatedAt: t.updatedAt } : null;
    },
    thread: async ({ taskId, afterSeq, limit }: { taskId: string; afterSeq?: number; limit: number }) => thread.filter((e) => e.taskId === taskId && e.seq > (afterSeq ?? 0)).slice(0, limit),
    threadSince: async ({ since, afterSeq, limit }: { since: string; afterSeq?: number; limit: number }) => thread.filter((e) => e.at >= since && e.seq > (afterSeq ?? 0)).slice(0, limit),
    transitions: async ({ taskId }: { taskId: string }) => (o.transitions?.[taskId] ?? []).map((t, i) => ({ seq: i + 1, taskId, from: null, actor: 'x', rev: i, evidence: {}, commandId: 'c', at: SINCE, ...t })),
    artifactsList: async ({ taskId, since }: { taskId?: string; since?: string }) =>
      Object.entries(o.artifacts ?? {})
        .filter(([id]) => !taskId || id === taskId)
        .flatMap(([id, list]) => list.map((a) => ({ id: a.id, taskId: id, runId: null, kind: a.kind, path: a.path, hash: a.hash, meta: {}, registeredAt: a.at })))
        .filter((a) => !since || a.registeredAt >= since),
  };
}
const fakeBackend = (home: string, o: FakeOptions) => ({ home, ledger: fakeLedger(o) }) as never;

const read = (p: string) => JSON.parse(readFileSync(p, 'utf8')) as Record<string, any>;
const T = (day: string): string => `2029-06-${day}T00:00:00.000Z`;

describe('parseSince', () => {
  it('accepts a real ISO time with a zone only', () => {
    expect(parseSince('2029-06-10T00:00:00Z')).toBe('2029-06-10T00:00:00.000Z');
    expect(parseSince('2029-06-10T09:00:00+09:00')).toBe('2029-06-10T00:00:00.000Z');
    expect(parseSince('2029-06-10')).toBeNull();
    expect(parseSince('yesterday')).toBeNull();
    expect(parseSince('2029-02-30T00:00:00Z')).toBeNull();
    expect(parseSince('2029-06-10T24:00:00Z')).toBeNull();
  });
});

describe('exportSince', () => {
  it('exports touched tasks only, with the source of an imported task and the entries since the time', async () => {
    const home = tmp();
    const out = fresh();
    mkdirSync(join(home, 'reports', 'a'), { recursive: true });
    writeFileSync(join(home, 'reports', 'a', 'r.md'), 'result');
    const b = fakeBackend(home, {
      tasks: [
        { id: 't-old', state: 'done', createdAt: '2029-05-01T00:00:00.000Z', updatedAt: '2029-05-02T00:00:00.000Z' },
        { id: 't-imp', state: 'done', createdAt: '2029-05-01T00:00:00.000Z', updatedAt: T('11') },
        { id: 't-new', state: 'waiting', createdAt: T('12'), updatedAt: '2029-06-12T01:00:00.000Z' },
        { id: 't-held', state: 'held', createdAt: '2029-06-01T00:00:00.000Z', updatedAt: T('13'), heldFrom: 'backlog', heldAt: T('13') },
      ],
      events: [
        { type: 'task.imported', taskId: 't-old', at: '2029-05-01T00:00:00.000Z', actor: 'import:song', payload: { source: 'song', sourceId: 'legacy1' } },
        { type: 'task.imported', taskId: 't-imp', at: '2029-05-01T00:00:00.000Z', actor: 'import:song', payload: { source: 'song', sourceId: 'legacy2' } },
        { type: 'task.transitioned', taskId: 't-old', at: '2029-05-02T00:00:00.000Z' },
        { type: 'task.transitioned', taskId: 't-imp', at: T('11') },
        { type: 'task.imported', taskId: 't-held', at: '2029-06-20T00:00:00.000Z', actor: 'import:song', payload: { source: 'song', sourceId: 'legacy3' } },
        { type: 'task.created', taskId: 't-new', at: T('12') },
        { type: 'task.transitioned', taskId: 't-held', at: T('13') },
        { type: 'inbox.dropped', taskId: 'not-a-task', at: T('13') },
      ],
      thread: {
        't-imp': [
          { at: '2029-05-05T00:00:00.000Z', by: 'user', kind: 'comment', text: 'before' },
          { at: T('11'), by: 'worker', kind: 'result', text: 'after' },
        ],
      },
      artifacts: { 't-imp': [{ id: 'a1', kind: 'result', path: 'reports/a/r.md', hash: 'sha256:x', at: T('11') }, { id: 'a2', kind: 'review', path: 'reports/a/r.md', hash: 'sha256:x', at: T('11') }, { id: 'm1', kind: 'media', path: 'media:local/t-imp/m1/a.png', hash: 'sha256:x', at: T('11') }] },
    });
    const r = await exportSince(b, SINCE, out);
    expect(r.ok).toBe(true);
    expect(r.files.sort()).toEqual(['kimbiseo--t-new.json', 'song--legacy2.json', 'song--legacy3.json']);
    expect(r).toMatchObject({ written: 3, newTasks: 1, changedTasks: 2, invalid: 0, artifacts: 1 });
    expect(existsSync(join(out, 'song--legacy1.json'))).toBe(false);
    const k2 = read(join(out, 'song--legacy2.json'));
    expect(k2.sourceId).toBe('legacy2');
    expect(k2.thread.map((e: { text: string }) => e.text)).toEqual(['after']);
    expect(k2.artifacts).toHaveLength(1);
    expect(existsSync(join(out, k2.artifacts[0].file))).toBe(true);
    expect(r.warnings.some((w) => /kind review/.test(w))).toBe(true);
    expect(r.warnings).toContain('t-imp: omitted: media (1: m1)');
    expect(r.warnings.some((w) => /not-a-task/.test(w))).toBe(false); // an event of no task is skipped without a warning
    const nt = read(join(out, 'kimbiseo--t-new.json'));
    expect(nt.state).toBe('ready');
    expect(nt.body.export).toMatchObject({ createdInWindow: true, kimbiseoState: 'waiting', taskId: 't-new' });
    expect(nt.thread.at(-1).text).toMatch(/state at export: waiting/);
    expect(read(join(out, 'song--legacy3.json'))).toMatchObject({ state: 'held', heldFrom: 'backlog' });
    for (const f of r.files) expect(validatePortableTask(read(join(out, f))).ok).toBe(true);
    expect(readdirSync(join(out, 'meta'))).toEqual(['export-since.json']);
    expect(readdirSync(join(out, '..')).filter((n) => n.includes('.partial-'))).toEqual([]);
  });

  it('P1: a task whose only change is a thread entry (no event) is exported', async () => {
    const out = fresh();
    const b = fakeBackend(tmp(), {
      tasks: [{ id: 't', state: 'done', createdAt: '2029-05-01T00:00:00.000Z', updatedAt: '2029-05-02T00:00:00.000Z' }],
      events: [{ type: 'task.transitioned', taskId: 't', at: '2029-05-01T00:00:00.000Z' }],
      thread: { t: [{ at: '2029-06-10T00:00:00.000Z', by: 'user', kind: 'comment', text: 'on the boundary' }] },
    });
    const r = await exportSince(b, SINCE, out);
    expect(r.files).toEqual(['kimbiseo--t.json']);
    expect(read(join(out, 'kimbiseo--t.json')).thread.map((e: { text: string }) => e.text)).toEqual(['on the boundary']);
  });

  it('P1: a task whose only change is a report file is exported', async () => {
    const home = tmp();
    mkdirSync(join(home, 'reports'), { recursive: true });
    writeFileSync(join(home, 'reports', 'x.md'), 'x');
    const out = fresh();
    const b = fakeBackend(home, {
      tasks: [{ id: 't', state: 'done', createdAt: '2029-05-01T00:00:00.000Z', updatedAt: '2029-05-02T00:00:00.000Z' }],
      events: [],
      artifacts: { t: [{ id: 'a', kind: 'report', path: 'reports/x.md', hash: 'h', at: T('11') }] },
    });
    const r = await exportSince(b, SINCE, out);
    expect(r.files).toEqual(['kimbiseo--t.json']);
    expect(r.artifacts).toBe(1);
  });

  it('P2: what an import writes is not work, whatever its type', async () => {
    const out = fresh();
    const b = fakeBackend(tmp(), {
      tasks: [{ id: 't', state: 'ready', createdAt: '2029-05-01T00:00:00.000Z', updatedAt: T('11') }],
      events: [
        { type: 'task.transitioned', taskId: 't', at: T('11'), actor: 'import:song' },
        { type: 'spec.draft_imported', taskId: 't', at: T('11'), actor: 'import:song' },
        { type: 'task.imported', taskId: 't', at: T('11'), actor: 'import:song', payload: { source: 'song', sourceId: 'legacy9' } },
      ],
    });
    const r = await exportSince(b, SINCE, out);
    expect(r.written).toBe(0);
  });

  it('P2: the outcome of a done task comes from its last transition to done', async () => {
    const out = fresh();
    const base = { state: 'done', createdAt: '2029-05-01T00:00:00.000Z', updatedAt: T('11') };
    const b = fakeBackend(tmp(), {
      tasks: [
        { id: 't-closed', ...base, importOutcome: 'succeeded' },
        { id: 't-imported', ...base, importOutcome: 'abandoned' },
        { id: 't-native', ...base, importOutcome: null },
        { id: 't-reopened', ...base, importOutcome: 'cancelled' },
      ],
      events: ['t-closed', 't-imported', 't-native', 't-reopened'].map((taskId) => ({ type: 'task.transitioned', taskId, at: T('11') })),
      transitions: {
        't-closed': [{ to: 'done', rule: 'V17', event: 'close' }],
        't-imported': [{ to: 'done', rule: 'import', event: 'import' }],
        't-native': [{ to: 'done', rule: 'V4', event: 'run-end:result' }],
        't-reopened': [{ to: 'done', rule: 'import', event: 'import' }, { to: 'ready', rule: 'V9', event: 'reopen' }, { to: 'done', rule: 'V4', event: 'run-end:result' }],
      },
    });
    await exportSince(b, SINCE, out);
    const outcome = (id: string) => read(join(out, `kimbiseo--${id}.json`)).importOutcome;
    expect(outcome('t-closed')).toBe('cancelled');
    expect(outcome('t-imported')).toBe('abandoned');
    expect(outcome('t-native')).toBeNull();
    expect(outcome('t-reopened')).toBeNull(); // the old imported `cancelled` does not follow a task that finished again in KimBiseo
  });

  it('refuses a bad time and a folder that is not empty, and writes nothing', async () => {
    const out = fresh();
    const bad = await exportSince(fakeBackend(tmp(), { tasks: [], events: [] }), 'nope', out);
    expect(bad.ok).toBe(false);
    expect(existsSync(out)).toBe(false);
    const used = tmp();
    writeFileSync(join(used, 'a.txt'), 'x');
    const refused = await exportSince(fakeBackend(tmp(), { tasks: [], events: [] }), SINCE, used);
    expect(refused.ok).toBe(false);
    expect(outFolderProblem(used)).toMatch(/not empty/);
    expect(outFolderProblem(join(used, 'a.txt'))).toMatch(/not a folder/);
    expect(outFolderProblem(tmp())).toBeNull();
  });

  it('reports a missing report file and an artifact path that leaves the home as warnings', async () => {
    const out = fresh();
    const b = fakeBackend(tmp(), {
      tasks: [{ id: 't', state: 'ready', createdAt: T('11'), updatedAt: T('11') }],
      events: [{ type: 'task.created', taskId: 't', at: T('11') }],
      artifacts: { t: [{ id: 'a', kind: 'report', path: 'reports/none.md', hash: 'h', at: T('11') }, { id: 'b', kind: 'report', path: '../outside.md', hash: 'h', at: T('11') }] },
    });
    const r = await exportSince(b, SINCE, out);
    expect(r.written).toBe(1);
    expect(r.warnings.some((w) => /file missing/.test(w))).toBe(true);
    expect(r.warnings.some((w) => /leaves the home/.test(w))).toBe(true);
  });

  it('pages through more than one page of events', async () => {
    const out = fresh();
    const events = Array.from({ length: 1500 }, (_, i) => ({ type: 'task.transitioned', taskId: i === 1499 ? 't-last' : 't-early', at: i === 1499 ? T('11') : '2029-01-01T00:00:00.000Z' }));
    const b = fakeBackend(tmp(), {
      tasks: [{ id: 't-last', state: 'ready', createdAt: T('11'), updatedAt: T('11') }, { id: 't-early', state: 'ready', createdAt: '2029-01-01T00:00:00.000Z', updatedAt: '2029-01-01T00:00:00.000Z' }],
      events,
    });
    const r = await exportSince(b, SINCE, out);
    expect(r.files).toEqual(['kimbiseo--t-last.json']);
  });
});

describe('kim export (the command)', () => {
  it('opens the backend read-only, sends no queued command, and writes the folder', async () => {
    const out = fresh();
    let opened: OpenOptions | undefined;
    let flushed = 0;
    const backend = {
      home: tmp(),
      ledger: fakeLedger({ tasks: [{ id: 't', state: 'ready', createdAt: T('11'), updatedAt: T('11') }], events: [{ type: 'task.created', taskId: 't', at: T('11') }] }),
      flushOutbox: async () => {
        flushed++;
        return { sent: 0, refused: [], warnings: [] };
      },
      close: async () => undefined,
    };
    const lines: string[] = [];
    await main(['export', '--since', SINCE, '--out', out, '--json'], { out: (l) => lines.push(l), err: (l) => lines.push(l) }, {
      packCommands: noPackCommands,
      openBackend: async (o?: OpenOptions) => {
        opened = o;
        return { ok: true, backend } as never;
      },
    });
    expect(opened?.readOnly).toBe(true);
    expect(flushed).toBe(0);
    expect(JSON.parse(lines[0] as string)).toMatchObject({ ok: true, written: 1 });
    expect(existsSync(join(out, 'kimbiseo--t.json'))).toBe(true);
  });
});
