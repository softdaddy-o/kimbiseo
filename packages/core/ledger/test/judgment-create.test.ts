import { describe, expect, it } from 'vitest';
import { MIN, boot, get, ok } from './helpers.js';
import type { H } from './helpers.js';

// CH2b-1: `create` is complete or refused, `clarify` asks one question, and a follow-up entry is read together with the entry it answers.

const judge = (h: H, actions: Array<Record<string, unknown>>) => h.c.applyJudgment({ commandId: h.cid(), site: 'inbox', actions });

const full = (via: string, over: Record<string, unknown> = {}) => ({
  op: 'create',
  via,
  title: 'Retry the sync job',
  project: 'alpha',
  body: { purpose: 'a failed sync is lost today', successDefinition: 'a failed sync is retried three times', detail: 'add a bounded retry to the sync job' },
  ...over,
});

async function world() {
  const h = await boot();
  await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active' }));
  return h;
}

const post = (h: H, text: string, by = 'user') => ok(h.c.addInbox({ commandId: h.cid(), by, text }));

describe('create is complete or refused', () => {
  it('a complete create makes the task with its fields, its project and the words of the user byte for byte', async () => {
    const h = await world();
    const text = '  retry the sync job\tin alpha,\nplease  ';
    const p = await post(h, text);
    const r = (await judge(h, [full(p.id)])).results[0]!;
    expect(r).toMatchObject({ op: 'create', ok: true });
    const t = await get(h, r.taskId!);
    expect(t).toMatchObject({ title: 'Retry the sync job', project: 'alpha', lane: 'normal', state: 'backlog' });
    expect(t.body).toMatchObject({ purpose: 'a failed sync is lost today', successDefinition: 'a failed sync is retried three times', detail: 'add a bounded retry to the sync job', userWords: text });
    expect(String(t.body.prompt)).toContain('Success definition: a failed sync is retried three times');
    expect(await h.c.inbox({ status: 'created' })).toMatchObject([{ id: p.id, taskId: t.id }]);
  });

  it.each(['title', 'project'])('a create without %s is refused as create-incomplete naming the field, and writes nothing', async (field) => {
    const h = await world();
    const p = await post(h, 'do it');
    for (const blank of [false, true]) {
      const a = full(p.id) as Record<string, unknown>;
      if (blank) a[field] = '   ';
      else delete a[field];
      expect((await judge(h, [a])).results[0]).toMatchObject({ ok: false, reason: `create-incomplete:${field}` });
    }
    expect(await h.c.inbox({ status: 'new' })).toMatchObject([{ id: p.id }]);
    expect(await h.c.find({ states: ['backlog', 'ready'] })).toEqual([]);
  });

  it('a micro task is created from the request text alone: title and project, no purpose, success definition or detail (SP1)', async () => {
    const h = await world();
    const p = await post(h, 'read the sync job and tell me how it retries');
    const r = (await judge(h, [{ op: 'create', via: p.id, title: 'Read the sync job', project: 'alpha' }])).results[0]!;
    expect(r).toMatchObject({ op: 'create', ok: true });
    const t = await get(h, r.taskId!);
    expect(t).toMatchObject({ kind: 'default', milestone: null, spec: null, specRev: 0, specState: 'draft' });
    expect(String(t.body.prompt)).toContain('Request: read the sync job and tell me how it retries');
    expect(await h.c.asks({ status: 'open' })).toEqual([]);
  });

  it('a task that names a milestone needs a goal; a micro task, with or without a declared change, does not (SP1e)', async () => {
    const h = await world();
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1 }));
    const p = await post(h, 'change the retry');
    expect((await judge(h, [{ op: 'create', via: p.id, title: 'Change the retry', project: 'alpha', milestone: 'm1', spec: {} }])).results[0]).toMatchObject({ ok: false, reason: 'create-incomplete:spec.goal' });
    expect((await judge(h, [{ op: 'create', via: p.id, title: 'Change the retry', project: 'alpha', spec: { goal: 1 } }])).results[0]).toMatchObject({ ok: false, reason: 'create-spec-invalid' });
    const p2 = await post(h, 'declare a change');
    expect((await judge(h, [{ op: 'create', via: p2.id, title: 'Declared', project: 'alpha', spec: { output: { artifactKind: 'change' } } }])).results[0]).toMatchObject({ ok: true });
    const done = (await judge(h, [{ op: 'create', via: p.id, title: 'Change the retry', project: 'alpha', spec: { goal: 'retry three times', output: { artifactKind: 'change' } } }])).results[0]!;
    expect(done.ok).toBe(true);
    const t = await get(h, done.taskId!);
    expect(t).toMatchObject({ specState: 'draft', spec: { goal: 'retry three times' } });
    expect(String(t.body.prompt)).toContain('Goal: retry three times');
  });

  it('a project with judgmentAssignable=false is refused to a judgment run, while an import still reaches it', async () => {
    const h = await world();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'code', title: 'Code', status: 'active', settings: { judgmentAssignable: false } }));
    const p = await post(h, 'change the repo');
    expect((await judge(h, [full(p.id, { project: 'code' })])).results[0]).toMatchObject({ ok: false, reason: 'create-project-not-assignable' });
    expect(await h.c.find({ states: ['backlog'] })).toEqual([]);
    expect((await judge(h, [full(p.id, { project: 'alpha' })])).results[0]).toMatchObject({ ok: true });
  });

  it('an unknown project is refused', async () => {
    const h = await world();
    const p = await post(h, 'do it');
    expect((await judge(h, [full(p.id, { project: 'gamma' })])).results[0]).toMatchObject({ ok: false, reason: 'create-project-unknown' });
    expect(await h.c.find({ states: ['backlog'] })).toEqual([]);
  });

  it('every missing field is named, in one refusal', async () => {
    const h = await world();
    const p = await post(h, 'do it');
    expect((await judge(h, [{ op: 'create', via: p.id }])).results[0]).toMatchObject({ ok: false, reason: 'create-incomplete:title,project' });
  });

  it('a repeat of an open task of the same project is refused, a closed one is not, and another project is not', async () => {
    const h = await world();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'beta', title: 'Beta', status: 'active' }));
    const a = await post(h, 'first');
    const first = (await judge(h, [full(a.id)])).results[0]!;
    expect(first.ok).toBe(true);
    const b = await post(h, 'again');
    expect((await judge(h, [full(b.id, { title: '  retry   the SYNC job ' })])).results[0]).toMatchObject({ ok: false, reason: `create-duplicate:${first.taskId}` });
    expect((await judge(h, [full(b.id, { project: 'beta' })])).results[0]).toMatchObject({ ok: true });
    expect(await h.c.inbox({ status: 'new' })).toEqual([]);
  });
});

