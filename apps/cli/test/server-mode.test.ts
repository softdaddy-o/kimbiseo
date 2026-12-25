import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { USER } from '@kimbiseo/contracts';
import { createHost, credentialsPath, openCredentialStore } from '@kimbiseo/host';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { openBackend } from '../src/backend.js';
import { openAsHost, kim, kimBin, makeHome, seedTask, waitSettled } from './helpers.js';
import type { TestHome } from './helpers.js';

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const serverBin = join(root, 'apps', 'server', 'dist', 'bin.js');

const homes: TestHome[] = [];
const servers: Array<{ stop(): Promise<void> }> = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
  for (const h of homes.splice(0)) h.cleanup();
});

const fresh = (...a: Parameters<typeof makeHome>) => {
  const h = makeHome(...a);
  homes.push(h);
  return h;
};

/** Starts kim-server as a child process and waits until `kim status` reaches it. */
async function startServerProc(home: TestHome) {
  const child = spawn(process.execPath, [serverBin, '--home', home.home], { env: home.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => (err += d));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  const handle = {
    child,
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    },
  };
  servers.push(handle);
  const end = Date.now() + 90_000;
  for (;;) {
    const r = await kim(home, ['status', '--json', '--server']);
    if (r.code === 0 && JSON.parse(r.stdout).mode === 'server') break;
    if (Date.now() > end) throw new Error('server did not come up: ' + err);
    await new Promise((res) => setTimeout(res, 300));
  }
  return handle;
}

describe('kim with a resident server', { timeout: 180_000 }, () => {
  it('a task put into the ledger while the server runs is run to done by the server; a failing one goes to a judgment wait', async () => {
    const home = fresh({ maxAttempts: 1 });
    await startServerProc(home);

    const okId = await seedTask(home, 'say hello again');
    const doc = await waitSettled(home, okId);
    expect(doc.task.state).toBe('done');
    expect((doc.runs as unknown[]).length).toBeGreaterThanOrEqual(1);
    const trace = JSON.parse((await kim(home, ['trace', '--task', okId, '--json'])).stdout);
    expect(trace.events.length).toBeGreaterThan(0);

    const failId = await seedTask(home, 'this fails [fail]');
    expect((await waitSettled(home, failId)).task.state).toBe('waiting');
    expect((await kim(home, ['show', failId])).stdout).toMatch(/state:  waiting/);
  });

  it('status, show and trace work over the socket and every command has --json', async () => {
    const home = fresh();
    await startServerProc(home);
    const id = await seedTask(home, 'hello');
    await waitSettled(home, id);
    const status = JSON.parse((await kim(home, ['status', '--json'])).stdout);
    expect(status.server.rounds).toBeGreaterThan(0);
    expect(status.tasks.running).toBe(0);
    const show = JSON.parse((await kim(home, ['show', id, '--json'])).stdout);
    expect(show.task.state).toBe('done');
    const trace = JSON.parse((await kim(home, ['trace', '--task', id, '--json'])).stdout);
    expect(trace.events.some((e: { name: string }) => e.name === 'dispatcher.candidate.selected')).toBe(true);
    const human = await kim(home, ['status']);
    expect(human.stdout).toMatch(/server: up/);
  });

  it('events resumes after a sequence number without gaps or duplicates, and --follow streams new events', async () => {
    const home = fresh();
    await startServerProc(home);
    await waitSettled(home, await seedTask(home, 'first'));
    const lines = (s: string) => s.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l) as { seq: number });
    const all = lines((await kim(home, ['events', '--json'])).stdout);
    expect(all.length).toBeGreaterThan(2);
    expect(all.map((e) => e.seq)).toEqual([...all.map((e) => e.seq)].sort((a, b) => a - b));
    const mid = all[1]!.seq;
    const rest = lines((await kim(home, ['events', '--json', '--after', String(mid)])).stdout);
    expect(rest.map((e) => e.seq)).toEqual(all.slice(2).map((e) => e.seq));

    const last = all[all.length - 1]!.seq;
    const follow = kim(home, ['events', '--follow', '--json', '--after', String(last), '--max-events', '2'], 20_000);
    await new Promise((r) => setTimeout(r, 1500));
    await seedTask(home, 'second');
    const streamed = lines((await follow).stdout);
    expect(streamed).toHaveLength(2);
    expect(streamed[0]!.seq).toBe(last + 1);
    expect(streamed[1]!.seq).toBe(last + 2);
  });
});

