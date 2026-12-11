import { afterEach, describe, expect, it, vi } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import type { RunSpec } from '@kimbiseo/contracts';
import { classify, create, manifest, parseLines } from '@kimbiseo/provider-anthropic-api';
import { parseRunnerArgs, runRequest } from '@kimbiseo/provider-anthropic-api/runner';

const spec: RunSpec = {
  prompt: 'say hello',
  cwd: '/work',
  model: 'claude-test',
  profile: 'worker-small',
  guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] },
  timeoutSec: 60,
  runId: 'r1',
};
const SECRET = 'sk-test-secret-value';
const make = (options: Record<string, unknown> = {}) => create({ id: 'x', options, clock: systemClock, logger: nullLogger });

afterEach(() => vi.unstubAllEnvs());

describe('provider-anthropic-api: command', () => {
  it('declares the contract it can keep', () => {
    expect(manifest.capabilities).toMatchObject({ sessionId: false, resume: false, hooks: 'none', structuredOutput: 'validated' });
    expect(manifest.capabilities.enforces.allowModels).toBe(true);
  });

  it('builds a runner command with the prompt on stdin and no key value anywhere in it', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', SECRET);
    vi.stubEnv('PROXY_TEAM', 'team-value-1');
    const c = make({ baseUrl: 'https://proxy.example/anthropic', headers: { 'x-team': 'PROXY_TEAM' }, authHeader: 'bearer' }).command(spec);
    expect(c.stdin).toBe('say hello');
    expect(c.args).toEqual(expect.arrayContaining(['--base-url', 'https://proxy.example/anthropic', '--model', 'claude-test', '--key-env', 'ANTHROPIC_API_KEY', '--header', 'x-team=PROXY_TEAM', '--auth-header', 'bearer']));
    expect(JSON.stringify(c)).not.toContain(SECRET);
    expect(JSON.stringify(c)).not.toContain('team-value-1');
    expect(c.env).toEqual({});
  });

  it('refuses a missing key without printing the reference', () => {
    expect(() => make({ keyEnv: 'MY_MISSING_KEY' }).command(spec)).toThrow(/keyEnv is not set/);
    vi.stubEnv('ANTHROPIC_API_KEY', SECRET);
    expect(() => make({ headers: { 'x-a': 'MISSING_HDR' } }).command(spec)).toThrow(/header x-a is not set/);
  });

  it('refuses unsafe or unsupported settings instead of dropping them', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', SECRET);
    expect(() => make({ baseUrl: 'http://proxy.example' }).command(spec)).toThrow(/without encryption/);
    expect(() => make({ baseUrl: 'http://127.0.0.1:9' }).command(spec)).not.toThrow();
    expect(() => make({ baseUrl: 'http://proxy.example', allowInsecureHttp: true }).command(spec)).not.toThrow();
    const withCredentials = new URL('https://proxy.example'); withCredentials.username = 'user'; withCredentials.password = 'pw';
    expect(() => make({ baseUrl: withCredentials.href }).command(spec)).toThrow(/credentials/);
    expect(() => make({ keyEnv: SECRET }).command(spec)).toThrow(/not a key/);
    // a key typed in place of a variable name that looks like a name must still not be printed
    vi.stubEnv('ANTHROPIC_API_KEY', 'x');
    try {
      make({ keyEnv: 'sk_looks_like_a_name' }).command(spec);
      expect.unreachable();
    } catch (e) {
      expect((e as Error).message).not.toContain('sk_looks_like_a_name');
    }
    expect(() => make({ baseUrl: 'https://proxy.example/?api_key=abc' }).command(spec)).toThrow(/query/);
    expect(() => make({ headers: { Authorization: 'MY_VAR' } }).command(spec)).toThrow(/sets itself/);
    expect(() => make({ maxTokens: 'many' }).command(spec)).toThrow(/maxTokens/);
    expect(() => make().command({ ...spec, resumeSessionId: 'abc' })).toThrow(/resume/);
    expect(() => make().command({ ...spec, guards: { ...spec.guards, hooks: ['h'] } })).toThrow(/cannot enforce/);
    expect(() => make().command({ ...spec, guards: { ...spec.guards, allowModels: ['other'] } })).toThrow(/allowed model list/);
    expect(() => make().command({ ...spec, model: 'default' })).toThrow(/defaultModel/);
    expect(make({ defaultModel: 'm1' }).command({ ...spec, model: 'default' }).args).toEqual(expect.arrayContaining(['--model', 'm1']));
    expect(() => make().command({ ...spec, context: { tools: ['Bash'] } })).toThrow(/no tools/);
    expect(() => make().command({ ...spec, context: { tools: [], skills: 'none', mcp: 'none' } })).not.toThrow();
  });
});

