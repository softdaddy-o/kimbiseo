import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createHost, openCredentialStore } from '@kimbiseo/host';
import type { Host } from '@kimbiseo/host';
import { startServer } from '@kimbiseo/server';
import type { RunningServer } from '@kimbiseo/server';
import { fakeProviderCliPath } from '@kimbiseo/sdk/testing';
import { connect, makeHome, waitFor } from './helpers.js';
import type { TestHome } from './helpers.js';

// A run of a real server gets its own worker credential (caller-identity.md, ID1d). The provider here runs a small script first: it reports what its
// environment holds (presence and a hash, never a value), then hands over to the scripted CLI so the run ends the usual way.

const REPORT_SCRIPT = `
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const e = process.env;
const has = (n) => Object.keys(e).some((k) => k.toUpperCase() === n);
// The test (not the run) keeps the token outside the home so it can look for it there; the test reads it once and never prints it.
if (has('KIM_TOKEN')) appendFileSync(e.KIM_TEST_REPORT + '.token', e.KIM_TOKEN);
appendFileSync(e.KIM_TEST_REPORT, JSON.stringify({
  runId: e.KIM_RUN_ID ?? null,
  tokenSha: has('KIM_TOKEN') ? createHash('sha256').update(e.KIM_TOKEN).digest('hex') : null,
  httpToken: has('KIM_HTTP_TOKEN'),
  telegram: Object.keys(e).some((k) => k.toUpperCase().startsWith('KIM_TELEGRAM_')),
  session: has('KIM_SESSION_ID'),
  handoff: has('KIM_RUN_CREDENTIAL'),
}) + '\\n');
await import(pathToFileURL(e.KIM_TEST_FAKE_CLI).href);
`;

interface Report {
  runId: string | null;
  tokenSha: string | null;
  httpToken: boolean;
  telegram: boolean;
  session: boolean;
  handoff: boolean;
}

const SERVER_NAMES = ['KIM_HTTP_TOKEN', 'KIM_TELEGRAM_TOKEN', 'KIM_TELEGRAM_CHAT', 'KIM_TOKEN', 'KIM_SESSION_ID', 'KIM_TEST_REPORT', 'KIM_TEST_FAKE_CLI'];
let saved: Record<string, string | undefined> = {};
let reportFile = '';
let tmp = '';
const homes: TestHome[] = [];
const servers: RunningServer[] = [];
const hosts: Host[] = [];

