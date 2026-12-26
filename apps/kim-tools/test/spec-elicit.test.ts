import { describe, expect, it } from 'vitest';
import type { JudgmentEngine, JudgmentInput, JudgmentLookup, JudgmentPrepared, ProfileBody, RunView } from '@kimbiseo/contracts';
import { ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { MILESTONES_PER_PROJECT, MILESTONES_TOTAL, createDispatcher } from '@kimbiseo/dispatcher';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';

// SP1b (core-schema 5.3b): the J4 spec site and the questions about a specification, through the judgment batch, a real ledger and a scripted engine.

const PROFILE: ProfileBody = { model: 'm', timeoutSec: 60, prefer: ['fake'] };

type Step = { actions: Array<Record<string, unknown> & { op: string }> } | { fail: string } | { run: string };

function engineOf(script: Step[] | ((i: JudgmentInput) => Step)) {
  const calls: JudgmentInput[] = [];
  const engine: JudgmentEngine = {
    capabilities: { llm: Array.isArray(script) && script.some((x) => 'run' in x) },
    async prepare(input): Promise<JudgmentPrepared> {
      calls.push(input);
      const step = typeof script === 'function' ? script(input) : (script[Math.min(calls.length - 1, script.length - 1)] as Step);
      if ('fail' in step) throw new Error(step.fail);
      if ('run' in step) return { kind: 'run', runSpec: { prompt: step.run } };
      return { kind: 'result', result: { summary: 'scripted', actions: step.actions } };
    },
  };
  return { engine, calls };
}

// The project is not active, so every plan of these cases is asked for (SV3 `project-not-active`); what code takes without asking is in plan-taken.test.ts.
async function world(o: { engine?: JudgmentEngine | null; minGapSec?: number; dailyMax?: number; sessions?: Record<string, unknown>; providers?: unknown[]; tokens?: Record<string, unknown>; maxAttempts?: number; maxRunFailures?: number; acceptNew?: boolean; questionBriefs?: 'on' } = {}) {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('id'), ...(o.questionBriefs ? { questionBriefs: o.questionBriefs } : {}) });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  const c = client(ledgerContract, t);
  await c.putProject({ commandId: 'p1', id: 'alpha', title: 'Alpha', status: 'planned' });
  const engine = o.engine === undefined ? engineOf([{ actions: [] }]).engine : o.engine;
  const lookup: JudgmentLookup = { get: (id) => (id === 'fake' && engine ? engine : undefined), list: () => (engine ? [{ id: 'fake', llm: false }] : []) };
  const sessions = { active: async () => [] as RunView[], cancel: async () => ({ run: null }), ...(o.sessions ?? {}) };
  const make = () =>
    createDispatcher({
      storage: storage.namespace('dispatcher'),
      ledger: c,
      sessions: sessions as never,
      tokens: (o.tokens ?? {}) as never,
      providers: () => (o.providers ?? []) as never,
      profiles: { judgment: PROFILE, 'worker-small': { ...PROFILE } },
      workDir: 'work',
      clock,
      logger: nullLogger,
      acceptNew: () => o.acceptNew ?? false,
      judgment: { engines: () => lookup, sandboxDir: 'sandbox', threadScanMs: 0, pollMs: 1, minGapSec: o.minGapSec ?? 0, dailyMax: o.dailyMax ?? 200, ...(o.maxAttempts ? { maxAttempts: o.maxAttempts } : {}), ...(o.maxRunFailures ? { maxRunFailures: o.maxRunFailures } : {}) },
    });
  const d = await make();
  const advance = (ms: number) => clock.advance(ms);
  const round = async (dispatcher = d) => {
    await dispatcher.tick();
    await dispatcher.judgmentIdle();
  };
  const events = async () => (await d.handlers.traceOutbox({ afterSeq: 0, limit: 1000 })) as unknown as Array<{ name: string; reason?: string; outcome?: string }>;
  return { clock, c, d, make, round, events, advance };
}


const full = {
  goal: 'a failed sync is retried',
  detail: 'add a bounded retry to the sync job',
  output: { artifactKind: 'result' },
  successCriteria: [{ id: 'c1', text: 'retried', required: true, check: { kind: 'file', path: 'out/result.md', exists: true } }],
  scope: { allow: ['src'], forbid: ['secrets'] },
};
const other = { id: 'x-other', when: { kind: 'other' }, action: 'skip-record', reversible: true };

