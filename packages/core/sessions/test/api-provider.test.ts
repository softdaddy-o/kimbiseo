import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { mkdtempSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nullLogger, sleep, systemClock } from '@kimbiseo/contracts';
import type { ContractClient, Provider, ProviderLookup, RunView, Storage, TraceEvent } from '@kimbiseo/contracts';
import { sessionsContract } from '@kimbiseo/contracts';
import { client, createLocalLink, createInprocTransport, createTestRegistry, createTestStorage, removeDirPatiently, runConformance, sequentialIds, WAIT_LIMIT_MS } from '@kimbiseo/sdk/testing';
import { createSessions } from '@kimbiseo/sessions';
import { endRuns } from './end-runs.js';
import type { ReservedRun } from './end-runs.js';

// M5C C1 and C2 through the sessions module: the HTTP API provider runs detached like a CLI, against a fake proxy on this
// machine. Proves: the provider conformance suite, a renamed model ends the run as policy with an alert, usage is recorded
// for proxy runs, and the key value appears in no run file and no trace event.

const KEY_ENV = 'KIM_TEST_API_KEY';
const SECRET = 'sk-sessions-test-secret-value';
const emptyGuards = { hooks: [], allowTools: [], denyCommands: [], allowModels: [] };

let storage: Storage;
let dir: string;
let server: Server;
let base: string;
let reportModel = 'claude-test';
let sessions: ContractClient<typeof sessionsContract>;
const dirs: string[] = [];

async function startProxy(): Promise<void> {
  server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const ev = [
        { type: 'message_start', message: { model: reportModel, usage: { input_tokens: 7, cache_read_input_tokens: 3, output_tokens: 1 } } },
        { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello from the proxy' } },
        { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ];
      res.end(ev.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function setup(): Promise<Provider> {
  await startProxy();
  process.env[KEY_ENV] = SECRET;
  storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  dir = mkdtempSync(join(tmpdir(), 'kb-api-'));
  dirs.push(dir);
  const registry = await createTestRegistry({ plugins: [{ id: 'api', package: '@kimbiseo/provider-anthropic-api', options: { baseUrl: base, keyEnv: KEY_ENV } }] });
  const conformance = await runConformance(registry, 'api');
  expect(conformance.filter((x) => x.status === 'fail')).toEqual([]);
  const provider = registry.providers.get('api') as Provider;
  const providers: ProviderLookup = { get: (id) => (id === 'api' ? provider : undefined), list: () => [{ id: 'api', capabilities: provider.capabilities }] };
  const mod = await createSessions({ storage: storage.namespace('sessions'), providers, runRoot: join(dir, 'runs'), link: await createLocalLink(join(dir, 'runs')), ids: sequentialIds('run'), receiptTimeoutMs: WAIT_LIMIT_MS });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(sessionsContract, mod.handlers);
  sessions = client(sessionsContract, t);
  return provider;
}

const reserved: ReservedRun[] = [];
let n = 0;
async function runOnce(allowModels: string[]): Promise<RunView> {
  n++;
  const { run } = await sessions.reserveRun({
    commandId: `api${n}`,
    runKey: `apitask${n}:1:0`,
    taskId: String(n),
    taskRev: 1,
    provider: 'api',
    model: 'claude-test',
    profile: 'worker-small',
    attempt: 1,
    spec: { prompt: 'say hello', cwd: join(dir, 'work'), model: 'claude-test', profile: 'worker-small', guards: { ...emptyGuards, allowModels }, timeoutSec: 600, runId: 'x' },
  });
  reserved.push({ sessions, id: run.id, runDir: run.runDir });
  await sessions.start({ commandId: `apis${n}`, runId: run.id });
  const end = Date.now() + WAIT_LIMIT_MS;
  for (;;) {
    const { run: r } = await sessions.refresh({ runId: run.id });
    if (r && ['ended', 'lost', 'cancelled'].includes(r.status)) return r;
    if (Date.now() > end) throw new Error(`run ${run.id} stuck in ${r?.status}`);
    await sleep(50);
  }
}

const events = async (): Promise<TraceEvent[]> => (await sessions.traceOutbox({ afterSeq: 0, limit: 500 })) as unknown as TraceEvent[];

function filesUnder(d: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(d)) {
    const p = join(d, name);
    if (statSync(p).isDirectory()) out.push(...filesUnder(p));
    else out.push(p);
  }
  return out;
}

beforeEach(async () => {
  reportModel = 'claude-test';
  await setup();
});
afterEach(async () => {
  try {
    await endRuns(reserved);
  } finally {
    delete process.env[KEY_ENV];
    server.close();
    await storage.close();
  }
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

describe('sessions with the HTTP API provider (M5C)', () => {
  it('a proxy run ends with a result and records usage with the cached input apart; no key in run files or trace', async () => {
    const ended = await runOnce(['claude-test']);
    expect(ended.outcome).toBe('result');
    expect(ended.usage).toMatchObject({ input: 7, cachedInput: 3, output: 5 });
    expect(ended.modelsUsed).toEqual(['claude-test']);
    const endedEvent = (await events()).find((e) => e.name === 'sessions.run.ended' && e.runId === ended.id);
    expect(endedEvent?.inputs).toMatchObject({ usage: { input: 7, cachedInput: 3, output: 5 } });
    for (const f of filesUnder(ended.runDir)) expect(readFileSync(f, 'utf8'), f).not.toContain(SECRET);
    expect(JSON.stringify(await events())).not.toContain(SECRET);
  });

  it('a proxy that reports another model ends the run as policy and raises an alert', async () => {
    reportModel = 'some-other-model';
    const ended = await runOnce(['claude-test']);
    expect(ended.outcome).toBe('policy');
    expect(ended.result).toMatchObject({ reason: 'policy', retryable: false });
    const alerts = (await events()).filter((e) => e.name === 'sessions.run.policy');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.inputs).toMatchObject({ models: ['some-other-model'] });
    expect(ended.usage).toMatchObject({ input: 7, output: 5 });
    for (const f of filesUnder(ended.runDir)) expect(readFileSync(f, 'utf8'), f).not.toContain(SECRET);
  });
});
