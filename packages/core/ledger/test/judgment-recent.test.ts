import { describe, expect, it } from 'vitest';
import { MIN, boot, get, mk, ok } from './helpers.js';
import type { H } from './helpers.js';

// CH1c: every answered entry keeps the sentence the assistant said back, and the recent exchanges of an author are read from the entries.

const judge = (h: H, actions: Array<Record<string, unknown>>) => h.c.applyJudgment({ commandId: h.cid(), site: 'inbox', actions });
const post = (h: H, text: string, by = 'user', channel = 'cli') => ok(h.c.addInbox({ commandId: h.cid(), by, text, channel }));
const full = (via: string, over: Record<string, unknown> = {}) => ({
  op: 'create',
  via,
  title: 'Retry the sync job',
  project: 'alpha',
  body: { purpose: 'a failed sync is lost today', successDefinition: 'a failed sync is retried three times', detail: 'add a bounded retry' },
  ...over,
});

async function world() {
  const h = await boot();
  await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active' }));
  return h;
}

describe('the sentence the assistant says back', () => {
  it('create, route, drop and clarify each record it on the entry; none is recorded as null', async () => {
    const h = await world();
    const t = await mk(h);
    const a = await post(h, 'a');
    const b = await post(h, 'b');
    const c = await post(h, 'c');
    const d = await post(h, 'd');
    const r = await judge(h, [
      full(a.id, { reply: 'Created the task.' }),
      { op: 'route', inboxId: b.id, taskId: t.id, reply: 'Added to the open task.' },
      { op: 'drop', inboxId: c.id, reason: 'a report, not a request', reply: 'Shall I add a retry to the sync job?' },
      { op: 'clarify', via: d.id, reply: 'Which project?' },
    ]);
    expect(r.results.map((x) => x.ok)).toEqual([true, true, true, true]);
    const rows = await h.c.inbox({});
    expect(rows.map((x) => [x.id, x.status, x.reply, x.reason])).toEqual([
      [a.id, 'created', 'Created the task.', null],
      [b.id, 'routed', 'Added to the open task.', null],
      [c.id, 'dropped', 'Shall I add a retry to the sync job?', 'a report, not a request'],
      [d.id, 'clarifying', 'Which project?', null],
    ]);
    const e = await post(h, 'e');
    await judge(h, [{ op: 'drop', inboxId: e.id, reason: 'noise' }]);
    expect((await h.c.inbox({ status: 'dropped' })).find((x) => x.id === e.id)).toMatchObject({ reply: null, reason: 'noise' });
  });

  it('a sentence of several lines or over 300 characters is refused for create, route and drop, and nothing is written', async () => {
    const h = await world();
    const t = await mk(h);
    const a = await post(h, 'a');
    const b = await post(h, 'b');
    const c = await post(h, 'c');
    for (const reply of ['two\nlines', 'x'.repeat(301)]) {
      const r = await judge(h, [full(a.id, { reply }), { op: 'route', inboxId: b.id, taskId: t.id, reply }, { op: 'drop', inboxId: c.id, reason: 'x', reply }]);
      expect(r.results.map((x) => x.reason)).toEqual(['reply-invalid', 'reply-invalid', 'reply-invalid']);
    }
    expect((await h.c.inbox({ status: 'new' })).map((x) => x.id)).toEqual([a.id, b.id, c.id]);
    expect(await h.c.find({ states: ['backlog'] })).toEqual([]);
  });
});

describe('recentExchanges', () => {
  it('returns the answered entries of one author on one channel, oldest first, with outcome, task and drop reason; not new or clarifying entries', async () => {
    const h = await world();
    const e1 = await post(h, 'sync keeps failing at night');
    await judge(h, [{ op: 'drop', inboxId: e1.id, reason: 'a report', reply: 'Shall I add a retry to the sync job in alpha?' }]);
    h.clock.advance(MIN);
    const e2 = await post(h, 'login page is broken');
    const made = (await judge(h, [full(e2.id, { title: 'Fix the login page', reply: 'Created "Fix the login page".' })])).results[0]!;
    h.clock.advance(MIN);
    const e3 = await post(h, 'make it urgent');
    await judge(h, [{ op: 'route', inboxId: e3.id, taskId: made.taskId!, reply: 'Noted on that task.' }]);
    h.clock.advance(MIN);
    const e4 = await post(h, 'another thing');
    await judge(h, [{ op: 'clarify', via: e4.id, reply: 'Which project?' }]);
    await post(h, 'not yet read');
    await post(h, 'someone else', 'someone-else');
    await post(h, 'on the web channel', 'user', 'web');

    const r = await h.c.recentExchanges({ by: 'user', channel: 'cli' });
    expect(r.map((x) => x.entryId)).toEqual([e1.id, e2.id, e3.id]);
    expect(r[0]).toMatchObject({ text: 'sync keeps failing at night', outcome: { status: 'dropped', taskId: null, reason: 'a report' }, assistant: 'Shall I add a retry to the sync job in alpha?' });
    expect(r[1]).toMatchObject({ outcome: { status: 'created', taskId: made.taskId, reason: null }, assistant: 'Created "Fix the login page".' });
    expect(r[2]).toMatchObject({ outcome: { status: 'routed', taskId: made.taskId }, assistant: 'Noted on that task.' });
    expect((await get(h, made.taskId!)).title).toBe('Fix the login page');
  });

  it('keeps only the newest limit, still oldest first', async () => {
    const h = await world();
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const p = await post(h, `s${i}`);
      ids.push(p.id);
      await judge(h, [{ op: 'drop', inboxId: p.id, reason: 'noise' }]);
      h.clock.advance(MIN);
    }
    expect((await h.c.recentExchanges({ by: 'user', limit: 3 })).map((x) => x.entryId)).toEqual(ids.slice(-3));
    expect(await h.c.recentExchanges({ by: 'nobody' })).toEqual([]);
  });
});
