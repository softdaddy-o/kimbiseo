import { describe, expect, it } from 'vitest';
import { MIN, artifact, boot, conflictEvidence, get, lastTransition, mk, ns, ok, start, toAsking, toWaiting, tr, vcsConflict } from './helpers.js';
import type { H } from './helpers.js';

// The owner answers an ordinary question in words alone (action-items.md 3.1): one row per kind of question. The words are stored on the question exactly as typed.

const WORDS = '  Wait for Kim,\n then use the small one.  ';
const say = (h: H, askId: string, text = WORDS) => h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${askId}`, actor: 'user', text });
const askRow = async (h: H, id: string) => (await ns(h, 'asks', { id }))[0]!;
const openWaits = async (h: H, taskId: string) => (await h.c.waits({ taskId })).filter((w) => w.resolvedAt === null);
const comments = async (h: H, taskId: string) => (await h.c.thread({ taskId, limit: 50 })).filter((e) => e.by === 'user' && e.kind === 'comment').map((e) => e.text);

async function escalated(h: H) {
  const w = await toWaiting(h, {}, { onExpire: 'escalate_user' });
  h.clock.advance(31 * MIN);
  const r = await ok(tr(h, w.id, 'wait-expired', 'dispatcher', { waitId: w.waitId }));
  return { id: w.id, askId: r.askId as string };
}

describe('words alone on a question of a task', () => {
  it('a result review: the task goes back to work with the words as its next step', async () => {
    const h = await boot();
    const t = await mk(h, { ack: 'user' });
    const runId = await start(h, t.id);
    const r = await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId, artifactId: await artifact(h, t.id, 'result'), resultKind: 'done' }));
    expect(await say(h, r.askId as string)).toMatchObject({ ok: true, state: 'ready' });
    expect(await askRow(h, r.askId as string)).toMatchObject({ status: 'answered', answer: { text: WORDS } });
    expect((await lastTransition(h, t.id)).event).toBe('answer');
    expect((await get(h, t.id)).nextStep).toMatchObject({ kind: 'work', text: WORDS, by: 'user' });
  });

  it('a question a run asked, options or not: the task is ready and the words are in its thread', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    expect(await say(h, a.askId)).toMatchObject({ ok: true, state: 'ready' });
    expect((await askRow(h, a.askId)).answer).toEqual({ text: WORDS });
    expect(await comments(h, a.id)).toEqual([WORDS.trim()]);
  });

  it('a wait that ran out: no option is guessed; a judgment wait holds the question and the words and is queued at once', async () => {
    const h = await boot();
    const e = await escalated(h);
    expect(await say(h, e.askId)).toMatchObject({ ok: true, state: 'waiting' });
    expect(await askRow(h, e.askId)).toMatchObject({ status: 'answered', answer: { text: WORDS } });
    const waits = await openWaits(h, e.id);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ kind: 'judgment', onExpire: 'judgment' });
    const q = (waits[0]!.on as { question: string }).question;
    expect(q).toContain(WORDS.trim());
    expect(q).toContain('did not resolve in time');
    const queued = (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((x) => x.type === 'wait.judgment-queued');
    expect(queued.map((x) => (x.payload as { waitId: string }).waitId)).toEqual([waits[0]!.id]);
    expect(await comments(h, e.id)).toEqual([WORDS.trim()]);
    await ok(tr(h, e.id, 'resolve-judgment', 'judgment', { waitId: waits[0]!.id, verdict: 'met' }));
    expect((await get(h, e.id)).state).toBe('ready');
  });

  it('a version-control conflict: the same judgment wait, and nothing is adopted', async () => {
    const h = await boot();
    const t = await mk(h);
    const runId = await start(h, t.id);
    const r = await ok(tr(h, t.id, 'run-end:conflict', 'dispatcher', conflictEvidence(runId, [vcsConflict('other-identity')])));
    expect(r.askId).toBeTruthy();
    expect(await say(h, r.askId as string)).toMatchObject({ ok: true, state: 'waiting' });
    expect((await openWaits(h, t.id)).map((w) => w.kind)).toEqual(['judgment']);
    expect((await ns(h, 'artifacts', { taskId: t.id })).filter((a) => a.kind === 'change')).toEqual([]);
  });

  it('words that do not settle a conflict bring the same question back, with its options and the wait behind it', async () => {
    const h = await boot();
    const t = await mk(h);
    const runId = await start(h, t.id);
    const r = await ok(tr(h, t.id, 'run-end:conflict', 'dispatcher', conflictEvidence(runId, [vcsConflict('other-identity')])));
    const before = await askRow(h, r.askId as string);
    await ok(say(h, r.askId as string) as never);
    // The wait holds nothing an earlier version does not know: that version builds a `judgment` wait again from `on`, and a field it refuses would send the task back to work.
    expect(Object.keys((await openWaits(h, t.id))[0]!.on as object)).toEqual(['question']);
    await ok(tr(h, t.id, 'resolve-judgment', 'judgment', { waitId: (await openWaits(h, t.id))[0]!.id, verdict: 'escalate' }));
    const again = (await ns(h, 'asks', { taskId: t.id, status: 'open' }))[0]!;
    expect(again.id).not.toBe(before.id);
    expect(again).toMatchObject({ decision: 'vcs-conflict', question: before.question, options: before.options, recommend: before.recommend, fromWait: before.fromWait, answer: null, answeredBy: null });
    expect(await tr(h, t.id, 'answer', 'user', { askId: again.id, answer: { choice: 'keep-waiting' } })).toMatchObject({ ok: true, state: 'waiting' });
    expect((await openWaits(h, t.id))[0]!.kind).toBe('vcs');
  });

  it('the question is found however many comments were written at the same moment', async () => {
    const h = await boot();
    const t = await mk(h);
    const runId = await start(h, t.id);
    const r = await ok(tr(h, t.id, 'run-end:conflict', 'dispatcher', conflictEvidence(runId, [vcsConflict('other-identity')])));
    for (let i = 0; i < 1001; i++) await h.c.addThread({ commandId: `c${i}`, taskId: t.id, by: 'user', kind: 'comment', text: 'x' } as never);
    await ok(say(h, r.askId as string) as never);
    const words = (await ns(h, 'thread', { taskId: t.id })).filter((e) => e.kind === 'comment');
    expect(new Set(words.map((e) => e.at)).size).toBe(1); // the clock stands still: this is the case
    await ok(tr(h, t.id, 'resolve-judgment', 'judgment', { waitId: (await openWaits(h, t.id))[0]!.id, verdict: 'escalate' }));
    expect((await ns(h, 'asks', { taskId: t.id, status: 'open' }))[0]).toMatchObject({ decision: 'vcs-conflict' });
  });

  it('typedAnswers: unread until a judgment run settled the wait or the wait ended; an extended wait counts as read; a done task is not listed', async () => {
    const h = await boot();
    const e = await escalated(h);
    expect(await h.c.typedAnswers({})).toEqual([]);
    await ok(say(h, e.askId) as never);
    const seq = (await ns(h, 'thread', { taskId: e.id })).find((x) => x.kind === 'comment')!.seq;
    const row = { askId: e.askId, taskId: e.id, milestoneId: null, commentSeq: seq };
    expect(await h.c.typedAnswers({})).toEqual([{ ...row, read: false }]);
    // A hold for another reason and a resume leave them unread.
    await ok(tr(h, e.id, 'hold', 'user', { reason: 'later' }));
    expect(await h.c.typedAnswers({})).toEqual([{ ...row, read: false }]);
    await ok(tr(h, e.id, 'resume', 'user', {}));
    const waitId = (await openWaits(h, e.id))[0]!.id as string;
    const q = (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((x) => x.type === 'wait.judgment-queued').at(-1)!;
    const key = `wait:${waitId}:${q.seq}`;
    const c = await h.c.claimJudgment({ key, taskId: e.id, waitId, threadLimit: 5 });
    expect(c).toMatchObject({ ok: true, ownerWords: true });
    const until = new Date(h.now() + 24 * 3_600_000).toISOString();
    const settled = await h.c.settleJudgment({ commandId: 's', key, site: 'wait', read: (c as { read: unknown }).read, limits: { attempts: 3, runFailures: 3 }, end: { kind: 'reply', allowed: ['resolve-judgment'], actions: [{ op: 'resolve-judgment', waitId, verdict: 'extend', until }] } } as never);
    expect(settled).toMatchObject({ outcome: 'applied', mark: { state: 'done' } });
    expect(await openWaits(h, e.id)).toHaveLength(1);
    expect(await h.c.typedAnswers({})).toEqual([{ ...row, read: true }]);
    await ok(tr(h, e.id, 'close', 'user', { reason: 'x' }));
    expect(await h.c.typedAnswers({})).toEqual([]);
  });

  it('a judgment run that relays an answer to such a wait must name an option: words never go in a circle', async () => {
    const h = await boot();
    const e = await escalated(h);
    h.clock.advance(MIN);
    const post = (await h.c.addThread({ commandId: h.cid(), taskId: e.id, by: 'user', kind: 'comment', text: 'go on', runId: null, ref: null } as never)) as { seq: number };
    const act = async (answer: Record<string, unknown>) =>
      (await h.c.applyJudgment({ commandId: h.cid(), site: 'thread', actions: [{ op: 'answer', taskId: e.id, rev: (await get(h, e.id)).rev, askId: e.askId, answer, via: `thread:${post.seq}` }] } as never)).results[0]!;
    expect(await act({ text: 'go on' })).toMatchObject({ ok: false, reason: 'invalid-choice' });
    expect(await act({ choice: 'proceed' })).toMatchObject({ ok: true });
  });

  it('a hold for another reason before the words are read leaves them to be read: the resume queues them again', async () => {
    const h = await boot();
    const e = await escalated(h);
    await ok(say(h, e.askId, 'wait for the release') as never);
    const w = (await openWaits(h, e.id))[0]!;
    await ok(tr(h, e.id, 'hold', 'user', { reason: 'lunch', waitId: w.id })); // naming the wait does not make it the judgment's hold
    await ok(tr(h, e.id, 'resume', 'user'));
    expect((await get(h, e.id)).state).toBe('waiting');
    expect((await openWaits(h, e.id)).map((x) => x.id)).toEqual([w.id]);
    const queued = (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((x) => x.type === 'wait.judgment-queued');
    expect(queued.map((x) => (x.payload as { waitId: string }).waitId)).toEqual([w.id, w.id]);
  });

  it('a task that was held for the words goes on when a person resumes it: the words are not read as "stop" again', async () => {
    const h = await boot();
    const e = await escalated(h);
    await ok(say(h, e.askId, 'stop for now') as never);
    await ok(tr(h, e.id, 'hold', 'judgment', { reason: 'the owner said stop', waitId: (await openWaits(h, e.id))[0]!.id }));
    await ok(tr(h, e.id, 'resume', 'user'));
    expect((await get(h, e.id)).state).toBe('ready');
    expect(await openWaits(h, e.id)).toEqual([]);
  });

  it('the line written when the reading takes too long does not repeat the words', async () => {
    const h = await boot();
    const e = await escalated(h);
    await ok(say(h, e.askId, 'secret plan') as never);
    for (let i = 0, atLimit = false; !atLimit && i < 50; i++) {
      const w = (await openWaits(h, e.id))[0]!;
      atLimit = Date.parse(w.until) >= Date.parse(w.escalateAfter);
      h.clock.advance(Math.max(0, Date.parse(w.until) - h.now()) + 1);
      await ok(tr(h, e.id, 'wait-expired', 'dispatcher', { waitId: w.id }));
    }
    const system = (await h.c.thread({ taskId: e.id, limit: 50 })).filter((x) => x.kind === 'system').map((x) => x.text).join('\n');
    expect(system).toContain('a judgment run to read the owner answer');
    expect(system).not.toContain('secret plan');
  });

  it('an unknown option stays refused, with words or without', async () => {
    const h = await boot();
    const e = await escalated(h);
    const rev = (await get(h, e.id)).rev;
    expect(await tr(h, e.id, 'answer', 'user', { askId: e.askId, answer: { choice: 'nope', text: 'x' } }, rev)).toMatchObject({ ok: false, reason: 'invalid-choice' });
    expect(await tr(h, e.id, 'answer', 'user', { askId: e.askId, answer: {} }, rev)).toMatchObject({ ok: false, reason: 'invalid-choice' });
  });

  it('blank words are refused on every kind and change nothing', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    const e = await escalated(h);
    for (const id of [a.askId, e.askId]) {
      expect(await say(h, id, ' \n ')).toMatchObject({ ok: false, reason: 'answer-empty' });
      expect(await askRow(h, id)).toMatchObject({ status: 'open', answer: null });
    }
    // The answer transition itself holds the rule, so every surface has it.
    expect(await tr(h, a.id, 'answer', 'user', { askId: a.askId, answer: { text: '  ' } })).toMatchObject({ ok: false, reason: 'answer-empty' });
  });

  it('sent twice it is one answer, and a later one is told the question is closed', async () => {
    const h = await boot();
    const e = await escalated(h);
    const commandId = h.cid();
    const req = { commandId, itemId: `ask:${e.askId}`, actor: 'user', text: WORDS };
    const first = await h.c.answerTodo(req);
    expect(await h.c.answerTodo(req)).toEqual(first);
    expect(await openWaits(h, e.id)).toHaveLength(1);
    expect(await comments(h, e.id)).toHaveLength(1);
    expect(await say(h, e.askId, 'other')).toMatchObject({ ok: false, reason: 'not-open' });
    // Two tabs send different words under the one command id of the question: the second is told, its words are not reported as sent.
    expect(await h.c.answerTodo({ ...req, text: 'other' })).toMatchObject({ ok: false, reason: 'not-open' });
    expect((await askRow(h, e.askId)).answer).toEqual({ text: WORDS });
    // The same words with an option in one tab and alone in the other are two answers too.
    const g = await toAsking(h, { title: 'tabs' });
    const tab = { commandId: 'tabs', itemId: `ask:${g.askId}`, actor: 'user', text: 'Fix the report' };
    const choice = ((await askRow(h, g.askId)).options as string[])[0]!;
    expect(await h.c.answerTodo({ ...tab, choice })).toMatchObject({ ok: true });
    expect(await h.c.answerTodo(tab)).toMatchObject({ ok: false, reason: 'not-open' });
    // The same at the same moment: exactly one is recorded, and only that one is told so.
    const f = await escalated(h);
    const both = await Promise.all(['one', 'two'].map((text) => h.c.answerTodo({ commandId: 'same', itemId: `ask:${f.askId}`, actor: 'user', text })));
    expect(both.filter((r) => r.ok)).toHaveLength(1);
    expect(both.find((r) => !r.ok)).toMatchObject({ reason: 'not-open' });
    expect((await askRow(h, f.askId)).answer).toEqual({ text: both[0]!.ok ? 'one' : 'two' });
  });

  it('a run that asks the same subject again gets the words, whole', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' }, 'which-way');
    const long = `${'long words '.repeat(200)}END`;
    await ok(say(h, a.askId, long) as never);
    const runId = await start(h, a.id);
    await ok(tr(h, a.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject: 'which-way', question: 'again?', options: ['a', 'b'] } }));
    expect((await get(h, a.id)).nextStep!.text).toContain(long);
  });
});

describe('words alone on a specification question', () => {
  const spec = (goal: string) => ({ goal, detail: 'add a bounded retry to the sync job', output: { artifactKind: 'result' }, successCriteria: [{ id: 'c1', text: 'retried', required: true, check: { kind: 'file', path: 'out/result.md', exists: true } }], scope: { allow: ['src'], forbid: ['secrets/**'] } });
  const draft = async (h: H, goal: string) => {
    const m = (await h.c.milestones({ projectId: 'alpha' })).find((x) => x.id === 'm1')!;
    return (await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: m.specRev, spec: spec(goal), recommend: {} }] } as never)).results[0]!;
  };
  const openGap = async (h: H) => (await h.c.asks({ status: 'open' })).find((a) => a.kind === 'spec_gap');
  async function asked() {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'planned' }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } }));
    await draft(h, 'a failed sync is retried');
    return h;
  }

  it('the specification is not changed or approved; the milestone goes back to the drafting run with the words, once', async () => {
    const h = await asked();
    const gap = (await openGap(h))!;
    const before = (await h.c.milestones({ projectId: 'alpha' }))[0]!;
    expect(await say(h, gap.id)).toMatchObject({ ok: true, outcome: 'words' });
    expect(await askRow(h, gap.id)).toMatchObject({ status: 'answered', answer: { text: WORDS }, answeredBy: 'user' });
    const after = (await h.c.milestones({ projectId: 'alpha' }))[0]!;
    expect({ spec: after.spec, specRev: after.specRev, specState: after.specState }).toEqual({ spec: before.spec, specRev: before.specRev + 1, specState: 'draft' });
    expect(await h.c.specDrafts({ limit: 20 })).toMatchObject([{ ownerId: 'm1', splitRequested: false, ownerWords: { askId: gap.id, text: WORDS } }]);
    // The draft made from the words is asked about again: the owner approves it, a model never does.
    expect(await draft(h, 'a failed sync is retried twice')).toMatchObject({ ok: true, outcome: 'asked' });
    expect(await h.c.specDrafts({ limit: 20 })).toEqual([]);
    const second = (await openGap(h))!;
    expect(second.id).not.toBe(gap.id);
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${second.id}`, actor: 'user', acceptRecommended: true })).toMatchObject({ ok: true, outcome: 'approved' });
  });

  it('a draft written before the words is refused, so it cannot use them up; an unchanged draft leaves the second question to ask', async () => {
    const h = await asked();
    const m = (await h.c.milestones({ projectId: 'alpha' }))[0]!;
    await ok(say(h, (await openGap(h))!.id) as never);
    const stale = (await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: m.specRev, spec: spec('stale'), recommend: {} }] } as never)).results[0]!;
    expect(stale).toMatchObject({ ok: false, reason: 'spec-rev-mismatch' });
    // An edit of the specification in between does not lose the words, and they come before the other drafts.
    await ok(h.c.setSpec({ commandId: h.cid(), ownerKind: 'milestone', ownerId: 'm1', spec: { goal: 'edited' }, expectSpecRev: m.specRev + 1, actor: 'user' } as never));
    await ok(h.c.putProject({ commandId: h.cid(), id: 'aaa', title: 'A', status: 'active' }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'a1', projectId: 'aaa', order: 1, goal: { title: 'A' } }));
    expect(await h.c.specDrafts({ limit: 1 })).toMatchObject([{ ownerId: 'm1', ownerWords: { text: WORDS } }]);
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'a1', projectId: 'aaa', order: 1, status: 'done' }));
    expect(await draft(h, 'a failed sync is retried')).toMatchObject({ ok: true, outcome: 'asked' });
    expect(await h.c.specDrafts({ limit: 20 })).toEqual([]);
  });

  it('typedAnswers lists the words of a milestone whose project was parked before a draft read them', async () => {
    const h = await asked();
    const gap = (await openGap(h))!;
    await ok(say(h, gap.id) as never);
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'parked' } as never));
    expect(await h.c.specDrafts({ limit: 20 })).toEqual([]);
    const row = { askId: gap.id, taskId: null, milestoneId: 'm1', commentSeq: null, read: false };
    expect(await h.c.typedAnswers({})).toEqual([row]);
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'planned' } as never));
    await draft(h, 'goal two');
    expect(await h.c.typedAnswers({})).toEqual([]);
  });

  it('the words of the second question are read too, before a split is asked for', async () => {
    const h = await asked();
    await ok(say(h, (await openGap(h))!.id, 'first') as never);
    await draft(h, 'goal two');
    await ok(say(h, (await openGap(h))!.id, 'second') as never);
    expect(await h.c.specDrafts({ limit: 20 })).toMatchObject([{ splitRequested: false, questionsUsed: 2, ownerWords: { text: 'second' } }]);
    expect(await draft(h, 'goal three')).toMatchObject({ ok: true, outcome: 'split-requested' });
    expect(await h.c.specDrafts({ limit: 20 })).toMatchObject([{ splitRequested: true, ownerWords: null }]);
  });

  it('blank words, and words together with values or a choice, are refused', async () => {
    const h = await asked();
    const id = (await openGap(h))!.id;
    expect(await say(h, id, '  ')).toMatchObject({ ok: false, reason: 'answer-empty' });
    expect(await h.c.answerSpecGap({ commandId: h.cid(), askId: id, answer: { text: ' ' }, actor: 'user' } as never).then(() => 'accepted', () => 'refused')).toBe('refused');
    expect(await h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${id}`, actor: 'user', acceptRecommended: true, text: 'x' })).toMatchObject({ ok: false, reason: 'answer-shape' });
    expect(await askRow(h, id)).toMatchObject({ status: 'open' });
  });
});