async function withMilestone(engine: JudgmentEngine, o: Parameters<typeof world>[0] = {}) {
  const w = await world({ ...o, engine });
  await w.c.putMilestone({ commandId: 'ms', id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } });
  return w;
}
const gaps = async (c: Awaited<ReturnType<typeof world>>['c']) => (await c.asks({})).filter((a) => a.kind === 'spec_gap');

describe('SP1b: a milestone draft by the spec site', () => {
  it('a draft with two missing paths and one risky inferred path produces exactly one question, and "as recommended" fills and approves in one answer', async () => {
    const { engine, calls } = engineOf((i) =>
      i.site === 'spec' ? { actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec: full }] } : { actions: [] },
    );
    const w = await withMilestone(engine);
    await w.round();
    expect(calls.map((x) => x.site)).toEqual(['spec']);
    const asks = await gaps(w.c);
    expect(asks).toHaveLength(1);
    expect(asks[0]!.items!.map((x) => x.path)).toEqual(['exceptions.other', 'scope.forbid', 'approve']);
    // Nobody is asked again, and the engine is not asked again while the question is open.
    await w.round();
    await w.round();
    expect(calls).toHaveLength(1);
    expect(await gaps(w.c)).toHaveLength(1);
    const r = await w.c.answerSpecGap({ commandId: 'ans', askId: asks[0]!.id, answer: { choice: 'accept-recommended' }, actor: 'user' });
    expect(r).toMatchObject({ ok: true, specState: 'approved' });
    await w.round();
    expect(calls).toHaveLength(1);
  });

  it('a third question is never asked: propose-split is requested of the engine instead, once', async () => {
    const { engine, calls } = engineOf((i) => {
      if (i.site !== 'spec') return { actions: [] };
      const o = (i.bundle.context.specOwners as Array<{ ownerId: string; specRev: number; splitRequested: boolean }>)[0]!;
      return o.splitRequested
        ? { actions: [{ op: 'propose-split', ownerKind: 'milestone', ownerId: o.ownerId, reason: 'too big', parts: [{ title: 'a', goal: 'ga' }, { title: 'b', goal: 'gb' }] }] }
        : { actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: o.ownerId, expectSpecRev: o.specRev, spec: full }] };
    });
    const w = await withMilestone(engine);
    await w.round();
    const bad = { values: { budget: { maxTurns: 9, maxMinutes: 9 }, 'exceptions.other': other, 'scope.forbid': ['secrets'] } };
    expect(await w.c.answerSpecGap({ commandId: 'a1', askId: (await gaps(w.c))[0]!.id, answer: bad, actor: 'user' })).toMatchObject({ ok: true, outcome: 'asked' });
    const second = (await gaps(w.c)).find((a) => a.status === 'open')!;
    expect(await w.c.answerSpecGap({ commandId: 'a2', askId: second.id, answer: { values: { 'exceptions.x-other': other } }, actor: 'user' })).toMatchObject({ ok: true, outcome: 'split-requested' });
    expect(await gaps(w.c)).toHaveLength(2);
    await w.round();
    const last = calls[calls.length - 1]!;
    expect(last.site).toBe('spec');
    expect((last.bundle.context.specOwners as Array<{ splitRequested: boolean }>)[0]!.splitRequested).toBe(true);
    expect((await w.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'spec.split_proposed')).toHaveLength(1);
    const n = calls.length;
    await w.round();
    expect(calls).toHaveLength(n);
    expect(await gaps(w.c)).toHaveLength(2);
  });

  it('an answer in words alone goes back to the engine once, and the new draft is asked about again', async () => {
    const { engine, calls } = engineOf((i) => {
      if (i.site !== 'spec') return { actions: [] };
      const o = (i.bundle.context.specOwners as Array<{ ownerId: string; specRev: number; ownerWords: string | null }>)[0]!;
      return { actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: o.ownerId, expectSpecRev: o.specRev, spec: o.ownerWords === null ? full : { ...full, goal: o.ownerWords } }] };
    });
    const w = await withMilestone(engine);
    await w.round();
    expect(await w.c.answerTodo({ commandId: 'w1', itemId: `ask:${(await gaps(w.c))[0]!.id}`, actor: 'user', text: 'retry twice, then stop' })).toMatchObject({ ok: true, outcome: 'words' });
    await w.round();
    await w.round();
    expect(calls).toHaveLength(2);
    const open = (await gaps(w.c)).filter((a) => a.status === 'open');
    expect(open).toHaveLength(1);
    expect((await w.c.milestones({ projectId: 'alpha' }))[0]).toMatchObject({ specState: 'draft', spec: { goal: 'retry twice, then stop' } });
  });

  it('words are read again a day after an outage in which every started run failed', async () => {
    let outage = false;
    let reads = 0;
    let owner = { ownerId: '', specRev: 0 };
    const engine: JudgmentEngine = {
      capabilities: { llm: true },
      async prepare(i): Promise<JudgmentPrepared> {
        const o = (i.bundle.context.specOwners as Array<{ ownerId: string; specRev: number }> | undefined)?.[0];
        if (o) owner = o;
        reads++;
        return { kind: 'run', runSpec: { prompt: 'draft' } };
      },
    };
    const view = () =>
      ({ id: 'run-j', taskId: null, kind: 'judgment', status: 'ended', provider: 'fake', model: 'm', account: 'acc', reservationId: 'res', usage: null, ...(outage ? { outcome: 'error', result: { reason: 'limit' } } : { outcome: 'result', result: { text: JSON.stringify({ summary: 'ok', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: owner.ownerId, expectSpecRev: owner.specRev, spec: full }] }) } }) }) as unknown as RunView;
    const w = await withMilestone(engine, {
      sessions: { reserveRun: async () => ({ run: view(), created: true }), start: async () => ({ ok: true, reason: null, run: view() }), refresh: async () => ({ run: view() }) },
      tokens: { reserve: async () => ({ allow: true, account: 'acc', reservationId: 'res', reasonCode: 'ok', retryAt: null }), record: async () => ({ ok: true, recorded: true }), release: async () => ({ ok: true }) },
      providers: [{ id: 'fake', capabilities: { resume: false, structuredOutput: true, usageProbe: false, modelSelect: true } }],
    });
    await w.round();
    w.advance(60 * 1000);
    expect(await w.c.answerTodo({ commandId: 'w1', itemId: `ask:${(await gaps(w.c))[0]!.id}`, actor: 'user', text: 'retry twice' })).toMatchObject({ ok: true });
    outage = true;
    for (let n = 0; n < 40; n++) {
      await w.round();
      w.advance(31 * 60 * 1000);
    }
    expect(reads).toBeGreaterThan(8); // so many that the entry is capped
    outage = false;
    w.advance(24 * 60 * 60 * 1000);
    await w.round();
    expect((await gaps(w.c)).filter((a) => a.status === 'open')).toHaveLength(1); // drafted, and asked about again
  });

  it('the spec site waits behind J1: an entry is judged first', async () => {
    const { engine, calls } = engineOf((i) => (i.site === 'inbox' ? { actions: [{ op: 'drop', inboxId: i.bundle.entries[0]!.id, reason: 'noise' }] } : { actions: [] }));
    const w = await withMilestone(engine);
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'hello' });
    await w.round();
    expect(calls.map((x) => x.site)).toEqual(['inbox']);
    await w.round();
    expect(calls.map((x) => x.site)).toEqual(['inbox', 'spec']);
  });
});

