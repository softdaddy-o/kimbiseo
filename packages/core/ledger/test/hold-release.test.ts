import { describe, expect, it } from 'vitest';
import { boot, get } from './helpers.js';
import type { H } from './helpers.js';

// V33 release-import-hold and `ledger.holds`: a task the import held and nobody handled since goes to backlog; a handled one is refused.

const imp = (h: H, sourceId: string, state: 'held' | 'ready') => ({
  commandId: h.cid(),
  source: 'legacy',
  sourceId,
  title: `Imported ${sourceId}`,
  body: { prompt: 'x' },
  state,
  createdAt: '2029-05-01T08:00:00.000Z',
  updatedAt: '2029-06-02T10:00:00.000Z',
  thread: [],
  artifacts: [],
});

describe('V33 release-import-hold', () => {
  it('releases an untouched import hold to backlog, refuses a handled one, and holds says who held what', async () => {
    const h = await boot();
    const a = (await h.c.importTask(imp(h, 'L-1', 'held'))) as { id: string };
    // the bulk hold the Song import made on a task it created as ready
    const d = (await h.c.importTask(imp(h, 'L-4', 'ready'))) as { id: string };
    await h.c.transition({ commandId: h.cid(), taskId: d.id, event: 'hold', rev: (await get(h, d.id)).rev, actor: 'user', evidence: { reason: 'import-hold' } });
    const b = (await h.c.importTask(imp(h, 'L-2', 'held'))) as { id: string };
    const c = (await h.c.importTask(imp(h, 'L-3', 'ready'))) as { id: string };
    // c: the owner holds an imported task; b: the owner sets its priority after the import
    await h.c.transition({ commandId: h.cid(), taskId: c.id, event: 'hold', rev: (await get(h, c.id)).rev, actor: 'user', evidence: { reason: 'user' } });
    await h.c.setPriority({ commandId: h.cid(), taskId: b.id, actor: 'user', priority: 800, reason: 'matters now' });
    const holds = await h.c.holds({ limit: 100 });
    const by = Object.fromEntries(holds.rows.map((r) => [r.taskId, [r.heldBy, r.untouched]]));
    expect(by[a.id]).toEqual(['import', true]);
    expect(by[d.id]).toEqual(['import', true]);
    expect(by[b.id]).toEqual(['import', false]);
    expect(by[c.id]).toEqual(['owner', false]);

    expect(await h.c.releaseImportHold({ commandId: h.cid(), taskId: b.id, actor: 'user', reason: '' })).toMatchObject({ ok: false, reason: 'touched-since-import' });
    expect(await h.c.releaseImportHold({ commandId: h.cid(), taskId: c.id, actor: 'user', reason: '' })).toMatchObject({ ok: false, reason: 'touched-since-import' });
    const before = await get(h, a.id);
    expect(await h.c.releaseImportHold({ commandId: h.cid(), taskId: a.id, actor: 'user', reason: 'never handled' })).toMatchObject({ ok: true });
    expect(await get(h, a.id)).toMatchObject({ state: 'backlog', heldFrom: null, heldAt: null, rev: before.rev + 1 });
    expect(await h.c.releaseImportHold({ commandId: h.cid(), taskId: a.id, actor: 'user', reason: '' })).toMatchObject({ ok: false, reason: 'not-held' });
    expect((await h.c.transitions({ taskId: a.id })).at(-1)).toMatchObject({ rule: 'V33', event: 'release-import-hold' });
  });
});