describe('kim while the server is down', { timeout: 180_000 }, () => {
  it('queues hold in the outbox when another process holds the database, and sends it when the server is back', async () => {
    const home = fresh();
    const holder = await createHost({ home: home.home, env: home.env });
    let id = '';
    try {
      const c = await holder.ledger.create({ commandId: 'seed', title: 'park me', lane: 'normal', actor: 'user', ack: 'user', state: 'backlog' });
      if (!c.ok) throw new Error('seed failed');
      id = c.id;
      const r = await kim(home, ['hold', id, '--json']);
      expect(r.code).toBe(3);
      expect(JSON.parse(r.stdout)).toMatchObject({ ok: false, queued: true });
      const box = JSON.parse((await kim(home, ['outbox', '--json'])).stdout);
      expect(box.items).toHaveLength(1);
      expect(box.items[0].item).toMatchObject({ formatVersion: 2, event: 'hold', taskId: id, actor: 'user' });
    } finally {
      await holder.close();
    }
    await startServerProc(home);
    await kim(home, ['status']);
    const show = JSON.parse((await kim(home, ['show', id, '--json'])).stdout);
    expect(show.task.state).toBe('held');
    expect(JSON.parse((await kim(home, ['outbox', '--json'])).stdout).items).toHaveLength(0);
  });

  it('a hold that was queued is sent before the resume that is given later, so it does not undo it', async () => {
    const home = fresh();
    const holder = await createHost({ home: home.home, env: home.env });
    let id = '';
    try {
      const c = await holder.ledger.create({ commandId: 'seed', title: 'park me', lane: 'normal', actor: 'user', ack: 'user', state: 'backlog' });
      if (!c.ok) throw new Error('seed failed');
      id = c.id;
      expect((await kim(home, ['hold', id, '--json'])).code).toBe(3);
    } finally {
      await holder.close();
    }
    await startServerProc(home);
    // The first command after the outage is the newer one: it finds the task held already. (Whether this caller may resume it is the ledger's rule, tested there.)
    const r = JSON.parse((await kim(home, ['resume', id, '--json'])).stdout) as { state?: string; reason?: string };
    expect(r).toMatchObject({ state: 'held', reason: 'not-decider' });
    expect(JSON.parse((await kim(home, ['outbox', '--json'])).stdout).items).toHaveLength(0);
  });

  it('a queued command keeps its caller: another caller leaves it, and it is recorded for the one who queued it', async () => {
    const home = fresh();
    const guid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const issued = openCredentialStore(home.home).issue(USER, 'user', { kind: 'user' });
    if (!('token' in issued)) throw new Error(issued.refusal);
    const as = (o: { token?: string; session?: string }) => {
      delete home.env.KIM_TOKEN;
      delete home.env.KIM_SESSION_ID;
      if (o.token) home.env.KIM_TOKEN = o.token;
      if (o.session) home.env.KIM_SESSION_ID = o.session;
    };
    const holder = await createHost({ home: home.home, env: home.env });
    let id = '';
    try {
      const c = await holder.ledger.create({ commandId: 'seed', title: 'park me', lane: 'normal', actor: 'user', ack: 'user', state: 'backlog' });
      if (!c.ok) throw new Error('seed failed');
      id = c.id;
      const h = await holder.ledger.transition({ commandId: 'seed-hold', taskId: id, event: 'hold', rev: c.rev, actor: 'user', evidence: { reason: 'r', decider: 'owner' } });
      if (!h.ok) throw new Error(h.reason);
      as({ token: issued.token });
      // The file cannot be read, so the caller cannot be named: nothing is queued under another name.
      const credentials = readFileSync(credentialsPath(home.home), 'utf8');
      writeFileSync(credentialsPath(home.home), '{ broken');
      expect((await kim(home, ['resume', id])).stderr).toContain('The command was not queued: the credentials file cannot be read');
      expect(existsSync(join(home.home, 'outbox'))).toBe(false);
      writeFileSync(credentialsPath(home.home), credentials);
      expect((await kim(home, ['resume', id])).stderr).toContain('queued for user');
    } finally {
      await holder.close();
    }
    const state = async () => (JSON.parse((await kim(home, ['show', id, '--json'])).stdout) as { task: { state: string } }).task.state;
    const queue = async () => (JSON.parse((await kim(home, ['outbox', '--json'])).stdout) as { items: unknown[] }).items.length;
    // The session may not resume what the owner decides: sent by it, the command would be refused and lost.
    as({ session: guid });
    expect([await state(), await queue()]).toEqual(['held', 1]);
    as({ token: issued.token });
    expect([await state(), await queue()]).toEqual(['ready', 0]);
    const after = await createHost({ home: home.home, env: home.env });
    try {
      expect((await after.ledger.transitions({ taskId: id })).at(-1)).toMatchObject({ event: 'resume', actor: 'user' });
    } finally {
      await after.close();
    }
  });

  it('leaves a queued item of a newer version in place and does not send it', async () => {
    const home = fresh();
    mkdirSync(join(home.home, 'outbox'), { recursive: true });
    const file = join(home.home, 'outbox', '0-future.json');
    writeFileSync(file, JSON.stringify({ formatVersion: 99, commandId: 'x' }));
    await startServerProc(home);
    const s = await kim(home, ['status']);
    expect(s.stderr).toMatch(/not sent/);
    expect(existsSync(file)).toBe(true);
  });
});

