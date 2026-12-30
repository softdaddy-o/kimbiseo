import { describe, expect, it } from 'vitest';
import { COORDINATOR_ACTOR, OwnerQuestions } from '@kimbiseo/contracts';
import type { AskView } from '@kimbiseo/contracts';
import { HOUR, boot, get, mk, ok, start, tr } from './helpers.js';
import type { H } from './helpers.js';

// 2198 (question-brief.md): a question goes to the owner only with its sentence, after the threads that may hold the answer were read.

const OWNER = 'person:owner';
const on = (over: Record<string, unknown> = {}) => boot({ questionBriefs: OwnerQuestions.parse({ briefs: 'on', ...over }) });
const MIN = 60_000;
const say = async (h: H, taskId: string, text: string, by = 'user', ownerWords?: string[]) => ok(h.c.addThread({ commandId: h.cid(), taskId, by, kind: 'comment', text, ref: ownerWords ? { ownerWords } : null } as never));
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

/** An open question of a run that nobody has read for (a run gives its own sentence; a question opened by code or before the setting was on has none). */
async function toAsking(h: H, o: Parameters<typeof mk>[1] = {}, subject = 'which-way') {
  const t = await mk(h, o);
  const runId = await start(h, t.id);
  const r = await ok(tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject, question: 'Which way?', options: ['a', 'b'], brief: sentence([{ taskId: t.id, upTo: 0 }]) } }));
  await h.storage.namespace('ledger').transaction((tx) => tx.update('asks', r.askId as string, { brief: null }));
  return { id: t.id, askId: r.askId as string };
}
/** A question that is with the owner, with a sentence a judgment run wrote. */
async function told(h: H) {
  const a = await toAsking(h);
  const { searched } = await read(h, a.askId);
  expect((await h.c.applyJudgment({ commandId: h.cid(), site: 'brief', actions: [{ op: 'brief', askId: a.askId, brief: sentence(searched) }] } as never)).results[0]).toMatchObject({ ok: true });
  h.clock.advance(MIN);
  return a;
}

async function review(h: H) {
  const t = await mk(h, { ack: 'user' });
  const runId = await start(h, t.id);
  const art = await ok(h.c.registerArtifact({ commandId: h.cid(), taskId: t.id, runId, kind: 'result', path: 'out/r.md', meta: {} }));
  const r = await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId, artifactId: art.id, resultKind: 'done' as string }));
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

  it('a run that asks without the sentence is refused with what is missing, and may ask again; with it the owner has the question at once', async () => {
    const h = await on({ limitWords: ['no code'] });
    const t = await mk(h);
    const runId = await start(h, t.id);
    const ask = (brief?: unknown) => tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'decision', subject: 's', question: 'Which way?', options: ['a', 'b'], ...(brief ? { brief } : {}) } });
    expect(await ask()).toMatchObject({ ok: false, reason: 'ask-brief-missing:what,options,recommend,recommendWhy,searched' });
    expect(await ask(sentence([]))).toMatchObject({ ok: false, reason: `ask-brief-missing:searched #${t.id}` });
    const searched = [{ taskId: t.id, upTo: 0 }];
    expect(await ask(sentence(searched, { options: [{ id: 'a', label: 'Left', effect: 'No code is changed.' }, { id: 'b', label: 'Right', effect: 'It goes right.' }] }))).toMatchObject({ ok: false, reason: 'ask-brief-missing:limits' });
    const r = await ok(ask(sentence(searched)));
    expect(await where(h, { id: t.id, askId: r.askId as string })).toEqual(WITH_OWNER);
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
    const r = await ok(tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject: 's', question: 'Which way?', options: ['a', 'b'], brief: sentence([{ taskId: t.id, upTo: 0 }]) } }));
    await h.storage.namespace('ledger').transaction((tx) => tx.update('tasks', t.id, { blockedBy: [far.id, quiet.id] }));
    await say(h, far.id, 'left');
    const { searched } = await read(h, r.askId as string);
    expect(searched).toHaveLength(3);
    expect(await file(h, r.askId as string, sentence(searched.filter((s) => s.taskId !== far.id)))).toMatchObject({ ok: false, detail: [far.id] });
    expect(await file(h, r.askId as string, sentence(searched.filter((s) => s.taskId !== quiet.id)))).toMatchObject({ ok: true });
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

