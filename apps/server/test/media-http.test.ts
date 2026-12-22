import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConfigError, MEDIA_CHUNK_BYTES, client, parseMediaPath, serverContract } from '@kimbiseo/contracts';
import { openCredentialStore, readServerInfo } from '@kimbiseo/host';
import { createTestRegistry } from '@kimbiseo/sdk/testing';
import { startServer } from '@kimbiseo/server';
import type { RunningServer } from '@kimbiseo/server';
import { connect, makeHome, waitFor } from './helpers.js';
import type { TestHome } from './helpers.js';

// The media routes and calls of the running server (docs/architecture/media.md sections 2.3, 5 and 7).

const TOKEN = 'a-long-enough-server-http-token-123';
const MODULES = ['ledger', 'dispatcher', 'sessions', 'resources', 'tokens', 'tracker', 'notify', 'trace', 'health', 'hookd'];

const homes: TestHome[] = [];
const servers: RunningServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of servers.splice(0)) await s.stop().catch(() => undefined);
  for (const h of homes.splice(0)) h.cleanup();
});

/** The socket as the owner: the server's token and a user credential. */
async function asOwner(at: string) {
  const issued = openCredentialStore(at).issue({ kind: 'user', id: 'user', credentialId: 'test' }, 'user', { kind: 'user', ttlMin: null });
  if ('refusal' in issued) throw new Error(issued.refusal);
  const info = readServerInfo(at);
  if (info.status !== 'ok') throw new Error('no server.json');
  const registry = await createTestRegistry({ plugins: [{ id: 'socket', package: '@kimbiseo/transport-socket' }] });
  const kit = (await registry.openTransport('socket')).kit;
  const remote = await kit.dial!({ endpoint: info.info.endpoint, token: info.info.token, hello: { credential: issued.token } });
  return { remote, server: client(serverContract, remote) };
}

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const mp4 = (n: number, size = 200): Buffer => {
  const b = Buffer.alloc(size, n);
  b.writeUInt32BE(24, 0);
  b.write('ftypisom', 4, 'latin1');
  return b;
};

function home(media?: Record<string, unknown>): TestHome {
  const h = makeHome();
  homes.push(h);
  if (media) writeFileSync(join(h.home, 'config', 'media.json'), JSON.stringify({ schemaVersion: 1, ...media }));
  return h;
}

async function running(media?: Record<string, unknown>) {
  const h = home(media);
  const port = await freePort();
  mkdirSync(join(h.home, 'config'), { recursive: true });
  writeFileSync(join(h.home, 'config', 'kimbiseo.topology.json'), JSON.stringify({ schemaVersion: 1, hosts: { main: { modules: MODULES, listen: { http: `127.0.0.1:${port}` } } } }));
  const server = await startServer({ home: h.home, env: { ...h.env, KIM_HTTP_TOKEN: TOKEN }, idleTickMs: 60_000, minRoundGapMs: 20, healthIntervalMs: 3_600_000, diskCollectIntervalMs: 0, backup: { everyMs: 0 } });
  servers.push(server);
  const base = `http://127.0.0.1:${port}`;
  const auth = { authorization: `Bearer ${TOKEN}` };
  const task = ((await server.host.ledger.create({ commandId: 'mk', title: 'with media', lane: 'normal', actor: 'user', origin: 'local' } as never)) as { id: string }).id;
  const upload = async (data: Buffer, o: { name?: string; hash?: string; task?: string; extra?: string } = {}) => {
    const r = await fetch(`${base}/media?task=${encodeURIComponent(o.task ?? task)}&name=${encodeURIComponent(o.name ?? 'clip.mp4')}${o.extra ?? ''}`, { method: 'POST', headers: { ...auth, 'x-content-sha256': o.hash ?? sha(data) }, body: new Uint8Array(data) });
    return { status: r.status, headers: r.headers, body: (await r.json()) as { ok: boolean; res?: any; error?: { name: string } } };
  };
  const ticket = async (artifact: string, of = task) => {
    const r = await fetch(`${base}/media-ticket`, { method: 'POST', headers: auth, body: JSON.stringify({ task: of, artifact }) });
    return { status: r.status, headers: r.headers, body: (await r.json()) as { ok: boolean; res?: { url: string }; error?: { name: string } } };
  };
  return { h, server, base, port, auth, task, upload, ticket };
}