describe('SP1d: a stale specification question is reported by the round', () => {
  it('one dispatcher round after the stale days writes one spec_gap.stale event, and another round writes none', async () => {
    const { engine } = engineOf((i) => (i.site === 'spec' ? { actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec: full, recommend: {} }] } : { actions: [] }));
    const w = await withMilestone(engine);
    await w.round();
    expect(await gaps(w.c)).toHaveLength(1);
    const stale = async () => (await w.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'spec_gap.stale');
    await w.round();
    expect(await stale()).toHaveLength(0);
    w.advance(4 * 24 * 60 * 60 * 1000);
    await w.round();
    expect(await stale()).toHaveLength(1);
    await w.round();
    expect(await stale()).toHaveLength(1);
    expect((await gaps(w.c))[0]).toMatchObject({ status: 'open' });
  });
});

describe('SP1b: J1 creates by the kind of work', () => {
  const create = (over: Record<string, unknown>) => (i: JudgmentInput): Step => ({ actions: [{ op: 'create', via: i.bundle.entries[0]!.id, title: 'T', project: 'alpha', ...over }] });

  it('"read X" creates a micro task with zero questions', async () => {
    const w = await world({ engine: engineOf(create({ title: 'Read X' })).engine });
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'read X' });
    await w.round();
    const [t] = await w.c.find({ states: ['backlog', 'ready'] });
    expect(await w.c.spec({ taskId: t!.id })).toMatchObject({ tier: 'micro' });
    expect(await gaps(w.c)).toEqual([]);
  });

  it('a request that starts a change is created and nobody is asked about the task (the specification is of the milestone)', async () => {
    const spec = { goal: 'fix the retry', detail: 'bounded retry', output: { artifactKind: 'change', target: ['src/sync.ts'] }, scope: { allow: ['src'], forbid: [] }, successCriteria: full.successCriteria };
    const w = await world({ engine: engineOf(create({ title: 'Fix retry', spec })).engine });
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'fix the sync retry' });
    await w.round();
    const [t] = await w.c.find({ states: ['backlog', 'ready'] });
    expect(t).toBeDefined();
    expect(await gaps(w.c)).toEqual([]);
    await w.round();
    expect(await gaps(w.c)).toEqual([]);
  });
});

