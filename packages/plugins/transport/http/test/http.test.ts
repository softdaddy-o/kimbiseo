import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ContractError, REPORT_ATTACH_BODY_MAX_BYTES, REPORT_HTML_MAX_BYTES, client, defineContract } from '@kimbiseo/contracts';
import type { Transport } from '@kimbiseo/contracts';
import { createInprocTransport, createTestRegistry, runCases, runGolden, transportCases } from '@kimbiseo/sdk/testing';
import { bodyLimit, checkBindAddress, dialHttp, listenHttp, parseHttpAddress, sameOrigin } from '@kimbiseo/transport-http';

const TOKEN = 'a-long-enough-test-token-0123456789';

const echo = defineContract({
  module: 'echo',
  version: '1.0.0',
  commands: { add: { req: z.object({ commandId: z.string(), n: z.number() }), res: z.object({ total: z.number() }) } },
  queries: {
    get: { req: z.object({}), res: z.object({ total: z.number() }) },
    fail: { req: z.object({}), res: z.object({}) },
    big: { req: z.object({}), res: z.object({ text: z.string() }) },
  },
});

function service(): Transport {
  const inproc = createInprocTransport({ validateResponses: true });
  let total = 0;
  inproc.mount(echo, {
    add: async ({ n }) => ({ total: (total += n) }),
    get: async () => ({ total }),
    big: async () => ({ text: 'abc '.repeat(2000) }),
    fail: async () => {
      throw new Error('echo failed on purpose');
    },
  });
  return inproc;
}

const env = { KIM_HTTP_TOKEN: TOKEN };
/** The majors of the modules this test serves: echo is 1.x. */
const contractMajor = (m: string) => (m === 'echo' ? 1 : m === 'wide' ? 2 : undefined);
const listen = (bind = '127.0.0.1') => listenHttp({ bind, port: 0, env, contractMajor }, service());
const dial = (endpoint: string, token = TOKEN) => dialHttp({ endpoint, token, contractMajor });
const url = (endpoint: string, path: string) => `${endpoint}${path}`;

async function withServer<T>(fn: (endpoint: string) => Promise<T>): Promise<T> {
  const server = await listen();
  try {
    return await fn(server.endpoint);
  } finally {
    await server.close();
  }
}