/** A request written by hand: headers fetch would not send, and a body that may never come. */
const raw = (port: number, headers: Record<string, string>, path: string, write?: Buffer): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        resolve({ status: res.statusCode!, body });
        req.destroy();
      });
    });
    req.on('error', reject);
    if (write) {
      req.write(write);
      req.end();
    } else req.flushHeaders();
  });

const privately = (headers: Headers) => {
  expect(headers.get('referrer-policy')).toBe('no-referrer');
  expect(headers.get('cache-control')).toBe('private, no-store');
};

describe('POST /media', () => {
  it('stores an upload once, and names what it refuses', async () => {
    const s = await running({ capBytes: 100_000, maxFileBytes: 5_000 });
    const data = mp4(1);
    const first = await s.upload(data, { extra: '&title=first%20take&by=capture-skill' });
    expect(first.status).toBe(200);
    expect(first.body.res).toMatchObject({ ok: true, bytes: 200, mime: 'video/mp4', title: 'first take' });
    privately(first.headers);
    const row = await s.server.host.ledger.artifactsGet({ id: first.body.res.artifactId });
    expect(row?.meta).toMatchObject({ state: 'stored', capturedBy: 'capture-skill' });

    const again = await s.upload(data);
    expect(again.status).toBe(200);
    expect(again.body.res).toMatchObject({ ok: false, reason: 'duplicate', artifactId: first.body.res.artifactId });

    expect(await s.upload(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), { name: 'clip.svg' })).toMatchObject({ status: 415, body: { error: { name: 'bad-type' } } });
    expect(await s.upload(mp4(3), { name: 'clip.png' })).toMatchObject({ status: 415, body: { error: { name: 'type-mismatch' } } });
    expect(await s.upload(mp4(4), { task: 'none' })).toMatchObject({ status: 404, body: { error: { name: 'no-such-task' } } });
    expect(await s.upload(mp4(5), { hash: sha(mp4(6)) })).toMatchObject({ status: 400, body: { error: { name: 'hash-mismatch' } } });
    expect(await s.upload(mp4(7), { hash: 'nothex' })).toMatchObject({ status: 400, body: { error: { name: 'hash-required' } } });
    // Nothing of the refused uploads is left.
    expect((await s.server.host.ledger.mediaRows({})).filter((r) => (r.meta as { state: string }).state !== 'aborted')).toHaveLength(1);
  }, 150_000);

  it('leaves nothing of an upload whose sender went away', async () => {
    const s = await running({ capBytes: 100_000, maxFileBytes: 50_000 });
    const req = request({ host: '127.0.0.1', port: s.port, method: 'POST', path: `/media?task=${s.task}&name=clip.mp4`, headers: { ...s.auth, 'content-length': '10000', 'x-content-sha256': sha(mp4(1, 10000)) } });
    req.on('error', () => {});
    req.write(mp4(1, 10000).subarray(0, 6000));
    const states = async () => (await s.server.host.ledger.mediaRows({})).map((r) => (r.meta as { state: string }).state);
    await waitFor('the reservation', async () => (await states()).includes('pending'));
    req.destroy();
    await waitFor('the reservation given up', async () => (await states()).every((x) => x === 'aborted'));
    expect((await s.upload(mp4(1, 10000))).body.res).toMatchObject({ ok: true });
  }, 150_000);

  it('answers a refused upload without reading the rest of it', async () => {
    const s = await running({ capBytes: 200_000_000, maxFileBytes: 50_000_000 });
    const head = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(8_000, 1)]);
    // 40 MB are announced and 8 kB sent; the sender then stays silent. The answer comes and the connection is closed.
    const r = await new Promise<{ status: number; body: string; closedAfterMs: number }>((resolve, reject) => {
      const req = request({ host: '127.0.0.1', port: s.port, method: 'POST', path: `/media?task=${s.task}&name=clip.mp4`, headers: { ...s.auth, 'content-length': '40000000', 'x-content-sha256': sha(head) } }, (res) => {
        const at = Date.now();
        let body = '';
        res.on('data', (c) => (body += c));
        res.socket.once('close', () => resolve({ status: res.statusCode!, body, closedAfterMs: Date.now() - at }));
      });
      req.on('error', () => {});
      req.write(head);
      setTimeout(() => reject(new Error('no answer')), 30_000).unref();
    });
    expect(r.status).toBe(415);
    expect(r.body).toContain('type-mismatch');
    expect(r.closedAfterMs).toBeLessThan(10_000);
  }, 150_000);

  it('answers from the headers alone when the length is missing or over the limit, and needs the token', async () => {
    const s = await running({ capBytes: 100_000, maxFileBytes: 5_000 });
    const path = `/media?task=${s.task}&name=clip.mp4`;
    const headers = { ...s.auth, 'x-content-sha256': sha(mp4(1)) };
    // No byte of the body is ever sent: the answer comes anyway.
    const large = await raw(s.port, { ...headers, 'content-length': '5001' }, path);
    expect(large.status).toBe(413);
    expect(large.body).toContain('too-large');
    const chunked = await raw(s.port, headers, path, mp4(1));
    expect(chunked.status).toBe(411);
    expect(chunked.body).toContain('length-required');
    expect((await raw(s.port, { 'content-length': '10' }, path)).status).toBe(401);
  }, 150_000);
});