describe('kim chat with a resident server', { timeout: 180_000 }, () => {
  it('shows an open question, takes /answer, and writes exactly one V14 answer through the server', async () => {
    const home = fresh();
    // no judgment run in the background of this test: the typed entries would otherwise be picked up
    const file = join(home.home, 'config', 'plugins.json');
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { plugins: Array<Record<string, unknown>> };
    doc.plugins.push({ id: 'judgment-llm', enabled: false });
    writeFileSync(file, JSON.stringify(doc));
    // A running task is settled by a live server's rounds (it has no real run), so the question is seeded before the server starts: the task
    // ends the seed waiting with an open question, a state no round touches.
    const opened = { backend: await openAsHost(home) };
    const be = opened.backend;
    let taskId = '';
    let askId = '';
    try {
      const created = await be.ledger.create({ commandId: 'seed-q', title: 'say hello', body: { prompt: 'say hello' }, lane: 'fast', actor: 'user', ack: 'auto' });
      if (!created.ok) throw new Error('seed refused');
      taskId = created.id;
      const started = await be.ledger.transition({ commandId: 'seed-start', taskId, event: 'run-start', rev: 1, actor: 'dispatcher', evidence: { runId: 'run-seed' } });
      if (!started.ok) throw new Error(`seed start refused: ${started.reason}`);
      const t = await be.ledger.get({ id: taskId });
      const r = await be.ledger.transition({
        commandId: 'seed-ask',
        taskId,
        event: 'run-end:ask',
        rev: t!.rev,
        actor: 'dispatcher',
        evidence: { runId: 'run-seed', ask: { kind: 'direction', subject: 'which-way', question: 'Which way?', options: ['a', 'b'] } },
      });
      if (!r.ok) throw new Error(`seed ask refused: ${r.reason}`);
      askId = r.askId as string;
    } finally {
      await be.close();
    }
    await startServerProc(home);

    // `kim chat` as a process: the question is shown, the typed /answer is one V14 answer, and the end of input ends it
    const child = spawn(process.execPath, [kimBin, 'chat'], { env: home.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    const done = new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
    const timer = setTimeout(() => child.kill(), 120_000);
    child.stdin.write('/answer 1 b\n');
    child.stdin.end();
    const code = await done;
    clearTimeout(timer);
    expect({ code, err }).toEqual({ code: 0, err: '' });
    expect(out).toMatch(/question \[1\] on task .* \(direction\): Which way\?/);
    expect(out).toMatch(/options: 1\) a {2}2\) b/);
    expect(out).toMatch(/answered: task .* is now ready/);

    const after = await openBackend({ home: home.home, env: home.env, graceMs: 3000 });
    if (!after.ok) throw new Error(after.reason);
    try {
      const asks = await after.backend.ledger.asks({ taskId });
      expect(asks).toHaveLength(1);
      // The server records who answered from the connection (caller-identity.md, ID1b): this socket has no credential and no session id, so `unknown`.
      expect(asks[0]).toMatchObject({ id: askId, status: 'answered', answer: { choice: 'b' }, answeredBy: 'unknown' });
      expect((await after.backend.ledger.transitions({ taskId })).filter((x) => x.rule === 'V14')).toHaveLength(1);
    } finally {
      await after.backend.close();
    }
  });
});