describe('http transport: the contract bundle', () => {
  it('passes the shared transport conformance cases, and the case that needs listen and dial really runs', async () => {
    const registry = await createTestRegistry({ plugins: [{ id: 'http', package: '@kimbiseo/transport-http' }] });
    const { kit } = await registry.openTransport('http');
    const results = await runCases('transport', transportCases, kit);
    expect(results.filter((r) => r.status !== 'pass')).toEqual([]);
    expect(results.map((r) => r.name).join('|')).toMatch(/listen and dial/);
  });

  it('a kit that offers nothing to check fails the bundle instead of passing it', async () => {
    const results = await runCases('transport', transportCases, {});
    expect(results.filter((r) => r.status === 'fail').length).toBeGreaterThan(0);
  });

  it('replays a golden fixture over http with the same result as the same-process transport', async () => {
    const fixture = {
      module: 'echo',
      steps: [
        { op: 'add', req: { commandId: 'g1', n: 2 }, res: { total: 2 } },
        { op: 'add', req: { commandId: 'g2', n: 5 }, res: { total: 7 } },
        { op: 'get', req: {}, res: { total: 7 } },
      ],
    };
    expect(await runGolden(service(), fixture)).toEqual([]);
    await withServer(async (endpoint) => {
      const remote = await dial(endpoint);
      expect(await runGolden(remote, fixture)).toEqual([]);
      await remote.close();
    });
  });

  it('answers calls in flight, reports a failing handler and an invalid request, and refuses calls after close', async () => {
    await withServer(async (endpoint) => {
      const remote = await dial(endpoint);
      const c = client(echo, remote);
      await Promise.all(Array.from({ length: 20 }, (_, i) => c.add({ commandId: `c${i}`, n: 1 })));
      expect((await c.get({})).total).toBe(20);
      await expect(c.fail({})).rejects.toThrow(/the call failed on the server/);
      await expect(remote.call('echo', 'add', { commandId: 'x', n: 'no' })).rejects.toBeInstanceOf(ContractError);
      await expect(remote.call('nobody', 'get', {})).rejects.toThrow(/no contract is known/);
      await remote.close();
      await expect(remote.call('echo', 'get', {})).rejects.toThrow(/closed/);
    });
  });

  it('compresses a large answer when the caller accepts gzip, and sends small or unaccepted ones as they are', async () => {
    // fetch hides content-encoding after it decodes, so the raw http client is used here
    const post = (endpoint: string, op: string, encoding: string) =>
      new Promise<{ encoding: string | undefined; raw: Buffer }>((resolve, reject) => {
        const u = new URL(url(endpoint, `/api/echo/v1/${op}`));
        const req = httpRequest({ host: u.hostname, port: u.port, path: u.pathname, method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', 'accept-encoding': encoding } }, (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve({ encoding: res.headers['content-encoding'], raw: Buffer.concat(chunks) }));
        });
        req.on('error', reject);
        req.end('{}');
      });
    await withServer(async (endpoint) => {
      const plain = await post(endpoint, 'big', 'identity');
      expect(plain.encoding).toBeUndefined();
      const packed = await post(endpoint, 'big', 'gzip, deflate');
      expect(packed.encoding).toBe('gzip');
      expect(packed.raw.length).toBeLessThan(plain.raw.length / 4);
      expect(gunzipSync(packed.raw).toString('utf8')).toBe(plain.raw.toString('utf8'));
      expect((await post(endpoint, 'big', 'gzip;q=0')).encoding).toBeUndefined();
      expect((await post(endpoint, 'get', 'gzip')).encoding).toBeUndefined();
    });
  });

  it('answers 304 without a body when if-none-match names the tag of the same answer, and a new answer with a new tag', async () => {
    await withServer(async (endpoint) => {
      const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
      const first = await fetch(url(endpoint, '/api/echo/v1/get'), { method: 'POST', headers, body: '{}' });
      const tag = first.headers.get('etag');
      expect(tag).toMatch(/^"[A-Za-z0-9_-]+"$/);
      const again = await fetch(url(endpoint, '/api/echo/v1/get'), { method: 'POST', headers: { ...headers, 'if-none-match': tag! }, body: '{}' });
      expect(again.status).toBe(304);
      expect(await again.text()).toBe('');
      await fetch(url(endpoint, '/api/echo/v1/add'), { method: 'POST', headers, body: JSON.stringify({ commandId: 'etag-1', n: 5 }) });
      const changed = await fetch(url(endpoint, '/api/echo/v1/get'), { method: 'POST', headers: { ...headers, 'if-none-match': tag! }, body: '{}' });
      expect(changed.status).toBe(200);
      expect(changed.headers.get('etag')).not.toBe(tag);
    });
  });

  it('serves only /api/<module>/v<major>/<op> with POST, and only the majors it was given', async () => {
    await withServer(async (endpoint) => {
      const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
      const ok = await fetch(url(endpoint, '/api/echo/v1/get'), { method: 'POST', headers, body: '{}' });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true, res: { total: 0 } });
      expect((await fetch(url(endpoint, '/api/echo/v2/get'), { method: 'POST', headers, body: '{}' })).status).toBe(404);
      expect((await fetch(url(endpoint, '/storage/x'), { method: 'POST', headers, body: '{}' })).status).toBe(404);
      expect((await fetch(url(endpoint, '/api/echo/v1/get'), { method: 'GET', headers })).status).toBe(405);
      expect((await fetch(url(endpoint, '/api/echo/v1/get'), { method: 'POST', headers, body: '{not json' })).status).toBe(400);
      expect((await fetch(url(endpoint, '/api/echo/v1/add'), { method: 'POST', headers, body: JSON.stringify({ commandId: 'z', n: 'no' }) })).status).toBe(400);
      expect((await fetch(url(endpoint, '/api/echo/v1/fail'), { method: 'POST', headers, body: '{}' })).status).toBe(500);
      const big = await fetch(url(endpoint, '/api/echo/v1/add'), { method: 'POST', headers, body: 'x'.repeat(2 * 1024 * 1024) });
      expect(big.status).toBe(413);
    });
  });
});