describe('clarify', () => {
  it('an entry handled between the question and a new request breaks the pair: the question is not closed and its words are not added', async () => {
    const h = await world();
    const q = await post(h, 'fix the thing');
    await judge(h, [{ op: 'clarify', via: q.id, reply: 'Which thing?' }]);
    h.clock.advance(1000);
    const ack = await post(h, 'ok thanks');
    await judge(h, [{ op: 'drop', inboxId: ack.id, reason: 'acknowledgement' }]);
    h.clock.advance(1000);
    const n = await post(h, 'add a retry to the uploader');
    const r = (await judge(h, [full(n.id)])).results[0]!;
    expect(r).toMatchObject({ ok: true });
    expect((await get(h, r.taskId!)).body.userWords).toBe('add a retry to the uploader');
    expect((await h.c.inbox({ status: 'clarifying' })).map((x) => x.id)).toEqual([q.id]);
  });

  it('route of the answer closes the earlier question of the same author; a drop does not (it may be "ok thanks")', async () => {
    const h = await world();
    const other = await post(h, 'seed', 'other');
    const t = (await judge(h, [full(other.id)])).results[0]!.taskId!;
    const q1 = await post(h, 'vague one');
    await judge(h, [{ op: 'clarify', via: q1.id, reply: 'Which?' }]);
    const a1 = await post(h, 'the answer');
    expect((await judge(h, [{ op: 'route', inboxId: a1.id, taskId: t }])).results[0]).toMatchObject({ ok: true });
    expect(await h.c.inbox({ status: 'clarifying' })).toEqual([]);
    expect((await h.c.inbox({ status: 'routed' })).map((r) => r.id).sort()).toEqual([q1.id, a1.id].sort());
    const q2 = await post(h, 'vague two');
    await judge(h, [{ op: 'clarify', via: q2.id, reply: 'Which?' }]);
    const a2 = await post(h, 'never mind');
    await judge(h, [{ op: 'drop', inboxId: a2.id, reason: 'never mind' }]);
    expect((await h.c.inbox({ status: 'clarifying' })).map((r) => r.id)).toEqual([q2.id]);
  });

  it('a clarifying entry can be dropped (the expiry and a paired drop), but not routed', async () => {
    const h = await world();
    const p = await post(h, 'add a retry');
    await judge(h, [{ op: 'clarify', via: p.id, reply: 'Which project is this for?' }]);
    expect((await judge(h, [{ op: 'drop', inboxId: p.id, reason: 'clarify-expired', reply: 'closed' }])).results[0]).toMatchObject({ op: 'drop', ok: true });
    expect(await h.c.inbox({ status: 'dropped' })).toMatchObject([{ id: p.id, reason: 'clarify-expired', reply: 'closed' }]);
  });

  it('sets the entry to clarifying with its reply and creates nothing', async () => {
    const h = await world();
    const p = await post(h, 'add a retry');
    const r = (await judge(h, [{ op: 'clarify', via: p.id, reply: 'Which project is this for?' }])).results[0]!;
    expect(r).toMatchObject({ op: 'clarify', ok: true });
    expect(await h.c.inbox({ status: 'clarifying' })).toMatchObject([{ id: p.id, reply: 'Which project is this for?', taskId: null }]);
    expect(await h.c.find({})).toEqual([]);
    // the entry is no longer new: it cannot be clarified or created from again
    expect((await judge(h, [{ op: 'clarify', via: p.id, reply: 'again?' }])).results[0]).toMatchObject({ ok: false, reason: 'post-not-new' });
    expect((await judge(h, [full(p.id)])).results[0]).toMatchObject({ ok: false, reason: 'post-not-new' });
  });

  it('refuses an empty reply, a reply of several lines and a reply that is too long; the entry stays new', async () => {
    const h = await world();
    const p = await post(h, 'add a retry');
    for (const reply of ['', '   ', 'two\nlines', 'x'.repeat(301)]) {
      expect((await judge(h, [{ op: 'clarify', via: p.id, reply }])).results[0]).toMatchObject({ ok: false, reason: 'reply-invalid' });
    }
    expect(await h.c.inbox({ status: 'new' })).toMatchObject([{ id: p.id, reply: null }]);
  });

  it('an author has at most one clarifying entry per channel: a second clarify is refused, another author or channel is not', async () => {
    const h = await world();
    const a = await post(h, 'first');
    expect((await judge(h, [{ op: 'clarify', via: a.id, reply: 'which?' }])).results[0]).toMatchObject({ ok: true });
    const b = await post(h, 'second');
    expect((await judge(h, [{ op: 'clarify', via: b.id, reply: 'which again?' }])).results[0]).toMatchObject({ ok: false, reason: 'clarify-already-open' });
    const c = await post(h, 'third, from someone else', 'someone-else');
    expect((await judge(h, [{ op: 'clarify', via: c.id, reply: 'which?' }])).results[0]).toMatchObject({ ok: true });
    const d = await ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text: 'on another channel', channel: 'web' }));
    expect((await judge(h, [{ op: 'clarify', via: d.id, reply: 'which?' }])).results[0]).toMatchObject({ ok: true });
  });

  it('is applied once for one command id', async () => {
    const h = await world();
    const p = await post(h, 'add a retry');
    const req = { commandId: 'cmd-1', site: 'inbox' as const, actions: [{ op: 'clarify', via: p.id, reply: 'which?' }] };
    expect((await h.c.applyJudgment(req)).results[0]).toMatchObject({ ok: true });
    expect((await h.c.applyJudgment(req)).results[0]).toMatchObject({ ok: true });
    expect(await h.c.inbox({ status: 'clarifying' })).toHaveLength(1);
  });
});

