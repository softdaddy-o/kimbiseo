import { describe, expect, it } from 'vitest';
import type { Principal } from '@kimbiseo/contracts';
import { HOUR, boot, mk, ok } from './helpers.js';
import type { H } from './helpers.js';

// The transition table of docs/architecture/media.md section 4, allowed and refused, with the eviction order and protection.

const session: Principal = { kind: 'session', id: '0f8fad5b-d9cb-469f-a165-70867728950e', credentialId: 'c1' };
const coordinator: Principal = { kind: 'coordinator', id: '0f8fad5b-d9cb-469f-a165-70867728950e', credentialId: 'c2' };
const DAY = 24 * HOUR;
const sha = (n: number): string => n.toString(16).padStart(64, '0');
const limits = (capBytes = 100, evict: 'oldest-first' | 'off' = 'oldest-first', headroomBytes = 0) => ({ capBytes, maxFileBytes: capBytes / 2, headroomBytes, evict });

interface Res { ok: boolean; reason?: string; artifactId: string; key: string; victims: Array<{ artifactId: string; key: string }>; holders?: Array<{ artifactId: string; bytes: number }>; outsideBytes?: number }

async function reserve(h: H, taskId: string, n: number, bytes: number, o: { limits?: ReturnType<typeof limits>; usage?: number; name?: string } = {}): Promise<Res> {
  return (await h.c.mediaReserve({
    commandId: h.cid(), by: 'user', taskId, store: 'local', name: o.name ?? `c${n}.mp4`, mime: 'video/mp4', bytes, hash: sha(n),
    limits: o.limits ?? limits(), storeUsage: o.usage === undefined ? null : { bytes: o.usage, at: h.iso() },
  })) as Res;
}
async function attach(h: H, taskId: string, n: number, bytes: number): Promise<string> {
  const r = await reserve(h, taskId, n, bytes, { limits: limits(1_000_000) });
  expect(r.ok).toBe(true);
  await ok(h.c.mediaCommit({ commandId: h.cid(), artifactId: r.artifactId, bytes, hash: sha(n) }));
  return r.artifactId;
}
async function doneTask(h: H): Promise<string> {
  const t = await mk(h);
  await h.storage.namespace('ledger').transaction((tx) => tx.update('tasks', t.id, { state: 'done' }));
  return t.id;
}
const meta = async (h: H, id: string) => (await h.c.artifactsGet({ id }))!.meta as Record<string, unknown>;