describe('what a new comment does (2198)', () => {
  const due = async (h: H) => (await h.c.briefsDue({})).length;

  it('a comment of a coordinator does not hide the question: it stays with the owner, says so, and is read for again after an hour', async () => {
    const h = await on();
    const a = await told(h);
    await say(h, a.id, 'the build is fixed', 'coordinator:c1');
    expect(await where(h, a)).toEqual(WITH_OWNER);
    expect((await h.c.todo({ actor: OWNER }))[0]!.brief!.rereadSince).not.toBeNull();
    expect(await due(h)).toBe(0);
    h.clock.advance(HOUR);
    expect(await due(h)).toBe(1);
    // Until the reading finds something, however long that takes, the owner keeps it.
    h.clock.advance(9 * HOUR);
    expect(await where(h, a)).toEqual(WITH_OWNER);
    await file(h, a.askId, sentence((await read(h, a.askId)).searched));
    expect((await h.c.todo({ actor: OWNER }))[0]!.brief!.rereadSince).toBeNull();
  });

  it('a comment of the owner takes it off the list and has it read for at once; not read for within two hours it comes back', async () => {
    const h = await on();
    const a = await told(h);
    await say(h, a.id, 'left, I said');
    expect(await where(h, a)).toEqual(WITH_COORDINATOR);
    expect(await due(h)).toBe(1);
    h.clock.advance(2 * HOUR - 1);
    expect(await where(h, a)).toEqual(WITH_COORDINATOR);
    h.clock.advance(1);
    expect(await where(h, a)).toEqual(WITH_OWNER);
    expect((await h.c.todo({ actor: OWNER }))[0]!.brief!.rereadSince).not.toBeNull();
    expect(await due(h)).toBe(1);
  });

  it('comments of workers, of the judgment and of the system start nothing', async () => {
    const h = await on();
    const a = await told(h);
    for (const by of ['session:s1', 'judgment', 'dispatcher', 'worker:r1', 'unknown']) await say(h, a.id, 'left is better', by);
    h.clock.advance(5 * HOUR);
    expect(await where(h, a)).toEqual(WITH_OWNER);
    expect(await due(h)).toBe(0);
    expect((await h.c.todo({ actor: OWNER }))[0]!.brief!.rereadSince).toBeNull();
  });

  it('an entry somebody else wrote under the name of the owner is no comment of the owner', async () => {
    const probe = await on();
    const p = await told(probe);
    const seq = (await say(probe, p.id, 'x')).seq as number;
    const h = await on({ notByOwner: [seq] });
    const a = await told(h);
    expect((await say(h, a.id, 'go left')).seq).toBe(seq);
    expect(await where(h, a)).toEqual(WITH_OWNER);
    expect(await due(h)).toBe(0);
    const r = await read(h, a.askId);
    expect(r.comments).toEqual([]);
    expect(await file(h, a.askId, { state: 'answered', answer: { taskId: a.id, seq, quote: 'go left' }, searched: r.searched })).toMatchObject({ ok: false, reason: 'quote-not-found' });
  });

  it('an answer a judgment run found is read for again only when the owner said something; the question stays open with the coordinator', async () => {
    const h = await on();
    const a = await toAsking(h);
    const e = await say(h, a.id, 'We go left.');
    const brief = { state: 'answered', answer: { taskId: a.id, seq: e.seq, quote: 'We go left.' }, searched: (await read(h, a.askId)).searched };
    expect((await h.c.applyJudgment({ commandId: h.cid(), site: 'brief', actions: [{ op: 'brief', askId: a.askId, brief }] } as never)).results[0]).toMatchObject({ ok: true, outcome: 'answered' });
    h.clock.advance(MIN);
    await say(h, a.id, 'noted, the work goes on', 'coordinator:c1');
    h.clock.advance(5 * HOUR);
    expect(await due(h)).toBe(0);
    expect((await h.c.asks({ taskId: a.id }))[0]).toMatchObject({ status: 'open' });
    expect(await where(h, a)).toEqual(WITH_COORDINATOR);
    expect((await h.c.attention({ taskId: a.id })).items[0]!.heldBack).toContain('We go left.');
    await say(h, a.id, 'No, right after all.');
    expect(await due(h)).toBe(1);
  });

  it('what a coordinator filed is read for again only when the owner said something', async () => {
    const h = await on();
    const a = await toAsking(h);
    await file(h, a.askId, { state: 'not-for-owner', reason: 'it is being done', searched: (await read(h, a.askId)).searched });
    h.clock.advance(MIN);
    await say(h, a.id, 'my reason is above', 'coordinator:c1');
    h.clock.advance(5 * HOUR);
    expect(await due(h)).toBe(0);
    await say(h, a.id, 'The owner: ask me again', 'coordinator:c1', ['ask me again']);
    expect(await due(h)).toBe(1);
    expect(await where(h, a)).toEqual(WITH_COORDINATOR);
  });

  it('the answer of the owner always counts, also from an old sentence or a question that was taken back, and says what was not seen', async () => {
    const h = await on();
    const a = await told(h);
    const seenAt = (await h.c.todo({ actor: OWNER }))[0]!.brief!.brief!.at;
    await say(h, a.id, 'right is broken today', 'coordinator:c1');
    await say(h, a.id, 'thinking');
    expect(await where(h, a)).toEqual(WITH_COORDINATOR);
    const { searched } = await read(h, a.askId);
    await file(h, a.askId, { state: 'not-for-owner', reason: 'somebody decided', searched });
    const r = await ok(h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${a.askId}`, actor: 'user', choice: 'b', seenAt }));
    expect(r).toMatchObject({ outcome: 'answered', since: [{ taskId: a.id, text: 'right is broken today' }] });
    expect((await h.c.asks({ taskId: a.id }))[0]).toMatchObject({ status: 'answered', answer: { choice: 'b' }, answeredBy: 'user' });
    expect(await h.c.writtenSince({ askId: a.askId, seenAt })).toMatchObject([{ text: 'right is broken today' }]);
  });

  it('the recommendation is the one of the sentence everywhere, also for "accept the recommendation"', async () => {
    const h = await on();
    const a = await review(h);
    const { searched, ask } = await read(h, a.askId);
    expect(ask.recommend).toBe('approve');
    const options = ask.options.map((id) => ({ id, label: `Way ${id}`, effect: 'It goes on.' }));
    expect(await file(h, a.askId, { state: 'ready', what: 'Shall it be accepted?', options, recommend: 'changes', recommendWhy: 'One point is open.', checks: [{ text: 'it runs', state: 'open' }], searched })).toMatchObject({ ok: true });
    const [i] = await h.c.todo({ actor: OWNER });
    expect(i!.input).toMatchObject({ options: expect.arrayContaining([{ id: 'changes', recommended: true }, { id: 'approve', recommended: false }]) });
    expect((await h.c.asks({ status: 'open', audience: 'owner' }))[0]).toMatchObject({ recommend: 'changes', rereadSince: null });
    await say(h, a.id, 'news', 'coordinator:c1');
    await ok(h.c.answerTodo({ commandId: h.cid(), itemId: `ask:${a.askId}`, actor: 'user', acceptRecommended: true, text: 'fix the open point' })).then((r) => expect(r).toMatchObject({ choice: 'changes' }));
    expect((await h.c.asks({ taskId: a.id }))[0]).toMatchObject({ status: 'answered', answer: { choice: 'changes' } });
  });

  it('what changed while the writer read has the question read for again', async () => {
    const h = await on();
    const a = await toAsking(h);
    const r = await read(h, a.askId);
    const t = await get(h, a.id);
    await h.storage.namespace('ledger').transaction((tx) => tx.update('tasks', a.id, { rev: Number(t.rev) + 1 }));
    expect((await h.c.applyJudgment({ commandId: h.cid(), site: 'brief', actions: [{ op: 'brief', askId: a.askId, brief: { ...sentence(r.searched), source: r.source } }] } as never)).results[0]).toMatchObject({ ok: true });
    expect((await h.c.todo({ actor: OWNER }))[0]!.brief!.rereadSince).not.toBeNull();
    h.clock.advance(HOUR);
    expect((await h.c.briefsDue({})).map((x) => x.askId)).toEqual([a.askId]);
  });

  it('only words of the owner are an answer: what a coordinator marks as theirs is, what a coordinator says about the owner is not; spaces and line breaks do not matter', async () => {
    const h = await on();
    const a = await toAsking(h);
    const e = await say(h, a.id, 'Verbatim, from the owner:\n"We go\nleft  now."\n\n- So the owner wants left.\n- Verbatim, from the owner: "Shall we go right?"', 'coordinator:c1', ['We go\nleft  now.']);
    const r = await read(h, a.askId);
    expect(r.comments[0]).toMatchObject({ by: 'coordinator', ownerWords: ['We go\nleft  now.'] });
    const found = (quote: string) => file(h, a.askId, { state: 'answered', answer: { taskId: a.id, seq: e.seq, quote }, searched: r.searched });
    expect(await found('So the owner wants left.')).toMatchObject({ ok: false, reason: 'quote-not-found' });
    expect(await found('Shall we go right?')).toMatchObject({ ok: false, reason: 'quote-not-found' });
    expect(await found('We go left now.')).toEqual({ ok: true, state: 'answered' });
  });

  it('words that a coordinator only reports keep a new question with the coordinator until they are recorded, in whichever thread', async () => {
    const h = await on();
    const a = await toAsking(h);
    const far = await mk(h);
    const other = await mk(h);
    await h.storage.namespace('ledger').transaction((tx) => tx.update('tasks', a.id, { blockedBy: [far.id] }));
    const { seq } = await say(h, far.id, 'The owner said "go left"', 'coordinator:c1');
    const elsewhere = await say(h, other.id, 'The owner said "go left"', 'coordinator:c1');
    const own = await say(h, far.id, 'hello');
    const { searched } = await read(h, a.askId);
    const unrecorded = (taskId: string, n: unknown) => file(h, a.askId, { state: 'unrecorded', entry: { taskId, seq: n }, searched });
    for (const [t, n] of [[far.id, own.seq], [far.id, 9999], [other.id, elsewhere.seq]] as const) expect(await unrecorded(t, n)).toMatchObject({ ok: false, reason: 'not-an-unmarked-report' });
    expect(await unrecorded(far.id, seq)).toEqual({ ok: true, state: 'unrecorded' });
    expect(await where(h, a)).toEqual(WITH_COORDINATOR);
    h.clock.advance(HOUR);
    expect(await due(h)).toBe(0);
    const marked = await say(h, far.id, 'The owner: go left', 'coordinator:c1', ['go left']);
    expect(await due(h)).toBe(1);
    const again = await read(h, a.askId);
    expect(await unrecorded(far.id, marked.seq)).toMatchObject({ ok: false });
    expect(await file(h, a.askId, { state: 'unrecorded', entry: { taskId: far.id, seq: marked.seq }, searched: again.searched })).toMatchObject({ ok: false, reason: 'not-an-unmarked-report' });
    expect(await file(h, a.askId, { state: 'answered', answer: { taskId: far.id, seq: marked.seq, quote: 'go left' }, searched: again.searched })).toEqual({ ok: true, state: 'answered' });
  });

  it('a question the owner has is not taken back for a report of their words, and words of the owner in a far thread have it read for again', async () => {
    const h = await on();
    const a = await told(h);
    const { seq } = await say(h, a.id, 'The owner said "go left"', 'coordinator:c1');
    const { searched } = await read(h, a.askId);
    expect(await file(h, a.askId, { state: 'unrecorded', entry: { taskId: a.id, seq }, searched })).toMatchObject({ ok: false, reason: 'brief-flawed', detail: ['shown'] });
    expect(await where(h, a)).toEqual(WITH_OWNER);
    const far = await mk(h);
    await h.storage.namespace('ledger').transaction((tx) => tx.update('tasks', a.id, { blockedBy: [far.id] }));
    expect(await due(h)).toBe(0);
    await say(h, far.id, 'left');
    expect(await due(h)).toBe(1);
    expect(await where(h, a)).toEqual(WITH_OWNER);
  });

  it('only a coordinator records words of the owner, and only words that stand in the entry', async () => {
    const h = await on();
    const a = await toAsking(h);
    const add = (by: string, ownerWords: unknown) => h.c.addThread({ commandId: h.cid(), taskId: a.id, by, kind: 'comment', text: 'The owner said: go left', ref: { ownerWords } } as never);
    for (const by of ['user', 'unknown', 'session:s1', 'declared:s1', 'worker:r1']) expect(await add(by, ['go left'])).toMatchObject({ ok: false, reason: 'owner-words-not-coordinator' });
    for (const words of [['go right'], ['go left', 'go right'], [''], []]) expect(await add('coordinator:c1', words)).toMatchObject({ ok: false, reason: 'owner-words-not-in-text' });
    expect(await add('coordinator:c1', ['go left'])).toMatchObject({ ok: true });
  });
});

describe('a result to check (2198)', () => {
  it('is read for first like every other question', async () => {
    const h = await on();
    const a = await review(h);
    await expect(where(h, a)).resolves.toEqual(WITH_COORDINATOR);
    expect((await h.c.briefsDue({})).map((d) => d.askId)).toEqual([a.askId]);
  });

  it('says what it must show, one by one, and "all met" only when each has a page to open', async () => {
    const h = await on();
    const a = await review(h);
    const { searched } = await read(h, a.askId);
    const page = { name: 'news page', url: 'https://news.example/' };
    const brief = (over: Record<string, unknown>) => ({ state: 'ready', what: 'Shall this be accepted?', options: ['approve', 'changes', 'continue'].map((id) => ({ id, label: id, effect: `It ends with ${id}.` })), recommend: 'approve', recommendWhy: 'The news is back.', searched, ...over });
    const shown = { text: 'news every day', state: 'shown', page };
    expect(await file(h, a.askId, brief({}))).toMatchObject({ reason: 'brief-flawed', detail: ['checks'] });
    expect(await file(h, a.askId, brief({ checks: [{ ...shown, page: { name: 'feed', url: 'https://news.example/rss.xml' } }] }))).toMatchObject({ reason: 'brief-invalid' });
    expect(await file(h, a.askId, brief({ checks: [{ text: 'news every day', state: 'shown' }] }))).toMatchObject({ reason: 'brief-invalid' });
    expect(await file(h, a.askId, brief({ recommendWhy: 'All criteria are met.', checks: [shown, { text: 'no errors', state: 'said' }] }))).toMatchObject({ reason: 'brief-flawed', detail: ['all-met'] });
    expect(await file(h, a.askId, brief({ recommendWhy: 'All criteria are met.', checks: [shown] }))).toMatchObject({ ok: true });
    expect(await where(h, a)).toEqual(WITH_OWNER);
  });
});

describe('a specification gap (2198)', () => {
  const spec = { goal: 'a failed sync is retried', detail: 'add a bounded retry', output: { artifactKind: 'result' }, successCriteria: [{ id: 'c1', text: 'retried', required: true, check: { kind: 'file', path: 'out/r.md', exists: true } }], scope: { allow: ['src'], forbid: ['secrets/**'] } };
  it('the tasks of the milestone and the tasks its goal names must be read; the answer there is found', async () => {
    const h = await on();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'planned' }));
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
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'planned' }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } }));
    await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec, recommend: { budget: { maxTurns: 40, maxMinutes: 90 } } }] } as never);
    const m = (await h.c.milestones({ projectId: 'alpha' }))[0]!;
    expect(m.spec).toMatchObject({ budget: { maxTurns: 40, maxMinutes: 90 } });
    expect((await h.c.asks({ status: 'open' }))[0]!.items!.map((i) => i.path)).not.toContain('budget');
    expect((await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'spec.budget_set')).toHaveLength(1);
  });
});



describe('the words of the owner since a time (ownerWords)', () => {
  it('takes their own comments and what a coordinator records as theirs, and leaves out the listed entries and what an agent says', async () => {
    const h = await on();
    const t = await mk(h, {});
    await say(h, t.id, 'said before');
    h.clock.advance(HOUR);
    const since = h.clock.now().toISOString();
    await say(h, t.id, 'ask me less often');
    await say(h, t.id, 'the owner said: keep it small', 'coordinator:c1', ['keep it small']);
    await say(h, t.id, 'a report without their words', 'coordinator:c1');
    await say(h, t.id, 'an agent says the owner wants more', 'llm:x');
    const got = await h.c.ownerWords({ since });
    expect(got.entries.map((e) => e.words)).toEqual([['keep it small'], ['ask me less often']]);
    expect(got.cut).toBe(0);
    expect((await h.c.ownerWords({ since, limit: 1 })).cut).toBe(1);
    const listed = await on({ notByOwner: [got.entries[1]!.seq] });
    const u = await mk(listed, {});
    for (let i = 1; i < got.entries[1]!.seq; i++) await say(listed, u.id, `entry ${i}`, 'llm:x');
    await say(listed, u.id, 'written by somebody else');
    expect((await listed.c.ownerWords({ since: '2000-01-01T00:00:00.000Z' })).entries.map((e) => e.seq)).not.toContain(got.entries[1]!.seq);
  });
});