describe('http transport: refusals', () => {
  it('refuses a request without the token, with a wrong token, and with a token in the wrong place, and says nothing about routes', async () => {
    await withServer(async (endpoint) => {
      const body = JSON.stringify({ commandId: 'a', n: 1 });
      const bare = await fetch(url(endpoint, '/api/echo/v1/add'), { method: 'POST', body });
      expect(bare.status).toBe(401);
      const wrong = await fetch(url(endpoint, '/api/echo/v1/add'), { method: 'POST', headers: { authorization: 'Bearer nope' }, body });
      expect(wrong.status).toBe(401);
      const inUrl = await fetch(url(endpoint, `/api/echo/v1/add?token=${TOKEN}`), { method: 'POST', body });
      expect(inUrl.status).toBe(401);
      // an unknown route without the token is also 401, not 404
      expect((await fetch(url(endpoint, '/api/nobody/v9/x'), { method: 'POST' })).status).toBe(401);
      await expect(dial(endpoint, 'nope').then((r) => r.call('echo', 'get', {}))).rejects.toThrow(/bearer token/);
      // nothing was written by any refused call
      const remote = await dial(endpoint);
      expect((await client(echo, remote).get({})).total).toBe(0);
    });
  });

  it('refuses a request that names another host (DNS rebinding)', async () => {
    await withServer(async (endpoint) => {
      const port = new URL(endpoint).port;
      const status = await new Promise<number>((resolve, reject) => {
        const s = connect({ host: '127.0.0.1', port: Number(port) });
        let text = '';
        s.on('data', (d) => (text += String(d)));
        s.on('error', reject);
        s.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1])));
        s.write(`POST /api/echo/v1/get HTTP/1.1\r\nHost: evil.example\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`);
      });
      expect(status).toBe(403);
    });
  });

  it('refuses a call whose Origin is another origin; a call without Origin (the CLI) and one from the page itself pass', async () => {
    await withServer(async (endpoint) => {
      const port = Number(new URL(endpoint).port);
      const ask = (extra: string) =>
        new Promise<number>((resolve, reject) => {
          const s = connect({ host: '127.0.0.1', port });
          let text = '';
          s.on('data', (d) => (text += String(d)));
          s.on('error', reject);
          s.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1])));
          s.write(`POST /api/echo/v1/get HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${extra}Authorization: Bearer ${TOKEN}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`);
        });
      expect(await ask('')).toBe(200);
      expect(await ask(`Origin: http://127.0.0.1:${port}\r\n`)).toBe(200);
      expect(await ask('Origin: http://evil.example\r\n')).toBe(403);
      expect(await ask(`Origin: http://127.0.0.1:${port + 1}\r\n`)).toBe(403);
      expect(await ask('Origin: null\r\n')).toBe(403);
      expect(await ask(`Origin: https://127.0.0.1:${port}\r\n`)).toBe(403); // the scheme of this server is http
      expect(await ask(`Origin: http://127.0.0.1:${port}/x\r\n`)).toBe(403);
    });
  });

  it('sameOrigin compares scheme, host and port: default ports are left out, IPv6 keeps its brackets, anything else is another origin', () => {
    expect(sameOrigin('http://127.0.0.1:8080', '127.0.0.1:8080')).toBe(true);
    expect(sameOrigin('HTTP://Box.Example.NET:8080', 'box.example.net:8080')).toBe(true);
    expect(sameOrigin('http://box.example.net', 'box.example.net:80')).toBe(true);
    expect(sameOrigin('http://box.example.net:80', 'box.example.net')).toBe(true);
    expect(sameOrigin('http://[::1]:8080', '[::1]:8080')).toBe(true);
    expect(sameOrigin('http://[::1]:8080', '[::1]:8081')).toBe(false);
    expect(sameOrigin('http://[::1]:8080', '127.0.0.1:8080')).toBe(false);
    expect(sameOrigin('https://127.0.0.1:8080', '127.0.0.1:8080')).toBe(false);
    expect(sameOrigin('https://box.example.net', 'box.example.net:443')).toBe(false);
    expect(sameOrigin('http://127.0.0.1:8081', '127.0.0.1:8080')).toBe(false);
    expect(sameOrigin('null', '127.0.0.1:8080')).toBe(false);
    expect(sameOrigin('http://user@127.0.0.1:8080', '127.0.0.1:8080')).toBe(false);
    expect(sameOrigin(['http://127.0.0.1:8080', 'http://127.0.0.1:8080'], '127.0.0.1:8080')).toBe(false);
  });

  it('accepts a configured host name in the Host header and still refuses any other name', async () => {
    await expect(listenHttp({ bind: '127.0.0.1', port: 0, env, contractMajor, hostNames: [''] }, service())).rejects.toThrow(/DNS host name/);
    const server = await listenHttp({ bind: '127.0.0.1', port: 0, env, contractMajor, hostNames: ['box.example.net'], pages: { '/': { contentType: 'text/html', body: () => 'hi' } } }, service());
    try {
      const port = Number(new URL(server.endpoint).port);
      const ask = (host: string) =>
        new Promise<number>((resolve, reject) => {
          const sock = connect({ host: '127.0.0.1', port });
          let text = '';
          sock.on('data', (d) => (text += String(d)));
          sock.on('error', reject);
          sock.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1])));
          sock.write(`POST /api/echo/v1/get HTTP/1.1\r\nHost: ${host}\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`);
        });
      expect(await ask(`box.example.net:${port}`)).toBe(200);
      expect(await ask(`BOX.example.net:${port}`)).toBe(200);
      expect(await ask(`127.0.0.1:${port}`)).toBe(200);
      expect(await ask(`evil.example:${port}`)).toBe(403);
      const page = (host: string) =>
        new Promise<number>((resolve, reject) => {
          const sock = connect({ host: '127.0.0.1', port });
          let text = '';
          sock.on('data', (d) => (text += String(d)));
          sock.on('error', reject);
          sock.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1])));
          sock.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
        });
      expect(await page(`box.example.net:${port}`)).toBe(200);
      expect(await page(`evil.example:${port}`)).toBe(403);
    } finally {
      await server.close();
    }
  });

  it('is not reachable on any address other than the bound one', async () => {
    const server = await listen('127.0.0.1');
    try {
      const port = new URL(server.endpoint).port;
      // 127.0.0.2 is a loopback address too, but it is not the bound one: nothing answers there.
      await expect(fetch(`http://127.0.0.2:${port}/api/echo/v1/get`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '{}', signal: AbortSignal.timeout(3000) })).rejects.toThrow();
    } finally {
      await server.close();
    }
  });

  it.each(['0.0.0.0', '::', '0:0:0:0:0:0:0:0', '0', 'localhost', '', '8.8.8.8', '::ffff:0.0.0.0', '169.254.1.1', '172.32.0.1', '100.63.255.255', '100.128.0.1', 'fe80::1%1'])('refuses the bind address "%s" at start, before anything listens', async (bind) => {
    await expect(listenHttp({ bind, port: 0, env, contractMajor }, service())).rejects.toThrow(ContractError);
    await expect(listenHttp({ bind, port: 0, env, contractMajor }, service())).rejects.toThrow(/wildcard|literal|private|bind address|zone/);
  });

  it.each(['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.0.9', '::1', 'fd00::1'])('accepts the loopback or private address %s', (addr) => {
    expect(checkBindAddress(addr)).toBe(addr);
  });

  it('refuses to start without a token, with a short token, and never reads one from the settings', async () => {
    await expect(listenHttp({ bind: '127.0.0.1', port: 0, env: {}, contractMajor }, service())).rejects.toThrow(/without a token/);
    await expect(listenHttp({ bind: '127.0.0.1', port: 0, env: { KIM_HTTP_TOKEN: '' }, contractMajor }, service())).rejects.toThrow(/without a token/);
    await expect(listenHttp({ bind: '127.0.0.1', port: 0, env: { KIM_HTTP_TOKEN: 'short' }, contractMajor }, service())).rejects.toThrow(/shorter/);
    // the token comes from the variable the settings name (a reference), not from a value in them
    const server = await listenHttp({ bind: '127.0.0.1', port: 0, tokenEnv: 'MY_TOKEN', env: { MY_TOKEN: TOKEN }, contractMajor }, service());
    try {
      const remote = await dial(server.endpoint);
      expect((await client(echo, remote).get({})).total).toBe(0);
    } finally {
      await server.close();
    }
  });

  it('refuses a second listener on a port in use, and dial refuses a non-http endpoint', async () => {
    const server = await listen();
    try {
      const port = Number(new URL(server.endpoint).port);
      await expect(listenHttp({ bind: '127.0.0.1', port, env, contractMajor }, service())).rejects.toThrow(/already listening/);
    } finally {
      await server.close();
    }
    await expect(dialHttp({ endpoint: 'file:///x', token: TOKEN, contractMajor })).rejects.toThrow(/http:/);
    await expect(dialHttp({ endpoint: 'http://127.0.0.1:1', token: '', contractMajor })).rejects.toThrow(/token/);
  });

  it('parses the placement address form and refuses a wildcard in it', () => {
    expect(parseHttpAddress('127.0.0.1:8787')).toEqual({ bind: '127.0.0.1', port: 8787 });
    expect(parseHttpAddress('[::1]:8787')).toEqual({ bind: '::1', port: 8787 });
    expect(() => parseHttpAddress('0.0.0.0:8787')).toThrow(/wildcard/);
    expect(() => parseHttpAddress('[::]:8787')).toThrow(/wildcard/);
    expect(() => parseHttpAddress('8787')).toThrow(/not an http listen address/);
    expect(() => parseHttpAddress('127.0.0.1:70000')).toThrow(/out of range/);
  });
});