describe('caller identity over the socket', { timeout: 180_000 }, () => {
  it('names the caller from KIM_SESSION_ID or nothing, and refuses to issue a credential to a caller that is not the owner', async () => {
    const home = fresh();
    await startServerProc(home);
    const guid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    expect(JSON.parse((await kim(home, ['auth', 'whoami', '--json'])).stdout)).toMatchObject({ principal: 'unknown', proven: false });
    home.env.KIM_SESSION_ID = guid;
    try {
      expect(JSON.parse((await kim(home, ['auth', 'whoami', '--json'])).stdout)).toMatchObject({ principal: `declared:${guid}`, kind: 'declared', proven: false });
      const refused = await kim(home, ['auth', 'issue', '--kind', 'session', '--session', guid, '--json']);
      expect(refused.code).toBe(1);
      expect(JSON.parse(refused.stdout)).toMatchObject({ ok: false, refusal: 'not-allowed' });
      // a runner credential needs a machine id, and is the owner's to issue
      expect((await kim(home, ['auth', 'issue', '--kind', 'runner', '--json'])).code).toBe(2);
      const runnerRefused = await kim(home, ['auth', 'issue', '--kind', 'runner', '--machine', 'mac', '--json']);
      expect(runnerRefused.code).toBe(1);
      expect(JSON.parse(runnerRefused.stdout)).toMatchObject({ ok: false, refusal: 'not-allowed' });
      expect(JSON.parse((await kim(home, ['auth', 'list', '--json'])).stdout)).toEqual([]);
    } finally {
      delete home.env.KIM_SESSION_ID;
    }
    // a credential the server does not know closes the connection: the command reports the server as unreachable instead of acting as someone
    home.env.KIM_TOKEN = 'f'.repeat(64);
    try {
      expect((await kim(home, ['auth', 'whoami', '--json'])).code).not.toBe(0);
    } finally {
      delete home.env.KIM_TOKEN;
    }
  });
});

describe('who writes a milestone row (write-requests.md step 4)', { timeout: 240_000 }, () => {
  it('a declared session and an unnamed caller still change a status with kim roadmap status, (the rule that refuses every other change is tested in the ledger)', async () => {
    const home = fresh();
    const dir = mkdtempSync(join(tmpdir(), 'kb-ms-'));
    try {
      // the roadmap is imported before the server starts (an import needs the owner, which the resident server does not give a command line)
      const file = join(dir, 'roadmap.json');
      writeFileSync(file, JSON.stringify({ format: 'song-roadmap-export/1', projects: [{ legacyId: 'alpha', order: 0, title: 'Alpha', status: 'active', legacyStatus: 'active', goal: { text: 'Build alpha' }, settings: {} }], milestones: [{ legacyId: 'alpha/M1', projectLegacyId: 'alpha', order: 1, status: 'pending', goal: { title: 'First', goal: 'g', deliverable: 'd', success: 's' }, dependsOn: [] }], reports: [] }));
      expect((await kim(home, ['import', 'roadmap', file])).code).toBe(0);
      await startServerProc(home);
      const guid = '0f8fad5b-d9cb-469f-a165-70867728950e';
      const statusOf = async () => (JSON.parse((await kim(home, ['roadmap', 'show', 'alpha', '--json'])).stdout) as { milestones: Array<{ status: string }> }).milestones[0]!.status;
      // no name: the caller is unknown
      const first = await kim(home, ['roadmap', 'status', 'alpha', 'M1', 'active']);
      expect(first.code, first.stderr).toBe(0);
      expect(first.stdout).toContain('pending -> active');
      // a declared session
      home.env.KIM_SESSION_ID = guid;
      try {
        const r = await kim(home, ['roadmap', 'status', 'alpha', 'M1', 'done']);
        expect(r.code, r.stdout + r.stderr).toBe(0);
        expect(r.stdout).toContain('active -> done');
      } finally {
        delete home.env.KIM_SESSION_ID;
      }
      // a new milestone is the owner's (or a coordinator's): an unnamed caller and a declared session are refused, and the roadmap is unchanged
      const add = ['roadmap', 'add-milestone', 'alpha', 'alpha/M9', '--title', 't', '--goal', 'g', '--deliverable', 'd', '--success', 's'];
      const unnamed = await kim(home, add);
      expect(unnamed.stdout + unnamed.stderr).toContain('refused: not-owner');
      home.env.KIM_SESSION_ID = guid;
      try {
        const declared = await kim(home, add);
        expect(declared.stdout + declared.stderr).toContain('refused: not-owner');
      } finally {
        delete home.env.KIM_SESSION_ID;
      }
      expect((JSON.parse((await kim(home, ['roadmap', 'show', 'alpha', '--json'])).stdout) as { milestones: unknown[] }).milestones).toHaveLength(1);
      expect(await statusOf()).toBe('done');
    } finally {
      await removeDirPatiently(dir);
    }
  });
});
