import { describe, expect, it } from 'vitest';
import type { SecretResolver } from '@kimbiseo/contracts';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';
import { create } from '../src/index.js';

// The webhook channel against a scripted fetch: no network, and secrets come only from the resolver.

const secrets = (m: Record<string, string>): SecretResolver => ({ resolve: async (n) => m[n] });

function fakeFetch(answer: () => Promise<Response> | Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return answer();
  }) as unknown as typeof fetch;
  return { f, calls };
}

describe('channel-webhook', () => {
  it('posts the message as JSON with the secret header; the address may come from a secret reference', async () => {
    const { f, calls } = fakeFetch(() => new Response(null, { status: 204 }));
    const ch = await create().open({ id: 'hook', options: { url: { env: 'HOOK_URL' }, headers: { authorization: { env: 'HOOK_TOKEN' } }, fetch: f }, secrets: secrets({ HOOK_URL: 'https://example.invalid/h?k=1', HOOK_TOKEN: 'Bearer t' }) });
    expect(ch.capabilities).toEqual({ mode: 'send-only', interactive: false, dedupe: true });
    expect(ch.onInbound).toBeUndefined();
    expect(await ch.send({ dedupeKey: '7:hook', text: 'Done', taskId: 'a', options: ['x'] })).toEqual({ ok: true });
    expect(calls[0]!.url).toBe('https://example.invalid/h?k=1');
    expect(calls[0]!.init).toMatchObject({ method: 'POST', redirect: 'error', headers: { authorization: 'Bearer t', 'content-type': 'application/json' } });
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ dedupeKey: '7:hook', text: 'Done', taskId: 'a', options: ['x'] });
  });

  it('refuses plain http to another host, a plain header value, an unset secret and a missing url', async () => {
    const open = (options: Record<string, unknown>, s: Record<string, string> = {}) => create().open({ id: 'hook', options, secrets: secrets(s) });
    await expect(open({ url: 'http://example.invalid/h' })).rejects.toThrow(/https/);
    await expect(open({ url: 'https://example.invalid/h?token=1' })).rejects.toThrow(/secret reference/);
    await expect(open({ url: { env: 'U' }, headers: { authorization: 'Bearer plain' } }, { U: 'https://example.invalid' })).rejects.toThrow(/secret reference/);
    await expect(open({ url: { env: 'U' }, headers: { authorization: { env: 'UNSET' } } }, { U: 'https://example.invalid' })).rejects.toThrow(/not set/);
    await expect(open({})).rejects.toThrow(/give url/);
    await expect(open({ url: { env: 'UNSET' } })).rejects.toThrow(/give url/);
    await expect(open({ url: 'http://127.0.0.1:9/h' })).resolves.toBeTruthy();
  });

  it('5xx and 429 are retryable, 4xx is not; a failed connection names no address', async () => {
    let status = 503;
    const { f } = fakeFetch(() => new Response('', { status }));
    const ch = await create().open({ id: 'hook', options: { url: { env: 'U' }, fetch: f }, secrets: secrets({ U: 'https://example.invalid/secret-token' }) });
    expect(await ch.send({ dedupeKey: 'k', text: 't' })).toMatchObject({ ok: false, retryable: true });
    status = 429;
    expect(await ch.send({ dedupeKey: 'k', text: 't' })).toMatchObject({ ok: false, retryable: true });
    status = 400;
    expect(await ch.send({ dedupeKey: 'k', text: 't' })).toMatchObject({ ok: false, retryable: false });
    const broken = fakeFetch(() => {
      throw new TypeError('fetch failed https://example.invalid/secret-token');
    });
    const ch2 = await create().open({ id: 'hook', options: { url: { env: 'U' }, fetch: broken.f }, secrets: secrets({ U: 'https://example.invalid/secret-token' }) });
    const r = await ch2.send({ dedupeKey: 'k', text: 't' });
    expect(r).toEqual({ ok: false, retryable: true, error: 'could not connect' });
  });

  it('passes the channel conformance suite', async () => {
    const reg = await createTestRegistry({ plugins: [{ id: 'channel-webhook', package: '@kimbiseo/channel-webhook' }] });
    const results = await runConformance(reg, 'channel-webhook');
    expect(results.length).toBeGreaterThan(0);
    expect(results.filter((r) => r.status === 'fail')).toEqual([]);
  });
});