describe('http transport: off means nothing listens', () => {
  it('loading the plugin and creating its kit opens no port', async () => {
    const registry = await createTestRegistry({ plugins: [{ id: 'http', package: '@kimbiseo/transport-http' }] });
    await registry.openTransport('http');
    // the kit exists, but no server was started: a fresh port picked by the system is free and nothing answers on the default one
    await expect(fetch('http://127.0.0.1:1/api/echo/v1/get', { method: 'POST', signal: AbortSignal.timeout(2000) })).rejects.toThrow();
    const server = await listen();
    await server.close();
    await expect(fetch(`${server.endpoint}/api/echo/v1/get`, { method: 'POST', signal: AbortSignal.timeout(2000) })).rejects.toThrow();
  });
});

describe('http transport: the path major is the contract major', () => {
  const wide = defineContract({ module: 'wide', version: '2.1.0', commands: {}, queries: { ping: { req: z.object({}), res: z.object({ pong: z.boolean() }) } } });

  it('serves a 2.x contract only under /v2/ and a 1.x contract only under /v1/; any other major is 404', async () => {
    const inproc = createInprocTransport();
    inproc.mount(wide, { ping: async () => ({ pong: true }) });
    inproc.mount(echo, { add: async () => ({ total: 1 }), get: async () => ({ total: 0 }), fail: async () => ({}), big: async () => ({ text: '' }) });
    const server = await listenHttp({ bind: '127.0.0.1', port: 0, env, contractMajor }, inproc);
    try {
      const post = (path: string) => fetch(url(server.endpoint, path), { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '{}' }).then((r) => r.status);
      expect(await post('/api/wide/v2/ping')).toBe(200);
      expect(await post('/api/wide/v1/ping')).toBe(404);
      expect(await post('/api/wide/v3/ping')).toBe(404);
      expect(await post('/api/echo/v1/get')).toBe(200);
      expect(await post('/api/echo/v2/get')).toBe(404);
      const remote = await dial(server.endpoint);
      expect(await client(wide, remote).ping({})).toEqual({ pong: true });
      await expect(remote.call('unknown', 'x', {})).rejects.toThrow(/no contract is known/);
    } finally {
      await server.close();
    }
  });

  it('will not listen or dial without a way to know the contract major', async () => {
    const registry = await createTestRegistry({ plugins: [{ id: 'http', package: '@kimbiseo/transport-http' }] });
    const kit = (await registry.openTransport('http')).kit;
    await expect(kit.listen!({ endpoint: 'http://127.0.0.1:0', token: TOKEN }, service())).rejects.toThrow(/contractMajor/);
    await expect(kit.dial!({ endpoint: 'http://127.0.0.1:1', token: TOKEN })).rejects.toThrow(/contractMajor/);
  });
});

