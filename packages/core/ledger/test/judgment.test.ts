import { describe, expect, it } from 'vitest';
import { MIN, boot, get, mk, ok, start, toAsking, toWaiting, tr } from './helpers.js';
import type { H } from './helpers.js';

const judge = (h: H, site: 'inbox' | 'thread' | 'wait', actions: Array<Record<string, unknown>>) => h.c.applyJudgment({ commandId: h.cid(), site, actions });

describe('judgment actions (09 4.3)', () => {
  it('create turns a new inbox post into a normal task and closes the post', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active' }));
    const post = await ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text: 'please do x' }));
    const { results } = await judge(h, 'inbox', [{ op: 'create', via: post.id, title: 'do x', project: 'alpha', body: { purpose: 'p', successDefinition: 's', detail: 'd' } }]);
    expect(results[0]).toMatchObject({ ok: true });
    const t = await get(h, results[0]!.taskId!);
    expect(t).toMatchObject({ lane: 'normal', state: 'backlog' });
    expect((await h.c.transitions({ taskId: t.id }))[0]).toMatchObject({ rule: 'V1', actor: 'judgment', evidence: { via: `inbox:${post.id}` } });
    expect(await h.c.inbox({ status: 'created' })).toMatchObject([{ id: post.id, taskId: t.id }]);
    // the same post cannot be used twice
    expect((await judge(h, 'inbox', [{ op: 'create', via: post.id, title: 'again', project: 'alpha', body: { purpose: 'p', successDefinition: 's', detail: 'd' } }])).results[0]).toMatchObject({ ok: false, reason: 'post-not-new' });
  });

  it('route and drop only touch new posts', async () => {
    const h = await boot();
    const t = await mk(h);
    const a = await ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text: 'a' }));
    const b = await ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text: 'b' }));
    const r = await judge(h, 'inbox', [{ op: 'route', inboxId: a.id, taskId: t.id }, { op: 'drop', inboxId: b.id, reason: 'noise' }, { op: 'drop', inboxId: b.id, reason: 'again' }]);
    expect(r.results.map((x) => x.ok)).toEqual([true, true, false]);
    expect((await h.c.inbox({})).map((p) => p.status)).toEqual(['routed', 'dropped']);
  });

  it('answer relays the user\'s own later post as actor user with via', async () => {
    const h = await boot();
    const a = await toAsking(h);
    const before = await ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text: 'old words' }));
    h.clock.advance(MIN);
    const after = await ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text: 'go with a' }));
    const system = await ok(h.c.addInbox({ commandId: h.cid(), by: 'system', text: 'noise' }));
    const t = await get(h, a.id);
    const act = (via: string) => ({ op: 'answer', taskId: a.id, rev: t.rev, askId: a.askId, answer: { choice: 'a' }, via });
    expect((await judge(h, 'thread', [act(`inbox:${before.id}`)])).results[0]).toMatchObject({ ok: false, reason: 'via-before-question' });
    expect((await judge(h, 'thread', [act(`inbox:${system.id}`)])).results[0]).toMatchObject({ ok: false, reason: 'via-not-a-user-post' });
    expect((await judge(h, 'thread', [act('inbox:nope')])).results[0]).toMatchObject({ ok: false, reason: 'via-not-a-user-post' });
    expect((await judge(h, 'thread', [act(`inbox:${after.id}`)])).results[0]).toMatchObject({ ok: true });
    const last = (await h.c.transitions({ taskId: a.id })).at(-1)!;
    expect(last).toMatchObject({ rule: 'V14', actor: 'user', evidence: { via: `inbox:${after.id}`, relayedBy: 'judgment' } });
  });

  it('answer with a stale rev changes nothing', async () => {
    const h = await boot();
    const a = await toAsking(h);
    const post = await ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text: 'x' }));
    h.clock.advance(MIN);
    const late = await ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text: 'y' }));
    void post;
    const r = await judge(h, 'thread', [{ op: 'answer', taskId: a.id, rev: 1, askId: a.askId, answer: {}, via: late.id }]);
    expect(r.results[0]).toMatchObject({ ok: false, reason: 'rev-mismatch' });
    expect((await h.c.asks({ taskId: a.id }))[0]!.status).toBe('open');
  });

  it('promote, demote, hold, close and note go through the table; close leaves a task with a question to the user', async () => {
    const h = await boot();
    const b = await mk(h, { state: 'backlog' });
    const r = await mk(h);
    const q = await toAsking(h);
    const rev = async (id: string) => (await get(h, id)).rev;
    const res = await judge(h, 'thread', [
      { op: 'promote', taskId: b.id, rev: await rev(b.id) },
      { op: 'demote', taskId: r.id, rev: await rev(r.id) },
      { op: 'note', taskId: r.id, text: 'thinking' },
      { op: 'close', taskId: q.id, rev: await rev(q.id), evidence: 'obsolete' },
      { op: 'hold', taskId: r.id, rev: await rev(r.id) + 1, reason: 'wait for a' },
    ]);
    expect(res.results.map((x) => x.ok ? 'ok' : x.reason)).toEqual(['ok', 'ok', 'ok', 'open-ask-user-only', 'ok']);
    expect((await get(h, b.id)).state).toBe('ready');
    expect((await get(h, r.id)).state).toBe('held');
    expect((await h.c.thread({ taskId: r.id }))[0]).toMatchObject({ by: 'judgment', kind: 'note' });
  });

  it('resolve-judgment settles a judgment wait', async () => {
    const h = await boot();
    const t = await mk(h);
    const runId = await start(h, t.id);
    await ok(tr(h, t.id, 'run-end:policy', 'dispatcher', { runId }));
    const w = (await h.c.waits({ taskId: t.id, open: true }))[0]!;
    expect((await judge(h, 'wait', [{ op: 'resolve-judgment', waitId: w.id, verdict: 'met' }])).results[0]).toMatchObject({ ok: true, taskId: t.id });
    expect((await get(h, t.id)).state).toBe('ready');
  });

  it('refuses every row outside the allowed table and records each refusal (V4..V11, V18, V22)', async () => {
    const h = await boot();
    const t = await mk(h);
    const w = await toWaiting(h);
    const bad = ['run-start', 'run-end:result', 'run-end:next', 'run-end:wait', 'run-end:ask', 'run-end:fail', 'wait-met', 'wait-expired', 'reopen', 'sync-update', 'resume', 'set-blocked-by'];
    const res = await judge(h, 'thread', bad.map((op) => ({ op, taskId: t.id, rev: 1 })));
    expect(res.results.every((x) => !x.ok && x.reason === 'op-not-requestable')).toBe(true);
    expect((await get(h, t.id)).state).toBe('ready');
    // an op that exists but is not allowed at this site
    expect((await judge(h, 'inbox', [{ op: 'hold', taskId: t.id, rev: 1, reason: 'x' }])).results[0]).toMatchObject({ ok: false, reason: 'op-not-allowed' });
    expect((await judge(h, 'wait', [{ op: 'note', taskId: w.id, text: 'x' }])).results[0]).toMatchObject({ ok: false, reason: 'op-not-allowed' });
    expect((await judge(h, 'thread', [{ op: 'hold', taskId: t.id }])).results[0]).toMatchObject({ ok: false, reason: 'action-invalid' });
    expect((await judge(h, 'inbox', [{ op: 'assign', via: 'p', tracker: 't', externalId: 'e' }])).results[0]).toMatchObject({ ok: false, reason: 'assign-needs-tracker' });
    const rows = await h.c.transitions({ taskId: t.id });
    expect(rows.filter((r) => r.rule === 'J0').length).toBeGreaterThanOrEqual(bad.length);
    const trace = (await h.c.traceOutbox({ afterSeq: 0, limit: 1000 })).filter((e) => e.name === 'ledger.judgment_action.rejected' && e.taskId === t.id);
    expect(trace.length).toBe(rows.filter((r) => r.rule === 'J0').length);
    expect(trace.every((e) => e.kind === 'failure')).toBe(true);
  });

  it('one refused action does not stop the others', async () => {
    const h = await boot();
    const t = await mk(h, { state: 'backlog' });
    const r = await judge(h, 'thread', [{ op: 'close', taskId: t.id, rev: 99, evidence: 'x' }, { op: 'promote', taskId: t.id, rev: 1 }]);
    expect(r.results.map((x) => x.ok)).toEqual([false, true]);
  });
});
