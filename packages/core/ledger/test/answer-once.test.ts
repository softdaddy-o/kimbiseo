import { describe, expect, it } from 'vitest';
import { USER } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { createTestStorage } from '@kimbiseo/sdk/testing';
import { ITEMS, filed, make, question, sender, session, twoTogether } from './answer-once-cases.js';
import { boot, ns, ok, toAsking } from './helpers.js';
import type { H } from './helpers.js';

// #2308: the look at the command id, the judgment and the write of `answerTodo` are one transaction. A closed item gives the first result to the request that closed it and `not-open` with what
// stands to every other request; and that also holds when two requests come together.

const COORDINATOR: Principal = { kind: 'coordinator', id: 'c1', credentialId: 'c1' } as never;
const COLLECTIONS = ['asks', 'artifacts', 'tasks', 'transitions', 'events', 'commands', 'thread', 'milestones'];
const everything = async (h: H) => JSON.stringify(await Promise.all(COLLECTIONS.map((c) => ns(h, c).catch(() => []))));

describe('a closed item', () => {
  it.each(ITEMS)('%s: only the request that closed it gets the first result; every other one is told what stands, and none writes', async (_name, build) => {
    const h = await boot();
    const it = await build(h);
    const first = await it.send('web:1');
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true, itemId: it.itemId });
    const before = await everything(h);
    const told = { ok: false, reason: 'not-open', stands: { status: 'answered', answer: it.stands, by: 'user' } };
    expect(await it.send('web:1')).toEqual(first); // the same request again
    expect(await it.send('web:2')).toMatchObject(told); // the same answer under a new id
    if (it.other) {
      expect(await it.send('web:1', it.other)).toMatchObject(told); // another answer under the same id
      expect(await it.send('web:2', it.other)).toMatchObject(told);
    }
    expect(await it.send('web:1')).toEqual(first);
    expect(await everything(h)).toBe(before);
  });

  it('the same id and answer from another caller is told what stands', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    const send = sender(h, `ask:${a.askId}`, { choice: 'a' });
    expect(await send('web:1')).toMatchObject({ ok: true });
    for (const other of [COORDINATOR, session]) expect(await send('web:1', undefined, other)).toMatchObject({ ok: false, reason: 'not-open', stands: { answer: { choice: 'a' }, by: 'user' } });
    const id = await filed(h);
    const decide = sender(h, id, { choice: 'A' });
    expect(await decide('web:2')).toMatchObject({ ok: true });
    expect(await decide('web:2', undefined, session)).toMatchObject({ ok: false, reason: 'not-owner' });
  });

  it('an item that was closed without an answer says so', async () => {
    const h = await boot();
    const id = await filed(h);
    await ok(h.as(USER).withdrawDecision({ commandId: h.cid(), id: id.slice(9), by: 'user', reason: 'a duplicate' } as never) as never);
    expect(await sender(h, id, { choice: 'A' })('web:1')).toMatchObject({ ok: false, reason: 'not-open', stands: { status: 'cancelled', answer: null, by: null } });
  });

  it.each(ITEMS)('%s: a result that was stored before this rule (the inner step alone) is still given to the same request', async (_name, build) => {
    const h = await boot();
    const it = await build(h);
    const first = await it.send('web:1');
    const row = (await ns(h, 'commands')).find((c) => (c.id as string).startsWith('web:1'))!;
    const { itemId: _i, choice: _c, ...inner } = row.result as Record<string, unknown>;
    await h.storage.namespace('ledger').transaction((tx) => tx.update('commands', row.id as string, { result: it.answer.ack === true ? row.result : inner }));
    expect(await it.send('web:1')).toEqual(first);
  });
});

describe('an open item', () => {
  it('an id that was used for another item, or for another command, answers nothing', async () => {
    const h = await boot();
    const one = await question(h, { choice: 'a' }, null, {});
    const two = await question(h, { choice: 'a' }, null, {});
    const dec = make(h, await filed(h), { choice: 'A' }, null);
    expect(await one.send('web:1')).toMatchObject({ ok: true });
    await h.c.create({ commandId: 'web:2', title: 't', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project: null, blockedBy: [], origin: 'local' });
    const before = await everything(h);
    for (const item of [two, dec]) for (const id of ['web:1', 'web:2']) expect(await item.send(id)).toMatchObject({ ok: false, reason: 'command-id-used' });
    expect(await everything(h)).toBe(before);
    for (const item of [two, dec]) expect(await item.send('web:3' + item.itemId)).toMatchObject({ ok: true });
  });

  it('a refusal is not remembered: the same id answers when the reason is gone', async () => {
    const h = await boot();
    const it = await question(h, { choice: 'a' }, null, {});
    expect(await it.send('web:1', { choice: 'z' })).toMatchObject({ ok: false, reason: 'invalid-choice' });
    expect(await it.send('web:1')).toMatchObject({ ok: true, choice: 'a' });
  });
});

twoTogether(createTestStorage);
