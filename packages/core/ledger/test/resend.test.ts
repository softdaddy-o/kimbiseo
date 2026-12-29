import { describe, expect, it } from 'vitest';
import { USER } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { boot, mk } from './helpers.js';
import type { H } from './helpers.js';

// The web page sends a request that got no answer again with its id (docs/architecture/web-requests.md, rule 1). For that the ledger must give the result of the first
// sending for each call the page makes, also when the item is closed by now, and must judge the same content under a new id by what is there.

const session: Principal = { kind: 'session', id: '0f8fad5b-d9cb-469f-a165-70867728950e', credentialId: 'c1' };
const opt = (label: string) => ({ label, pros: ['fast'], cons: ['risky'], effect: 'Does it.' });
const decision = { question: 'Which settings?', context: 'ctx', options: [opt('Keep'), opt('Change')], recommend: 'B', recommendWhy: 'cheap', reversible: true, whyNow: 'The bake blocks the next build.', waitCost: 'The build stays idle.', undo: 'Change it back.', evidence: [{ label: 'bake report', ref: 'report:r1' }], noImages: 'nothing to compare' };
const filed = async (h: H): Promise<string> => { const t = await mk(h); return ((await h.as(session).fileDecision({ commandId: h.cid(), taskId: t.id, by: 'user', decision } as never)) as unknown as { id: string }).id; };
const asked = async (h: H): Promise<string> => {
  const t = await mk(h);
  const start = await h.c.transition({ commandId: h.cid(), taskId: t.id, event: 'run-start', rev: (await h.c.get({ id: t.id }))!.rev, actor: 'dispatcher', evidence: { runId: `r-${t.id}` } } as never);
  expect(start.ok).toBe(true);
  const ask = await h.c.transition({ commandId: h.cid(), taskId: t.id, event: 'run-end:ask', rev: (await h.c.get({ id: t.id }))!.rev, actor: 'dispatcher', evidence: { runId: `r-${t.id}`, ask: { kind: 'direction', subject: 's', question: 'Which way?', options: ['a', 'b'] } } } as never);
  expect(ask.ok).toBe(true);
  return (await h.c.asks({ taskId: t.id, status: 'open' }))[0]!.id;
};
const notice = async (h: H): Promise<string> => { const t = await mk(h); return ((await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k', text: 'read me' })) as { askId: string }).askId; };

const CALLS: Array<[string, (h: H) => Promise<(commandId: string) => Promise<{ ok: boolean; reason?: string }>>, 'closed' | 'open']> = [
  ['an option with words', async (h) => { const id = await asked(h); return (commandId) => h.as(USER).answerTodo({ commandId, itemId: `ask:${id}`, actor: 'user', choice: 'a', text: 'from Friday' } as never) as never; }, 'closed'],
  ['own words', async (h) => { const id = await asked(h); return (commandId) => h.as(USER).answerTodo({ commandId, itemId: `ask:${id}`, actor: 'user', text: ' neither ' } as never) as never; }, 'closed'],
  ['a notice that was seen', async (h) => { const id = await notice(h); return (commandId) => h.as(USER).answerTodo({ commandId, itemId: `ask:${id}`, actor: 'user', ack: true } as never) as never; }, 'closed'],
  ['an option of a decision', async (h) => { const id = await filed(h); return (commandId) => h.as(USER).answerTodo({ commandId, itemId: `decision:${id}`, actor: 'user', choice: 'A', text: 'but later' } as never) as never; }, 'closed'],
  ['own words on a decision', async (h) => { const id = await filed(h); return (commandId) => h.as(USER).answerTodo({ commandId, itemId: `decision:${id}`, actor: 'user', text: ' neither ' } as never) as never; }, 'closed'],
  ['a dismissal', async (h) => { const id = await filed(h); return (commandId) => h.as(USER).withdrawDecision({ commandId, id, by: 'user', reason: 'a duplicate' } as never) as never; }, 'closed'],
  ['a hand-over', async (h) => { const id = await asked(h); return (commandId) => h.as(USER).assignTodo({ commandId, itemId: `ask:${id}`, actor: 'user', to: 'person:a' } as never) as never; }, 'open'],
];

describe('a request that is sent again', () => {
  it.each(CALLS)('%s: the same id gives the result of the first sending; a new id is judged by what is there', async (_name, make, after) => {
    const h = await boot();
    const send = await make(h);
    const first = await send('web:1');
    expect(first).toMatchObject({ ok: true });
    expect(await send('web:1')).toMatchObject({ ok: true });
    expect(await send('web:2')).toMatchObject(after === 'closed' ? { ok: false, reason: 'not-open' } : { ok: true });
    expect(await send('web:1')).toMatchObject({ ok: true }); // still so after a refusal of another request
  });
});
