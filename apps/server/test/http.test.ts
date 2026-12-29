import { runInNewContext } from 'node:vm';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { client, contractMajors, ledgerContract, resourcesContract, serverContract } from '@kimbiseo/contracts';
import { ConfigError } from '@kimbiseo/contracts';
import { createHost } from '@kimbiseo/host';
import { startServer } from '@kimbiseo/server';
import type { RunningServer } from '@kimbiseo/server';
import { createTestRegistry } from '@kimbiseo/sdk/testing';
import { makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

const TOKEN = 'a-long-enough-server-http-token-123';
const MODULES = ['ledger', 'dispatcher', 'sessions', 'resources', 'tokens', 'tracker', 'notify', 'trace', 'health', 'hookd'];

const homes: TestHome[] = [];
const servers: RunningServer[] = [];
const registryCache = new Map<string, Awaited<ReturnType<typeof createTestRegistry>>>();
const testRegistry = async (plugins: Array<{ id: string; package: string }>) => {
  const key = plugins.map((p) => `${p.id}:${p.package}`).sort().join('|');
  let registry = registryCache.get(key);
  if (!registry) { registry = await createTestRegistry({ plugins }); registryCache.set(key, registry); }
  return registry;
};
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop().catch(() => undefined);
  for (const h of homes.splice(0)) h.cleanup();
});

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

function withTopology(home: TestHome, listen: Record<string, string> | undefined): void {
  const body = { schemaVersion: 1, hosts: { main: { modules: MODULES, ...(listen ? { listen } : {}) } } };
  mkdirSync(join(home.home, 'config'), { recursive: true });
  writeFileSync(join(home.home, 'config', 'kimbiseo.topology.json'), JSON.stringify(body));
}

const start = async (home: TestHome, env: NodeJS.ProcessEnv = home.env) => {
  const server = await startServer({ home: home.home, env, idleTickMs: 60_000, minRoundGapMs: 20 });
  servers.push(server);
  return server;
};

const reachable = (port: number) => fetch(`http://127.0.0.1:${port}/api/server/v1/info`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '{}', signal: AbortSignal.timeout(3000) }).then(
  () => true,
  () => false,
);

