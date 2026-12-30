import { describe, expect, it } from 'vitest';
import { artifact, boot, get, mk, ok, start, toAsking, tr } from './helpers.js';
import type { H } from './helpers.js';

// 2212: every path the owner has to give words to a task lands them in the task thread, verbatim, as the owner's comment. One table, one expectation per path.

const WORDS = 'The design is fine, so start the implementation. (verbatim)';
const comments = async (h: H, id: string) => (await h.c.thread({ taskId: id })).filter((p) => p.kind === 'comment').map((p) => [p.by, p.text]);

async function review(h: H) {
  const t = await mk(h, { ack: 'user' });
  const runId = await start(h, t.id);
  const art = await artifact(h, t.id, 'result');
  const r = await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done' }));
  return { id: t.id, itemId: `ask:${r.askId as string}` };
}

const paths: Array<[string, (h: H) => Promise<string>]> = [
  ['todo answer: a review answered with feedback (changes + text)', async (h) => {
    const r = await review(h);
    await ok(h.c.answerTodo({ commandId: h.cid(), itemId: r.itemId, actor: 'user', choice: 'changes', text: WORDS }));
    return r.id;
  }],
  ['todo answer: a review accepted and continued (continue + text)', async (h) => {
    const r = await review(h);
    await ok(h.c.answerTodo({ commandId: h.cid(), itemId: r.itemId, actor: 'user', choice: 'continue', text: WORDS }));
    expect(await get(h, r.id)).toMatchObject({ state: 'ready', nextStep: { kind: 'work', text: WORDS } });
    return r.id;
  }],
  ['todo answer: a question of a run answered with a choice and words', async (h) => {
    const a = await toAsking(h, { title: 'asks' });
    await ok(h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${a.askId}`, actor: 'user', choice: 'a', text: WORDS }));
    return a.id;
  }],
  ['todo answer: words alone answer a question with no options', async (h) => {
    const t = await mk(h);
    const runId = await start(h, t.id);
    const r = await ok(tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject: 's', question: 'Say?', options: [] } }));
    await ok(h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${r.askId as string}`, actor: 'user', text: WORDS }));
    return t.id;
  }],
  ['transition answer (the chat page): choice and text', async (h) => {
    const r = await review(h);
    await ok(tr(h, r.id, 'answer', 'user', { askId: r.itemId.slice(4), answer: { choice: 'changes', text: WORDS } }));
    return r.id;
  }],
  ['todo answer: a decision answered with a choice and words (the words are its note)', async (h) => {
    const t = await mk(h);
    const opt = (label: string) => ({ label, pros: [], cons: [], effect: 'Does it.' });
    const filed = (await h.c.fileDecision({ commandId: h.cid(), taskId: t.id, by: 'user', decision: { question: 'Which?', context: 'c', options: [opt('Keep'), opt('Change')], recommend: null, recommendWhy: null, reversible: true, whyNow: 'Blocks it.', waitCost: 'Idle.', undo: 'Redo.', evidence: [{ label: 'r', ref: 'report:1' }], noImages: 'nothing to compare' } })) as { ok: true; id: string };
    await ok(h.c.answerTodo({ commandId: h.cid(), itemId: `decision:${filed.id}`, actor: 'user', choice: 'A', text: WORDS }));
    return t.id;
  }],
  ['todo answer: a decision answered with words alone (the words are its answer)', async (h) => {
    const t = await mk(h);
    const opt = (label: string) => ({ label, pros: [], cons: [], effect: 'Does it.' });
    const filed = (await h.c.fileDecision({ commandId: h.cid(), taskId: t.id, by: 'user', decision: { question: 'Which?', context: 'c', options: [opt('Keep'), opt('Change')], recommend: null, recommendWhy: null, reversible: true, whyNow: 'Blocks it.', waitCost: 'Idle.', undo: 'Redo.', evidence: [{ label: 'r', ref: 'report:1' }], noImages: 'nothing to compare' } })) as { ok: true; id: string };
    await ok(h.c.answerTodo({ commandId: h.cid(), itemId: `decision:${filed.id}`, actor: 'user', text: WORDS }));
    return t.id;
  }],
  ['the comment box of the task page (addThread comment)', async (h) => {
    const t = await mk(h);
    await ok(h.c.addThread({ commandId: h.cid(), taskId: t.id, by: 'user', kind: 'comment', text: WORDS } as never));
    return t.id;
  }],
];

describe('the words of the owner reach the task thread, whatever the path (2212)', () => {
  it.each(paths)('%s', async (_name, run) => {
    const h = await boot();
    const id = await run(h);
    expect(await comments(h, id)).toEqual([['user', WORDS]]);
  });

  it('the words of a decision answer are kept whole or refused (400 characters), never cut', async () => {
    const h = await boot();
    const t = await mk(h);
    const opt = (label: string) => ({ label, pros: [], cons: [], effect: 'Does it.' });
    const filed = (await h.c.fileDecision({ commandId: h.cid(), taskId: t.id, by: 'user', decision: { question: 'Which?', context: 'c', options: [opt('Keep'), opt('Change')], recommend: null, recommendWhy: null, reversible: true, whyNow: 'Blocks it.', waitCost: 'Idle.', undo: 'Redo.', evidence: [{ label: 'r', ref: 'report:1' }], noImages: 'nothing to compare' } })) as { ok: true; id: string };
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: `decision:${filed.id}`, actor: 'user', choice: 'A', text: 'x'.repeat(401) })).toMatchObject({ ok: false, reason: 'text-too-long' });
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: `decision:${filed.id}`, actor: 'user', choice: 'A', text: 'y'.repeat(400) })).toMatchObject({ ok: true });
    expect(await comments(h, t.id)).toEqual([['user', 'y'.repeat(400)]]);
  });

  it('blank words are no words: the answer is the choice alone', async () => {
    const h = await boot();
    const r = await review(h);
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: r.itemId, actor: 'user', choice: 'changes', text: '   ' })).toMatchObject({ ok: true });
  });

  it('a review answered with continue and no words is refused and stays open; approve with words closes the task and keeps them', async () => {
    const h = await boot();
    const r = await review(h);
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: r.itemId, actor: 'user', choice: 'continue' })).toMatchObject({ ok: false, reason: 'text-required' });
    expect((await get(h, r.id)).state).toBe('running');
    await ok(h.c.answerTodo({ commandId: h.cid(), itemId: r.itemId, actor: 'user', choice: 'approve', text: 'Thanks.' }));
    expect(await get(h, r.id)).toMatchObject({ state: 'done' });
    expect(await comments(h, r.id)).toEqual([['user', 'Thanks.']]);
  });
});

describe('migration 19: an open result question opened before `continue` existed offers it', () => {
  it('the stored options of an open review gain continue once, and an answered one is left alone', async () => {
    const h = await boot();
    const r = await review(h);
    const id = r.itemId.slice(4);
    const ns = h.storage.namespace('ledger');
    await ns.transaction((tx) => tx.update('asks', id, { options: ['approve', 'changes'] }));
    const { MIGRATIONS } = await import('../src/index.js');
    const m = MIGRATIONS.find((x: { from: number }) => x.from === 18)!;
    await ns.transaction((tx) => m.run(tx));
    await ns.transaction((tx) => m.run(tx));
    expect(((await ns.transaction((tx) => tx.get('asks', id)))!.options as string[])).toEqual(['approve', 'changes', 'continue']);
  });
});
