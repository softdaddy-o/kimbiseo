import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { ContractError, StorageLockedError } from '@kimbiseo/contracts';
import { createHost, readStarting, serverFilePath } from '@kimbiseo/host';
import { startServer } from '@kimbiseo/server';
import type { RunningServer } from '@kimbiseo/server';
import { connect, makeHome, waitFor } from './helpers.js';
import type { TestHome } from './helpers.js';

const homes: TestHome[] = [];
const servers: RunningServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop().catch(() => undefined);
  for (const h of homes.splice(0)) h.cleanup();
});

async function up(o: Parameters<typeof makeHome>[0] = {}) {
  const home = makeHome(o);
  homes.push(home);
  const server = await startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 20 });
  servers.push(server);
  return { home, server };
}

describe('resident server', () => {
  it('runs a task to done with no command but the create: a write wakes a round', async () => {
    const { home } = await up();
    const c = await connect(home.home);
    try {
      const created = await c.ledger.create({ commandId: 'c1', title: 'say hello', body: { prompt: 'say hello' }, lane: 'fast', actor: 'user', ack: 'auto' });
      expect(created.ok).toBe(true);
      const id = (created as { id: string }).id;
      const task = await waitFor('task done', async () => {
        const t = await c.ledger.get({ id });
        return t?.state === 'done' ? t : null;
      });
      expect(task.state).toBe('done');
      const info = await c.server.info({});
      expect(info.rounds).toBeGreaterThan(0);
      expect(info.roundP95Ms).not.toBeNull();
      expect(info.pid).toBe(process.pid);
      expect(info.draining).toBe(false);
    } finally {
      await c.remote.close();
    }
  });

  it('the round before the socket opens only re-attaches: a ready task waits for the first round after it (a slow start must not hide the server)', async () => {
    const home = makeHome();
    homes.push(home);
    const command = await createHost({ home: home.home, env: home.env });
    const created = await command.ledger.create({ commandId: 'pre1', title: 'ready before start', body: { prompt: 'hello' }, lane: 'fast', actor: 'user', ack: 'auto' });
    const id = (created as { id: string }).id;
    await command.close();
    // The gap before the first round after the open is long, so only the round before the open could have started the task.
    const server = await startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 60_000 });
    servers.push(server);
    const c = await connect(home.home);
    try {
      expect((await c.server.info({})).rounds).toBe(1);
      expect((await c.ledger.get({ id }))?.state).toBe('ready');
      await waitFor('task done after the first round', async () => {
        await server.roundNow();
        return (await c.ledger.get({ id }))?.state === 'done' ? true : null;
      });
    } finally {
      await c.remote.close();
    }
  });

  it('the starting marker is there during the round before the socket opens, and gone once the socket is open', async () => {
    const home = makeHome();
    homes.push(home);
    const seen: Array<ReturnType<typeof readStarting>> = [];
    const server = await startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 60_000, onRoundDone: () => void seen.push(readStarting(home.home)) });
    servers.push(server);
    expect(seen[0]?.pid).toBe(process.pid);
    expect(readStarting(home.home)).toBeNull();
  });

  it('the starting marker is there from the first moment of the start, before the first database open', async () => {
    const home = makeHome();
    homes.push(home);
    let markerAtFirstAttempt: ReturnType<typeof readStarting> = null;
    const server = await startServer({
      home: home.home,
      env: home.env,
      idleTickMs: 60_000,
      minRoundGapMs: 60_000,
      beforeLockAttempt: async () => {
        markerAtFirstAttempt ??= readStarting(home.home);
      },
    });
    servers.push(server);
    expect(markerAtFirstAttempt).not.toBeNull();
  });

  it('is the only owner of the database: a second server on the same state folder is refused', async () => {
    const { home } = await up();
    await expect(startServer({ home: home.home, env: home.env, lockWaitMs: 0 })).rejects.toBeInstanceOf(StorageLockedError);
  });

  it('waits for the database lock when a short-lived command holds it, instead of exiting (a service wrapper keeps a server)', async () => {
    const home = makeHome();
    homes.push(home);
    const command = await createHost({ home: home.home, env: home.env });
    const waiting = startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 20, lockWaitMs: 20_000 });
    await new Promise((r) => setTimeout(r, 1000));
    await command.close();
    const second = await waiting;
    servers.push(second);
    expect(existsSync(serverFilePath(home.home))).toBe(true);
  });

  it('a lock that a command keeps past the wait is an ordinary failure, not "another server is running" (the wrapper starts again)', async () => {
    const home = makeHome();
    homes.push(home);
    const command = await createHost({ home: home.home, env: home.env });
    try {
      const err = await startServer({ home: home.home, env: home.env, lockWaitMs: 600 }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(StorageLockedError);
      expect((err as Error).message).toMatch(/still held after/);
    } finally {
      await command.close();
    }
  });

  it('refuses a client with the wrong token, and removes server.json when it stops', async () => {
    const { home, server } = await up();
    await expect(connect(home.home, 'x'.repeat(48))).rejects.toBeInstanceOf(ContractError);
    expect(existsSync(serverFilePath(home.home))).toBe(true);
    await server.stop();
    expect(existsSync(serverFilePath(home.home))).toBe(false);
  });

  it('stops starting new runs after drain, and a new server re-attaches and runs the waiting task', async () => {
    const { home, server } = await up();
    const c = await connect(home.home);
    await c.server.drain({ commandId: 'd1' });
    expect((await c.server.info({})).draining).toBe(true);
    const created = await c.ledger.create({ commandId: 'c2', title: 'later', body: { prompt: 'later' }, lane: 'fast', actor: 'user', ack: 'auto' });
    const id = (created as { id: string }).id;
    await server.roundNow();
    expect((await c.ledger.get({ id }))?.state).toBe('ready');
    await c.remote.close();
    await server.stop();
    servers.splice(0);

    const again = await startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 20 });
    servers.push(again);
    const c2 = await connect(home.home);
    try {
      const t = await waitFor('task done after restart', async () => ((await c2.ledger.get({ id }))?.state === 'done' ? true : null));
      expect(t).toBe(true);
    } finally {
      await c2.remote.close();
    }
  });
});