describe('the signed address and the download', () => {
  it('serves the object whole and in ranges, with the same headers', async () => {
    const s = await running({ capBytes: 100_000, maxFileBytes: 5_000 });
    const data = Buffer.concat([mp4(1, 100), Buffer.from(Array.from({ length: 100 }, (_, i) => i))]);
    const id = (await s.upload(data)).body.res.artifactId as string;
    expect((await fetch(`${s.base}/media-ticket`, { method: 'POST', body: '{}' })).status).toBe(401);
    const made = await s.ticket(id);
    expect(made.status).toBe(200);
    privately(made.headers);
    const url = s.base + made.body.res!.url;

    const sealed = (headers: Headers) => {
      privately(headers);
      expect(headers.get('content-type')).toBe('video/mp4');
      expect(headers.get('x-content-type-options')).toBe('nosniff');
      expect(headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
      expect(headers.get('content-disposition')).toBe('inline');
      expect(headers.get('accept-ranges')).toBe('bytes');
    };
    // No token: the address is the credential.
    const whole = await fetch(url);
    expect(whole.status).toBe(200);
    sealed(whole.headers);
    expect(Buffer.from(await whole.arrayBuffer()).equals(data)).toBe(true);

    for (const [range, start, end] of [['bytes=10-19', 10, 19], ['bytes=190-', 190, 199], ['bytes=-5', 195, 199], ['bytes=150-9999', 150, 199]] as const) {
      const part = await fetch(url, { headers: { range } });
      expect(part.status).toBe(206);
      sealed(part.headers);
      expect(part.headers.get('content-range')).toBe(`bytes ${start}-${end}/200`);
      expect(Buffer.from(await part.arrayBuffer()).equals(data.subarray(start, end + 1))).toBe(true);
    }
    const past = await fetch(url, { headers: { range: 'bytes=200-' } });
    expect(past.status).toBe(416);
    expect(past.headers.get('content-range')).toBe('bytes */200');
  }, 150_000);

  it('works for one object, for ten minutes, and says gone after a removal', async () => {
    const s = await running({ capBytes: 100_000, maxFileBytes: 5_000 });
    const one = (await s.upload(mp4(1))).body.res.artifactId as string;
    const two = (await s.upload(mp4(2))).body.res.artifactId as string;
    const url = s.base + (await s.ticket(one)).body.res!.url;

    const forbidden = async (u: string) => {
      const r = await fetch(u);
      expect(r.status).toBe(403);
      privately(r.headers);
    };
    await forbidden(url.replace(one, two));
    await forbidden(url.replace(`/media/${s.task}/`, '/media/other/'));
    await forbidden(url.slice(0, -2) + (url.endsWith('AA') ? 'BB' : 'AA'));
    await forbidden(url.split('?')[0]!);
    const e = Number(new URL(url).searchParams.get('e'));
    await forbidden(url.replace(`e=${e}`, `e=${e + 1}`));
    vi.spyOn(Date, 'now').mockReturnValue(e + 1);
    await forbidden(url);
    vi.restoreAllMocks();
    expect((await fetch(url)).status).toBe(200);

    expect((await s.ticket(one, 'other')).status).toBe(404);
    // A connection that proves nobody may not delete; the owner's credential may.
    const plain = await connect(s.h.home);
    expect(await plain.server.mediaDelete({ commandId: 'd1', artifactId: one })).toEqual({ ok: false, reason: 'not-owner' });
    expect(await plain.ledger.mediaPin({ commandId: 'p1', by: 'user', artifactId: one, pinned: true })).toEqual({ ok: false, reason: 'not-owner' });
    await plain.remote.close();
    const owner = await asOwner(s.h.home);
    expect(await owner.server.mediaDelete({ commandId: 'd2', artifactId: one })).toEqual({ ok: true, artifactId: one });
    await owner.remote.close();
    const gone = await fetch(url);
    expect(gone.status).toBe(410);
    privately(gone.headers);
    expect((await s.ticket(one)).status).toBe(410);
  }, 150_000);
});

describe('uploads over the local socket', () => {
  const png = (size: number, n: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(size - 8, n)]);
  const start = (task: string, data: Buffer, commandId: string) => ({ commandId, taskId: task, name: 'shot.png', bytes: data.length, hash: sha(data) });

  it('takes the bytes the caller sends, chunk by chunk, and opens no path', async () => {
    const s = await running({ capBytes: 10_000_000, maxFileBytes: 2_000_000 });
    const data = png(MEDIA_CHUNK_BYTES * 2 + 100, 7);
    const client = await connect(s.h.home);
    const first = await client.server.mediaUploadStart(start(s.task, data, 'a1'));
    if (first.done) throw new Error('nothing was asked for');
    const send = (offset: number) => client.server.mediaUploadChunk({ commandId: `c${offset}`, uploadId: first.uploadId, offset, data: data.subarray(offset, offset + MEDIA_CHUNK_BYTES).toString('base64') });
    expect(await send(0)).toMatchObject({ done: false, received: MEDIA_CHUNK_BYTES });
    expect(await send(0)).toEqual({ done: true, result: { ok: false, reason: 'out-of-order' } });
    // Another principal cannot add to it.
    const owner = await asOwner(s.h.home);
    expect(await owner.server.mediaUploadChunk({ commandId: 'x', uploadId: first.uploadId, offset: MEDIA_CHUNK_BYTES, data: 'AAAA' })).toEqual({ done: true, result: { ok: false, reason: 'no-such-upload' } });
    await owner.remote.close();
    await send(MEDIA_CHUNK_BYTES);
    expect(await send(MEDIA_CHUNK_BYTES * 2)).toMatchObject({ done: true, result: { ok: true, bytes: data.length, hash: sha(data) } });
    expect(await client.server.mediaUsage({})).toMatchObject({ usage: { usedBytes: data.length, storeReachable: true }, problem: null });
    await expect(client.remote.call('server', 'mediaAttach', { commandId: 'p', taskId: s.task, path: join(s.h.home, 'config', 'media.json') })).rejects.toThrow();
    await client.remote.close();
  }, 150_000);

  it('runs a few uploads at once and refuses the next, on both entrances', async () => {
    const s = await running({ capBytes: 100_000, maxFileBytes: 5_000 });
    const client = await connect(s.h.home);
    for (let i = 0; i < 4; i++) expect(await client.server.mediaUploadStart(start(s.task, png(100, i), `s${i}`))).toMatchObject({ done: false });
    expect(await client.server.mediaUploadStart(start(s.task, png(100, 9), 's9'))).toEqual({ done: true, result: { ok: false, reason: 'busy' } });
    expect(await s.upload(mp4(1))).toMatchObject({ status: 503, body: { error: { name: 'busy' } } });
    await client.remote.close();
  }, 150_000);
});

