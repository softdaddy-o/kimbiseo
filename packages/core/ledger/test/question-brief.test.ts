import { describe, expect, it } from 'vitest';
import { COORDINATOR_ACTOR } from '@kimbiseo/contracts';
import type { AskView } from '@kimbiseo/contracts';
import { HOUR, boot, get, mk, ok, start, toAsking, tr } from './helpers.js';
import type { H } from './helpers.js';

// 2198 (question-brief.md): a question goes to the owner only with its sentence, after the threads that may hold the answer were read.

const OWNER = 'person:owner';
const on = () => boot({ questionBriefs: 'on' });
const say = async (h: H, taskId: string, text: string, by = 'user') => ok(h.c.addThread({ commandId: h.cid(), taskId, by, kind: 'comment', text } as never));
const list = async (h: H, actor: string) => (await h.c.todo({ actor })).map((i) => i.id);
/** Where the question is on every surface: the owner's list, the owner's questions, the audience of the page. */
async function where(h: H, a: { id: string; askId: string }) {
  const item = `ask:${a.askId}`;
  return {
    owner: (await list(h, OWNER)).includes(item),
    coordinator: (await list(h, COORDINATOR_ACTOR)).includes(item),
    asked: (await h.c.asks({ status: 'open', audience: 'owner' })).some((x: AskView) => x.id === a.askId),
    page: (await h.c.attention({ taskId: a.id })).items.find((x) => x.askId === a.askId)!.audience,
  };
}
const WITH_OWNER = { owner: true, coordinator: false, asked: true, page: 'owner' };
const WITH_COORDINATOR = { owner: false, coordinator: true, asked: false, page: 'coordinator' };
const sentence = (searched: unknown, over: Record<string, unknown> = {}) => ({ state: 'ready', what: 'Which way shall it go?', options: [{ id: 'a', label: 'Left', effect: 'It goes left.' }, { id: 'b', label: 'Right', effect: 'It goes right.' }], recommend: 'a', recommendWhy: 'Left is shorter.', searched, ...over });
const file = (h: H, askId: string, brief: unknown, actor = 'coordinator:c1') => h.c.briefQuestion({ commandId: h.cid(), askId, brief, actor });
const read = async (h: H, askId: string) => (await h.c.briefReading({ askId }))!;

async function review(h: H, lacks?: string[]) {
  const t = await mk(h, { ack: 'user' });
  const runId = await start(h, t.id);
  const art = await ok(h.c.registerArtifact({ commandId: h.cid(), taskId: t.id, runId, kind: 'result', path: 'out/r.md', meta: lacks ? { lacks } : {} }));
  const r = await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId, artifactId: art.id as string }));
  return { id: t.id, askId: r.askId as string };
}

