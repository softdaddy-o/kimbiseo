import { describe, expect, it } from 'vitest';
import { blocksTask } from '@kimbiseo/contracts';
import { artifact, boot, mk, ns, ok, start, tr } from './helpers.js';

// The notice kind (action-items-ai6.md, unit AI-6b): rows N1a, N1, N2, N3 of the transition table, the unique key, and the V6 producer end to end.

async function project(h: Awaited<ReturnType<typeof boot>>, settings: Record<string, unknown> = {}) {
  await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings }));
}
async function finishWithResult(h: Awaited<ReturnType<typeof boot>>, taskId: string, summary: string) {
  const runId = await start(h, taskId);
  const art = await artifact(h, taskId, 'result');
  const r = await tr(h, taskId, 'run-end:result', 'dispatcher', { runId, artifactId: art, summary, resultKind: 'done' });
  return { r, runId };
}

describe('notice: the one list of kinds that do not block a task', () => {
  it('spec_gap and notice do not block; every other kind does', () => {
    expect(['direction', 'decision', 'user_action', 'result_review'].every(blocksTask)).toBe(true);
    expect(blocksTask('spec_gap')).toBe(false);
    expect(blocksTask('notice')).toBe(false);
  });
});

describe('N1 ledger.openNotice', () => {
  it('opens a notice that is a read item, does not move the task and does not take its question slot', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'a task' });
    const r = await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k1', text: 'It is ready to read' });
    expect(r).toMatchObject({ ok: true, outcome: 'opened' });
    const items = await h.c.todo({});
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'read', taskId: t.id, origin: { source: 'ask', askKind: 'notice', question: 'It is ready to read' }, input: { type: 'none' } });
    expect((await h.c.get({ id: t.id }))?.state).toBe('ready'); // no state change
    // the task can still be asked a question: the notice is outside I2
    const runId = await start(h, t.id);
    await ok(tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject: 's', question: 'q', options: ['a'] } }));
  });

  it('a key is spent in every status: a repeat writes nothing, also after the notice was acknowledged or cancelled', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'a task' });
    const first = (await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k', text: 'x' })) as { askId: string };
    expect(await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k', text: 'again' })).toMatchObject({ ok: true, outcome: 'exists', askId: first.askId });
    await ok(h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${first.askId}`, actor: 'user', ack: true } as never));
    expect(await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k', text: 'after the ack' })).toMatchObject({ outcome: 'exists', askId: first.askId });
    const second = (await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k2', text: 'y' })) as { askId: string };
    await ns(h, 'asks'); // read for the count below
    await h.storage.namespace('ledger').transaction((tx) => tx.update('asks', second.askId, { status: 'cancelled' }));
    expect(await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k2', text: 'after the cancel' })).toMatchObject({ outcome: 'exists', askId: second.askId });
    expect((await ns(h, 'asks', { taskId: t.id })).filter((a) => a.kind === 'notice')).toHaveLength(2);
  });

  it('two calls with the same key and different command ids written together leave one row, and the loser answers as a repeat', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'a task' });
    const [a, b] = await Promise.all([
      h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'race', text: 'x' }),
      h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'race', text: 'x' }),
    ]);
    expect([a, b].every((r) => (r as { ok: boolean }).ok)).toBe(true);
    expect(new Set([(a as { askId: string }).askId, (b as { askId: string }).askId]).size).toBe(1);
    expect((await ns(h, 'asks', { taskId: t.id })).filter((x) => x.noticeKey === 'race')).toHaveLength(1);
  });

  it('is refused for a missing task, a done task, a declared session and a session', async () => {
    const h = await boot();
    expect(await h.c.openNotice({ commandId: h.cid(), taskId: '99999', actor: 'user', key: 'k', text: 'x' })).toMatchObject({ ok: false, reason: 'no-such-task' });
    const t = await mk(h, { title: 'a task' });
    expect(await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'session:abc', key: 'k', text: 'x' })).toMatchObject({ ok: false, reason: 'not-allowed' });
    expect(await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'declared:abc', key: 'k', text: 'x' })).toMatchObject({ ok: false, reason: 'not-allowed' });
    const { r } = await finishWithResult(h, t.id, 'done it');
    expect((r as { ok: boolean }).ok).toBe(true);
    expect(await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'late', text: 'x' })).toMatchObject({ ok: false, reason: 'task-done' });
  });

  it('a notice addressed to a person is for that person, not for the owners', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'a task' });
    await ok(h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k', text: 'x', assignee: 'person:alice' }));
    expect(await h.c.todo({})).toEqual([]);
    expect(await h.c.todo({ actor: 'person:alice' })).toHaveLength(1);
  });
});

describe('N2 acknowledge', () => {
  it('closes only a notice: the item is gone, the answer is stored, and a repeat is the same', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'a task' });
    const n = (await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k', text: 'x' })) as { askId: string };
    const cid = h.cid();
    expect(await h.c.answerTodo({ commandId: cid, itemId: `ask:${n.askId}`, actor: 'user', ack: true })).toMatchObject({ ok: true, outcome: 'acked' });
    expect(await h.c.answerTodo({ commandId: cid, itemId: `ask:${n.askId}`, actor: 'user', ack: true })).toMatchObject({ ok: true, outcome: 'acked' });
    expect(await h.c.todo({})).toEqual([]);
    expect((await ns(h, 'asks', { id: n.askId }))[0]).toMatchObject({ status: 'answered', answer: { acked: true }, answeredBy: 'user' });
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${n.askId}`, actor: 'user', ack: true })).toMatchObject({ ok: false, reason: 'not-open' });
  });

  it('another kind of question refuses it, and a session that is not an actor of the notice is refused', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'a task' });
    const runId = await start(h, t.id);
    const r = await ok(tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject: 's', question: 'q', options: ['a'] } }));
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${r.askId as string}`, actor: 'user', ack: true })).toMatchObject({ ok: false, reason: 'not-a-notice' });
    const t2 = await mk(h, { title: 'two' });
    const n = (await h.c.openNotice({ commandId: h.cid(), taskId: t2.id, actor: 'user', key: 'k', text: 'x' })) as { askId: string };
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${n.askId}`, actor: 'session:other', ack: true })).toMatchObject({ ok: false, reason: 'not-your-item' });
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${n.askId}`, actor: 'declared:x', ack: true })).toMatchObject({ ok: false, reason: 'principal-not-proven' });
  });
});

describe('N1a the producer: a result accepted automatically in a project with noticeOnDone', () => {
  it('opens one notice with the summary, in the same transaction as the move to done, and the move does not cancel it', async () => {
    const h = await boot();
    await project(h, { noticeOnDone: true });
    const t = await mk(h, { title: 'ships a thing', project: 'alpha' });
    const { r, runId } = await finishWithResult(h, t.id, 'Shipped the thing in two files.');
    expect(r).toMatchObject({ ok: true, state: 'done' });
    const items = await h.c.todo({});
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: 'read', taskId: t.id, projectId: 'alpha', origin: { question: 'ships a thing: Shipped the thing in two files.' } });
    expect((await ns(h, 'asks', { taskId: t.id }))[0]).toMatchObject({ noticeKey: `done:${runId}`, status: 'open' });
    // kim todo ack closes it; a second telling of the same run (the key) opens nothing
    const id = items[0]!.id;
    await ok(h.c.answerTodo({ commandId: h.cid(), itemId: id, actor: 'user', ack: true }));
    expect(await h.c.todo({})).toEqual([]);
    expect(await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: `done:${runId}`, text: 'again' })).toMatchObject({ outcome: 'exists' });
  });

  it('opens none by default (the setting is false), none without a summary, none when the task needs a review', async () => {
    const h = await boot();
    await project(h, {});
    const t = await mk(h, { title: 'quiet', project: 'alpha' });
    await finishWithResult(h, t.id, 'done');
    expect(await h.c.todo({})).toEqual([]);
    const h2 = await boot();
    await project(h2, { noticeOnDone: true });
    const t2 = await mk(h2, { title: 'no summary', project: 'alpha' });
    await finishWithResult(h2, t2.id, '  ');
    expect(await h2.c.todo({})).toEqual([]);
    const t3 = await mk(h2, { title: 'needs review', project: 'alpha', ack: 'user' } as never);
    await finishWithResult(h2, t3.id, 'checked');
    expect((await h2.c.todo({})).map((i) => i.kind)).toEqual(['review']); // a result review, and no notice
  });
});

describe('N3 a task that is closed cancels the notice that was open before', () => {
  it('cancels an open notice when the task moves to done', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'a task' });
    const n = (await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k', text: 'x' })) as { askId: string };
    expect((await ns(h, 'asks', { id: n.askId }))[0]?.status).toBe('open');
    const { r } = await finishWithResult(h, t.id, 'finished');
    expect((r as { ok: boolean }).ok).toBe(true);
    expect((await ns(h, 'asks', { id: n.askId }))[0]?.status).toBe('cancelled');
    expect(await h.c.todo({})).toEqual([]);
  });
});

describe('a notice is not a question for any reader of the open questions', () => {
  it('ledger.asks leaves it out by default (every reader: dispatcher, judgment, chat, tracker, notifier, reports, board) and gives it only on request', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'a task' });
    await ok(h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k', text: 'read me' }));
    expect(await h.c.asks({ status: 'open' })).toEqual([]);
    expect(await h.c.asks({ taskId: t.id, status: 'open', limit: 1 })).toEqual([]);
    expect(await h.c.asks({ taskId: t.id })).toEqual([]);
    expect(await h.c.asks({ status: 'open', includeNotices: true })).toHaveLength(1);
  });

  it('the attention of the task shows no notice, and a choice cannot close a notice', async () => {
    const h = await boot();
    const t = await mk(h, { title: 'a task' });
    const n = (await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k', text: 'read me' })) as { askId: string };
    expect((await h.c.attention({ taskId: t.id })).items).toEqual([]);
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${n.askId}`, actor: 'user', choice: 'seen' })).toMatchObject({ ok: false, reason: 'use-ack' });
  });

  it('no reader outside the ledger asks for notices: includeNotices appears only in the contract and the ledger', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const root = join(process.cwd());
    const hits: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist' || name === 'test' || name.startsWith('.')) continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|js)$/.test(name) && readFileSync(p, 'utf8').includes('includeNotices')) hits.push(p.slice(root.length + 1).replace(/\\/g, '/'));
      }
    };
    walk(join(root, 'apps'));
    walk(join(root, 'packages'));
    expect(hits.sort()).toEqual(['packages/contracts/src/action-items.ts', 'packages/contracts/src/modules/ledger.ts', 'packages/core/ledger/src/index.ts']);
  });
});