describe('http transport: hardening details', () => {
  const raw = (endpoint: string, path: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const port = Number(new URL(endpoint).port);
      const s = connect({ host: '127.0.0.1', port });
      let text = '';
      s.on('data', (d) => (text += String(d)));
      s.on('error', reject);
      s.on('close', () => resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1]), body: text.slice(text.indexOf('\r\n\r\n') + 4) }));
      s.write(`POST ${path} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`);
    });

  it('answers 400 for a path with a broken percent encoding', async () => {
    await withServer(async (endpoint) => {
      expect((await raw(endpoint, '/api/%E0/v1/get')).status).toBe(400);
    });
  });

  it('hides what failed inside a module: the caller gets a fixed message and the log gets the cause', async () => {
    const logged: string[] = [];
    const inproc = createInprocTransport();
    inproc.mount(echo, {
      add: async () => ({ total: 0 }),
      big: async () => ({ text: '' }),
      get: async () => ({ total: 0 }),
      fail: async () => {
        throw new Error('ENOENT: no such file, open secret/path/db.sqlite');
      },
    });
    const server = await listenHttp({ bind: '127.0.0.1', port: 0, env, contractMajor, logger: { warn: (m, f) => void logged.push(`${m} ${JSON.stringify(f)}`) } }, inproc);
    try {
      const res = await fetch(url(server.endpoint, '/api/echo/v1/fail'), { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '{}' });
      expect(res.status).toBe(500);
      expect(JSON.stringify(await res.json())).not.toMatch(/secret|ENOENT/);
      expect(logged.join('\n')).toMatch(/ENOENT/);
    } finally {
      await server.close();
    }
  });

  it('stop does not wait for ever for a call that never ends', async () => {
    const inproc = createInprocTransport();
    inproc.mount(echo, { add: async () => ({ total: 0 }), get: () => new Promise(() => {}), fail: async () => ({}), big: async () => ({ text: '' }) });
    const server = await listenHttp({ bind: '127.0.0.1', port: 0, env, contractMajor }, inproc);
    void fetch(url(server.endpoint, '/api/echo/v1/get'), { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '{}' }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 200));
    const t0 = Date.now();
    await server.close();
    expect(Date.now() - t0).toBeLessThan(15_000);
  }, 30_000);

  it('compares an IPv6 bind address in canonical form: a long form of the loopback address still serves', async () => {
    let server;
    try {
      server = await listenHttp({ bind: '0:0:0:0:0:0:0:1', port: 0, env, contractMajor }, service());
    } catch (e) {
      if (/EADDRNOTAVAIL|cannot listen/.test((e as Error).message)) return; // no IPv6 loopback on this machine
      throw e;
    }
    try {
      expect(server.endpoint).toMatch(/^http:\/\/\[::1\]:\d+$/);
      const remote = await dial(server.endpoint);
      expect((await client(echo, remote).get({})).total).toBe(0);
    } finally {
      await server.close();
    }
  });
});

