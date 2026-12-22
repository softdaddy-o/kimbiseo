import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { defaultMediaConfig, ledgerContract, nullLogger, parseMediaPath, systemClock } from '@kimbiseo/contracts';
import type { MediaConfig, MediaStore } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestRegistry, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { createMediaService } from '@kimbiseo/media';
import type { MediaWarning } from '@kimbiseo/media';

// The media service against the real ledger and a real store plugin (docs/architecture/media.md sections 4 and 7).

const HOUR = 3_600_000;
const registry = await createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/media-store-fake' }, { id: 'fs', package: '@kimbiseo/media-store-local-fs' }] });
const folders: string[] = [];
afterAll(() => folders.forEach((f) => rmSync(f, { recursive: true, force: true })));

type Fake = MediaStore & { objects: Map<string, Uint8Array>; failDelete: Set<string>; down: boolean };

const mp4 = (n: number, size = 40): Buffer => {
  const b = Buffer.alloc(size, n);
  b.writeUInt32BE(24, 0);
  b.write('ftypisom', 4, 'latin1');
  return b;
};
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
async function* body(b: Buffer, size = 16) {
  for (let i = 0; i < b.length; i += size) yield b.subarray(i, i + size);
}

async function world(o: { plugin?: 'fake' | 'fs'; config?: Partial<MediaConfig> } = {}) {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const clock = fixedClock('2030-01-01T00:00:00.000Z', 1);
  const handlers = (await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('id') })).handlers;
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, handlers);
  const ledger = client(ledgerContract, t);
  const dir = mkdtempSync(join(tmpdir(), 'kb-media-'));
  folders.push(dir);
  const store = (await registry.mediaStores.open(o.plugin ?? 'fake', { id: 'local', options: { dir, installationId: 'inst' } })) as Fake;
  const config: MediaConfig = { ...defaultMediaConfig(), capBytes: 100, maxFileBytes: 50, headroomBytes: 0, ...o.config };
  const warnings: MediaWarning[] = [];
  const make = () => createMediaService({ ledger, store, config: () => config, now: () => clock.now(), onWarning: (w) => warnings.push(w) });
  let n = 0;
  const task = async (done = false) => {
    const r = (await ledger.create({ commandId: `c${++n}`, title: 't', lane: 'normal', actor: 'user', origin: 'local' } as never)) as { id: string };
    if (done) await storage.namespace('ledger').transaction((tx) => tx.update('tasks', r.id, { state: 'done' }));
    return r.id;
  };
  const req = (taskId: string, data: Buffer, name = 'clip.mp4') => ({ taskId, name, by: 'user', bytes: data.length, hash: sha(data), body: body(data) });
  const states = async () => (await ledger.mediaRows({})).map((r) => (r.meta as { state: string }).state);
  return { ledger, store, clock, dir, config, warnings, service: make(), restart: make, task, req, states };
}

async function ok<T extends { ok: boolean }>(p: Promise<T>): Promise<Extract<T, { ok: true }>> {
  const r = await p;
  if (!r.ok) throw new Error(`refused: ${(r as { reason?: string }).reason}`);
  return r as Extract<T, { ok: true }>;
}

describe.each(['fake', 'fs'] as const)('media service on the %s store', (plugin) => {
  it('stores a clip, refuses the duplicate, deletes it', async () => {
    const w = await world({ plugin });
    const task = await w.task();
    const data = mp4(1);
    const a = await ok(w.service.attach(w.req(task, data)));
    expect(a).toMatchObject({ bytes: 40, hash: sha(data), mime: 'video/mp4', title: 'clip.mp4' });
    expect(await w.store.stat(parseMediaPath(a.path)!.key)).toEqual({ bytes: 40 });
    expect((await w.ledger.thread({ taskId: task })).at(-1)!.text).toContain('Attached media "clip.mp4"');
    expect(await w.service.attach(w.req(task, data))).toMatchObject({ ok: false, reason: 'duplicate', artifactId: a.artifactId });
    await ok(w.service.delete(a.artifactId, 'user'));
    expect(await w.states()).toEqual(['deleted']);
    expect(await w.store.usage()).toEqual({ bytes: 0 });
    expect(await w.service.usage()).toMatchObject({ usedBytes: 0, storeReachable: true });
  });

  it('admits one of two simultaneous uploads of one file', async () => {
    const w = await world({ plugin });
    const task = await w.task();
    const data = mp4(1);
    const r = await Promise.all([w.service.attach(w.req(task, data)), w.service.attach(w.req(task, data))]);
    expect(r.map((x) => (x.ok ? 'ok' : x.reason)).sort()).toEqual(['ok', 'upload-in-progress']);
    expect(await w.states()).toEqual(['stored']);
  });

  it('leaves nothing after a body that breaks, is too long, too short or has another hash', async () => {
    const w = await world({ plugin });
    const task = await w.task();
    const data = mp4(1);
    async function* broken() {
      yield data.subarray(0, 16);
      throw new Error('gone');
    }
    expect(await w.service.attach({ ...w.req(task, data), body: broken() })).toMatchObject({ reason: 'upload-failed' });
    const big = Buffer.concat([data, data]);
    // Longer than announced, found while the store writes (the head is already buffered for a tiny file).
    expect(await w.service.attach({ ...w.req(task, big), bytes: 45 })).toMatchObject({ reason: 'too-large' });
    expect(await w.service.attach({ ...w.req(task, data), bytes: 45 })).toMatchObject({ reason: 'size-mismatch' });
    expect(await w.service.attach({ ...w.req(task, data), hash: sha(big) })).toMatchObject({ reason: 'hash-mismatch' });
    expect(await w.states()).toEqual([]);
    expect(await w.store.usage()).toEqual({ bytes: 0 });
  });

  it('counts bytes written into the store from outside and warns of the drift', async () => {
    const w = await world({ plugin });
    const task = await w.task();
    await ok(w.service.attach(w.req(task, mp4(1))));
    await w.store.put('outside/file.bin', body(Buffer.alloc(45)), { bytes: 45, mime: 'video/mp4' });
    expect(await w.service.usage()).toMatchObject({ outsideBytes: 45, usedBytes: 85 });
    expect(w.warnings.map((x) => x.code)).toContain('media.drift');
    expect(await w.service.attach(w.req(task, mp4(2)))).toMatchObject({ reason: 'store-full', outsideBytes: 45 });
  });
});