beforeEach(() => {
  saved = Object.fromEntries(SERVER_NAMES.map((k) => [k, process.env[k]]));
  tmp = mkdtempSync(join(tmpdir(), 'kb-wcred-'));
  reportFile = join(tmp, 'report.jsonl');
  // What this server process holds and its runs must not inherit.
  process.env.KIM_HTTP_TOKEN = 'server-http-secret';
  process.env.KIM_TELEGRAM_TOKEN = 'server-telegram-secret';
  process.env.KIM_TELEGRAM_CHAT = 'server-telegram-chat';
  process.env.KIM_TOKEN = 'server-own-credential';
  process.env.KIM_SESSION_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
  process.env.KIM_TEST_REPORT = reportFile;
  process.env.KIM_TEST_FAKE_CLI = fakeProviderCliPath;
});
afterEach(async () => {
  // A run left over by a failed test is stopped before its folder is removed.
  for (const h of hosts) for (const r of await h.sessions.active({}).catch(() => [])) await h.sessions.cancel({ commandId: `end-${r.id}`, runId: r.id, reason: 'test end' }).catch(() => undefined);
  for (const h of hosts.splice(0)) await h.close().catch(() => undefined);
  for (const s of servers.splice(0)) await s.stop().catch(() => undefined);
  for (const h of homes.splice(0)) h.cleanup();
  for (const k of SERVER_NAMES) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** A home whose provider runs the report script before the scripted CLI. */
function reportingHome(): TestHome {
  const h = makeHome();
  homes.push(h);
  const script = join(tmp, 'report.mjs');
  writeFileSync(script, REPORT_SCRIPT);
  const file = join(h.home, 'config', 'plugins.json');
  const plugins = JSON.parse(readFileSync(file, 'utf8')) as { plugins: Array<{ id: string; options?: Record<string, unknown> }> };
  const provider = plugins.plugins.find((p) => p.id === 'fake-llm');
  if (!provider) throw new Error('no provider in the test home');
  provider.options = { ...provider.options, prefixArgs: [script] };
  writeFileSync(file, JSON.stringify(plugins));
  return h;
}

const reports = (): Report[] => (existsSync(reportFile) ? readFileSync(reportFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Report) : []);

function filesUnder(d: string): string[] {
  return readdirSync(d).flatMap((f) => {
    const p = join(d, f);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

describe('worker credential of a run', () => {
  it('a run of a server sees its own token and none of the server secrets; the token is in no file; it is revoked when the run ends', async () => {
    const home = reportingHome();
    const server = await startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 20 });
    servers.push(server);
    const c = await connect(home.home);
    try {
      const created = await c.ledger.create({ commandId: 'c1', title: 'report', body: { prompt: 'say hello' }, lane: 'fast', actor: 'user', ack: 'auto' });
      const id = (created as { id: string }).id;
      await waitFor('task done', async () => ((await c.ledger.get({ id }))?.state === 'done' ? true : null));
    } finally {
      await c.remote.close();
    }
    const [seen] = reports();
    expect(seen).toBeDefined();
    expect(seen!.tokenSha).toMatch(/^[0-9a-f]{64}$/);
    expect(seen!.tokenSha).not.toBe(createHash('sha256').update('server-own-credential').digest('hex'));
    expect({ httpToken: seen!.httpToken, telegram: seen!.telegram, session: seen!.session, handoff: seen!.handoff }).toEqual({ httpToken: false, telegram: false, session: false, handoff: false });
    const rows = openCredentialStore(home.home).list().filter((r) => r.kind === 'worker');
    expect(rows).toHaveLength(1);
    // The run saw the token whose hash the store holds, and the store keyed it by the run id the run was told.
    expect(rows[0]!.tokenHash).toBe(seen!.tokenSha);
    expect(rows[0]!.subject).toBe(seen!.runId);
    expect(rows[0]!.issuedBy).toBe('sessions');
    expect(rows[0]!.revokedAt).not.toBeNull();
    // The token is in no file of the home (run folder, logs, database and trace included) once the server has stopped; only its hash is stored.
    await server.stop();
    servers.pop();
    const token = readFileSync(`${reportFile}.token`, 'utf8');
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    let scanned = 0;
    for (const f of filesUnder(home.home)) {
      let data: Buffer;
      try {
        data = readFileSync(f);
      } catch {
        continue;
      }
      scanned++;
      expect(data.includes(token), f).toBe(false);
      expect(data.includes('server-http-secret'), f).toBe(false);
      expect(data.includes('server-telegram-secret'), f).toBe(false);
    }
    expect(scanned).toBeGreaterThan(5);
  }, 120_000);

  it('is revoked when the run is cancelled and when it times out, and a start sweeps the credentials of runs that are gone', async () => {
    const home = reportingHome();
    const host = await createHost({ home: home.home, env: home.env });
    hosts.push(host);
    const store = openCredentialStore(home.home);
    const workDir = join(tmp, 'work');
    mkdirSync(workDir, { recursive: true });
    let n = 0;
    const startRun = async (prompt: string, timeoutSec: number) => {
      n++;
      const { run } = await host.sessions.reserveRun({
        commandId: `c${n}`,
        runKey: `t${n}:1:0`,
        taskId: String(n),
        taskRev: 1,
        provider: 'fake-llm',
        model: 'test-model',
        profile: 'worker-small',
        attempt: 1,
        spec: { prompt, cwd: workDir, model: 'test-model', profile: 'worker-small', guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] }, timeoutSec, runId: 'x' },
      });
      const started = await host.sessions.start({ commandId: `s${n}`, runId: run.id });
      expect(started.ok).toBe(true);
      return run.id;
    };
    const rowOf = (runId: string) => store.list().find((r) => r.kind === 'worker' && r.subject === runId);

    // Cancelled: live while it runs, revoked after the cancel.
    const a = await startRun('[sleep=20000]', 60);
    expect(rowOf(a)?.revokedAt).toBeNull();
    await host.sessions.cancel({ commandId: 'x-a', runId: a, reason: 'test' });
    expect(rowOf(a)?.revokedAt).not.toBeNull();

    // Timed out: the run ends by its timeout and the credential goes with it.
    const b = await startRun('[sleep=20000]', 2);
    expect(rowOf(b)?.revokedAt).toBeNull();
    await waitFor('run b ended', async () => ((await host.sessions.refresh({ runId: b })).run?.status === 'ended' ? true : null), 60_000);
    expect(rowOf(b)?.revokedAt).not.toBeNull();

    // A credential of a run that is not live (a crash left it): the next start revokes it, and leaves the live run's alone.
    const live = await startRun('[sleep=20000]', 60);
    const ghost = store.issue({ kind: 'system', id: 'sessions', credentialId: null }, 'sessions', { kind: 'worker', subject: 'run-that-is-gone', ttlMin: 30 });
    expect('token' in ghost).toBe(true);
    await host.close();
    hosts.pop();
    const again = await createHost({ home: home.home, env: home.env });
    hosts.push(again);
    expect(rowOf('run-that-is-gone')?.revokedAt).not.toBeNull();
    expect(rowOf(live)?.revokedAt).toBeNull();
    await again.sessions.cancel({ commandId: 'x-live', runId: live, reason: 'test' });
    expect(rowOf(live)?.revokedAt).not.toBeNull();
  }, 180_000);
});