describe('provider-anthropic-api: parse and classify', () => {
  const ok = [
    JSON.stringify({ type: 'start', model: 'claude-real' }),
    JSON.stringify({ type: 'text', text: 'Hel' }),
    JSON.stringify({ type: 'text', text: 'lo {"b":2}' }),
    JSON.stringify({ type: 'result', model: 'claude-real', stopReason: 'end_turn', usage: { input: 10, cacheRead: 200, cacheWrite: 5, output: 30 } }),
  ].join('\n');

  it('parses text, the reported model and usage with the cached input kept apart', () => {
    expect(parseLines(ok, '', 0)).toEqual({ text: 'Hello {"b":2}', modelsUsed: ['claude-real'], usage: { input: 15, cachedInput: 200, output: 30 }, structured: { b: 2 } });
  });

  it('maps HTTP status to the error class', () => {
    const err = (status: number, message = 'x') => classify(parseLines(JSON.stringify({ type: 'error', status, message }), '', 1), 1).class;
    expect(err(429)).toBe('rate');
    expect(err(401)).toBe('auth');
    expect(err(403)).toBe('auth');
    expect(err(500)).toBe('api');
    expect(err(529)).toBe('api');
    expect(err(400, 'Your credit balance is too low')).toBe('quota');
    expect(err(400, 'bad request')).toBe('crash');
    expect(err(500, 'permission check failed')).toBe('api');
    expect(err(429, 'usage limit reached')).toBe('rate');
    expect(classify(parseLines(ok, '', 0), 0).class).toBe('none');
  });
});