describe('server and the http transport: on only when the placement file says so', () => {
  it('opens nothing without a placement file, or with one that has no listen.http', async () => {
    const port = await freePort();
    const none = makeHome();
    homes.push(none);
    await start(none, { ...none.env, KIM_HTTP_TOKEN: TOKEN });
    expect(await reachable(port)).toBe(false);

    const noListen = makeHome();
    homes.push(noListen);
    withTopology(noListen, undefined);
    const s = await start(noListen, { ...noListen.env, KIM_HTTP_TOKEN: TOKEN });
    expect(await reachable(port)).toBe(false);
    await s.stop();
  });

  it('listens when listen.http is set, serves the server module with the token, and stops listening at stop', async () => {
    const port = await freePort();
    const home = makeHome();
    homes.push(home);
    withTopology(home, { http: `127.0.0.1:${port}`, httpTokenEnv: 'MY_KIM_TOKEN' });
    const server = await start(home, { ...home.env, MY_KIM_TOKEN: TOKEN });
    const registry = await testRegistry([{ id: 'http', package: '@kimbiseo/transport-http' }]);
    const kit = (await registry.openTransport('http')).kit;
    const remote = await (kit.dial as NonNullable<typeof kit.dial>)({ endpoint: `http://127.0.0.1:${port}`, token: TOKEN, contractMajor: contractMajors([serverContract]) });
    expect((await client(serverContract, remote).info({})).pid).toBe(process.pid);
    expect((await fetch(`http://127.0.0.1:${port}/api/server/v1/info`, { method: 'POST', body: '{}' })).status).toBe(401);
    // the path carries the contract major: ledger is 2.x
    const post = (path: string) => fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: '{}' }).then((r) => r.status);
    expect(await post('/api/ledger/v1/get')).toBe(404);
    expect(await post('/api/ledger/v2/get')).not.toBe(404);
    await remote.close();
    await server.stop();
    expect(await reachable(port)).toBe(false);
  });

  it('V24 over http: the owner token sets a priority as the user whatever actor the body names, and the note names the principal', async () => {
    const port = await freePort();
    const home = makeHome();
    homes.push(home);
    withTopology(home, { http: `127.0.0.1:${port}`, httpTokenEnv: 'MY_KIM_TOKEN' });
    const server = await start(home, { ...home.env, MY_KIM_TOKEN: TOKEN });
    const post = async (op: string, body: unknown) => {
      const r = await fetch(`http://127.0.0.1:${port}/api/ledger/v2/${op}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return (await r.json()) as { ok: boolean; res: any };
    };
    const made = await post('create', { commandId: 'c1', title: 'rank me', actor: 'user', ack: 'auto', state: 'ready' });
    const id = made.res.id as string;
    const r = await post('setPriority', { commandId: 'p1', taskId: id, actor: 'dispatcher', priority: 910, reason: 'owner says so' });
    expect(r.res).toMatchObject({ ok: true, priority: { from: 500, to: 910 } });
    expect((await post('get', { id })).res).toMatchObject({ priority: 910 });
    expect((await post('thread', { taskId: id })).res.map((e: { by: string; text: string }) => [e.by, e.text])).toEqual([['user', 'priority 500 -> 910: owner says so']]);
    await server.stop();
  }, 150_000);

  it('refuses to start, before any round or socket, when the placement asks for a wildcard or public bind or the token is missing', async () => {
    for (const http of ['0.0.0.0:8787', '8.8.8.8:8787']) {
      const home = makeHome();
      homes.push(home);
      withTopology(home, { http });
      await expect(startServer({ home: home.home, env: { ...home.env, KIM_HTTP_TOKEN: TOKEN }, minRoundGapMs: 20 })).rejects.toBeInstanceOf(ConfigError);
    }
    const home = makeHome();
    homes.push(home);
    withTopology(home, { http: `127.0.0.1:${await freePort()}` });
    const env = { ...home.env };
    delete env.KIM_HTTP_TOKEN;
    await expect(startServer({ home: home.home, env, minRoundGapMs: 20 })).rejects.toThrow(/without a token/);
  }, 150_000);

  it('refuses to start, and runs no round, when the http plugin is switched off in the plugin list', async () => {
    const home = makeHome();
    homes.push(home);
    const pluginsFile = join(home.home, 'config', 'plugins.json');
    const plugins = JSON.parse(readFileSync(pluginsFile, 'utf8')) as { plugins: unknown[] };
    plugins.plugins.push({ id: 'http', slot: 'transport', package: '@kimbiseo/transport-http', enabled: false });
    writeFileSync(pluginsFile, JSON.stringify(plugins));
    withTopology(home, { http: `127.0.0.1:${await freePort()}` });
    let rounds = 0;
    await expect(startServer({ home: home.home, env: { ...home.env, KIM_HTTP_TOKEN: TOKEN }, minRoundGapMs: 20, onRoundDone: () => void rounds++ })).rejects.toThrow(/no transport plugin with id http/);
    expect(rounds).toBe(0);
    // the same home with the plugin on starts, and the first round runs: the zero above is not because rounds never count
    writeFileSync(pluginsFile, JSON.stringify({ plugins: plugins.plugins.slice(0, -1) }));
    const server = await startServer({ home: home.home, env: { ...home.env, KIM_HTTP_TOKEN: TOKEN }, idleTickMs: 60_000, minRoundGapMs: 20, onRoundDone: () => void rounds++ });
    servers.push(server);
    expect(rounds).toBeGreaterThan(0);
  }, 150_000);
});

describe('the chat page of the http entrance (CH3)', () => {
  type Core = {
    call(op: string, req: unknown): Promise<any>;
    send(text: string, taskId: string | null, commandId?: string): Promise<any>;
    answerFor(ask: unknown, typed: string, reason?: string, own?: boolean): { ok: boolean; answer?: object };
    load(): Promise<any>;
  };

  it('is served at / without a token, and its script writes the same entry as the command line, shows a question, and one press writes one V14 answer', async () => {
    const port = await freePort();
    const home = makeHome();
    homes.push(home);
    // the entries stay new: no judgment run is started in the background of this test
    const pluginsFile = join(home.home, 'config', 'plugins.json');
    const plugins = JSON.parse(readFileSync(pluginsFile, 'utf8')) as { plugins: Array<Record<string, unknown>> };
    plugins.plugins.push({ id: 'judgment-llm', enabled: false });
    writeFileSync(pluginsFile, JSON.stringify(plugins));
    // A running task is settled by a live server's rounds (it has no real run), so the question is seeded before the server starts: the task
    // ends the seed waiting with an open question, a state no round touches.
    const host = await createHost({ home: home.home, env: home.env });
    let taskId = '';
    try {
      const created = await host.ledger.create({ commandId: 'seed', title: 'say hello', body: { prompt: 'say hello' }, lane: 'fast', actor: 'user', ack: 'auto' });
      if (!created.ok) throw new Error('seed refused');
      taskId = created.id;
      const started = await host.ledger.transition({ commandId: 'seed-start', taskId, event: 'run-start', rev: 1, actor: 'dispatcher', evidence: { runId: 'run-seed' } });
      if (!started.ok) throw new Error(`seed start refused: ${started.reason}`);
      const t = await host.ledger.get({ id: taskId });
      const asked = await host.ledger.transition({
        commandId: 'seed-ask',
        taskId,
        event: 'run-end:ask',
        rev: t!.rev,
        actor: 'dispatcher',
        evidence: { runId: 'run-seed', ask: { kind: 'direction', subject: 'which-way', question: 'Which way?', options: ['a', 'b'] } },
      });
      if (!asked.ok) throw new Error(`seed ask refused: ${asked.reason}`);
    } finally {
      await host.close();
    }
    withTopology(home, { http: `127.0.0.1:${port}`, httpTokenEnv: 'MY_KIM_TOKEN' });
    await start(home, { ...home.env, MY_KIM_TOKEN: TOKEN });
    const base = `http://127.0.0.1:${port}`;

    const page = await fetch(`${base}/`);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("connect-src 'self'");
    const html = await page.text();
    const major = Number(/KIM_LEDGER_MAJOR = (\d+);/.exec(html)![1]);
    expect(major).toBeGreaterThan(0);

    // the page's own script, run against the real server: the same calls the browser makes (no document here, so only the core is built)
    const scripts = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    const root: Record<string, unknown> = {};
    for (const s of scripts) runInNewContext(s, { window: root }, { timeout: 5000 });
    const make = (token: string): Core =>
      (root.KimChat as { makeCore(env: unknown): Core }).makeCore({ fetch: (p: string, i: RequestInit) => fetch(`${base}${p}`, i), token, major, now: Date.now, random: Math.random });
    const core = make(TOKEN);

    // the same entry as the command line writes: an inbox row by the user on the cli channel, status new
    const entry = (text: string, commandId: string) => core.call('addInbox', { commandId, by: 'user', text, channel: 'cli' }) as Promise<{ ok: boolean; id: string }>; // the body that the page sends (requests.test.ts)
    const sent = await entry('please add a retry', 'web:first');
    expect(sent).toMatchObject({ ok: true });
    const viaCli = await core.call('addInbox', { commandId: 'cli-like', by: 'user', text: 'please add a retry', channel: 'cli' });
    const rows = (await core.call('inbox', { statuses: ['new'] })) as Array<{ id: string; by: string; text: string; channel: string; status: string }>;
    const shape = (r: { by: string; text: string; channel: string; status: string }) => ({ by: r.by, text: r.text, channel: r.channel, status: r.status });
    expect(shape(rows.find((r) => r.id === sent.id)!)).toEqual(shape(rows.find((r) => r.id === viaCli.id)!));
    // the same command id writes nothing more, and the page can ask whether it is stored
    expect(await core.call('commandStored', { commandId: 'web:fixed' })).toEqual({ stored: false });
    await entry('once', 'web:fixed');
    await entry('once', 'web:fixed');
    expect(await core.call('commandStored', { commandId: 'web:fixed' })).toEqual({ stored: true });
    expect(((await core.call('inbox', { statuses: ['new'] })) as Array<{ text: string }>).filter((r) => r.text === 'once')).toHaveLength(1);

    // the task with the open question was seeded before the server started: shown, one press answers, a second press writes nothing
    const state = await core.load();
    expect(state.questions).toHaveLength(1);
    expect(state.questions[0]).toMatchObject({ question: 'Which way?', options: ['a', 'b'] });
    expect(state.waiting.map((w: { text: string }) => w.text)).toContain('please add a retry');
    expect(Object.values(state.tasks).flat().map((x: any) => x.id)).toContain(taskId);
    const press = (choice: string, commandId: string) => core.call('answerTodo', { commandId, actor: 'user', itemId: `ask:${(state.questions[0] as { id: string }).id}`, choice });
    expect(await press('b', 'web:1')).toMatchObject({ ok: true, state: 'ready' });
    expect(await press('b', 'web:1')).toMatchObject({ ok: true }); // the same request again
    expect(await press('b', 'web:2')).toMatchObject({ ok: false, reason: 'not-open' }); // the second press
    expect(await press('a', 'web:3')).toMatchObject({ ok: false, reason: 'not-open' });
    const transitions = (await core.call('transitions', { taskId })) as Array<{ rule: string }>;
    expect(transitions.filter((r) => r.rule === 'V14')).toHaveLength(1);
    expect((await core.call('asks', { taskId }))[0]).toMatchObject({ status: 'answered', answer: { choice: 'b' }, answeredBy: 'user' });

    // a wrong token is refused by the same API
    await expect(make('wrong-token-wrong-token-wrong-token').load()).rejects.toThrow();
  }, 150_000);

  /** A server over a home with one open question for each list of options, and the script of its page. */
  async function pageWithQuestions(lists: string[][]): Promise<{ core: Core; root: any }> {
    const port = await freePort();
    const home = makeHome();
    homes.push(home);
    const host = await createHost({ home: home.home, env: home.env });
    try {
      for (const [i, options] of lists.entries()) {
        const made = await host.ledger.create({ commandId: `seed-${i}`, title: `question ${i}`, body: { prompt: 'x' }, lane: 'fast', actor: 'user', ack: 'auto' });
        if (!made.ok) throw new Error('seed refused');
        const started = await host.ledger.transition({ commandId: `start-${i}`, taskId: made.id, event: 'run-start', rev: 1, actor: 'dispatcher', evidence: { runId: `run-${i}` } });
        if (!started.ok) throw new Error(`seed start refused: ${started.reason}`);
        const t = await host.ledger.get({ id: made.id });
        const asked = await host.ledger.transition({ commandId: `ask-${i}`, taskId: made.id, event: 'run-end:ask', rev: t!.rev, actor: 'dispatcher', evidence: { runId: `run-${i}`, ask: { kind: 'direction', subject: `s${i}`, question: `Which way ${i}?`, options } } });
        if (!asked.ok) throw new Error(`seed ask refused: ${asked.reason}`);
      }
    } finally {
      await host.close();
    }
    withTopology(home, { http: `127.0.0.1:${port}`, httpTokenEnv: 'MY_KIM_TOKEN' });
    await start(home, { ...home.env, MY_KIM_TOKEN: TOKEN });
    const base = `http://127.0.0.1:${port}`;
    const html = await (await fetch(`${base}/`)).text();
    const major = Number(/KIM_LEDGER_MAJOR = (\d+);/.exec(html)![1]);
    const root: any = {};
    for (const m of html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)) runInNewContext(m[1]!, { window: root }, { timeout: 5000 });
    return { core: root.KimChat.makeCore({ fetch: (p: string, i: RequestInit) => fetch(`${base}${p}`, i), token: TOKEN, major, now: Date.now, random: Math.random }), root };
  }

  it('the ledger stores the option of the pressed button, also when the option is a number', async () => {
    const { core } = await pageWithQuestions([['A', '1'], ['2', '1']]);
    const asks = (await core.load()).questions as Array<{ id: string; taskId: string; options: string[] }>;
    expect(asks).toHaveLength(2);
    for (const a of asks) {
      expect(await core.call('answerTodo', { commandId: `web:${a.id}`, actor: 'user', itemId: `ask:${a.id}`, ...core.answerFor(a, '1').answer })).toMatchObject({ ok: true });
      expect((await core.call('asks', { taskId: a.taskId }))[0]).toMatchObject({ options: a.options, status: 'answered', answer: { choice: '1' }, answeredBy: 'user' });
    }
  }, 150_000);

  it('on the to-do page each press is judged by what is there now: another option is refused and what stands is known (question, notice, decision); a question goes back to the one it was handed to first', async () => {
    const { core, root } = await pageWithQuestions([['stop', 'go'], ['x', 'y']]);
    const T = root.KimTodo;
    const items = ((await core.call('todo', {})) as any[]).filter((x) => x.origin?.source === 'ask');
    const [first, second] = [items.find((x) => x.origin.options[0] === 'stop'), items.find((x) => x.origin.options[0] === 'x')];
    let n = 0;
    const press = (item: any, call: string, req: any, id = `web:${++n}`) => core.call(call, { commandId: id, actor: 'user', by: 'user', ...req });
    const stored = async (item: any) => ((await core.call('asks', { taskId: item.taskId })) as any[])[0];
    expect(await press(first, 'answerTodo', T.answerRequest(first, { choice: 'stop' }))).toMatchObject({ ok: true, choice: 'stop' });
    const go = T.answerRequest(first, { choice: 'go' });
    expect(await press(first, 'answerTodo', go)).toMatchObject({ ok: false, reason: 'not-open' });
    // what stands is read as the page reads it, from the real ledger
    const stands = async (item: any) => { const kept = T.itemOf(item); const read = T.readOf(kept); return T.standing(kept, read && await core.call(read.call, read.req)); };
    expect(await stands(first)).toEqual({ answer: 'stop', closed: null, reason: '' });
    expect(await stored(first)).toMatchObject({ status: 'answered', answer: { choice: 'stop' } });
    for (const to of ['person:a', 'person:b', 'person:a']) {
      expect(await press(second, 'assignTodo', T.assignRequest(second, to))).toMatchObject({ ok: true, assignee: to });
      expect(await stored(second)).toMatchObject({ assignee: to });
    }
    const itemOf = async (id: string) => ((await core.call('todo', {})) as any[]).find((x) => x.id === id);
    // a notice that was seen in another window: the second press is refused, and there is nothing to read
    const notice = (await core.call('openNotice', { commandId: 'n1', taskId: second.taskId, key: 'k', text: 'The bake is done.', actor: 'user' })) as any;
    const seen = await itemOf(`ask:${notice.askId}`);
    const ack = T.answerRequest(seen, { ack: true });
    expect(await press(seen, 'answerTodo', ack)).toMatchObject({ ok: true });
    expect(await press(seen, 'answerTodo', ack)).toMatchObject({ ok: false, reason: 'not-open' });
    expect(await stands(seen)).toBeNull();
    // own words on a decision are stored as typed: other blanks are not told as stored; and a second dismissal names the reason of the first
    const opt = (label: string) => ({ label, pros: ['fast'], cons: ['risky'], effect: 'Does it.' });
    const decision = { question: 'Which settings?', context: 'ctx', options: [opt('Keep'), opt('Change')], recommend: 'B', recommendWhy: 'cheap', reversible: true, whyNow: 'The bake blocks the next build.', waitCost: 'The build stays idle.', undo: 'Change the setting back and rebake.', evidence: [{ label: 'bake report', ref: 'report:r1' }], noImages: 'nothing to compare' };
    const file = async (n: number) => { const r = (await core.call('fileDecision', { commandId: `d${n}`, taskId: second.taskId, by: 'user', decision })) as any; expect(r).toMatchObject({ ok: true }); return itemOf(`decision:${r.id}`); };
    const words = await file(1);
    const own = (text: string) => T.answerRequest(words, { own: true, text });
    expect(await press(words, 'answerTodo', own('neither'))).toMatchObject({ ok: true });
    expect(await press(words, 'answerTodo', own('  neither\n'))).toMatchObject({ ok: false, reason: 'not-open' });
    expect(await stands(words)).toEqual({ answer: 'neither', closed: null, reason: '' });
    const wrong = await file(2);
    const dismiss = (reason: string) => T.dismissRequest(wrong, reason);
    expect(await press(wrong, 'withdrawDecision', dismiss('a duplicate'))).toMatchObject({ ok: true });
    expect(await press(wrong, 'withdrawDecision', dismiss('not needed'))).toMatchObject({ ok: false, reason: 'not-open' });
    expect(await stands(wrong)).toEqual({ answer: null, closed: 'withdrawn', reason: 'a duplicate' });
    // the same id again is told as stored by the ledger, the same words with a new id are not; own words are kept as typed, words with an option without the blanks around them
    const lost = await file(3);
    const say = T.answerRequest(lost, { own: true, text: ' as typed ' });
    expect(await press(lost, 'answerTodo', say, 'web:l')).toMatchObject({ ok: true });
    expect(await press(lost, 'answerTodo', say, 'web:l')).toMatchObject({ ok: true });
    expect(await press(lost, 'answerTodo', say)).toMatchObject({ ok: false, reason: 'not-open' });
    expect(await stands(lost)).toEqual({ answer: ' as typed ', closed: null, reason: '' });
    const noted = await file(4);
    expect(await press(noted, 'answerTodo', { itemId: noted.id, choice: 'A', text: ' soon ' })).toMatchObject({ ok: true });
    expect(await stands(noted)).toEqual({ answer: 'A: soon', closed: null, reason: '' });
  }, 150_000);
});