describe('the store and the settings of a running server', () => {
  it('starts and answers with a store that cannot be opened, and refuses media', async () => {
    const s = await running({ store: { plugin: 'local-fs', id: 'away', options: { dir: 'no/such/folder' } } });
    expect(await s.upload(mp4(1))).toMatchObject({ status: 503, body: { error: { name: 'store-unavailable' } } });
    const client = await connect(s.h.home);
    expect(await client.server.mediaUsage({})).toMatchObject({ usage: null });
    await client.remote.close();
  }, 150_000);

  it('finishes what an earlier run left, at start', async () => {
    const s = await running({ capBytes: 100_000, maxFileBytes: 5_000 });
    const id = (await s.upload(mp4(1))).body.res.artifactId as string;
    const row = (await s.server.host.ledger.artifactsGet({ id }))!;
    // Marked and not yet deleted: the server stopped between the two steps.
    await s.server.host.ledger.mediaDelete({ commandId: 'cut', by: 'user', artifactId: id });
    await s.server.stop();
    const again = await startServer({ home: s.h.home, env: { ...s.h.env, KIM_HTTP_TOKEN: TOKEN }, idleTickMs: 60_000, minRoundGapMs: 20, healthIntervalMs: 3_600_000, diskCollectIntervalMs: 0, backup: { everyMs: 0 } });
    servers.push(again);
    await waitFor('the sweep of the start', async () => (((await again.host.ledger.artifactsGet({ id }))!.meta as { state: string }).state === 'deleted' ? true : null));
    const opened = await again.host.media.open();
    expect(opened.ok && (await opened.store.stat(parseMediaPath(row.path)!.key))).toBeNull();
  }, 150_000);

  it('does not start with a bad media.json, and names the key', async () => {
    const h = home({ capBytes: -1 });
    const failed = await startServer({ home: h.home, env: h.env }).then(() => null, (e: unknown) => e);
    expect(failed).toBeInstanceOf(ConfigError);
    expect((failed as ConfigError).problems.map((p) => p.field)).toContain('capBytes');
  }, 150_000);

  it('keeps the settings when a change is bad, with a failure event and a health warning', async () => {
    const s = await running({ capBytes: 100_000, maxFileBytes: 5_000 });
    const file = join(s.h.home, 'config', 'media.json');
    const client = await connect(s.h.home);
    const warning = () => Promise.resolve(s.server.host.media.configProblem());
    expect(await warning()).toBeNull();

    writeFileSync(file, JSON.stringify({ schemaVersion: 1, capBytes: 'lots' }));
    expect(await s.upload(mp4(1))).toMatchObject({ status: 200 });
    expect((await client.server.mediaUsage({})).usage).toMatchObject({ capBytes: 100_000 });
    expect(await warning()).toContain('capBytes');
    await s.server.host.flushTrace();
    const events = await s.server.host.trace.query({ name: 'server.config.rejected' } as never);
    expect(JSON.stringify(events)).toContain('capBytes');
    const signal = await client.remote.call('health', 'signal', { id: 'server.media_config' });
    expect(signal).toMatchObject({ level: 'yellow' });

    writeFileSync(file, JSON.stringify({ schemaVersion: 1, capBytes: 50_000, maxFileBytes: 5_000 }));
    expect((await client.server.mediaUsage({})).usage).toMatchObject({ capBytes: 50_000 });
    expect(await warning()).toBeNull();
    await client.remote.close();
  }, 150_000);
});