describe('the follow-up entry', () => {
  it('is read together with the clarifying entry, and one create ends both entries as created with their words in userWords', async () => {
    const h = await world();
    const first = await post(h, 'add a retry');
    await judge(h, [{ op: 'clarify', via: first.id, reply: 'Which project?' }]);
    h.clock.advance(MIN);
    const second = await post(h, 'in alpha, to the sync job');
    const other = await post(h, 'a different author asks something', 'someone-else');
    // The read rule: new and clarifying entries, oldest first.
    const read = await h.c.inbox({ statuses: ['new', 'clarifying'] });
    expect(read.map((r) => [r.id, r.status])).toEqual([[first.id, 'clarifying'], [second.id, 'new'], [other.id, 'new']]);
    expect(await h.c.inbox({ status: 'new' })).toHaveLength(2);

    const r = (await judge(h, [full(second.id)])).results[0]!;
    expect(r).toMatchObject({ ok: true });
    const t = await get(h, r.taskId!);
    expect(t.body.userWords).toBe('add a retry\nin alpha, to the sync job');
    const done = await h.c.inbox({ status: 'created' });
    expect(done.map((x) => [x.id, x.taskId])).toEqual([[first.id, t.id], [second.id, t.id]]);
    // the other author's entry is untouched
    expect(await h.c.inbox({ status: 'new' })).toMatchObject([{ id: other.id }]);
    expect(await h.c.inbox({ status: 'clarifying' })).toEqual([]);
  });

  it('a create that is refused leaves the clarifying entry as it is', async () => {
    const h = await world();
    const first = await post(h, 'add a retry');
    await judge(h, [{ op: 'clarify', via: first.id, reply: 'Which project?' }]);
    h.clock.advance(MIN);
    const second = await post(h, 'in gamma');
    expect((await judge(h, [full(second.id, { project: 'gamma' })])).results[0]).toMatchObject({ ok: false, reason: 'create-project-unknown' });
    expect((await h.c.inbox({ statuses: ['new', 'clarifying'] })).map((r) => r.status)).toEqual(['clarifying', 'new']);
  });
});