describe('media transitions', () => {
  it('reserve then commit: pending with no hash, then stored with it; wrong size or hash is refused', async () => {
    const h = await boot();
    const t = await mk(h);
    const r = await reserve(h, t.id, 1, 10, { name: 'a b.mp4' });
    expect(r).toMatchObject({ ok: true, key: `${t.id}/0000000000000000-a-b.mp4`, victims: [] });
    expect(await h.c.artifactsGet({ id: r.artifactId })).toMatchObject({ kind: 'media', path: `media:local/${r.key}`, hash: '' });
    expect(await h.c.mediaCommit({ commandId: h.cid(), artifactId: r.artifactId, bytes: 9, hash: sha(1) })).toMatchObject({ ok: false, reason: 'size-mismatch' });
    expect(await h.c.mediaCommit({ commandId: h.cid(), artifactId: r.artifactId, bytes: 10, hash: sha(2) })).toMatchObject({ ok: false, reason: 'hash-mismatch' });
    await ok(h.c.mediaCommit({ commandId: h.cid(), artifactId: r.artifactId, bytes: 10, hash: sha(1) }));
    expect(await h.c.artifactsGet({ id: r.artifactId })).toMatchObject({ hash: sha(1), meta: { state: 'stored', pinned: false } });
    expect(await h.c.mediaCommit({ commandId: h.cid(), artifactId: r.artifactId, bytes: 10, hash: sha(1) })).toMatchObject({ reason: 'not-pending' });
    expect(await h.c.mediaAbort({ commandId: h.cid(), artifactId: r.artifactId, reason: 'x' })).toMatchObject({ reason: 'not-pending' });
  });

  it('an aborted reservation is shown to no reader and frees its bytes', async () => {
    const h = await boot();
    const t = await mk(h);
    const r = await reserve(h, t.id, 1, 50);
    await ok(h.c.mediaAbort({ commandId: h.cid(), artifactId: r.artifactId, reason: 'upload-failed' }));
    expect(await h.c.artifactsList({ taskId: t.id })).toEqual([]);
    expect(await h.c.artifactsGet({ id: r.artifactId })).toBeNull();
    expect(await h.c.mediaRows({})).toEqual([]);
    expect(await h.c.mediaStatus({ store: 'local', capBytes: 100 })).toMatchObject({ usedBytes: 0 });
  });

  it('refuses a missing task, a file over maxFileBytes, and a media row filed through registerArtifact', async () => {
    const h = await boot();
    const t = await mk(h);
    expect(await reserve(h, '999', 1, 10)).toMatchObject({ ok: false, reason: 'no-such-task' });
    expect(await reserve(h, t.id, 1, 51)).toMatchObject({ ok: false, reason: 'too-large' });
    expect(await h.c.registerArtifact({ commandId: h.cid(), taskId: t.id, kind: 'media', path: 'media:local/x', hash: '', meta: {} })).toMatchObject({ ok: false, reason: 'kind-has-its-own-command' });
  });

  it('decides a second upload of one file in the reserve: in progress, then duplicate', async () => {
    const h = await boot();
    const t = await mk(h);
    const a = await reserve(h, t.id, 1, 10);
    expect(await reserve(h, t.id, 1, 10, { name: 'other.mp4' })).toMatchObject({ ok: false, reason: 'upload-in-progress', artifactId: a.artifactId });
    await ok(h.c.mediaCommit({ commandId: h.cid(), artifactId: a.artifactId, bytes: 10, hash: sha(1) }));
    expect(await reserve(h, t.id, 1, 10)).toMatchObject({ ok: false, reason: 'duplicate', artifactId: a.artifactId });
    // Another task may hold the same bytes.
    expect((await reserve(h, (await mk(h)).id, 1, 10)).ok).toBe(true);
  });

  it('evicts the oldest done-task media first, down to the headroom, and records each removal', async () => {
    const h = await boot();
    const t = await doneTask(h);
    const first = await attach(h, t, 1, 30);
    h.clock.advance(1000);
    const second = await attach(h, t, 2, 30);
    h.clock.advance(1000);
    const third = await attach(h, t, 3, 30);
    h.clock.advance(2 * DAY);
    const r = await reserve(h, t, 4, 20, { limits: limits(100, 'oldest-first', 30) });
    // 90 + 20 must come down to 70: two victims, oldest first.
    expect(r.victims.map((v) => v.artifactId)).toEqual([first, second]);
    expect(await meta(h, first)).toMatchObject({ state: 'evicting' });
    expect(await h.c.mediaPin({ commandId: h.cid(), by: 'user', artifactId: first, pinned: true })).toMatchObject({ reason: 'being-removed' });
    expect(await h.c.mediaDelete({ commandId: h.cid(), by: 'user', artifactId: first })).toMatchObject({ reason: 'being-removed' });
    // The same bytes again while the object is leaving: its delete would take the new one.
    expect(await reserve(h, t, 1, 30)).toMatchObject({ reason: 'being-removed' });
    await ok(h.c.mediaRemoved({ commandId: h.cid(), artifactId: first }));
    expect(await meta(h, first)).toMatchObject({ state: 'evicted', bytes: 30, title: 'c1.mp4' });
    expect((await meta(h, first)).evictedAt).toBeTruthy();
    expect((await h.c.artifactsGet({ id: first }))!.hash).toBe(sha(1));
    for (const id of [first, third]) expect(await h.c.mediaRemoved({ commandId: h.cid(), artifactId: id })).toMatchObject({ reason: 'not-evicting' });
    // No way back from evicted: the same bytes make a new artifact.
    expect(await h.c.mediaPin({ commandId: h.cid(), by: 'user', artifactId: first, pinned: true })).toMatchObject({ reason: 'not-stored' });
    expect((await reserve(h, t, 1, 10, { limits: limits(1000) })).artifactId).not.toBe(first);
  });

  it('protects pinned, recent, not-done and open-decision media; then store-full names the holders and nothing is written', async () => {
    const h = await boot();
    const done = await doneTask(h);
    const busy = (await mk(h)).id;
    const pinned = await attach(h, done, 1, 20);
    await ok(h.c.mediaPin({ commandId: h.cid(), by: 'user', artifactId: pinned, pinned: true }));
    const active = await attach(h, busy, 2, 25);
    const named = await attach(h, done, 3, 15);
    const other = await mk(h);
    // An open decision whose evidence names the clip.
    await h.storage.namespace('ledger').transaction((tx) => tx.insert('artifacts', { id: 'dec', taskId: other.id, projectId: null, runId: null, kind: 'decision', path: 'decision:dec', hash: '', meta: { state: 'open', evidence: [{ label: 'clip', ref: named }] }, registeredAt: h.iso() }));
    h.clock.advance(2 * DAY);
    const recent = await attach(h, done, 4, 30);
    const r = await reserve(h, done, 5, 30);
    expect(r).toMatchObject({ ok: false, reason: 'store-full', outsideBytes: 0 });
    expect(r.holders!.map((x) => x.artifactId)).toEqual([recent, active, pinned, named]);
    for (const id of [pinned, active, named, recent]) expect(await meta(h, id)).toMatchObject({ state: 'stored' });
    expect(await h.c.mediaRows({ states: ['pending', 'evicting'] })).toEqual([]);
    expect(await h.c.mediaStatus({ store: 'local', capBytes: 100 })).toMatchObject({ usedBytes: 90, freeBytes: 10, evictableBytes: 0 });
  });

  it('evict off refuses instead of evicting', async () => {
    const h = await boot();
    const t = await doneTask(h);
    await attach(h, t, 1, 50);
    await attach(h, t, 2, 40);
    h.clock.advance(2 * DAY);
    expect(await reserve(h, t, 3, 20, { limits: limits(100, 'off') })).toMatchObject({ reason: 'store-full' });
  });

  it('counts outside bytes on top of the reservations, only from a fresh reading, and does not evict for bytes it cannot free', async () => {
    const h = await boot();
    const t = await doneTask(h);
    const old = await attach(h, t, 1, 10);
    h.clock.advance(2 * DAY);
    await reserve(h, t, 2, 40, { limits: limits(1000) }); // pending: not part of what the store holds
    const usage = { bytes: 110, at: h.iso() };
    expect(await h.c.mediaStatus({ store: 'local', capBytes: 100, storeUsage: usage })).toMatchObject({ ledgerBytes: 50, outsideBytes: 100, usedBytes: 150 });
    expect(await h.c.mediaStatus({ store: 'local', capBytes: 100, storeUsage: { bytes: 110, at: h.iso(-2 * HOUR) } })).toMatchObject({ outsideBytes: 0, usedBytes: 50 });
    expect(await reserve(h, t, 3, 10, { usage: 110 })).toMatchObject({ reason: 'store-full', outsideBytes: 100 });
    expect(await h.c.mediaEvict({ commandId: h.cid(), store: 'local', limits: limits(), storeUsage: usage })).toEqual({ ok: true, victims: [] });
    expect(await meta(h, old)).toMatchObject({ state: 'stored' });
  });

  it('the sweep takes what is past maxAgeDays under the cap, and over the cap goes down to the headroom', async () => {
    const h = await boot();
    const t = await doneTask(h);
    const old = await attach(h, t, 1, 10);
    h.clock.advance(5 * DAY);
    const mid = await attach(h, t, 2, 40);
    const last = await attach(h, t, 3, 40);
    h.clock.advance(2 * DAY);
    const aged = (await h.c.mediaEvict({ commandId: h.cid(), store: 'local', limits: { ...limits(), maxAgeDays: 3 } })) as { victims: Array<{ artifactId: string }> };
    expect(aged.victims.map((v) => v.artifactId)).toEqual([old, mid, last].slice(0, 1).concat([])); // only the 7-day one
    await ok(h.c.mediaRemoved({ commandId: h.cid(), artifactId: old }));
    const capped = (await h.c.mediaEvict({ commandId: h.cid(), store: 'local', limits: limits(60, 'oldest-first', 10) })) as { victims: Array<{ artifactId: string }> };
    expect(capped.victims.map((v) => v.artifactId)).toEqual([mid]);
  });

  it('delete ends deleted; a lost object ends evicted with lost', async () => {
    const h = await boot();
    const t = (await mk(h)).id;
    const a = await attach(h, t, 1, 10);
    const b = await attach(h, t, 2, 10);
    expect(await h.c.mediaDelete({ commandId: h.cid(), by: 'user', artifactId: a })).toMatchObject({ ok: true, store: 'local' });
    await ok(h.c.mediaRemoved({ commandId: h.cid(), artifactId: a }));
    expect(await meta(h, a)).toMatchObject({ state: 'deleted' });
    expect(await h.c.mediaDelete({ commandId: h.cid(), by: 'user', artifactId: a })).toMatchObject({ reason: 'not-stored' });
    await ok(h.c.mediaRemoved({ commandId: h.cid(), artifactId: b, lost: true }));
    expect(await meta(h, b)).toMatchObject({ state: 'evicted', lost: true });
  });

  it('keeps the server steps to the host, and delete and pin to the owner and coordinators', async () => {
    const h = await boot();
    const t = (await mk(h)).id;
    const a = await attach(h, t, 1, 10);
    const c = h.as(session);
    const server = [
      c.mediaReserve({ commandId: h.cid(), by: 'x', taskId: t, store: 'local', name: 'x.mp4', mime: 'video/mp4', bytes: 1, hash: sha(9), limits: limits() }),
      c.mediaCommit({ commandId: h.cid(), artifactId: a, bytes: 10, hash: sha(1) }),
      c.mediaAbort({ commandId: h.cid(), artifactId: a, reason: 'x' }),
      c.mediaEvict({ commandId: h.cid(), store: 'local', limits: limits(1) }),
      c.mediaRemoved({ commandId: h.cid(), artifactId: a, lost: true }),
    ];
    for (const r of await Promise.all(server)) expect(r).toMatchObject({ ok: false, reason: 'server-only' });
    expect(await c.mediaDelete({ commandId: h.cid(), by: 'user', artifactId: a })).toMatchObject({ reason: 'not-owner' });
    expect(await c.mediaPin({ commandId: h.cid(), by: 'user', artifactId: a, pinned: true })).toMatchObject({ reason: 'not-owner' });
    await ok(h.as(coordinator).mediaPin({ commandId: h.cid(), by: 'user', artifactId: a, pinned: true }));
    await ok(h.as(coordinator).mediaPin({ commandId: h.cid(), by: 'user', artifactId: a, pinned: false }));
  });

  it('traces every step', async () => {
    const h = await boot();
    const t = await doneTask(h);
    const a = await attach(h, t, 1, 10);
    await ok(h.c.mediaPin({ commandId: h.cid(), by: 'user', artifactId: a, pinned: false }));
    await ok(h.c.mediaDelete({ commandId: h.cid(), by: 'user', artifactId: a }));
    await ok(h.c.mediaRemoved({ commandId: h.cid(), artifactId: a }));
    const b = await reserve(h, t, 2, 10);
    await ok(h.c.mediaAbort({ commandId: h.cid(), artifactId: b.artifactId, reason: 'x' }));
    const names = (await h.c.traceOutbox({ afterSeq: 0, limit: 1000 })).map((e) => e.name).filter((n) => n.startsWith('media.'));
    expect(names).toEqual(['media.reserve', 'media.commit', 'media.pin', 'media.delete', 'media.evicted', 'media.reserve', 'media.abort']);
  });
});