describe('SP1b review B1: J1 is given the open milestones and can only name one of them', () => {
  const create = (over: Record<string, unknown>) => (i: JudgmentInput): Step => ({ actions: [{ op: 'create', via: i.bundle.entries[0]!.id, title: 'T', project: 'alpha', ...over }] });
  const spec = { goal: 'read the sync job', check: { kind: 'none' } };

  it('the inbox bundle carries the open milestones (not the done ones) and a create names one of them', async () => {
    const { engine, calls } = engineOf(create({ milestone: 'm1', spec }));
    const w = await world({ engine });
    await w.c.putMilestone({ commandId: 'ms1', id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } });
    await w.c.putMilestone({ commandId: 'ms2', id: 'm0', projectId: 'alpha', order: 0, status: 'done', goal: { title: 'Old' } });
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'read the sync job for the retry milestone' });
    await w.round();
    expect(calls[0]!.bundle.context.milestones).toEqual([{ id: 'm1', title: 'Sync retry', project: 'alpha' }]);
    const [t] = await w.c.find({ states: ['backlog', 'ready'] });
    expect(t).toMatchObject({ milestone: 'm1' });
    expect(await w.c.spec({ taskId: t!.id })).toMatchObject({ tier: 'light' });
    expect(await gaps(w.c)).toEqual([]);
  });

  it('the milestone list is capped per project (active first, then the next in order) and in all, so the prompt does not grow with the ledger (P3-b, SP1e)', async () => {
    const { engine, calls } = engineOf(() => ({ actions: [] }));
    const w = await world({ engine });
    for (let i = 1; i <= 9; i++) await w.c.putMilestone({ commandId: `ma${i}`, id: `a${i}`, projectId: 'alpha', order: i, status: i === 8 ? 'active' : 'pending', goal: { title: `A${i}` } });
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'hello' });
    await w.round();
    const list = calls[0]!.bundle.context.milestones as Array<{ id: string; project: string }>;
    expect(list.map((m) => m.id)).toEqual(['a8', 'a1', 'a2', 'a3', 'a4']);
    expect(list.length).toBeLessThanOrEqual(MILESTONES_PER_PROJECT);
  });

  it('the total cap is filled round-robin, so a project late in the list is not left out by the earlier ones (P3-5)', async () => {
    const { engine, calls } = engineOf(() => ({ actions: [] }));
    const w = await world({ engine });
    for (let p = 0; p < 14; p++) {
      if (p > 0) await w.c.putProject({ commandId: `pp${p}`, id: `proj${p}`, title: `P${p}`, status: 'active' });
      const projectId = p === 0 ? 'alpha' : `proj${p}`;
      for (let i = 1; i <= 5; i++) await w.c.putMilestone({ commandId: `m${p}-${i}`, id: `p${p}m${i}`, projectId, order: i, goal: { title: `M${p}-${i}` } });
    }
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'hello' });
    await w.round();
    const list = calls[0]!.bundle.context.milestones as Array<{ id: string; project: string }>;
    expect(list).toHaveLength(MILESTONES_TOTAL);
    const per = new Map<string, number>();
    for (const m of list) per.set(m.project, (per.get(m.project) ?? 0) + 1);
    expect(per.size).toBe(14);
    expect(Math.min(...per.values())).toBeGreaterThanOrEqual(4);
  });

  it('an invented milestone id is refused by the check of the batch, not by the ledger: the entry is asked again and stays new', async () => {
    const { engine, calls } = engineOf(create({ milestone: 'made-up', spec }));
    const w = await world({ engine });
    await w.c.putMilestone({ commandId: 'ms1', id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } });
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'read it' });
    await w.round();
    expect(calls.length).toBe(2);
    expect(JSON.stringify(calls[1]!.bundle.context.previousReplyProblems)).toContain('milestone must be one of the milestone ids');
    expect(await w.c.find({ states: ['backlog', 'ready'] })).toEqual([]);
    expect((await w.c.inbox({ status: 'new' })).length).toBe(1);
  });
});


