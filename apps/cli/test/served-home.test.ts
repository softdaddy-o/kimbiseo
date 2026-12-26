import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SYSTEM, USER } from '@kimbiseo/contracts';
import { listOutbox, markServed, openCredentialStore } from '@kimbiseo/host';
import { kim, makeHome, openAsHost, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// A home that a server serves, at a moment when the server is not up (a restart during a deployment): who may open the ledger by itself.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e';

async function unmarkedHome() {
  const h = makeHome();
  homes.push(h);
  const taskId = await seedTask(h, 'say hello');
  h.env.KIM_STARTUP_GRACE_MS = '0';
  return { h, taskId };
}

async function servedHome() {
  const home = await unmarkedHome();
  markServed(home.h.home);
  return home;
}

async function comments(h: TestHome, taskId: string) {
  const host = await openAsHost(h);
  try {
    return (await host.ledger.thread({ taskId })).filter((e) => e.kind === 'comment').map((e) => [e.text, e.by]);
  } finally {
    await host.close();
  }
}

describe('a served home while its server is down', { timeout: 150_000 }, () => {
  it.each([
    ['worker', SYSTEM('sessions'), 'sessions', 'run-1'],
    ['session', USER, 'user', GUID],
    ['coordinator', USER, 'user', GUID],
    ['user', USER, 'user', 'owner'],
    ['runner', USER, 'user', 'mac'],
  ] as const)('a command with a %s token does not open the ledger by itself', async (kind, issuer, issuedBy, subject) => {
    const { h, taskId } = await servedHome();
    const issued = openCredentialStore(h.home).issue(issuer, issuedBy, { kind, subject });
    if (!('token' in issued)) throw new Error(issued.refusal);
    h.env.KIM_TOKEN = issued.token;
    const said = await kim(h, ['chat', 'during the restart', '--task', taskId]);
    expect([said.code, said.stderr]).toEqual([3, expect.stringContaining('server down')]);
    delete h.env.KIM_TOKEN;
    expect(await comments(h, taskId)).toEqual([]);
  });

  it('a state change is saved for later and says so', async () => {
    const { h, taskId } = await servedHome();
    const issued = openCredentialStore(h.home).issue(USER, 'user', { kind: 'session', subject: GUID });
    if (!('token' in issued)) throw new Error(issued.refusal);
    h.env.KIM_TOKEN = issued.token;
    const held = await kim(h, ['hold', taskId]);
    expect([held.code, held.stderr]).toEqual([3, expect.stringContaining(`Saved, not yet in the ledger: the command was queued for session:${GUID}`)]);
    expect(listOutbox(h.home).map((e) => e.item)).toMatchObject([{ event: 'hold', taskId, actor: `session:${GUID}` }]);
  });

  it('only the record says that a home is served: the traces of a server do not', async () => {
    const { h, taskId } = await unmarkedHome();
    writeFileSync(join(h.home, 'server.exit'), JSON.stringify({ pid: 999999, at: '2026-12-26T00:00:00Z', clean: true }));
    const issued = openCredentialStore(h.home).issue(USER, 'user', { kind: 'session', subject: GUID });
    if (!('token' in issued)) throw new Error(issued.refusal);
    h.env.KIM_TOKEN = issued.token;
    expect((await kim(h, ['chat', 'no server ever marked this home', '--task', taskId])).code).toBe(0);
  });

  it('a person without a token still works', async () => {
    const { h, taskId } = await servedHome();
    expect((await kim(h, ['chat', 'by hand', '--task', taskId])).code).toBe(0);
    expect(await comments(h, taskId)).toEqual([['by hand', 'user']]);
  });
});
