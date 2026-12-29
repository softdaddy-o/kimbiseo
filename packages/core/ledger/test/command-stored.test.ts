import { describe, expect, it } from 'vitest';
import { USER } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { boot, mk } from './helpers.js';
import type { H } from './helpers.js';

// The page asks whether a request that got no answer is stored (docs/architecture/web-requests.md): only the caller who made it is told.
const coordinator: Principal = { kind: 'coordinator', id: 'c-1', credentialId: 'c2' } as never;
const session: Principal = { kind: 'session', id: '0f8fad5b-d9cb-469f-a165-70867728950e', credentialId: 'c1' };
const asked = async (h: H, kind: 'question' | 'notice' = 'question'): Promise<string> => {
  const t = await mk(h);
  if (kind === 'notice') return `ask:${((await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k', text: 'read me' })) as { askId: string }).askId}`;
  await h.c.transition({ commandId: h.cid(), taskId: t.id, event: 'run-start', rev: (await h.c.get({ id: t.id }))!.rev, actor: 'dispatcher', evidence: { runId: `r-${t.id}` } } as never);
  await h.c.transition({ commandId: h.cid(), taskId: t.id, event: 'run-end:ask', rev: (await h.c.get({ id: t.id }))!.rev, actor: 'dispatcher', evidence: { runId: `r-${t.id}`, ask: { kind: 'direction', subject: 's', question: 'Which way?', options: ['a', 'b'] } } } as never);
  return `ask:${(await h.c.asks({ taskId: t.id, status: 'open' }))[0]!.id}`;
};
type Send = (h: H, commandId: string) => Promise<unknown>;
/** Every call that the page makes with an id. */
const CALLS: Array<[string, Send]> = [
  ['a comment', async (h, commandId) => h.as(USER).addThread({ commandId, taskId: (await mk(h)).id, by: 'user', kind: 'comment', text: 'w', runId: null, ref: null } as never)],
  ['a new request', (h, commandId) => h.as(USER).addInbox({ commandId, by: 'user', text: 'w', channel: 'cli' } as never)],
  ['a title', async (h, commandId) => h.as(USER).setTitle({ commandId, taskId: (await mk(h)).id, actor: 'user', title: 'w' } as never)],
  ['an option', async (h, commandId) => h.as(USER).answerTodo({ commandId, itemId: await asked(h), actor: 'user', choice: 'a' } as never)],
  ['an option with words', async (h, commandId) => h.as(USER).answerTodo({ commandId, itemId: await asked(h), actor: 'user', choice: 'a', text: 'from Friday' } as never)],
  ['own words', async (h, commandId) => h.as(USER).answerTodo({ commandId, itemId: await asked(h), actor: 'user', text: 'neither' } as never)],
  ['a notice that was seen', async (h, commandId) => h.as(USER).answerTodo({ commandId, itemId: await asked(h, 'notice'), actor: 'user', ack: true } as never)],
  ['a hand-over', async (h, commandId) => h.as(USER).assignTodo({ commandId, itemId: await asked(h), actor: 'user', to: 'person:a' } as never)],
  ['an option of a decision', async (h, commandId) => h.as(USER).answerTodo({ commandId, itemId: `decision:${await decision(h)}`, actor: 'user', choice: 'A', text: 'but later' } as never)],
  ['a dismissal', async (h, commandId) => h.as(USER).withdrawDecision({ commandId, id: await decision(h), by: 'user', reason: 'a duplicate' } as never)],
];
const opt = (label: string) => ({ label, pros: ['fast'], cons: ['risky'], effect: 'Does it.' });
const decision = async (h: H): Promise<string> => ((await h.as(session).fileDecision({ commandId: h.cid(), taskId: (await mk(h)).id, by: 'user', decision: { question: 'Which settings?', context: 'ctx', options: [opt('Keep'), opt('Change')], recommend: 'B', recommendWhy: 'cheap', reversible: true, whyNow: 'The bake blocks the next build.', waitCost: 'The build stays idle.', undo: 'Change it back.', evidence: [{ label: 'bake report', ref: 'report:r1' }], noImages: 'nothing to compare' } } as never)) as unknown as { id: string }).id;

describe('commandStored', () => {
  it.each(CALLS)('%s: no before it, yes after it for its caller, and nothing for another one', async (_name, send) => {
    const h = await boot();
    expect(await h.as(USER).commandStored({ commandId: 'web:1' })).toEqual({ stored: false });
    expect(await send(h, 'web:1')).toMatchObject({ ok: true });
    expect(await h.as(USER).commandStored({ commandId: 'web:1' })).toEqual({ stored: true });
    expect(await h.as(coordinator).commandStored({ commandId: 'web:1' })).toEqual({ stored: null });
    await expect(h.as(session).commandStored({ commandId: 'web:1' })).rejects.toThrow(/only the owner and a coordinator/);
  });
  it('a refusal is not stored; a command from before the caller was kept is not told', async () => {
    const h = await boot();
    expect(await h.as(USER).addThread({ commandId: 'web:1', taskId: '999', by: 'user', kind: 'comment', text: 'w', runId: null, ref: null } as never)).toMatchObject({ ok: false });
    expect(await h.as(USER).commandStored({ commandId: 'web:1' })).toEqual({ stored: false });
    expect(await h.c.create({ commandId: 'made-by-code', title: 't', actor: 'user' } as never)).toMatchObject({ ok: true });
    expect(await h.as(USER).commandStored({ commandId: 'made-by-code' })).toEqual({ stored: null });
  });
});