describe('http transport: fixed pages', () => {
  const page = {
    contentType: 'text/html; charset=utf-8',
    body: (c: { nonce: string; contractMajor(m: string): number | undefined }) => `<p nonce="${c.nonce}">echo ${c.contractMajor('echo')}</p>`,
  };
  const withPage = async <T>(fn: (endpoint: string, port: number) => Promise<T>): Promise<T> => {
    const server = await listenHttp({ bind: '127.0.0.1', port: 0, env, contractMajor, pages: { '/': page } }, service());
    try {
      return await fn(server.endpoint, Number(new URL(server.endpoint).port));
    } finally {
      await server.close();
    }
  };

  it('serves a page with GET without a token, with a fresh nonce and a policy that allows no outside request; everything else still needs the token', async () => {
    await withPage(async (endpoint) => {
      const a = await fetch(`${endpoint}/`);
      const b = await fetch(`${endpoint}/`);
      expect(a.status).toBe(200);
      expect(a.headers.get('content-type')).toMatch(/^text\/html/);
      const bodyA = await a.text();
      const nonceA = /nonce="([^"]+)"/.exec(bodyA)![1]!;
      const nonceB = /nonce="([^"]+)"/.exec(await b.text())![1]!;
      expect(nonceA).not.toBe(nonceB);
      expect(bodyA).toContain('echo 1');
      const csp = a.headers.get('content-security-policy')!;
      expect(csp).toContain(`script-src 'nonce-${nonceA}'`);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("connect-src 'self'");
      // images and media: only this origin and embedded data: images (a report with its pictures inline); never a remote address
      expect(csp).toContain("img-src data: 'self'");
      expect(csp).toContain("media-src 'self'");
      expect(csp).not.toMatch(/img-src[^;]*(https?:|\*)/);
      expect(a.headers.get('cache-control')).toBe('private, no-store');
      expect(a.headers.get('x-content-type-options')).toBe('nosniff');
      // another path, another method, the API without a token: as before
      expect((await fetch(`${endpoint}/secret`)).status).toBe(401);
      expect((await fetch(`${endpoint}/`, { method: 'POST', body: '{}' })).status).toBe(401);
      expect((await fetch(`${endpoint}/api/echo/v1/get`, { method: 'POST', body: '{}' })).status).toBe(401);
    });
  });

  it('refuses a page request whose Host header names another address, and serves no page when none is given', async () => {
    await withPage(async (_endpoint, port) => {
      const status = await new Promise<number>((resolve, reject) => {
        const s = connect(port, '127.0.0.1', () => s.write('GET / HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n'));
        let data = '';
        s.on('data', (d) => (data += d));
        s.on('end', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(data)![1])));
        s.on('error', reject);
      });
      expect(status).toBe(403);
    });
    await withServer(async (endpoint) => expect((await fetch(`${endpoint}/`)).status).toBe(401));
  });

  it('a malformed request path without the token is refused with 401, with or without pages, and never with an error', async () => {
    const raw = (port: number, line: string) =>
      new Promise<number>((resolve, reject) => {
        const s = connect(port, '127.0.0.1', () => s.write(`${line} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
        let data = '';
        s.on('data', (d) => (data += d));
        s.on('end', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(data)![1])));
        s.on('error', reject);
      });
    await withPage(async (_e, port) => {
      for (const target of ['GET //', 'POST //']) expect(await raw(port, target)).toBe(401);
    });
    const server = await listen();
    try {
      const port = Number(new URL(server.endpoint).port);
      for (const target of ['GET //', 'POST //']) expect(await raw(port, target)).toBe(401);
    } finally {
      await server.close();
    }
  });

  it('a malformed request path with the token is refused with 400 by the handler (the BadRequest body), and a bad percent-encoding too', async () => {
    // Explicit CRLF: with bare LF Node would refuse the request itself with its own empty 400 and the handler would never be reached.
    const raw = (port: number, line: string) =>
      new Promise<{ status: number; body: string }>((resolve, reject) => {
        const s = connect(port, '127.0.0.1', () => s.write(`${line} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`));
        let data = '';
        s.on('data', (d) => (data += d));
        s.on('end', () => resolve({ status: Number(/^HTTP\/1\.1 (\d+)/.exec(data)![1]), body: data.split('\r\n\r\n')[1] ?? '' }));
        s.on('error', reject);
      });
    await withPage(async (_e, port) => {
      for (const target of ['GET //', 'POST //', 'POST /api/%E0%A4%A/v1/get']) {
        const r = await raw(port, target);
        expect([target, r.status]).toEqual([target, 400]);
        expect(JSON.parse(r.body)).toMatchObject({ ok: false, error: { name: 'BadRequest' } });
      }
    });
  });
});

describe('http transport: documents in a frame', () => {
  const frames = { read: async (key: string) => (key === 'doc:1' ? '<p>one</p>' : key === 'doc:links' ? { html: '<p>links</p>', opensLinks: true as const } : null) };
  const withFrames = async <T>(fn: (endpoint: string) => Promise<T>): Promise<T> => {
    const server = await listenHttp({ bind: '127.0.0.1', port: 0, env, contractMajor, frames }, service());
    try {
      return await fn(server.endpoint);
    } finally {
      await server.close();
    }
  };
  const ticket = (endpoint: string, key: unknown, token: string | null = TOKEN) =>
    fetch(`${endpoint}/frame-ticket`, { method: 'POST', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, body: JSON.stringify({ key }) });

  it('gives a signed address to the holder of the token and serves the document at it, with a policy of its own', async () => {
    await withFrames(async (endpoint) => {
      const { res } = (await (await ticket(endpoint, 'doc:1')).json()) as { res: { url: string } };
      const r = await fetch(`${endpoint}${res.url}`);
      expect(r.status).toBe(200);
      expect(await r.text()).toBe('<p>one</p>');
      const csp = r.headers.get('content-security-policy')!;
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("style-src 'unsafe-inline'");
      expect(csp).toMatch(/(^|; )sandbox$/);
      expect(csp).not.toMatch(/script-src|connect-src/);
      expect(r.headers.get('x-content-type-options')).toBe('nosniff');
      expect(r.headers.get('referrer-policy')).toBe('no-referrer');
      // only a document that says its links are made for it may open a tab, and nothing else changes
      const links = (await (await ticket(endpoint, 'doc:links')).json()) as { res: { url: string } };
      const l = await fetch(`${endpoint}${links.res.url}`);
      expect(await l.text()).toBe('<p>links</p>');
      expect(l.headers.get('content-security-policy')).toBe(`${csp} allow-popups allow-popups-to-escape-sandbox`);
    });
  });

  it('refuses a ticket without the token or with a bad key, and an address that was changed, has expired, or names a document that is not there', async () => {
    await withFrames(async (endpoint) => {
      expect((await ticket(endpoint, 'doc:1', null)).status).toBe(401);
      expect((await ticket(endpoint, 'doc:1', 'wrong-wrong-wrong-wrong-wrong-wrong')).status).toBe(401);
      expect((await ticket(endpoint, 5)).status).toBe(400);
      expect((await ticket(endpoint, 'x'.repeat(301))).status).toBe(400);
      const { res } = (await (await ticket(endpoint, 'doc:1')).json()) as { res: { url: string } };
      const u = new URL(`${endpoint}${res.url}`);
      for (const [name, value] of [['k', 'doc:2'], ['e', String(Number(u.searchParams.get('e')) + 1)], ['s', 'AAAA']] as const) {
        const c = new URL(u);
        c.searchParams.set(name, value);
        expect((await fetch(c)).status, name).toBe(403);
      }
      const gone = (await (await ticket(endpoint, 'doc:2')).json()) as { res: { url: string } };
      expect((await fetch(`${endpoint}${gone.res.url}`)).status).toBe(404);
      expect((await fetch(`${endpoint}/frame`)).status).toBe(403);
    });
  });

  it('serves no frame route when no document source is given', async () => {
    await withServer(async (endpoint) => {
      expect((await fetch(`${endpoint}/frame`)).status).toBe(401);
      expect((await ticket(endpoint, 'doc:1')).status).toBe(404);
    });
  });

  it('the body limit is 1 MiB for every call but the one that carries a report', () => {
    expect(bodyLimit('ledger', 'addInbox')).toBe(1024 * 1024);
    expect(bodyLimit('server', 'reportDocument')).toBe(1024 * 1024);
    expect(bodyLimit('server', 'reportAttach')).toBe(REPORT_ATTACH_BODY_MAX_BYTES);
    expect(REPORT_ATTACH_BODY_MAX_BYTES).toBeGreaterThan(REPORT_HTML_MAX_BYTES * 6);
  });
});