describe('caller identity at the entrances', () => {
  it('the web token is the owner; the owner issues a session credential that names its holder over the socket and the http entrance; a revoked one is refused', async () => {
    const port = await freePort();
    const home = makeHome();
    homes.push(home);
    withTopology(home, { http: `127.0.0.1:${port}` });
    const server = await start(home, { ...home.env, KIM_HTTP_TOKEN: TOKEN });
    const registry = await testRegistry([{ id: 'http', package: '@kimbiseo/transport-http' }, { id: 'socket', package: '@kimbiseo/transport-socket' }]);
    const http = (await registry.openTransport('http')).kit;
    const socket = (await registry.openTransport('socket')).kit;
    const dialHttp = (token: string) => (http.dial as NonNullable<typeof http.dial>)({ endpoint: `http://127.0.0.1:${port}`, token, contractMajor: contractMajors([serverContract]) });
    const owner = client(serverContract, await dialHttp(TOKEN));
    expect(await owner.whoami({})).toEqual({ principal: 'user', kind: 'user', proven: true });

    const guid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const issued = await owner.issueCredential({ commandId: 'i1', kind: 'session', subject: guid });
    if (!issued.ok) throw new Error(issued.refusal);
    expect(issued.principal).toBe(`session:${guid}`);
    expect(readFileSync(join(home.home, 'state', 'credentials.json'), 'utf8')).not.toContain(issued.token);

    const viaSocket = await (socket.dial as NonNullable<typeof socket.dial>)({ endpoint: server.info.endpoint, token: server.info.token, hello: { credential: issued.token } });
    const asSession = client(serverContract, viaSocket);
    expect(await asSession.whoami({})).toMatchObject({ principal: `session:${guid}`, proven: true });
    // a session may not make a coordinator, and sees only the credentials it issued
    expect(await asSession.issueCredential({ commandId: 'i2', kind: 'coordinator', subject: guid })).toEqual({ ok: false, refusal: 'not-allowed' });
    expect(await asSession.credentials({})).toEqual([]);
    await viaSocket.close();
    expect(await client(serverContract, await dialHttp(issued.token)).whoami({})).toMatchObject({ principal: `session:${guid}` });
    // the caller of a write is the credential of the connection, not the name in the request: a session that sends actor 'user' does not become the owner (web-edit.md)
    const dialLedger = (token: string) => (http.dial as NonNullable<typeof http.dial>)({ endpoint: `http://127.0.0.1:${port}`, token, contractMajor: contractMajors([ledgerContract]) });
    const ownerLedger = client(ledgerContract, await dialLedger(TOKEN));
    const sessionLedger = client(ledgerContract, await dialLedger(issued.token));
    await ownerLedger.putProject({ commandId: 'pp1', id: 'edit-p', title: 'Edit me', status: 'active', goal: { text: 'text' } });
    expect(await sessionLedger.editProject({ commandId: 'ep1', actor: 'user', id: 'edit-p', expect: {}, set: { title: 'Claimed' } })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await sessionLedger.editMilestone({ commandId: 'em1', actor: 'user', id: 'edit-p/M1', expect: {}, set: { goal: 'Claimed' } })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect((await ownerLedger.projects({ id: 'edit-p' }))[0]).toMatchObject({ title: 'Edit me' });
    expect(await ownerLedger.editProject({ commandId: 'ep2', actor: 'someone', id: 'edit-p', expect: { title: 'Edit me' }, set: { title: 'Renamed' } })).toMatchObject({ ok: true, changed: ['title'] });
    // releaseAsOwner (lease-reclaim.md): a session credential that names `user` is still a session; the owner token gets as far as the request key
    const dialRes = (token: string) => (http.dial as NonNullable<typeof http.dial>)({ endpoint: `http://127.0.0.1:${port}`, token, contractMajor: contractMajors([resourcesContract]) });
    expect(await client(resourcesContract, await dialRes(issued.token)).releaseAsOwner({ commandId: 'ro1', actor: 'user', requestKey: 'nothing', reason: 'claims user' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await client(resourcesContract, await dialRes(TOKEN)).releaseAsOwner({ commandId: 'ro2', actor: 'user', requestKey: 'nothing', reason: 'owner' })).toMatchObject({ ok: false, reason: 'unknown-request' });

    expect(await owner.revokeCredential({ commandId: 'r1', id: issued.id })).toEqual({ ok: true });
    await expect(dialHttp(issued.token).then((r) => client(serverContract, r).whoami({}))).rejects.toThrow();
    await expect((socket.dial as NonNullable<typeof socket.dial>)({ endpoint: server.info.endpoint, token: server.info.token, hello: { credential: issued.token } })).rejects.toThrow();
  });
});

describe('the server secrets file', () => {
  it('the http entrance takes its token from state/secrets.env when the environment has none', async () => {
    const port = await freePort();
    const home = makeHome();
    homes.push(home);
    withTopology(home, { http: `127.0.0.1:${port}` });
    mkdirSync(join(home.home, 'state'), { recursive: true });
    writeFileSync(join(home.home, 'state', 'secrets.env'), `KIM_HTTP_TOKEN=${TOKEN}\n`);
    const env = { ...home.env };
    delete env.KIM_HTTP_TOKEN;
    await start(home, env);
    expect(await reachable(port)).toBe(true);
    expect(process.env.KIM_HTTP_TOKEN === TOKEN).toBe(false);
  });
});

describe('an html report in a frame of the page', () => {
  it('takes a report above the old 1 MiB body limit, gives a signed frame address, and serves the stored html there under a policy that allows no script and no request; every other address is refused', async () => {
    const port = await freePort();
    const home = makeHome();
    homes.push(home);
    const host = await createHost({ home: home.home, env: home.env });
    let taskId = '';
    try {
      const created = await host.ledger.create({ commandId: 'seed', title: 'a report', body: { prompt: 'x' }, lane: 'fast', actor: 'user', ack: 'auto' });
      if (!created.ok) throw new Error('seed refused');
      taskId = created.id;
    } finally {
      await host.close();
    }
    withTopology(home, { http: `127.0.0.1:${port}` });
    await start(home, { ...home.env, KIM_HTTP_TOKEN: TOKEN });
    const base = `http://127.0.0.1:${port}`;
    const registry = await testRegistry([{ id: 'http', package: '@kimbiseo/transport-http' }]);
    const http = (await registry.openTransport('http')).kit;
    const owner = client(serverContract, await (http.dial as NonNullable<typeof http.dial>)({ endpoint: base, token: TOKEN, contractMajor: contractMajors([serverContract]) }));

    // 2 MB of embedded picture data: over the 1 MiB body limit of every other call, under the 5 MB of an html report
    const html = '<!doctype html><html><head><style>.g{display:grid;grid-template-columns:1fr 1fr}</style></head><body><div class=g><img src="data:image/png;base64,' + 'A'.repeat(2_000_000) + '"></div></body></html>';
    const attached = await owner.reportAttach({ commandId: 'big-html', taskId, name: 'big.html', content: html, runId: null });
    if (!attached.ok) throw new Error(attached.reason);
    const md = await owner.reportAttach({ commandId: 'md', taskId, name: 'a.md', content: '# note', runId: null });
    if (!md.ok) throw new Error(md.reason);
    // another call keeps the 1 MiB limit
    const inbox = await fetch(`${base}/api/server/v${contractMajors([serverContract])('server')}/reportDocument`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ taskId, artifactId: 'x'.repeat(1_100_000) }) });
    expect(inbox.status).toBe(413);

    const ticket = async (key: string, token: string | null = TOKEN) =>
      fetch(`${base}/frame-ticket`, { method: 'POST', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' }, body: JSON.stringify({ key }) });
    expect((await ticket(`report:${taskId}/${attached.artifactId}`, null)).status).toBe(401);
    expect((await ticket('has a space\n')).status).toBe(400);
    const issued = (await (await ticket(`report:${taskId}/${attached.artifactId}`)).json()) as { ok: boolean; res: { url: string } };
    expect(issued.res.url).toMatch(/^\/frame\?k=report%3A.+&e=\d+&s=[\w-]+$/);

    // the signed address is the credential: no token header is sent
    const frame = await fetch(`${base}${issued.res.url}`);
    expect(frame.status).toBe(200);
    const csp = frame.headers.get('content-security-policy')!;
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('img-src data:');
    expect(csp).toContain('media-src data:'); // a clip embedded in the report plays
    expect(csp).toMatch(/(^|; )sandbox allow-popups allow-popups-to-escape-sandbox$/);
    expect(csp).not.toContain('script-src');
    expect(frame.headers.get('content-type')).toContain('text/html');
    // the served copy says where links open; the attached file is as it was
    expect(await frame.text()).toBe(html.replace('<head>', '<head><base target="_blank">'));
    const stored = await owner.reportDocument({ taskId, artifactId: attached.artifactId });
    expect(stored.ok && stored.hashOk && stored.text === html).toBe(true);

    // a changed key, end time or signature, an expired address and another format are refused
    const u = new URL(`${base}${issued.res.url}`);
    const variant = (f: (p: URLSearchParams) => void) => { const c = new URL(u); f(c.searchParams); return fetch(c); };
    expect((await variant((p) => p.set('k', `report:${taskId}/other`))).status).toBe(403);
    expect((await variant((p) => p.set('e', String(Number(p.get('e')) + 1)))).status).toBe(403);
    expect((await variant((p) => p.set('s', 'x'))).status).toBe(403);
    expect((await variant((p) => p.delete('s'))).status).toBe(403);
    const mdTicket = (await (await ticket(`report:${taskId}/${md.artifactId}`)).json()) as { res: { url: string } };
    expect((await fetch(`${base}${mdTicket.res.url}`)).status).toBe(404);
    const noSuch = (await (await ticket('anything-else')).json()) as { res: { url: string } };
    expect((await fetch(`${base}${noSuch.res.url}`)).status).toBe(404);
    // the page itself may frame only this server's documents
    expect((await (await fetch(`${base}/`)).headers.get('content-security-policy'))).toContain("frame-src 'self'");
  }, 150_000);
});
