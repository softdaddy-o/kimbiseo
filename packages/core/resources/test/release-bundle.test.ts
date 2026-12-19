// occupancy-v2.md 8b M3: the start bundle of a run (`ws:<runId>`) ends in one transaction, never one lease at a time.
import { afterEach, describe, expect, it } from 'vitest';
import type { Booted } from './helpers.js';
import { boot, cid, def, sync } from './helpers.js';

const open: Booted[] = [];
const make = async () => {
  const b = await boot({});
  open.push(b);
  return b;
};
afterEach(async () => {
  while (open.length) await open.pop()!.storage.close();
});

const ask = (b: Booted, key: string, resources: string[], holder: { key: string; kind: 'run' | 'external'; runId: string | null }) =>
  b.c.request({
    commandId: cid(),
    requestKey: key,
    holder: { ...holder, taskId: `work-${key}` },
    needs: resources.map((resource) => ({ resource, mode: 'write' as const })),
    priority: 0,
    etaMin: 60,
    need: { memGiB: 0, diskGiB: 0 },
    reference: null,
    irreversible: false,
    touchesOrphan: false,
    leaseKind: 'normal',
    note: '',
    additional: false,
  });
const state = async (b: Booted, key: string) => (await b.c.leases({ requestKey: key })).map((l) => `${l.resourceId}:${l.state}`).sort();

describe('releaseBundle (M3)', () => {
  it('a granted bundle ends together: every lease of the key is returned in one call', async () => {
    const b = await make();
    await sync(b, def('ws.a'), def('ws.b'));
    await ask(b, 'ws:r1', ['ws.a', 'ws.b'], { key: 'run:r1', kind: 'run', runId: 'r1' });
    expect(await state(b, 'ws:r1')).toEqual(['ws.a:granted', 'ws.b:granted']);
    const r = await b.c.releaseBundle({ commandId: cid(), requestKey: 'ws:r1', reason: 'returned' });
    expect(r.ok).toBe(true);
    expect(r.released.map((x) => `${x.resourceId}:${x.from}`).sort()).toEqual(['ws.a:granted', 'ws.b:granted']);
    expect(await state(b, 'ws:r1')).toEqual(['ws.a:released', 'ws.b:released']);
  });

  it('a waiting bundle is withdrawn whole; a repeat and an unknown key answer ok with nothing released', async () => {
    const b = await make();
    await sync(b, def('ws.a'), def('ws.b'));
    await ask(b, 'ext', ['ws.b'], { key: 'sess-x', kind: 'external', runId: null });
    await ask(b, 'ws:r2', ['ws.a', 'ws.b'], { key: 'run:r2', kind: 'run', runId: 'r2' });
    // The bundle is atomic: nothing of it is granted while ws.b is held by someone else.
    expect(await state(b, 'ws:r2')).toEqual(['ws.a:requested', 'ws.b:requested']);
    const r = await b.c.releaseBundle({ commandId: cid(), requestKey: 'ws:r2', reason: 'withdrawn' });
    expect(r.released.map((x) => x.from)).toEqual(['requested', 'requested']);
    expect(await state(b, 'ws:r2')).toEqual(['ws.a:released', 'ws.b:released']);
    expect(await b.c.releaseBundle({ commandId: cid(), requestKey: 'ws:r2', reason: 'withdrawn' })).toMatchObject({ ok: true, released: [] });
    expect(await b.c.releaseBundle({ commandId: cid(), requestKey: 'ws:none', reason: 'returned' })).toMatchObject({ ok: true, released: [] });
  });

  it('a key held by a session is refused and nothing changes (the module returns only what a run holds)', async () => {
    const b = await make();
    await sync(b, def('ws.a'));
    await ask(b, 'sess-key', ['ws.a'], { key: 'sess-y', kind: 'external', runId: null });
    const r = await b.c.releaseBundle({ commandId: cid(), requestKey: 'sess-key', reason: 'returned' });
    expect(r).toMatchObject({ ok: false, refusal: 'not-run-holder', released: [] });
    expect(await state(b, 'sess-key')).toEqual(['ws.a:granted']);
  });

  it('the same command id answers the same result and ends nothing twice', async () => {
    const b = await make();
    await sync(b, def('ws.a'), def('ws.b'));
    await ask(b, 'ws:r3', ['ws.a', 'ws.b'], { key: 'run:r3', kind: 'run', runId: 'r3' });
    const id = cid();
    const first = await b.c.releaseBundle({ commandId: id, requestKey: 'ws:r3', reason: 'returned' });
    const again = await b.c.releaseBundle({ commandId: id, requestKey: 'ws:r3', reason: 'returned' });
    expect(again).toEqual(first);
  });
});