const sse = (events: Array<Record<string, unknown>>): Response => {
  const body = events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
};
const good = (model = 'claude-real') => [
  { type: 'message_start', message: { model, usage: { input_tokens: 12, cache_read_input_tokens: 100, output_tokens: 1 } } },
  { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Hi ' } },
  { type: 'content_block_delta', delta: { type: 'text_delta', text: 'there' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } },
  { type: 'message_stop' },
];
const run = async (fetchImpl: typeof fetch, env: Record<string, string | undefined> = { K: SECRET }, argv: string[] = []) => {
  const lines: Array<Record<string, unknown>> = [];
  const code = await runRequest(parseRunnerArgs(['--base-url', 'https://api.test', '--model', 'm', '--key-env', 'K', ...argv]), 'prompt', { env, fetch: fetchImpl, emit: (l) => lines.push(l) });
  return { code, lines };
};

describe('provider-anthropic-api: runner with a fake fetch', () => {
  it('sends one streaming request and writes text, the model and usage as lines', async () => {
    const seen: { url?: string; headers?: Record<string, string>; body?: Record<string, unknown> } = {};
    const f = (async (url: string, init: RequestInit) => {
      seen.url = url;
      seen.headers = init.headers as Record<string, string>;
      seen.body = JSON.parse(init.body as string) as Record<string, unknown>;
      return sse(good());
    }) as unknown as typeof fetch;
    const { code, lines } = await run(f, { K: SECRET, H: 'hv' }, ['--header', 'x-team=H']);
    expect(code).toBe(0);
    expect(seen.url).toBe('https://api.test/v1/messages');
    expect(seen.headers).toMatchObject({ 'x-api-key': SECRET, 'x-team': 'hv', 'anthropic-version': '2023-06-01' });
    expect(seen.body).toMatchObject({ model: 'm', stream: true, messages: [{ role: 'user', content: 'prompt' }] });
    const parsed = parseLines(lines.map((l) => JSON.stringify(l)).join('\n'), '', 0);
    expect(parsed).toMatchObject({ text: 'Hi there', modelsUsed: ['claude-real'], usage: { input: 12, cachedInput: 100, output: 7 } });
    expect(JSON.stringify(lines)).not.toContain(SECRET);
  });

  it('uses a bearer header and a /v1 base address as asked', async () => {
    let seen: { url?: string; auth?: string } = {};
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, auth: (init.headers as Record<string, string>).authorization };
      return sse(good());
    }) as unknown as typeof fetch;
    await runRequest(parseRunnerArgs(['--base-url', 'https://p.test/v1/', '--model', 'm', '--key-env', 'K', '--auth-header', 'bearer']), 'p', { env: { K: SECRET }, fetch: f, emit: () => {} });
    expect(seen).toEqual({ url: 'https://p.test/v1/messages', auth: `Bearer ${SECRET}` });
  });

  it('reports a changed model name from a proxy as the model that ran', async () => {
    const { lines } = await run((async () => sse(good('proxy-swapped'))) as unknown as typeof fetch);
    expect(parseLines(lines.map((l) => JSON.stringify(l)).join('\n'), '', 0).modelsUsed).toEqual(['proxy-swapped']);
  });

  it('turns HTTP errors into an error line with the status, and never echoes the key', async () => {
    const body = JSON.stringify({ error: { type: 'authentication_error', message: `invalid key ${SECRET}` } });
    const { code, lines } = await run((async () => new Response(body, { status: 401 })) as unknown as typeof fetch);
    expect(code).toBe(1);
    expect(lines).toEqual([{ type: 'error', status: 401, message: 'authentication_error: invalid key [redacted]' }]);
    expect(JSON.stringify(lines)).not.toContain(SECRET);
  });

  it('reports a network failure, an in-stream overload and a cut stream as failures', async () => {
    const net = await run((async () => { throw new Error(`connect refused ${SECRET}`); }) as unknown as typeof fetch);
    expect(net.code).toBe(1);
    expect(JSON.stringify(net.lines)).not.toContain(SECRET);
    const over = await run((async () => sse([...good().slice(0, 2), { type: 'error', error: { type: 'overloaded_error', message: 'busy' } }])) as unknown as typeof fetch);
    expect(over.lines.at(-1)).toMatchObject({ type: 'error', status: 529 });
    const cut = await run((async () => sse(good().slice(0, 3))) as unknown as typeof fetch);
    expect(cut.code).toBe(1);
    expect(cut.lines.at(-1)).toMatchObject({ type: 'error', message: expect.stringMatching(/ended before/) });
  });

  it('asks for no redirects, fails a response that names no model, and refuses a key a header cannot carry', async () => {
    let redirect: RequestInit['redirect'];
    await run((async (_u: string, init: RequestInit) => {
      redirect = init.redirect;
      return sse(good());
    }) as unknown as typeof fetch);
    expect(redirect).toBe('error');
    const noModel = good().map((e) => (e.type === 'message_start' ? { ...e, message: { usage: { input_tokens: 1 } } } : e));
    const nm = await run((async () => sse(noModel)) as unknown as typeof fetch);
    expect(nm.code).toBe(1);
    expect(nm.lines.at(-1)).toMatchObject({ type: 'error', message: expect.stringMatching(/did not report the model/) });
    const f = vi.fn();
    const bad = await run(f as unknown as typeof fetch, { K: ' sk-a\nb ' });
    expect(bad.code).toBe(1);
    expect(f).not.toHaveBeenCalled();
    expect(JSON.stringify(bad.lines)).not.toContain('sk-a');
  });

  it('fails clearly when the server answers with plain JSON instead of a stream', async () => {
    const { code, lines } = await run((async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch);
    expect(code).toBe(1);
    expect(lines.at(-1)).toMatchObject({ type: 'error', message: expect.stringMatching(/did not stream/) });
  });

  it('stops at once when the key variable is empty', async () => {
    const f = vi.fn();
    const { code, lines } = await run(f as unknown as typeof fetch, {});
    expect(code).toBe(1);
    expect(f).not.toHaveBeenCalled();
    expect(lines[0]).toMatchObject({ message: expect.stringContaining('is not set') });
  });
});
