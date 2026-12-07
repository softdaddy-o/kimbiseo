import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost } from '@kimbiseo/host';
import { kim, makeHome } from './helpers.js';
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
  it('do prints the id at once; --wait blocks until done and prints JSON; a failed task exits non-zero', async () => {
    const home = fresh({ maxAttempts: 1 });
    await startServerProc(home);

    const quick = await kim(home, ['do', 'say hello']);
    expect(quick.code).toBe(0);
    expect(quick.stdout).toMatch(/^created task \w+\r?\n$/);

    const waited = await kim(home, ['do', 'say hello again', '--wait', '--json']);
    expect(waited.code).toBe(0);
    const doc = JSON.parse(waited.stdout);
    expect(doc.ok).toBe(true);
    expect(doc.task.state).toBe('done');
    expect(doc.runs.length).toBeGreaterThanOrEqual(1);
    expect(doc.trace.length).toBeGreaterThan(0);

    const failed = await kim(home, ['do', 'this fails [fail]', '--wait']);
    expect(failed.code).toBe(1);
    expect(failed.stdout).toMatch(/state:  held/);
  });

  it('status, show and trace work over the socket and every command has --json', async () => {
    const home = fresh();
    await startServerProc(home);
    const done = JSON.parse((await kim(home, ['do', 'hello', '--wait', '--json'])).stdout);
    const id = done.taskId as string;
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
    await kim(home, ['do', 'first', '--wait']);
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
    await kim(home, ['do', 'second']);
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
      const doFail = await kim(home, ['do', 'not queued']);
      expect(doFail.code).toBe(3);
      expect(doFail.stderr).toMatch(/server down/);
      const box = JSON.parse((await kim(home, ['outbox', '--json'])).stdout);
      expect(box.items).toHaveLength(1);
      expect(box.items[0].item).toMatchObject({ formatVersion: 1, event: 'hold', taskId: id });
    } finally {
      await holder.close();
    }
    await startServerProc(home);
    await kim(home, ['status']);
    const show = JSON.parse((await kim(home, ['show', id, '--json'])).stdout);
    expect(show.task.state).toBe('held');
    expect(JSON.parse((await kim(home, ['outbox', '--json'])).stdout).items).toHaveLength(0);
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