describe('a question of a run (2198)', () => {
  it('with the setting off every question goes to the owner as it is', async () => {
    const h = await boot();
    const a = await toAsking(h);
    expect(await where(h, a)).toEqual(WITH_OWNER);
    expect(await h.c.briefsDue({})).toEqual([]);
  });

  it('stays with the coordinator on every surface until it has its sentence, and the task does not move', async () => {
    const h = await on();
    const a = await toAsking(h);
    expect(await where(h, a)).toEqual(WITH_COORDINATOR);
    expect((await h.c.briefsDue({})).map((d) => d.askId)).toEqual([a.askId]);
    const before = await get(h, a.id);
    expect(await file(h, a.askId, sentence((await read(h, a.askId)).searched))).toEqual({ ok: true, state: 'ready' });
    expect(await where(h, a)).toEqual(WITH_OWNER);
    expect(await h.c.briefsDue({})).toEqual([]);
    expect(await get(h, a.id)).toEqual(before);
    // The owner answers it as before.
    await ok(h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${a.askId}`, actor: 'user', choice: 'a' }));
  });

  it('a brief that leaves out a thread, or a comment that came in between, is refused with the thread', async () => {
    const h = await on();
    const a = await toAsking(h);
    expect(await file(h, a.askId, sentence([]))).toMatchObject({ ok: false, reason: 'unsearched', detail: [a.id] });
    const { searched } = await read(h, a.askId);
    await say(h, a.id, 'go left');
    expect(await file(h, a.askId, sentence(searched))).toMatchObject({ ok: false, reason: 'unsearched', detail: [a.id] });
    expect(await where(h, a)).toEqual(WITH_COORDINATOR);
    expect(await file(h, a.askId, sentence((await read(h, a.askId)).searched))).toMatchObject({ ok: true });
  });

  it('a brief without `searched`, with a flaw, or of another caller is refused', async () => {
    const h = await on();
    const a = await toAsking(h);
    const { searched } = await read(h, a.askId);
    expect(await file(h, a.askId, sentence(undefined))).toMatchObject({ ok: false, reason: 'brief-invalid' });
    expect(await file(h, a.askId, sentence(searched, { recommend: 'c' }))).toMatchObject({ ok: false, reason: 'brief-flawed', detail: ['recommend'] });
    expect(await file(h, a.askId, sentence(searched), 'session:s1')).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await file(h, 'nope', sentence(searched))).toMatchObject({ ok: false, reason: 'no-open-question' });
  });

  it('a comment of the owner after the reading takes the question back; one of a worker does not; it is read for again after an hour', async () => {
    const h = await on();
    const a = await toAsking(h);
    await file(h, a.askId, sentence((await read(h, a.askId)).searched));
    h.clock.advance(60_000);
    await say(h, a.id, 'still working', 'session:s1');
    expect(await where(h, a)).toEqual(WITH_OWNER);
    await say(h, a.id, 'go left, I said');
    expect(await where(h, a)).toEqual(WITH_COORDINATOR);
    expect(await h.c.briefsDue({})).toEqual([]);
    h.clock.advance(HOUR);
    expect((await h.c.briefsDue({})).map((d) => d.askId)).toEqual([a.askId]);
  });

  it('an answer that was found needs an entry of the owner with exactly these words, and stays with the coordinator with the quote', async () => {
    const h = await on();
    const a = await toAsking(h);
    await say(h, a.id, 'a worker says left', 'session:s1');
    await say(h, a.id, 'We go left.\nNo more questions.');
    const r = await read(h, a.askId);
    expect(r.comments.map((c) => c.text)).toEqual(['We go left.\nNo more questions.']);
    const seq = r.comments[0]!.seq;
    const found = (over: Record<string, unknown>) => ({ state: 'answered', answer: { taskId: a.id, seq, quote: 'We go left. No more questions.', ...over }, searched: r.searched });
    expect(await file(h, a.askId, found({ quote: 'We go right.' }))).toMatchObject({ ok: false, reason: 'quote-not-found' });
    expect(await file(h, a.askId, found({ seq: seq - 1, quote: 'a worker says left' }))).toMatchObject({ ok: false, reason: 'quote-not-found' });
    expect(await file(h, a.askId, found({}))).toEqual({ ok: true, state: 'answered' });
    expect(await where(h, a)).toEqual(WITH_COORDINATOR);
    expect((await h.c.attention({ taskId: a.id })).items[0]!.heldBack).toContain(`entry ${seq}: "We go left. No more questions."`);
    expect(await h.c.briefsDue({})).toEqual([]);
  });

  it('a judgment run stores a brief under its own name, and a refusal says why', async () => {
    const h = await on();
    const a = await toAsking(h);
    const { searched } = await read(h, a.askId);
    const run = (brief: unknown) => h.c.applyJudgment({ commandId: h.cid(), site: 'brief', actions: [{ op: 'brief', askId: a.askId, brief }] } as never);
    expect((await run(sentence([]))).results[0]).toMatchObject({ ok: false, reason: `unsearched: ${a.id}` });
    expect((await run({ state: 'not-for-owner', reason: 'another session does it', searched })).results[0]).toMatchObject({ ok: true, outcome: 'not-for-owner' });
    expect((await h.c.asks({ taskId: a.id }))[0]!.brief).toMatchObject({ by: 'judgment', state: 'not-for-owner' });
    expect(await where(h, a)).toEqual(WITH_COORDINATOR);
  });
});

describe('who may, and what is left out (2198)', () => {
  it('a session cannot put a brief on a question through the entrance of the judgment runs', async () => {
    const h = await on();
    const a = await toAsking(h);
    const { searched } = await read(h, a.askId);
    const actions = [{ op: 'brief', askId: a.askId, brief: sentence(searched) }];
    const session = h.as({ kind: 'session', id: 's1' } as never);
    await expect(session.applyJudgment({ commandId: h.cid(), site: 'brief', actions } as never)).rejects.toThrow(/a brief is stored by/);
    await expect(session.settleJudgment({ commandId: h.cid(), key: 'k', site: 'inbox', limits: { attempts: 1, runFailures: 1 }, end: { kind: 'reply', allowed: ['brief'], actions } } as never)).rejects.toThrow(/a brief is stored by/);
    expect((await h.c.asks({ taskId: a.id }))[0]!.brief).toBeNull();
  });

  it('a new comment changes the key of the reading, so a run that used its attempts tries again', async () => {
    const h = await on();
    const a = await toAsking(h);
    const before = (await h.c.briefsDue({}))[0]!.key;
    expect((await h.c.briefsDue({}))[0]!.key).toBe(before);
    await say(h, a.id, 'left, please');
    expect((await h.c.briefsDue({}))[0]!.key).not.toBe(before);
  });

  it('a far thread without a comment of the owner may be missing from `searched`, one with a comment may not', async () => {
    const h = await on();
    const far = await mk(h);
    const quiet = await mk(h);
    const t = await mk(h, { blockedBy: [], state: 'ready' });
    const runId = await start(h, t.id);
    const r = await ok(tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject: 's', question: 'Which way?', options: ['a', 'b'] } }));
    await h.storage.namespace('ledger').transaction((tx) => tx.update('tasks', t.id, { blockedBy: [far.id, quiet.id] }));
    await say(h, far.id, 'left');
    const { searched } = await read(h, r.askId as string);
    expect(searched).toHaveLength(3);
    expect(await file(h, r.askId as string, sentence(searched.filter((s) => s.taskId !== far.id)))).toMatchObject({ ok: false, detail: [far.id] });
    expect(await file(h, r.askId as string, sentence(searched.filter((s) => s.taskId !== quiet.id)))).toMatchObject({ ok: true });
  });

  it('a second result a worker registered for its run does not hide that the first has no conclusion', async () => {
    const h = await on();
    const a = await review(h, ['conclusion']);
    const runId = (await h.c.asks({ taskId: a.id }))[0]!.subject.slice('result-review:'.length);
    await ok(h.c.registerArtifact({ commandId: h.cid(), taskId: a.id, runId, kind: 'result', path: 'out/2.md', meta: { lacks: [] } }));
    expect(await where(h, a)).toEqual(WITH_COORDINATOR);
  });

  it('the list of the owner is not cut by questions that are held back; with the setting off a stored sentence is not shown', async () => {
    const h = await on();
    await toAsking(h, {}, 'one');
    await toAsking(h, {}, 'two');
    const last = await toAsking(h, {}, 'three');
    await file(h, last.askId, sentence((await read(h, last.askId)).searched));
    expect((await h.c.asks({ status: 'open', limit: 1, audience: 'owner' })).map((x) => x.id)).toEqual([last.askId]);
    const off = await boot();
    const a = await toAsking(off);
    await file(off, a.askId, sentence((await read(off, a.askId)).searched));
    expect((await off.c.asks({ taskId: a.id }))[0]!.brief).toBeNull();
  });
});

describe('a result to check (2198)', () => {
  it('with a conclusion it is with the owner at once', async () => {
    const h = await on();
    await expect(where(h, await review(h, ['evidence']))).resolves.toEqual(WITH_OWNER);
  });

  it('without a conclusion, or without the record of it, it is read for first', async () => {
    const h = await on();
    await expect(where(h, await review(h, ['conclusion']))).resolves.toEqual(WITH_COORDINATOR);
    await expect(where(h, await review(h))).resolves.toEqual(WITH_COORDINATOR);
  });

  it('a comment of the owner after it was opened takes it back', async () => {
    const h = await on();
    const a = await review(h, []);
    h.clock.advance(60_000);
    await say(h, a.id, 'fix the title first');
    expect(await where(h, a)).toEqual(WITH_COORDINATOR);
    expect((await h.c.briefsDue({})).map((d) => d.askId)).toEqual([a.askId]);
  });
});

describe('a specification gap (2198)', () => {
  const spec = { goal: 'a failed sync is retried', detail: 'add a bounded retry', output: { artifactKind: 'result' }, successCriteria: [{ id: 'c1', text: 'retried', required: true, check: { kind: 'file', path: 'out/r.md', exists: true } }], scope: { allow: ['src'], forbid: ['secrets/**'] } };
  it('the tasks of the milestone and the tasks its goal names must be read; the answer there is found', async () => {
    const h = await on();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active' }));
    const named = await mk(h, { title: 'ordered elsewhere' });
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry', detail: `ordered in #${named.id}` } }));
    await say(h, named.id, 'Do it now.');
    const r = (await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec, recommend: {} }] } as never)).results[0]!;
    expect(r).toMatchObject({ ok: true, outcome: 'asked' });
    const ask = (await h.c.asks({ status: 'open' })).find((x) => x.kind === 'spec_gap')!;
    expect(await list(h, OWNER)).toEqual([]);
    expect(await list(h, COORDINATOR_ACTOR)).toEqual([`ask:${ask.id}`]);
    const reading = await read(h, ask.id);
    expect(reading.comments.map((c) => [c.taskId, c.text])).toEqual([[named.id, 'Do it now.']]);
    expect(reading.searched).toEqual([{ taskId: named.id, upTo: reading.comments[0]!.seq }]);
    expect(await file(h, ask.id, { state: 'answered', answer: { taskId: named.id, seq: reading.comments[0]!.seq, quote: 'Do it now.' }, searched: reading.searched })).toMatchObject({ ok: true });
  });

  it('the budget is not an item: code takes the recommended one and records it', async () => {
    const h = await on();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active' }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } }));
    await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec, recommend: { budget: { maxTurns: 40, maxMinutes: 90 } } }] } as never);
    const m = (await h.c.milestones({ projectId: 'alpha' }))[0]!;
    expect(m.spec).toMatchObject({ budget: { maxTurns: 40, maxMinutes: 90 } });
    expect((await h.c.asks({ status: 'open' }))[0]!.items!.map((i) => i.path)).not.toContain('budget');
    expect((await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'spec.budget_set')).toHaveLength(1);
  });
});