describe('J5: reading for a question before the owner is asked (question-brief.md)', () => {
  const drafted = (i: JudgmentInput): Step | null => (i.site === 'spec' ? { actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec: full }] } : null);
  const question = (i: JudgmentInput) => i.bundle.context as unknown as { question: { askId: string; options: string[] }; searched: Array<{ taskId: string; upTo: number }>; source: string | null; comments: Array<{ taskId: string; seq: number; text: string }> };
  const owners = async (w: Awaited<ReturnType<typeof world>>) => (await w.c.todo({ actor: 'person:owner' })).filter((x) => x.origin.source === 'ask');
  const ready = (searched: unknown) => ({ state: 'ready', what: 'Shall the retry work start with these limits?', options: [{ id: 'accept-recommended', label: 'Start', effect: 'The milestone is approved and its tasks begin.' }], recommend: 'accept-recommended', recommendWhy: 'The goal and the check are written.', searched });

  it('a new question is read for in the next round, and only then the owner has it, with the sentence', async () => {
    const { engine, calls } = engineOf((i) => drafted(i) ?? { actions: [{ op: 'brief', askId: question(i).question.askId, brief: { ...ready(question(i).searched), source: question(i).source } }] });
    const w = await withMilestone(engine, { questionBriefs: 'on' });
    await w.round();
    expect(await owners(w)).toEqual([]);
    await w.round();
    expect(calls.map((x) => x.site)).toEqual(['spec', 'brief']);
    expect((await owners(w))[0]!.brief).toMatchObject({ gaps: [], brief: { state: 'ready', by: 'judgment' } });
    await w.round();
    expect(calls).toHaveLength(2);
  });

  it('an answer the owner gave on a task of the milestone is found: the owner is not asked', async () => {
    const { engine } = engineOf((i) => drafted(i) ?? (() => { const q = question(i); const e = q.comments[0]!; return { actions: [{ op: 'brief', askId: q.question.askId, brief: { state: 'answered', answer: { taskId: e.taskId, seq: e.seq, quote: 'Not now.' }, searched: q.searched, source: q.source } }] }; })());
    const w = await withMilestone(engine, { questionBriefs: 'on' });
    const made = (await w.c.create({ commandId: 't', title: 'retry', project: 'alpha', actor: 'user', ack: 'user', state: 'backlog', blockedBy: [], origin: 'local', lane: 'normal', milestone: 'm1' } as never)) as unknown as { ok: true; id: string };
    await w.c.addThread({ commandId: 'say', taskId: made.id, by: 'user', kind: 'comment', text: 'Not now. Later.' } as never);
    for (let n = 0; n < 5; n++) await w.round();
    expect(await owners(w)).toEqual([]);
    expect((await gaps(w.c))[0]!.brief).toMatchObject({ state: 'answered', answer: { quote: 'Not now.' } });
  });

  it('a reply that leaves out `searched` is refused, and after its attempts the question stays with the coordinator', async () => {
    const { engine, calls } = engineOf((i) => drafted(i) ?? { actions: [{ op: 'brief', askId: question(i).question.askId, brief: { ...ready([]), searched: undefined } }] });
    const w = await withMilestone(engine, { questionBriefs: 'on', maxAttempts: 2 });
    for (let n = 0; n < 12; n++) { await w.round(); w.advance(3_600_000); }
    expect(await owners(w)).toEqual([]);
    expect((await gaps(w.c))[0]).toMatchObject({ status: 'open', brief: null });
    // Two attempts, each with one repair of the reply; then nothing more, however long it waits.
    expect(calls.filter((x) => x.site === 'brief')).toHaveLength(4);
    // Somebody comments on a task of the milestone: there is something new to read, so it is tried again.
    const made = (await w.c.create({ commandId: 't', title: 'retry', project: 'alpha', actor: 'user', ack: 'user', state: 'backlog', blockedBy: [], origin: 'local', lane: 'normal', milestone: 'm1' } as never)) as unknown as { ok: true; id: string };
    await w.c.addThread({ commandId: 'say', taskId: made.id, by: 'user', kind: 'comment', text: 'Not now.' } as never);
    for (let n = 0; n < 6 && calls.filter((x) => x.site === 'brief').length === 4; n++) await w.round();
    expect(calls.filter((x) => x.site === 'brief').length).toBeGreaterThan(4);
  });
});