describe('media service failures', () => {
  it('a delete that fails after some victims: those are evicted, the upload is cancelled, the rest stay evicting and are retried', async () => {
    const w = await world({ config: { capBytes: 140, headroomBytes: 0 } });
    const task = await w.task(true);
    const ids: string[] = [];
    const keys: string[] = [];
    for (const n of [1, 2, 3]) {
      const a = await ok(w.service.attach(w.req(task, mp4(n))));
      ids.push(a.artifactId);
      keys.push(parseMediaPath(a.path)!.key);
      w.clock.advance(1000);
    }
    w.clock.advance(48 * HOUR);
    w.store.failDelete.add(keys[1]!);
    // 120 used and 50 more into a cap of 60: all three must go, and the second delete fails.
    const data = mp4(4, 50);
    w.config.capBytes = 60;
    expect(await w.service.attach(w.req(task, data))).toMatchObject({ ok: false, reason: 'store-unavailable', object: keys[1] });
    expect(await w.states()).toEqual(['evicted', 'evicting', 'evicting']);
    expect(w.store.objects.size).toBe(2);
    w.store.failDelete.clear();
    w.config.capBytes = 140;
    expect(await w.service.recover()).toMatchObject({ removed: 2, stopped: null });
    expect(await w.states()).toEqual(['evicted', 'evicted', 'evicted']);
    expect(w.store.objects.size).toBe(0);
    await ok(w.service.attach(w.req(task, data)));
  });

  it('a restart in the middle of an upload: the reaper removes the row after an hour, not before', async () => {
    const w = await world();
    const task = await w.task();
    const data = mp4(1);
    // The process dies after the object is in place and before the commit.
    const key = `${task}/${sha(data).slice(0, 16)}-clip.mp4`;
    await ok(w.ledger.mediaReserve({ commandId: 'r', by: 'user', taskId: task, store: 'local', name: 'clip.mp4', mime: 'video/mp4', bytes: 40, hash: sha(data), limits: { capBytes: 100, maxFileBytes: 50, headroomBytes: 0, evict: 'off' } }));
    await w.store.put(key, body(data), { bytes: 40, mime: 'video/mp4' });
    const next = w.restart();
    expect(await next.recover()).toMatchObject({ aborted: 0 });
    w.clock.advance(HOUR + 1000);
    expect(await next.recover()).toMatchObject({ aborted: 1 });
    expect(await w.states()).toEqual([]);
    expect(w.store.objects.size).toBe(0);
  });

  it('a stored object that is gone becomes evicted and lost; a store that is down changes nothing', async () => {
    const w = await world();
    const task = await w.task();
    const a = await ok(w.service.attach(w.req(task, mp4(1))));
    w.store.down = true;
    expect(await w.service.recover()).toMatchObject({ lost: 0, stopped: expect.any(String) });
    expect(await w.service.attach(w.req(task, mp4(2)))).toMatchObject({ reason: 'store-unavailable' });
    expect(await w.service.delete(a.artifactId, 'user')).toMatchObject({ reason: 'store-unavailable' });
    expect(await w.states()).toEqual(['evicting']);
    w.store.down = false;
    expect(await w.service.recover()).toMatchObject({ removed: 1 });
    const b = await ok(w.service.attach(w.req(task, mp4(2))));
    w.store.objects.clear();
    expect(await w.service.sweep()).toMatchObject({ lost: 1 });
    expect((await w.ledger.artifactsGet({ id: b.artifactId }))!.meta).toMatchObject({ state: 'evicted', lost: true });
    expect(w.warnings).toContainEqual({ code: 'media.lost', artifactId: b.artifactId });
  });

  it('does not call an object lost when the folder of the store is not there', async () => {
    const w = await world({ plugin: 'fs' });
    const task = await w.task();
    await ok(w.service.attach(w.req(task, mp4(1))));
    rmSync(join(w.dir, 'inst'), { recursive: true });
    expect(await w.service.recover()).toMatchObject({ lost: 0, stopped: expect.any(String) });
    expect(await w.states()).toEqual(['stored']);
    writeFileSync(join(w.dir, 'other'), 'x');
    expect(existsSync(join(w.dir, 'inst'))).toBe(false);
  });

  it('refuses before reading what is too large, and on the bytes what is not media', async () => {
    const w = await world();
    const task = await w.task();
    let read = 0;
    async function* counted() {
      read++;
      yield mp4(1);
    }
    expect(await w.service.attach({ ...w.req(task, mp4(1)), bytes: 51, body: counted() })).toMatchObject({ reason: 'too-large' });
    expect(read).toBe(0);
    const svg = Buffer.from('<svg xmlns="x"><script/></svg>');
    expect(await w.service.attach(w.req(task, svg, 'a.mp4'))).toMatchObject({ reason: 'bad-type' });
    expect(await w.service.attach(w.req(task, mp4(1), 'a.png'))).toMatchObject({ reason: 'type-mismatch' });
    expect(await w.states()).toEqual([]);
  });
});
