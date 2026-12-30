import { describe, expect, it } from 'vitest';
import type { JudgmentEngine, JudgmentInput, JudgmentLookup, JudgmentPrepared, ProfileBody, RunView } from '@kimbiseo/contracts';
import { ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { createDispatcher } from '@kimbiseo/dispatcher';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';

// The judgment batch of the dispatcher against a real ledger and a scripted engine: wake, minimum interval, daily cap, apply by code.

const body = { purpose: 'p', successDefinition: 's', detail: 'd' };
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

async function world(o: { placement?: unknown; questionBriefs?: 'on'; beforeApply?: () => Promise<void>; engine?: JudgmentEngine | null; minGapSec?: number; dailyMax?: number; sessions?: Record<string, unknown>; providers?: unknown[]; tokens?: Record<string, unknown>; maxAttempts?: number; maxRunFailures?: number; acceptNew?: boolean; profiles?: Record<string, ProfileBody> } = {}) {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: true }, clock: systemClock, logger: nullLogger });
  const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('id'), ...(o.questionBriefs ? { questionBriefs: o.questionBriefs } : {}) });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  const c = client(ledgerContract, t);
  await c.putProject({ commandId: 'p1', id: 'alpha', title: 'Alpha', status: 'active' });
  const engine = o.engine === undefined ? engineOf([{ actions: [] }]).engine : o.engine;
  const lookup: JudgmentLookup = { get: (id) => (id === 'fake' && engine ? engine : undefined), list: () => (engine ? [{ id: 'fake', llm: false }] : []) };
  const sessions = { active: async () => [] as RunView[], cancel: async () => ({ run: null }), ...(o.sessions ?? {}) };
  const make = () =>
    createDispatcher({
      storage: storage.namespace('dispatcher'),
      ledger: o.beforeApply ? new Proxy(c, { get: (target, name) => (name === 'settleJudgment' ? async (req: never) => (await o.beforeApply!(), target.settleJudgment(req)) : (target as never)[name]) }) : c,
      sessions: sessions as never,
      tokens: (o.tokens ?? {}) as never,
      providers: () => (o.providers ?? []) as never,
      profiles: { judgment: PROFILE, 'worker-small': { ...PROFILE }, ...(o.profiles ?? {}) },
      workDir: 'work',
      ...(o.placement ? { placement: o.placement as never } : {}),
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
  const events = async () => [...(await d.handlers.traceOutbox({ afterSeq: 0, limit: 1000 })), ...(await c.traceOutbox({ afterSeq: 0, limit: 1000 }))] as unknown as Array<{ name: string; reason?: string; outcome?: string }>;
  const cursor = async (id: string) => (await storage.namespace('dispatcher').transaction((tx) => tx.get('judgment_cursor', id)))!;
  return { clock, c, d, make, round, events, advance, cursor };
}

describe('judgment batch: quiet hours of this machine', () => {
  it('asks nobody inside them, keeps the entry, and asks after them', async () => {
    const { engine, calls } = engineOf(() => ({ actions: [] }));
    const hm = (t: Date) => `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`;
    const start = Date.parse('2030-01-01T00:00:00.000Z');
    const quietHours = { from: hm(new Date(start - 3_600_000)), to: hm(new Date(start + 3_600_000)), until: '2030-01-31' };
    const w = await world({ engine, placement: { machineId: 'm1', machines: { schemaVersion: 3, machines: { m1: { workspaces: {}, quietHours } } } } });
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'do X' });
    await w.round();
    await w.round();
    expect(calls).toHaveLength(0);
    expect(await w.c.inbox({ status: 'new' })).toHaveLength(1);
    expect((await w.events()).filter((e) => e.name === 'dispatcher.judgment.deferred' && e.reason === 'machine-quiet')).toHaveLength(1);
    w.advance(3_600_000);
    await w.round();
    expect(calls).toHaveLength(1);
  });

  describe('when only the launch is refused', () => {
    const view = (status: string, text: string) => ({ id: 'r', taskId: null, kind: 'judgment', status, outcome: status === 'ended' ? 'result' : null, provider: 'fake', model: 'm', account: 'acc', reservationId: 'res', usage: null, result: status === 'ended' ? { summary: 'x', text } : null }) as unknown as RunView;
    const caps = { structuredOutput: 'validated', enforces: { hooks: true, denyCommands: true, allowTools: true, allowModels: true }, context: [] };
    const tokens = { reserve: async () => ({ allow: true, account: 'acc', reservationId: 'res', reasonCode: 'ok', retryAt: null }), record: async () => ({ ok: true, recorded: true }), release: async () => ({ ok: true }) };
    const drop = JSON.stringify({ summary: 'dropped', actions: [{ op: 'drop', inboxId: 'id-0001', reason: 'noise' }] });
    /** `steps`: what each start does, in order; the last one repeats. */
    const setup = async (steps: Array<'quiet' | string>) => {
      let n = 0;
      let text = '';
      const sessions = {
        reserveRun: async () => ({ run: view('reserved', ''), created: true }),
        start: async () => {
          const step = steps[Math.min(n++, steps.length - 1)]!;
          if (step === 'quiet') return { ok: false, reason: 'machine-quiet', run: view('cancelled', '') };
          text = step;
          return { ok: true, reason: null, run: view('running', '') };
        },
        refresh: async () => ({ run: view('ended', text) }),
      };
      const w = await world({ engine: engineOf([{ run: 'judge this' }]).engine, sessions, tokens, providers: [{ id: 'fake', capabilities: caps }], maxAttempts: 1, maxRunFailures: 1 });
      await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'noise' });
      return { w, started: () => n };
    };

    it('no try is used and no backoff begins, also not after a restart', async () => {
      const { w, started } = await setup([...Array(8).fill('quiet'), drop]);
      for (let i = 0; i < 6; i++) await w.round();
      expect(started()).toBe(6);
      const again = await w.make();
      await w.round(again);
      await w.round(again);
      expect(started()).toBe(8);
      expect(await w.c.inbox({ status: 'new' })).toHaveLength(1);
      await w.round(again);
      expect(await w.c.inbox({ status: 'dropped' })).toHaveLength(1);
    });

    it('a try in which a run was launched before stays counted: its backoff holds', async () => {
      const { w, started } = await setup(['not JSON', 'quiet', drop]);
      await w.round();
      await w.round();
      expect(started()).toBe(2);
      w.advance(31 * 60 * 1000);
      await w.round();
      expect(await w.c.inbox({ status: 'dropped' })).toHaveLength(1);
    });
  });
});

describe('judgment batch: wake on a new inbox entry', () => {
  it('"do X" typed as an entry creates one complete task, the entry is created with the reply, and a second round asks nobody again', async () => {
    const { engine, calls } = engineOf((i) => ({ actions: [{ op: 'create', via: i.bundle.entries[0]!.id, title: 'do X', project: 'alpha', body, reply: 'Created it.' }] }));
    const w = await world({ engine });
    const post = await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'do X' });
    await w.round();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.site).toBe('inbox');
    expect(calls[0]!.bundle.context.projects).toEqual(['alpha']);
    const [row] = await w.c.inbox({ status: 'created' });
    expect(row).toMatchObject({ id: post.id, reply: 'Created it.' });
    expect((await w.c.find({ states: ['backlog', 'ready'] })).length).toBe(1);
    await w.round();
    expect(calls).toHaveLength(1);
  });

  it('with no judgment plugin, the entry stays new, no run starts, and the batch says so once', async () => {
    const w = await world({ engine: null });
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'do X' });
    await w.round();
    await w.round();
    expect((await w.c.inbox({ status: 'new' })).length).toBe(1);
    expect((await w.events()).filter((e) => e.name === 'dispatcher.judgment.deferred' && e.reason === 'no-judgment-plugin')).toHaveLength(1);
  });

  it('a failing engine leaves the entry unchanged and records the failure', async () => {
    const { engine, calls } = engineOf([{ fail: 'model unreachable' }]);
    const w = await world({ engine });
    const post = await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'hmm' });
    await w.round();
    expect((await w.c.inbox({ status: 'new' })).map((p) => p.id)).toEqual([post.id]);
    expect((await w.events()).some((e) => e.name === 'ledger.judgment.settled' && e.outcome === 'failed')).toBe(true);
    expect(calls.length).toBeGreaterThanOrEqual(1);
  });
});

describe('judgment batch: minimum interval and daily cap', () => {
  const drop = (i: JudgmentInput): Step => ({ actions: [{ op: 'drop', inboxId: i.bundle.entries[0]!.id, reason: 'noise' }] });

  it('the minimum interval holds the next entry back until it has passed', async () => {
    const { engine, calls } = engineOf(drop);
    const w = await world({ engine, minGapSec: 60 });
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'one' });
    await w.round();
    await w.c.addInbox({ commandId: 'a2', by: 'user', text: 'two' });
    await w.round();
    expect(calls).toHaveLength(1);
    expect((await w.c.inbox({ status: 'new' })).length).toBe(1);
    w.clock.advance(61_000);
    await w.round();
    expect(calls).toHaveLength(2);
    expect((await w.c.inbox({ status: 'new' })).length).toBe(0);
  });

  it('the daily cap stops a flood and leaves the entries new; a day later the next one is judged', async () => {
    const { engine, calls } = engineOf(drop);
    const w = await world({ engine, dailyMax: 2 });
    for (let n = 1; n <= 5; n++) await w.c.addInbox({ commandId: `a${n}`, by: 'user', text: `entry ${n}` });
    for (let n = 0; n < 6; n++) await w.round();
    expect(calls).toHaveLength(2);
    expect((await w.c.inbox({ status: 'new' })).length).toBe(3);
    expect((await w.events()).filter((e) => e.reason === 'daily-cap')).toHaveLength(1);
    w.clock.advance(25 * 60 * 60 * 1000);
    await w.round();
    expect(calls).toHaveLength(3);
  });

  it('the log is kept in storage: a new dispatcher on the same data still counts the runs of the day', async () => {
    const { engine, calls } = engineOf(drop);
    const w = await world({ engine, dailyMax: 1 });
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'one' });
    await w.round();
    await w.c.addInbox({ commandId: 'a2', by: 'user', text: 'two' });
    await w.round(await w.make());
    expect(calls).toHaveLength(1);
    expect((await w.c.inbox({ status: 'new' })).length).toBe(1);
  });
});

describe('judgment batch: wake on a user comment on a task thread', () => {
  it('"yes, go ahead" on a task with an open question is relayed as one V14 answer; a comment from before the batch is not interpreted', async () => {
    let next: Step = { actions: [] };
    const { engine, calls } = engineOf(() => next);
    const w = await world({ engine });
    const made = (await w.c.create({ commandId: 'c1', title: 'job', project: 'alpha', body: { prompt: 'job', ...body }, lane: 'normal', actor: 'user', state: 'ready', tier: 'small' } as never)) as unknown as { id: string };
    if (!made.id) throw new Error(JSON.stringify(made));
    const taskId = made.id;
    await w.c.addThread({ commandId: 'old', taskId, by: 'user', kind: 'comment', text: 'an old comment' } as never);
    w.clock.advance(1000);
    await w.round(); // sets the start of the batch: the old comment is before it, so nobody is asked about it
    expect(calls).toHaveLength(0);
    w.clock.advance(1000);
    const t0 = await w.c.get({ id: taskId });
    await w.c.transition({ commandId: 's1', taskId, event: 'run-start', rev: t0!.rev, actor: 'dispatcher', evidence: { runId: 'run-seed' } });
    const t1 = await w.c.get({ id: taskId });
    const asked = await w.c.transition({
      commandId: 's2',
      taskId,
      event: 'run-end:ask',
      rev: t1!.rev,
      actor: 'dispatcher',
      evidence: { runId: 'run-seed', ask: { kind: 'direction', subject: 'which', question: 'Which way?', options: ['a', 'b'] } },
    });
    expect(asked.ok).toBe(true);
    const ask = (await w.c.asks({ taskId, status: 'open' }))[0]!;
    const live = await w.c.get({ id: taskId });
    w.clock.advance(1000);
    const yes = (await w.c.addThread({ commandId: 'yes', taskId, by: 'user', kind: 'comment', text: 'yes, go ahead' } as never)) as unknown as { seq: number };
    next = { actions: [{ op: 'answer', taskId, rev: live!.rev, askId: ask.id, answer: { choice: 'a' }, via: `thread:${yes.seq}` }] };
    await w.round();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.site).toBe('thread');
    expect(calls[0]!.bundle.entries.map((e) => e.text)).toEqual(['yes, go ahead']);
    expect((await w.c.asks({ taskId }))[0]).toMatchObject({ status: 'answered', answer: { choice: 'a' } });
    expect((await w.c.transitions({ taskId })).filter((r) => r.rule === 'V14')).toHaveLength(1);
    await w.round();
    expect(calls).toHaveLength(1); // handled once
  });
});

describe('judgment batch: the run through sessions', () => {
  it('a prepared run is reserved as a judgment run with no task, started, followed to its end, and its answer text is applied', async () => {
    const calls: string[] = [];
    let status: RunView['status'] = 'running';
    const runView = () =>
      ({
        id: 'run-j1',
        taskId: null,
        kind: 'judgment',
        status,
        outcome: status === 'ended' ? 'result' : null,
        result: status === 'ended' ? { summary: 'x', text: JSON.stringify({ summary: 'dropped', actions: [{ op: 'drop', inboxId: 'id-0001', reason: 'noise' }] }), artifact: null, ack: 'auto' } : null,
      }) as unknown as RunView;
    const sessions = {
      reserveRun: async (r: { kind: string; taskId: string | null; profile: string }) => (calls.push(`reserve:${r.kind}:${r.taskId}:${r.profile}`), { run: runView(), created: true }),
      start: async () => (calls.push('start'), { ok: true, reason: null, run: runView() }),
      refresh: async () => ((status = 'ended'), calls.push('refresh'), { run: runView() }),
    };
    const caps = { structuredOutput: 'validated', enforces: { hooks: true, denyCommands: true, allowTools: true, allowModels: true }, context: [] };
    const { engine } = engineOf([{ run: 'judge this' }]);
    const tokens = { reserve: async () => ({ allow: true, account: 'acc', reservationId: 'res-1', reasonCode: 'ok', retryAt: null }), record: async () => ({ ok: true, recorded: true }), release: async () => ({ ok: true }) };
    const w = await world({ engine, sessions, tokens, providers: [{ id: 'fake', capabilities: caps }] });
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'noise' });
    await w.round();
    expect(calls[0]).toBe('reserve:judgment:null:judgment');
    expect(calls).toContain('start');
    expect((await w.c.inbox({ status: 'dropped' })).length).toBe(1);
  });

  it('a judgment run that this process does not know is cancelled', async () => {
    const cancelled: string[] = [];
    const orphan = { id: 'run-old', taskId: null, kind: 'judgment', status: 'running' } as unknown as RunView;
    const w = await world({ sessions: { active: async () => [orphan], cancel: async (r: { runId: string }) => (cancelled.push(r.runId), { run: null }) } });
    await w.round();
    expect(cancelled).toEqual(['run-old']);
  });
});

describe('judgment batch: an entry that cannot be handled', () => {
  const empty: Step = { actions: [] };

  it('a poison entry is asked 3 times (content failures) with a growing wait, then stays new with a stop marker; the normal entry behind it is handled', async () => {
    const { engine, calls } = engineOf((i) => (i.bundle.entries[0]!.text === 'poison' ? empty : { actions: [{ op: 'drop', inboxId: i.bundle.entries[0]!.id, reason: 'ok' }] }));
    const w = await world({ engine });
    const poison = await w.c.addInbox({ commandId: 'p', by: 'user', text: 'poison' });
    w.clock.advance(1000);
    const fine = await w.c.addInbox({ commandId: 'f', by: 'other', text: 'fine' });
    for (let n = 0; n < 6; n++) await w.round();
    // the poison entry was tried once and now waits out its backoff; the other entry was not starved
    expect((await w.c.inbox({ status: 'dropped' })).map((r) => r.id)).toEqual([fine.id]);
    const poisonCalls = () => calls.filter((c) => c.bundle.entries[0]!.id === poison.id).length;
    expect(poisonCalls()).toBe(1);
    for (let n = 0; n < 8; n++) {
      w.advance(31 * 60 * 1000);
      await w.round();
    }
    expect(poisonCalls()).toBe(3);
    // not dropped: it stays new (so inbox_age keeps counting it), and nobody asks again
    expect((await w.c.inbox({ status: 'new' })).map((r) => r.id)).toEqual([poison.id]);
    expect((await w.c.inbox({ status: 'dropped' })).map((r) => r.id)).toEqual([fine.id]);
    expect((await w.events()).filter((e) => e.reason === 'attempts-used')).toHaveLength(1);
  });

  it('a failing engine uses no attempt: an outage of one hour leaves the entry new and it is asked again when the engine is back', async () => {
    let up = false;
    const { engine, calls } = engineOf((i) => (up ? { actions: [{ op: 'drop', inboxId: i.bundle.entries[0]!.id, reason: 'ok' }] } : { fail: 'model unreachable' }));
    const w = await world({ engine });
    const post = await w.c.addInbox({ commandId: 'a', by: 'user', text: 'hmm' });
    for (let n = 0; n < 13; n++) {
      await w.round();
      w.advance(5 * 60 * 1000); // one hour in all
    }
    expect(calls.length).toBeGreaterThanOrEqual(4); // more than the 3 attempts: an outage uses none
    expect((await w.c.inbox({ status: 'new' })).map((r) => r.id)).toEqual([post.id]);
    up = true;
    w.advance(31 * 60 * 1000);
    await w.round();
    expect((await w.c.inbox({ status: 'dropped' })).map((r) => r.id)).toEqual([post.id]);
  });

  it('the wait after an outage is at most 30 minutes, however long it lasts', async () => {
    const { engine, calls } = engineOf([{ fail: 'model unreachable' }]);
    const w = await world({ engine });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'hmm' });
    for (let n = 0; n < 40; n++) {
      w.advance(31 * 60 * 1000);
      await w.round();
    }
    expect(calls).toHaveLength(40);
  });

  it('the attempts used are kept across a restart: a new dispatcher on the same data does not ask a poison entry again', async () => {
    const { engine, calls } = engineOf([{ actions: [] }]);
    const w = await world({ engine });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'poison' });
    for (let n = 0; n < 3; n++) {
      await w.round();
      w.advance(31 * 60 * 1000);
    }
    expect(calls).toHaveLength(3);
    const d2 = await w.make();
    for (let n = 0; n < 4; n++) {
      await w.round(d2);
      w.advance(31 * 60 * 1000);
    }
    expect(calls).toHaveLength(3);
    expect((await w.c.inbox({ status: 'new' })).length).toBe(1);
  });

  it('a stopped entry is asked again when its author writes again', async () => {
    const { engine, calls } = engineOf((i) => (i.bundle.entries.length > 1 ? { actions: i.bundle.entries.map((e) => ({ op: 'drop', inboxId: e.id, reason: 'ok' })) } : { actions: [] }));
    const w = await world({ engine });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'poison' });
    for (let n = 0; n < 3; n++) {
      await w.round();
      w.advance(31 * 60 * 1000);
    }
    expect(calls).toHaveLength(3);
    await w.c.addInbox({ commandId: 'b', by: 'user', text: 'second try' });
    await w.round();
    expect((await w.c.inbox({ status: 'dropped' })).length).toBe(2);
  });

  it('stopped entries do not fill the window of 200: an entry behind more than 200 of them is still handled', async () => {
    const { engine } = engineOf((i) => (i.bundle.entries[0]!.text === 'good' ? { actions: [{ op: 'drop', inboxId: i.bundle.entries[0]!.id, reason: 'ok' }] } : { actions: [] }));
    const w = await world({ engine, maxAttempts: 1, dailyMax: 5000 });
    for (let n = 0; n < 205; n++) await w.c.addInbox({ commandId: 'p' + n, by: 'u' + n, text: 'poison' });
    for (let n = 0; n < 215; n++) await w.round();
    w.advance(1000);
    const good = await w.c.addInbox({ commandId: 'g', by: 'good-author', text: 'good' });
    for (let n = 0; n < 4; n++) {
      w.advance(31 * 60 * 1000);
      await w.round();
    }
    expect((await w.c.inbox({ status: 'dropped' })).map((r) => r.id)).toEqual([good.id]);
  });

  it('an entry that waits out its backoff does not block a comment on a task (J2 is reached)', async () => {
    let site = '';
    const { engine, calls } = engineOf((i) => ((site = i.site), { actions: [] }));
    const w = await world({ engine });
    const made = (await w.c.create({ commandId: 'c1', title: 'job', project: 'alpha', body: { prompt: 'job', ...body }, lane: 'normal', actor: 'user', state: 'ready', tier: 'small' } as never)) as unknown as { id: string };
    await w.round(); // starts the batch
    w.advance(1000);
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'poison' });
    await w.round(); // the inbox entry is asked once and stays new
    w.advance(1000);
    await w.c.addThread({ commandId: 't', taskId: made.id, by: 'user', kind: 'comment', text: 'a note for the task' } as never);
    await w.round();
    expect(calls.map((c) => c.site)).toEqual(['inbox', 'thread']);
    void site;
  });
});

describe('judgment batch: refused actions, failing runs, restarts, providers', () => {
  const task = async (w: Awaited<ReturnType<typeof world>>) => ((await w.c.create({ commandId: 'c1', title: 'job', project: 'alpha', body: { prompt: 'job', ...body }, lane: 'normal', actor: 'user', state: 'ready', tier: 'small' } as never)) as unknown as { id: string }).id;

  it('J2: a reply of which every action is refused by the ledger keeps the comment: it is asked again after the wait, 3 times in all, then it is passed over', async () => {
    const { engine, calls } = engineOf((i) => ({ actions: [{ op: 'close', taskId: i.bundle.entries[0]!.taskId!, evidence: 'x' }] }));
    const w = await world({ engine });
    const taskId = await task(w);
    await w.round(); // starts the batch
    w.advance(1000);
    const t0 = await w.c.get({ id: taskId });
    await w.c.transition({ commandId: 's1', taskId, event: 'run-start', rev: t0!.rev, actor: 'dispatcher', evidence: { runId: 'run-seed' } });
    const t1 = await w.c.get({ id: taskId });
    await w.c.transition({ commandId: 's2', taskId, event: 'run-end:ask', rev: t1!.rev, actor: 'dispatcher', evidence: { runId: 'run-seed', ask: { kind: 'direction', subject: 'which', question: 'Which way?', options: ['a', 'b'] } } });
    w.advance(1000);
    await w.c.addThread({ commandId: 't', taskId, by: 'user', kind: 'comment', text: 'yes' } as never);
    for (let n = 0; n < 8; n++) {
      await w.round();
      w.advance(31 * 60 * 1000);
    }
    expect(calls).toHaveLength(3);
    expect((await w.c.asks({ taskId }))[0]).toMatchObject({ status: 'open' });
    expect((await w.events()).filter((e) => e.reason === 'attempts-used')).toHaveLength(1);
  });

  it('J2: the task changes just before the ledger refuses the reply for another reason: no attempt is charged and the comment is read again', async () => {
    let taskId = '';
    let askId = '';
    let calls = 0;
    const engine: JudgmentEngine = {
      capabilities: { llm: false },
      async prepare(i) {
        calls++;
        return { kind: 'result', result: { summary: 's', actions: calls === 1 ? [{ op: 'answer', taskId, askId, answer: { choice: 'a' }, via: i.bundle.entries[0]!.id }] : [] } };
      },
    };
    const w = await world({
      engine,
      maxAttempts: 1,
      beforeApply: async () => void expect(await w.c.transition({ commandId: 'h', taskId, event: 'hold', rev: (await w.c.get({ id: taskId }))!.rev, actor: 'user', evidence: { reason: 'later' } })).toMatchObject({ ok: true }),
    });
    taskId = await task(w);
    await w.round(); // starts the batch
    w.advance(1000);
    await w.c.addThread({ commandId: 't', taskId, by: 'user', kind: 'comment', text: 'before the question' } as never);
    w.advance(1000);
    await w.c.transition({ commandId: 's1', taskId, event: 'run-start', rev: (await w.c.get({ id: taskId }))!.rev, actor: 'dispatcher', evidence: { runId: 'run-seed' } });
    await w.c.transition({ commandId: 's2', taskId, event: 'run-end:ask', rev: (await w.c.get({ id: taskId }))!.rev, actor: 'dispatcher', evidence: { runId: 'run-seed', ask: { kind: 'direction', subject: 'which', question: 'Which way?', options: ['a', 'b'] } } });
    askId = (await w.c.asks({ taskId, status: 'open' }))[0]!.id;
    await w.round();
    expect(calls).toBe(1);
    expect((await w.c.asks({ taskId }))[0]).toMatchObject({ status: 'open' });
    w.advance(31 * 60 * 1000);
    await w.round();
    expect(calls).toBe(2);
    expect((await w.events()).filter((e) => e.reason === 'attempts-used')).toHaveLength(0);
  });

  it.each([['a note alone', true], ['an empty reply', false], ['an invalid reply', null]] as const)('J2: %s about a task that changed while the run read it does not count: the comment is read again', async (_what, note) => {
    let taskId = '';
    let calls = 0;
    const engine: JudgmentEngine = {
      capabilities: { llm: false },
      async prepare() {
        if (++calls === 1) expect(await w.c.transition({ commandId: 's1', taskId, event: 'hold', rev: (await w.c.get({ id: taskId }))!.rev, actor: 'user', evidence: { reason: 'later' } })).toMatchObject({ ok: true });
        return { kind: 'result', result: { summary: 's', actions: note ? [{ op: 'note', taskId, text: 'read it' }] : note === null && calls < 3 ? [{ op: 'note', taskId: 'nope', text: 'x' }] : [] } };
      },
    };
    const w = await world({ engine, maxAttempts: 1 });
    taskId = await task(w);
    await w.round(); // starts the batch
    w.advance(1000);
    await w.c.addThread({ commandId: 't', taskId, by: 'user', kind: 'comment', text: 'hm' } as never);
    for (let n = 0; n < 3; n++) {
      await w.round();
      expect((await w.c.thread({ taskId, limit: 50 })).filter((e) => e.text === 'read it')).toHaveLength(note && n > 0 ? 1 : 0);
      w.advance(31 * 60 * 1000);
    }
    expect(calls).toBe(note === null ? 3 : 2); // an invalid reply is tried twice in one judgment
  });

  it('J2: the owner answers while the run reads the task: the action of the run is refused, also with a revision that matches by luck, no attempt is used, and the next run reads the task again', async () => {
    let taskId = '';
    let during: (() => Promise<number>) | null = null;
    const seen: Array<{ state: string }> = [];
    const engine: JudgmentEngine = {
      capabilities: { llm: false },
      async prepare(i) {
        seen.push((i.bundle.context as { task: { state: string } }).task);
        const change = during;
        during = null;
        const rev = change ? await change() : 0; // the reply names the revision after the change, which nobody gave it; the second reply a wrong one
        return { kind: 'result', result: { summary: 's', actions: [{ op: 'note', taskId, text: 'read it' }, { op: 'hold', taskId, rev, reason: 'stop' }] } };
      },
    };
    const w = await world({ engine });
    taskId = await task(w);
    await w.round(); // starts the batch
    w.advance(1000);
    await w.c.transition({ commandId: 's1', taskId, event: 'run-start', rev: (await w.c.get({ id: taskId }))!.rev, actor: 'dispatcher', evidence: { runId: 'run-seed' } });
    await w.c.transition({ commandId: 's2', taskId, event: 'run-end:ask', rev: (await w.c.get({ id: taskId }))!.rev, actor: 'dispatcher', evidence: { runId: 'run-seed', ask: { kind: 'direction', subject: 'which', question: 'Which way?', options: ['a', 'b'] } } });
    const askId = (await w.c.asks({ taskId, status: 'open' }))[0]!.id;
    w.advance(1000);
    await w.c.addThread({ commandId: 't', taskId, by: 'user', kind: 'comment', text: 'hm' } as never);
    during = async () => {
      expect(await w.c.answerTodo({ commandId: 'own', itemId: `ask:${askId}`, actor: 'user', choice: 'a' })).toMatchObject({ ok: true });
      return (await w.c.get({ id: taskId }))!.rev;
    };
    await w.round();
    expect((await w.c.get({ id: taskId }))!.state).toBe('ready');
    const notes = async () => (await w.c.thread({ taskId, limit: 50 })).filter((e) => e.text === 'read it').length;
    expect(await notes()).toBe(0); // nothing of the reply is applied
    expect((await w.events()).filter((e) => e.name === 'ledger.judgment.settled' && e.reason === 'task-changed')).toHaveLength(1);
    w.advance(31 * 60 * 1000);
    await w.round();
    expect(seen.map((x) => x.state)).toEqual(['running', 'ready']);
    expect((await w.c.get({ id: taskId }))!.state).toBe('held'); // the wrong number of the second reply decides nothing either
    expect(await notes()).toBe(1);
  });

  it('J2: an empty reply is a decision (nothing to do): the comment is handled once', async () => {
    const { engine, calls } = engineOf([{ actions: [] }]);
    const w = await world({ engine });
    const taskId = await task(w);
    await w.round();
    w.advance(1000);
    await w.c.addThread({ commandId: 't', taskId, by: 'user', kind: 'comment', text: 'fyi' } as never);
    for (let n = 0; n < 3; n++) {
      await w.round();
      w.advance(31 * 60 * 1000);
    }
    expect(calls).toHaveLength(1);
  });

  it('a restart after 1 or 2 attempts goes on counting: 3 in all, then the entry is stopped', async () => {
    const { engine, calls } = engineOf([{ actions: [] }]);
    const w = await world({ engine });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'poison' });
    await w.round();
    w.advance(31 * 60 * 1000);
    const d2 = await w.make(); // 1 attempt used
    await w.round(d2);
    w.advance(31 * 60 * 1000);
    const d3 = await w.make(); // 2 attempts used
    await w.round(d3);
    w.advance(31 * 60 * 1000);
    const d4 = await w.make(); // 3 used: stopped
    for (let n = 0; n < 3; n++) {
      await w.round(d4);
      w.advance(31 * 60 * 1000);
    }
    expect(calls).toHaveLength(3);
    expect((await w.c.inbox({ status: 'new' })).length).toBe(1);
  });

  const caps2 = { structuredOutput: 'validated', enforces: { hooks: true, denyCommands: true, allowTools: true, allowModels: true }, context: [] };
  const runWorld = async (tokens: Record<string, unknown>, extra: { maxRunFailures?: number; providers?: unknown[] } = {}) => {
    const reserved: Array<{ reservationId: string | null; provider: string }> = [];
    const view = () => ({ id: 'run-j', taskId: null, kind: 'judgment', status: 'lost', outcome: null, provider: 'fake', model: 'm', account: 'acc', reservationId: 'res', usage: null, result: null }) as unknown as RunView;
    const sessions = {
      reserveRun: async (r: { reservationId: string | null; provider: string }) => (reserved.push(r), { run: view(), created: true }),
      start: async () => ({ ok: true, reason: null, run: view() }),
      refresh: async () => ({ run: view() }),
    };
    const caps = { structuredOutput: 'validated', enforces: { hooks: true, denyCommands: true, allowTools: true, allowModels: true }, context: [] };
    const { engine } = engineOf([{ run: 'judge' }]);
    const w = await world({ engine, sessions, tokens, providers: extra.providers ?? [{ id: 'fake', capabilities: caps }], ...(extra.maxRunFailures ? { maxRunFailures: extra.maxRunFailures } : {}) });
    return { w, reserved };
  };
  const allowAll = { reserve: async (r: { provider: string }) => ({ allow: true, account: 'acc', reservationId: 'res-' + r.provider, reasonCode: 'ok', retryAt: null }), record: async () => ({ ok: true, recorded: true }), release: async () => ({ ok: true }) };

  /** Sessions where the run for the prompt `poison` ends with an error and every other run ends with a result (a drop of the entry named in the prompt). `outage` makes every run fail. */
  const mixedSessions = (state: { outage: boolean }, reserved: string[]) => {
    let prompt = '';
    const view = () =>
      (state.outage || prompt.startsWith('poison')
        ? { id: 'run-j', taskId: null, kind: 'judgment', status: 'ended', outcome: 'error', provider: 'fake', model: 'm', account: 'acc', reservationId: 'res', usage: null, result: { reason: 'provider usage limit reached' } }
        : { id: 'run-j', taskId: null, kind: 'judgment', status: 'ended', outcome: 'result', provider: 'fake', model: 'm', account: 'acc', reservationId: 'res', usage: null, result: { text: JSON.stringify({ summary: 'ok', actions: [{ op: 'drop', inboxId: prompt.split(':')[1], reason: 'ok' }] }) } }) as unknown as RunView;
    return {
      reserveRun: async (r: { spec: { prompt: string } }) => ((prompt = r.spec.prompt), reserved.push(prompt), { run: view(), created: true }),
      start: async () => ({ ok: true, reason: null, run: view() }),
      refresh: async () => ({ run: view() }),
    };
  };
  const mixedEngine = (): JudgmentEngine => ({
    capabilities: { llm: true },
    async prepare(input): Promise<JudgmentPrepared> {
      return { kind: 'run', runSpec: { prompt: `${input.bundle.entries[0]!.text}:${input.bundle.entries[0]!.id}` } };
    },
  });

  it('a run that fails for one entry while the provider works for the others is not repeated for ever: after maxRunFailures such runs it is stopped and stays new', async () => {
    const reserved: string[] = [];
    const w = await world({ engine: mixedEngine(), sessions: mixedSessions({ outage: false }, reserved), tokens: allowAll, providers: [{ id: 'fake', capabilities: caps2 }], maxRunFailures: 4 });
    await w.c.addInbox({ commandId: 'p', by: 'user', text: 'poison' });
    for (let n = 0; n < 120; n++) {
      await w.c.addInbox({ commandId: 'g' + n, by: 'u' + n, text: 'good' }); // the provider works for others, round after round
      await w.round();
      w.advance(60 * 1000);
    }
    // the first try and a try with no success in between are not counted, so a few more than the limit; and it does stop
    const poisonRuns = reserved.filter((x) => x.startsWith('poison')).length;
    expect(poisonRuns).toBeGreaterThanOrEqual(4);
    expect(poisonRuns).toBeLessThanOrEqual(7);
    expect((await w.c.inbox({ status: 'new' })).map((r) => r.id)).toContain('id-0001');
    expect((await w.events()).filter((e) => e.reason === 'attempts-used')).toHaveLength(1);
  });

  it('a program that refuses the limits of a judgment: the refusal is in the status, also after a restart, no attempt is used, and it goes when a run ends with a result', async () => {
    let old = true;
    let gate: Promise<void> | null = null;
    const view = (status: string) => ({ id: 'r', taskId: null, kind: 'judgment', status, outcome: status !== 'ended' ? null : old ? 'fail' : 'result', result: status !== 'ended' ? null : old ? { reason: 'confinement', retryable: false, detail: 'confinement-unavailable: too old' } : { summary: 'x', text: JSON.stringify({ summary: 'd', actions: [{ op: 'drop', inboxId: 'id-0001', reason: 'noise' }] }), artifact: null, ack: 'auto' } }) as unknown as RunView;
    const sessions = { reserveRun: async () => (await gate, { run: view('reserved'), created: true }), start: async () => ({ ok: true, reason: null, run: view('running') }), refresh: async () => ({ run: view('ended') }) };
    const w = await world({ engine: engineOf([{ run: 'judge this' }]).engine, sessions, tokens: allowAll, providers: [{ id: 'fake', capabilities: caps2 }], maxAttempts: 1, maxRunFailures: 1 });
    expect((await w.d.handlers.status({}, {} as never)).judgmentRefused).toBeNull();
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'noise' });
    for (let n = 0; n < 6; n++) {
      await w.round();
      w.advance(31 * 60 * 1000);
    }
    expect((await w.d.handlers.status({}, {} as never)).judgmentRefused).toMatchObject({ detail: 'confinement-unavailable: too old' });
    w.advance(72 * 60 * 60 * 1000); // longer than the time the counts are read back for
    let open = (): void => {};
    gate = new Promise((r) => (open = r)); // the next run does not start yet, so the status can only come from the log
    const again = await w.make();
    expect((await again.handlers.status({}, {} as never)).judgmentRefused).toMatchObject({ detail: 'confinement-unavailable: too old' }); // before the first round
    await again.tick();
    expect((await again.handlers.status({}, {} as never)).judgmentRefused).toMatchObject({ detail: 'confinement-unavailable: too old' });
    open();
    await again.judgmentIdle();
    expect((await again.handlers.status({}, {} as never)).judgmentRefused).toMatchObject({ detail: 'confinement-unavailable: too old' });
    expect((await w.events()).filter((e) => e.reason === 'attempts-used')).toHaveLength(0);
    old = false;
    w.advance(31 * 60 * 1000);
    await w.round(again);
    expect((await w.c.inbox({ status: 'dropped' })).length).toBe(1);
    expect((await again.handlers.status({}, {} as never)).judgmentRefused).toBeNull();
  });

  it('an inbox entry and a draft are judged without the tools of the profile; a comment, a wait and a question with them', async () => {
    const seen: Record<string, unknown> = {};
    const view = (status: string) => ({ id: 'r', taskId: null, kind: 'judgment', status, outcome: status === 'ended' ? 'result' : null, result: status === 'ended' ? { summary: 'x', text: JSON.stringify({ summary: 'none', actions: [] }), artifact: null, ack: 'auto' } : null }) as unknown as RunView;
    const sessions = {
      get: async () => null,
      reserveRun: async (r: { spec: { prompt: string; context?: { tools?: string[] }; guards: { allowTools: string[] } } }) => ((seen[r.spec.prompt] = [r.spec.context?.tools, r.spec.guards.allowTools]), { run: view('reserved'), created: true }),
      start: async () => ({ ok: true, reason: null, run: view('running') }),
      refresh: async () => ({ run: view('ended') }),
    };
    // The prompt is the name of the site, so what was started says which site it was for.
    const engine: JudgmentEngine = { capabilities: { llm: true }, prepare: async (i) => ({ kind: 'run', runSpec: { prompt: i.site } }) };
    const w = await world({ engine, sessions, tokens: allowAll, questionBriefs: 'on', providers: [{ id: 'fake', capabilities: { ...caps2, context: ['tools'] } }], profiles: { judgment: { ...PROFILE, context: { tools: ['Read'] }, guards: { allowTools: ['Read'] } } } as never });
    const mk = async (n: string) => ((await w.c.create({ commandId: n, title: n, project: 'alpha', body, lane: 'normal', actor: 'user', tier: 'small', ack: 'user', state: 'ready' } as never)) as unknown as { id: string }).id;
    const end = async (id: string, event: string, evidence: Record<string, unknown>) => {
      const rev = async () => (await w.c.get({ id }))!.rev;
      expect(await w.c.transition({ commandId: `s-${id}`, taskId: id, event: 'run-start', rev: await rev(), actor: 'dispatcher', evidence: { runId: `run-${id}` } } as never)).toMatchObject({ ok: true });
      expect(await w.c.transition({ commandId: `e-${id}`, taskId: id, event, rev: await rev(), actor: 'dispatcher', evidence: { runId: `run-${id}`, ...evidence } } as never)).toMatchObject({ ok: true });
    };
    const [talked, waits, asks] = [await mk('talked'), await mk('waits'), await mk('asks')];
    await w.round();
    w.advance(1000);
    await end(waits, 'run-end:wait', { wait: { label: 'w', kind: 'judgment', on: { question: 'is it fixed?' }, until: '2030-01-01T01:00:00.000Z' } });
    // A result that waits for the owner's word: a question opened by code, which nobody has read for yet.
    const art = await w.c.registerArtifact({ commandId: 'art', taskId: asks, runId: `run-${asks}`, kind: 'result', path: 'out/r.md', meta: {} } as never);
    await end(asks, 'run-end:result', { artifactId: (art as unknown as { id: string }).id, resultKind: 'done' });
    await w.c.putMilestone({ commandId: 'ms', id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } } as never);
    await w.c.addThread({ commandId: 't', taskId: talked, by: 'user', kind: 'comment', text: 'a word' } as never);
    await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'noise' });
    w.advance(60 * 60 * 1000);
    for (let n = 0; n < 12 && Object.keys(seen).length < 5; n++) {
      await w.round();
      w.advance(60 * 1000); // a wait has an interval of its own, so the sites after it get their turn
    }
    const [none, all] = [[[], []], [['Read'], ['Read']]];
    expect(seen).toEqual({ inbox: none, spec: none, thread: all, wait: all, brief: all });
  });

  it('RV1 inbox: an outage of 2 hours in which started runs fail uses no attempt; after it ends the entry is judged', async () => {
    const reserved: string[] = [];
    const state = { outage: true };
    const w = await world({ engine: mixedEngine(), sessions: mixedSessions(state, reserved), tokens: allowAll, providers: [{ id: 'fake', capabilities: caps2 }] });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'do X' });
    for (let n = 0; n < 24; n++) {
      await w.round();
      w.advance(5 * 60 * 1000);
    }
    expect(reserved.length).toBeGreaterThan(6); // more runs than the limit: none of them counted
    state.outage = false;
    for (let n = 0; n < 12; n++) {
      await w.round();
      w.advance(5 * 60 * 1000);
    }
    expect((await w.c.inbox({ status: 'dropped' })).length).toBe(1);
    expect((await w.c.inbox({ status: 'new' })).length).toBe(0);
  });

  it('RV2 thread: an outage of 2 hours does not make the comment pass; after it ends it is judged', async () => {
    const reserved: string[] = [];
    const state = { outage: true };
    let prompt = '';
    const sessions = mixedSessions(state, reserved);
    const okView = { id: 'run-j', taskId: null, kind: 'judgment', status: 'ended', outcome: 'result', provider: 'fake', model: 'm', account: 'acc', reservationId: 'res', usage: null, result: { text: JSON.stringify({ summary: 'ok', actions: [] }) } } as unknown as RunView;
    const sess2 = { ...sessions, reserveRun: async (r: { spec: { prompt: string } }) => ((prompt = r.spec.prompt), reserved.push(prompt), { run: state.outage ? ((await sessions.refresh()) as { run: RunView }).run : okView, created: true }), start: async () => ({ ok: true, reason: null, run: state.outage ? ((await sessions.refresh()) as { run: RunView }).run : okView }), refresh: async () => ({ run: state.outage ? ((await sessions.refresh()) as { run: RunView }).run : okView }) };
    void prompt;
    const engine = mixedEngine();
    const calls: unknown[] = [];
    const w = await world({ engine, sessions: sess2, tokens: allowAll, providers: [{ id: 'fake', capabilities: caps2 }] });
    const taskId = await task(w);
    await w.round();
    w.advance(1000);
    await w.c.addThread({ commandId: 't', taskId, by: 'user', kind: 'comment', text: 'hold this please' } as never);
    for (let n = 0; n < 24; n++) {
      await w.round();
      w.advance(5 * 60 * 1000);
    }
    const during = reserved.length;
    expect(during).toBeGreaterThan(6);
    state.outage = false;
    for (let n = 0; n < 12; n++) {
      await w.round();
      w.advance(5 * 60 * 1000);
    }
    expect(reserved.length - during).toBe(1); // judged once, as soon as the provider was back
    expect((await w.events()).filter((e) => e.reason === 'attempts-used')).toHaveLength(0);
    void calls;
  });

  it('RV3 a restart in the middle goes on counting the failed runs of the entry, then the entry is stopped', async () => {
    const reserved: string[] = [];
    const w = await world({ engine: mixedEngine(), sessions: mixedSessions({ outage: false }, reserved), tokens: allowAll, providers: [{ id: 'fake', capabilities: caps2 }], maxRunFailures: 3 });
    await w.c.addInbox({ commandId: 'p', by: 'user', text: 'poison' });
    let dd = w.d;
    for (let n = 0; n < 120; n++) {
      await w.c.addInbox({ commandId: 'g' + n, by: 'u' + n, text: 'good' });
      await w.round(dd);
      w.advance(60 * 1000);
      if (n === 4) dd = await w.make(); // after the 3rd counted failure (the 1st try is the first run of the entry)
    }
    const poisonRuns = reserved.filter((x) => x.startsWith('poison')).length;
    expect(poisonRuns).toBeGreaterThanOrEqual(4);
    expect(poisonRuns).toBeLessThanOrEqual(5); // without the counts read back after the restart it would be 6 or more
    expect((await w.c.inbox({ status: 'new' })).map((r) => r.id)).toContain('id-0001');
  });

  const two = [{ id: 'fake', capabilities: caps2 }, { id: 'fake2', capabilities: caps2 }];
  it('the first provider refuses and the second has room: the run goes to the second', async () => {
    const tokens = { ...allowAll, reserve: async (r: { provider: string }) => (r.provider === 'fake' ? { allow: false, account: null, reservationId: null, reasonCode: 'window-full', retryAt: null } : { allow: true, account: 'acc', reservationId: 'res-fake2', reasonCode: 'ok', retryAt: null }) };
    const { w, reserved } = await runWorld(tokens, { providers: two });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'x' });
    await w.round();
    expect(reserved.map((r) => r.reservationId)).toEqual(['res-fake2']);
  });

  it('both providers refuse: no run starts, the entry waits and no attempt is used', async () => {
    const asked: string[] = [];
    const tokens = { ...allowAll, reserve: async (r: { provider: string }) => (asked.push(r.provider), { allow: false, account: null, reservationId: null, reasonCode: 'window-full', retryAt: null }) };
    const { w, reserved } = await runWorld(tokens, { providers: two });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'x' });
    await w.round();
    expect(asked.sort()).toEqual(['fake', 'fake2']);
    expect(reserved).toHaveLength(0);
    expect((await w.events()).some((e) => e.name === 'dispatcher.judgment.deferred' && e.reason === 'budget-window-full')).toBe(true);
  });

  it('R2-b: with maxRunFailures 1 an entry that arrives during an outage that began after a success is not stopped by it', async () => {
    const reserved: string[] = [];
    const state = { outage: false };
    const w = await world({ engine: mixedEngine(), sessions: mixedSessions(state, reserved), tokens: allowAll, providers: [{ id: 'fake', capabilities: caps2 }], maxRunFailures: 1 });
    await w.c.addInbox({ commandId: 'a', by: 'u0', text: 'first' });
    await w.round();
    w.advance(60 * 1000);
    state.outage = true;
    await w.c.addInbox({ commandId: 'b', by: 'u1', text: 'during' });
    for (let n = 0; n < 24; n++) {
      await w.round();
      w.advance(5 * 60 * 1000);
    }
    expect((await w.events()).filter((e) => e.reason === 'attempts-used')).toHaveLength(0);
    state.outage = false;
    for (let n = 0; n < 8; n++) {
      await w.round();
      w.advance(31 * 60 * 1000);
    }
    expect((await w.c.inbox({ status: 'new' })).length).toBe(0);
  });

  it('R2-a: one entry that fails with no proof against it is asked at most once per 30 minutes, 48 runs a day at most', async () => {
    const reserved: string[] = [];
    const w = await world({ engine: mixedEngine(), sessions: mixedSessions({ outage: true }, reserved), tokens: allowAll, providers: [{ id: 'fake', capabilities: caps2 }] });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'x' });
    for (let n = 0; n < 24 * 12; n++) {
      await w.round();
      w.advance(5 * 60 * 1000);
    }
    const first = reserved.length;
    for (let n = 0; n < 24 * 12; n++) {
      await w.round();
      w.advance(5 * 60 * 1000);
    }
    expect(reserved.length - first).toBeLessThanOrEqual(49);
  });

  it('R2-a: several poison entries together use no more than one run per 30 minutes while nothing succeeds', async () => {
    const reserved: string[] = [];
    const w = await world({ engine: mixedEngine(), sessions: mixedSessions({ outage: true }, reserved), tokens: allowAll, providers: [{ id: 'fake', capabilities: caps2 }], dailyMax: 5000 });
    for (let n = 0; n < 6; n++) await w.c.addInbox({ commandId: 'a' + n, by: 'u' + n, text: 'x' });
    for (let n = 0; n < 24 * 12; n++) {
      await w.round();
      w.advance(5 * 60 * 1000);
    }
    const tail = reserved.length;
    for (let n = 0; n < 24 * 12; n++) {
      await w.round();
      w.advance(5 * 60 * 1000);
    }
    expect(reserved.length - tail).toBeLessThanOrEqual(49); // the second day, with every entry past its exponential backoff
  }, 120_000);

  const afterOutage = async (hours: number, otherAfter: boolean) => {
    const reserved: string[] = [];
    const state = { outage: true };
    const w = await world({ engine: mixedEngine(), sessions: mixedSessions(state, reserved), tokens: allowAll, providers: [{ id: 'fake', capabilities: caps2 }] });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'do X' });
    for (let n = 0; n < hours * 60; n++) {
      await w.round();
      w.advance(60 * 1000);
    }
    state.outage = false;
    if (otherAfter) await w.c.addInbox({ commandId: 'b', by: 'other', text: 'quick' });
    let minutes = 0;
    while (minutes < 600 && (await w.c.inbox({ status: 'new' })).some((r) => r.text === 'do X')) {
      await w.round();
      w.advance(60 * 1000);
      minutes++;
    }
    return minutes;
  };

  it('S1: a poison entry that is the oldest does not starve a good entry after an outage: the probes go round', async () => {
    const reserved: string[] = [];
    const state = { outage: true };
    const w = await world({ engine: mixedEngine(), sessions: mixedSessions(state, reserved), tokens: allowAll, providers: [{ id: 'fake', capabilities: caps2 }] });
    await w.c.addInbox({ commandId: 'p', by: 'u1', text: 'poison' });
    w.advance(1000);
    const good = (await w.c.addInbox({ commandId: 'g', by: 'u2', text: 'good' })).id;
    for (let n = 0; n < 180; n++) {
      await w.round();
      w.advance(60 * 1000);
    }
    state.outage = false;
    let mins = -1;
    for (let n = 0; n < 4 * 60; n++) {
      await w.round();
      if ((await w.c.inbox({ status: 'dropped' })).some((r) => r.id === good)) {
        mins = n;
        break;
      }
      w.advance(60 * 1000);
    }
    expect(mins).toBeGreaterThanOrEqual(0);
    expect(mins).toBeLessThanOrEqual(65); // two probes at most: the poison entry, then the good one
  }, 120_000);

  it('S2: four good entries after a 3 hour outage are all judged soon (the proof frees them together, not one per 30 minutes)', async () => {
    const reserved: string[] = [];
    const state = { outage: true };
    const w = await world({ engine: mixedEngine(), sessions: mixedSessions(state, reserved), tokens: allowAll, providers: [{ id: 'fake', capabilities: caps2 }] });
    for (let k = 0; k < 4; k++) {
      await w.c.addInbox({ commandId: 'g' + k, by: 'u' + k, text: 'good' });
      w.advance(1000);
    }
    for (let n = 0; n < 180; n++) {
      await w.round();
      w.advance(60 * 1000);
    }
    state.outage = false;
    let mins = -1;
    for (let n = 0; n < 6 * 60; n++) {
      await w.round();
      if ((await w.c.inbox({ status: 'dropped' })).length === 4) {
        mins = n;
        break;
      }
      w.advance(60 * 1000);
    }
    expect(mins).toBeGreaterThanOrEqual(0);
    expect(mins).toBeLessThanOrEqual(45);
  }, 120_000);

  it('the last probe is read back after a restart: restarting every 5 minutes does not give a probe every time', async () => {
    const reserved: string[] = [];
    const w = await world({ engine: mixedEngine(), sessions: mixedSessions({ outage: true }, reserved), tokens: allowAll, providers: [{ id: 'fake', capabilities: caps2 }], dailyMax: 5000 });
    for (let k = 0; k < 6; k++) {
      await w.c.addInbox({ commandId: 'p' + k, by: 'u' + k, text: 'poison' });
      w.advance(1000);
    }
    let dd = w.d;
    const day = async () => {
      const b = reserved.length;
      for (let n = 0; n < 24 * 12; n++) {
        await w.round(dd);
        w.advance(5 * 60 * 1000);
        dd = await w.make();
      }
      return reserved.length - b;
    };
    await day();
    expect(await day()).toBeLessThanOrEqual(49);
  }, 200_000);

  it('G1: after an outage of 3 hours the entry is judged within 30 minutes of the end (not 5 hours)', async () => {
    expect(await afterOutage(3, false)).toBeLessThanOrEqual(31);
  }, 120_000);

  it('O3b: when another entry succeeds right after a long outage, the old entry is judged at once', async () => {
    expect(await afterOutage(3, true)).toBeLessThanOrEqual(3);
  }, 120_000);

  it('R2-d: the proof of life is read back after a restart, and the give-up event carries the real counts', async () => {
    const reserved: string[] = [];
    const w = await world({ engine: mixedEngine(), sessions: mixedSessions({ outage: false }, reserved), tokens: allowAll, providers: [{ id: 'fake', capabilities: caps2 }], maxRunFailures: 1 });
    await w.c.addInbox({ commandId: 'p', by: 'user', text: 'poison' });
    await w.round(); // fails with no proof: not counted
    w.advance(10 * 1000);
    await w.c.addInbox({ commandId: 'g', by: 'other', text: 'good' });
    await w.round(); // the good entry succeeds: proof of life
    expect((await w.events()).filter((e) => e.reason === 'attempts-used')).toHaveLength(0);
    const d2 = await w.make();
    w.advance(5 * 60 * 1000);
    await w.round(d2); // the poison entry fails again, and the proof (read back) is newer than its first try
    const stop = (await w.events()).filter((e) => e.reason === 'attempts-used') as unknown as Array<{ inputs: { attempts: number; runFailures: number } }>;
    expect(stop).toHaveLength(1);
    expect(stop[0]!.inputs).toMatchObject({ attempts: 0, runFailures: 1 });
  });
});

describe('judgment batch: expiry of clarifying entries (CH2b-3)', () => {
  const H = 60 * 60 * 1000;
  const clarifier = () =>
    engineOf((i) => (i.bundle.entries.some((e) => e.text === 'vague') ? { actions: [{ op: 'clarify', via: i.bundle.entries.find((e) => e.text === 'vague')!.id, reply: 'Which one?' }] } : { actions: [] }));

  it('a clarifying entry younger than 72 hours is kept; an older one is closed once by code with the reason and the note, with no judgment run', async () => {
    const { engine, calls } = clarifier();
    const w = await world({ engine });
    const post = await w.c.addInbox({ commandId: 'a', by: 'user', text: 'vague' });
    await w.round();
    expect((await w.c.inbox({ status: 'clarifying' })).map((r) => r.id)).toEqual([post.id]);
    const asked = calls.length;
    w.advance(71 * H);
    await w.round();
    expect((await w.c.inbox({ status: 'clarifying' })).length).toBe(1);
    w.advance(2 * H);
    await w.round();
    const closed = await w.c.inbox({ status: 'dropped' });
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ id: post.id, reason: 'clarify-expired' });
    expect(closed[0]!.reply).toContain('Send it again');
    expect(calls.length).toBe(asked); // no judgment run for the expiry
    for (let n = 0; n < 3; n++) await w.round();
    expect((await w.events()).filter((e) => e.reason === 'clarify-expired')).toHaveLength(1);
  });

  it('B1/B1b: the time to answer counts from the question: an entry judged 80 hours late is not closed in the next round', async () => {
    const { engine } = clarifier();
    const w = await world({ engine });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'vague' });
    w.advance(80 * H);
    await w.round(); // asked now, 80 hours after it was written
    expect((await w.c.inbox({ status: 'clarifying' })).length).toBe(1);
    w.advance(10 * 1000);
    await w.round();
    w.advance(2 * H);
    await w.round();
    expect((await w.c.inbox({ status: 'clarifying' })).length).toBe(1);
    expect((await w.c.inbox({ status: 'dropped' })).length).toBe(0);
    w.advance(71 * H);
    await w.round();
    expect((await w.c.inbox({ status: 'dropped' })).map((r) => r.reason)).toEqual(['clarify-expired']);
  });

  it('D1: an acknowledgement after the question that J1 drops does not close the question; the question expires on its own', async () => {
    const { engine } = engineOf((i) => {
      const v = i.bundle.entries.find((e) => e.text === 'fix the thing');
      const a = i.bundle.entries.find((e) => e.text === 'ok thanks');
      if (a) return { actions: [{ op: 'drop', inboxId: a.id, reason: 'acknowledgement', reply: 'Noted.' }] };
      if (v) return { actions: [{ op: 'clarify', via: v.id, reply: 'Which thing?' }] };
      return { actions: [] };
    });
    const w = await world({ engine });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'fix the thing' });
    await w.round();
    w.advance(60 * 1000);
    await w.c.addInbox({ commandId: 'b', by: 'user', text: 'ok thanks' });
    await w.round();
    expect((await w.c.inbox({ status: 'clarifying' })).map((r) => r.text)).toEqual(['fix the thing']);
    expect((await w.c.inbox({ status: 'dropped' })).map((r) => r.text)).toEqual(['ok thanks']);
    w.advance(73 * H);
    await w.round();
    expect((await w.c.inbox({ status: 'dropped' })).map((r) => r.reason).sort()).toEqual(['acknowledgement', 'clarify-expired']);
  });

  it('E1: an unrelated request after an acknowledgement does not take the open question into its words, and the question stays open', async () => {
    const { engine } = engineOf((i) => {
      const v = i.bundle.entries.find((e) => e.text === 'fix the thing');
      const a = i.bundle.entries.find((e) => e.text === 'ok thanks');
      const n = i.bundle.entries.find((e) => e.text === 'add a retry to the uploader');
      if (n) return { actions: [{ op: 'create', via: n.id, title: 'retry in uploader', project: 'alpha', body: { purpose: 'p', successDefinition: 's', detail: 'd' }, reply: 'Created.' }] };
      if (a) return { actions: [{ op: 'drop', inboxId: a.id, reason: 'acknowledgement', reply: 'Noted.' }] };
      if (v) return { actions: [{ op: 'clarify', via: v.id, reply: 'Which thing?' }] };
      return { actions: [] };
    });
    const w = await world({ engine });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'fix the thing' });
    await w.round();
    w.advance(60 * 1000);
    await w.c.addInbox({ commandId: 'b', by: 'user', text: 'ok thanks' });
    await w.round();
    w.advance(60 * 1000);
    await w.c.addInbox({ commandId: 'c', by: 'user', text: 'add a retry to the uploader' });
    await w.round();
    const tasks = await w.c.find({ states: ['backlog', 'ready'] });
    expect(tasks).toHaveLength(1);
    expect((tasks[0] as unknown as { body: { userWords?: string } }).body.userWords).toBe('add a retry to the uploader');
    expect((await w.c.inbox({ status: 'clarifying' })).map((r) => r.text)).toEqual(['fix the thing']);
  });

  it('P2: an acknowledgement is dropped, then the real answer arrives: J1 drops the question with it (reason answered), nothing stays open and the next question can be asked', async () => {
    const { engine } = engineOf((i) => {
      const v = i.bundle.entries.find((e) => e.text === 'fix the thing');
      const a = i.bundle.entries.find((e) => e.text === 'let me check');
      const n = i.bundle.entries.find((e) => e.text === 'the login page');
      const q = i.bundle.entries.find((e) => e.status === 'clarifying');
      if (n && q) return { actions: [{ op: 'drop', inboxId: q.id, reason: 'answered' }, { op: 'create', via: n.id, title: 'fix login page', project: 'alpha', body: { purpose: 'p', successDefinition: 's', detail: 'd' }, reply: 'Created.' }] };
      if (a) return { actions: [{ op: 'drop', inboxId: a.id, reason: 'acknowledgement' }] };
      if (v) return { actions: [{ op: 'clarify', via: v.id, reply: 'Which thing?' }] };
      return { actions: [] };
    });
    const w = await world({ engine });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'fix the thing' });
    await w.round();
    w.advance(60 * 1000);
    await w.c.addInbox({ commandId: 'b', by: 'user', text: 'let me check' });
    await w.round();
    w.advance(60 * 1000);
    await w.c.addInbox({ commandId: 'c', by: 'user', text: 'the login page' });
    await w.round();
    expect(await w.c.inbox({ status: 'clarifying' })).toEqual([]);
    expect((await w.c.find({ states: ['backlog', 'ready'] })).length).toBe(1);
    expect((await w.c.inbox({ status: 'dropped' })).map((r) => r.reason).sort()).toEqual(['acknowledgement', 'answered']);
  });

  it('the persona tells J1 to drop a question that the code did not pair with the answer', async () => {
    const { readFileSync } = await import('node:fs');
    const text = readFileSync(new URL('../../../packages/core/dispatcher/persona/kimbiseo/sites/inbox.md', import.meta.url), 'utf8');
    expect(text).toContain('reason `answered`');
    expect(text).toContain('reason `superseded` or `cancelled`');
  });

  it('B3: when the answer is routed or dropped together with the question by J1, the question does not expire later', async () => {
    const { engine } = engineOf((i) => {
      const q = i.bundle.entries.find((e) => e.text === 'vague');
      if (q && i.bundle.entries.length === 1 && q.status !== 'clarifying') return { actions: [{ op: 'clarify', via: q.id, reply: 'Which one?' }] };
      const ans = i.bundle.entries.find((e) => e.text === 'the answer');
      return ans && q ? { actions: [{ op: 'drop', inboxId: ans.id, reason: 'answered elsewhere' }, { op: 'drop', inboxId: q.id, reason: 'answered elsewhere' }] } : { actions: [] };
    });
    const w = await world({ engine });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'vague' });
    await w.round();
    w.advance(1000);
    await w.c.addInbox({ commandId: 'b', by: 'user', text: 'the answer' });
    await w.round();
    expect((await w.c.inbox({ status: 'clarifying' })).length).toBe(0);
    w.advance(100 * H);
    await w.round();
    expect((await w.events()).filter((e) => e.reason === 'clarify-expired')).toHaveLength(0);
  });

  it('a new entry of the same author after the question is not expired with it', async () => {
    const { engine } = clarifier();
    const w = await world({ engine, acceptNew: false });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'vague' });
    await w.round();
    w.advance(73 * H);
    await w.c.addInbox({ commandId: 'b', by: 'user', text: 'the answer' });
    await w.d.tick(); // the expiry looks first; the follow-up is there
    expect((await w.c.inbox({ status: 'dropped' })).length).toBe(0);
  });

  it('the expiry survives a restart: the entry clarified before it, closed after it, and not closed twice', async () => {
    const { engine } = clarifier();
    const w = await world({ engine });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'vague' });
    await w.round();
    const d2 = await w.make();
    w.advance(73 * H);
    await w.round(d2);
    expect((await w.c.inbox({ status: 'dropped' })).length).toBe(1);
    const d3 = await w.make();
    await w.round(d3);
    expect((await w.c.inbox({ status: 'dropped' })).length).toBe(1);
  });

  it('T1: a poison inbox entry and a user comment on a task through an outage: the comment is judged soon after recovery', async () => {
    const reserved: string[] = [];
    const state = { outage: true };
    const engine: JudgmentEngine = { capabilities: { llm: true }, async prepare(i): Promise<JudgmentPrepared> { return { kind: 'run', runSpec: { prompt: `${i.bundle.entries[0]!.text}:${i.bundle.entries[0]!.id}` } }; } };
    const view = (prompt: string) => (state.outage || prompt.startsWith('poison')
      ? { id: 'run-j', taskId: null, kind: 'judgment', status: 'ended', outcome: 'error', provider: 'fake', model: 'm', account: 'acc', reservationId: 'res', usage: null, result: { reason: 'provider usage limit reached' } }
      : { id: 'run-j', taskId: null, kind: 'judgment', status: 'ended', outcome: 'result', provider: 'fake', model: 'm', account: 'acc', reservationId: 'res', usage: null, result: { text: JSON.stringify({ summary: 'ok', actions: [] }) } }) as unknown as RunView;
    let prompt = '';
    const sessions = {
      reserveRun: async (r: { spec: { prompt: string } }) => ((prompt = r.spec.prompt), reserved.push(prompt), { run: view(prompt), created: true }),
      start: async () => ({ ok: true, reason: null, run: view(prompt) }),
      refresh: async () => ({ run: view(prompt) }),
    };
    const caps = { structuredOutput: 'validated', enforces: { hooks: true, denyCommands: true, allowTools: true, allowModels: true }, context: [] };
    const tokens = { reserve: async () => ({ allow: true, account: 'acc', reservationId: 'res', reasonCode: 'ok', retryAt: null }), record: async () => ({ ok: true, recorded: true }), release: async () => ({ ok: true }) };
    const w = await world({ engine, sessions, tokens, providers: [{ id: 'fake', capabilities: caps }] });
    const created = (await w.c.create({ commandId: 'c1', title: 'job', project: 'alpha', body: { prompt: 'job', ...body }, lane: 'normal', actor: 'user', state: 'ready', tier: 'small' } as never)) as unknown as { id: string };
    await w.round();
    w.advance(1000);
    await w.c.addInbox({ commandId: 'p', by: 'u1', text: 'poison' });
    w.advance(1000);
    await w.c.addThread({ commandId: 't', taskId: created.id, by: 'user', kind: 'comment', text: 'hold' } as never);
    for (let n = 0; n < 180; n++) {
      await w.round();
      w.advance(60 * 1000);
    }
    state.outage = false;
    const before = reserved.length;
    let mins = -1;
    for (let n = 0; n < 4 * 60; n++) {
      await w.round();
      if (reserved.slice(before).some((x) => x.startsWith('hold'))) {
        mins = n;
        break;
      }
      w.advance(60 * 1000);
    }
    expect(mins).toBeGreaterThanOrEqual(0);
    expect(mins).toBeLessThanOrEqual(65);
  }, 120_000);
});

describe('judgment batch: long threads, single run, failed J2', () => {
  it('a comment after more than 100 thread entries still wakes J2', async () => {
    const { engine, calls } = engineOf([{ actions: [] }]);
    const w = await world({ engine });
    const made = (await w.c.create({ commandId: 'c1', title: 'job', project: 'alpha', body: { prompt: 'job', ...body }, lane: 'normal', actor: 'user', state: 'ready', tier: 'small' } as never)) as unknown as { id: string };
    await w.round();
    w.advance(1000);
    for (let n = 0; n < 120; n++) await w.c.addThread({ commandId: 'n' + n, taskId: made.id, by: 'judgment', kind: 'note', text: 'note ' + n } as never);
    await w.c.addThread({ commandId: 'late', taskId: made.id, by: 'user', kind: 'comment', text: 'yes, go ahead' } as never);
    await w.round();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.bundle.entries.map((e) => e.text)).toEqual(['yes, go ahead']);
  }); // a reader that ignores afterSeq must fail here by the test timeout, not hang

  const mk = async (w: Awaited<ReturnType<typeof world>>, n: number | string) => ((await w.c.create({ commandId: `mk${n}`, title: `job ${n}`, project: 'alpha', body: { prompt: 'job', ...body }, lane: 'normal', actor: 'user', state: 'ready', tier: 'small' } as never)) as unknown as { id: string }).id;
  const say = (w: Awaited<ReturnType<typeof world>>, taskId: string, text: string, by = 'user') => w.c.addThread({ commandId: `say:${text}`, taskId, by, kind: 'comment', text } as never);
  const read = (calls: JudgmentInput[]) => calls.flatMap((c) => c.bundle.entries.map((e) => e.text));

  it('J2 wakes on the comments of the owner alone: a report by a session, a coordinator, a worker or an unknown caller asks nobody', async () => {
    const { engine, calls } = engineOf(() => ({ actions: [] }));
    const w = await world({ engine });
    const id = await mk(w, 1);
    await w.round();
    const guid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    for (const by of ['judgment', 'unknown', 'tracker:x', `declared:${guid}`, `session:${guid}`, `coordinator:${guid}`, 'worker:r1']) await say(w, id, `from ${by}`, by);
    await say(w, id, 'from the owner');
    for (let i = 0; i < 4; i++) await w.round();
    expect(read(calls)).toEqual(['from the owner']);
  });

  it('J2 reads a comment on any open task, however many older ones are open, the oldest comment first', async () => {
    const { engine, calls } = engineOf(() => ({ actions: [] }));
    const w = await world({ engine });
    const ids: string[] = [];
    for (let n = 0; n < 230; n++) ids.push(await mk(w, n));
    await w.round();
    await say(w, ids[229]!, 'on the newest task');
    await say(w, ids[3]!, 'on an old task');
    for (let i = 0; i < 4; i++) await w.round();
    expect(read(calls)).toEqual(['on the newest task', 'on an old task']);
  });

  it('J2 starts at the newest entry the first time: nothing older is judged, then or after a restart; what comes while the server is down is', async () => {
    const { engine, calls } = engineOf(() => ({ actions: [] }));
    const w = await world({ engine });
    const id = await mk(w, 1);
    for (let i = 0; i < 5; i++) await say(w, id, `old ${i}`);
    await w.round();
    await w.round();
    expect(calls).toHaveLength(0);
    await say(w, id, 'while it was down');
    const again = await w.make();
    await w.round(again);
    await w.round(again);
    expect(read(calls)).toEqual(['while it was down']);
    await w.round(await w.make());
    expect(calls).toHaveLength(1);
  });

  it('J2: a comment that waits out its backoff holds back the later ones of its task and no others, and is not passed over by the read position, also after a restart', async () => {
    let broken = true;
    const { engine, calls } = engineOf((i) => (broken && i.bundle.entries[0]!.text === 'first' ? { fail: 'down' } : { actions: [] }));
    const w = await world({ engine });
    const [a, b] = [await mk(w, 'a'), await mk(w, 'b')];
    await w.round();
    await say(w, a, 'first');
    await say(w, a, 'second');
    await say(w, b, 'other task');
    for (let i = 0; i < 3; i++) await w.round();
    expect(read(calls)).toEqual(['first', 'other task']);
    broken = false;
    w.advance(60 * 60_000);
    const again = await w.make();
    for (let i = 0; i < 4; i++) await w.round(again);
    expect(read(calls)).toEqual(['first', 'other task', 'first', 'second']);
  });

  it('J2: the time an earlier version starts from after a rollback follows the read position, up to the first comment that is still to be handled', async () => {
    let broken = false;
    const { engine } = engineOf(() => (broken ? { fail: 'down' } : { actions: [] }));
    const w = await world({ engine });
    const id = await mk(w, 1);
    await w.round();
    const post = async (text: string, by?: string) => {
      w.advance(60_000);
      await say(w, id, text, by);
      return (await w.c.thread({ taskId: id, limit: 50 })).at(-1)!;
    };
    await post('handled');
    const report = await post('report', 'unknown');
    for (let i = 0; i < 2; i++) await w.round();
    expect((await w.cursor('*thread')).seq).toBe(report.seq);
    expect(Date.parse((await w.cursor('*since')).updatedAt as string)).toBe(Date.parse(report.at) + 1);
    // An import ends the thread log with entries of an older time: the start does not go back to them.
    const old = { at: '2020-01-01T00:00:00.000Z', by: 'user', kind: 'comment', text: 'history' };
    const imported = await w.c.importTask({ commandId: 'imp', source: 'old', sourceId: 'o1', title: 'old job', body: { prompt: 'job' }, state: 'ready', createdAt: old.at, updatedAt: old.at, thread: [old], artifacts: [] } as never);
    expect(imported).toMatchObject({ ok: true });
    w.advance(60_000);
    for (let i = 0; i < 2; i++) await w.round();
    expect((await w.cursor('*thread')).seq).toBeGreaterThan(report.seq);
    expect(Date.parse((await w.cursor('*since')).updatedAt as string)).toBe(Date.parse(report.at) + 1);
    broken = true;
    await post('report 1', 'unknown');
    const open = await post('still open');
    await post('report 2', 'unknown');
    for (let i = 0; i < 2; i++) await w.round();
    expect((await w.cursor('*thread')).seq).toBe(open.seq - 1);
    expect((await w.cursor('*since')).updatedAt).toBe(open.at);
  });

  it('J2 reads a comment on a held task, and one with which the owner reopens a finished task', async () => {
    const { engine, calls } = engineOf(() => ({ actions: [] }));
    const w = await world({ engine });
    const [held, done] = [await mk(w, 'held'), await mk(w, 'done')];
    const go = async (id: string, event: string) => w.c.transition({ commandId: `${event}:${id}`, taskId: id, event, rev: (await w.c.get({ id }))!.rev, actor: 'user', evidence: { reason: 'x' } } as never);
    await go(held, 'hold');
    await go(done, 'close');
    await w.round();
    await say(w, held, 'on the held task');
    await say(w, done, 'on the finished task');
    expect([(await w.c.get({ id: held }))!.state, (await w.c.get({ id: done }))!.state]).toEqual(['held', 'ready']);
    for (let i = 0; i < 3; i++) await w.round();
    expect(read(calls)).toEqual(['on the held task', 'on the finished task']);
  });

  it('J2 reads a comment also when its task was closed before it was read', async () => {
    let a = '';
    const { engine, calls } = engineOf(() => ({ actions: [{ op: 'note', taskId: a, text: 'seen' }] }));
    const w = await world({ engine });
    a = await mk(w, 'a');
    await w.round();
    await say(w, a, 'one more thing');
    const t = (await w.c.get({ id: a }))!;
    await w.c.transition({ commandId: 'close', taskId: a, event: 'close', rev: t.rev, actor: 'user', evidence: { reason: 'x' } } as never);
    for (let i = 0; i < 3; i++) await w.round();
    expect(read(calls)).toEqual(['one more thing']);
    expect((await w.c.get({ id: a }))!.state).toBe('done');
    expect((await w.c.thread({ taskId: a, limit: 50 })).some((e) => e.by === 'judgment' && e.text === 'seen')).toBe(true);
  });

  it('only one judgment run is in flight: a tick while one runs starts nothing', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const calls: number[] = [];
    const engine: JudgmentEngine = {
      capabilities: { llm: false },
      async prepare(): Promise<JudgmentPrepared> {
        calls.push(1);
        await gate;
        return { kind: 'result', result: { summary: 's', actions: [] } };
      },
    };
    const w = await world({ engine });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'one' });
    await w.c.addInbox({ commandId: 'b', by: 'user', text: 'two' });
    await w.d.tick();
    await w.d.tick();
    await w.d.tick();
    expect(calls).toHaveLength(1);
    release();
    await w.d.judgmentIdle();
  });

  it('a failed J2 run does not mark the comment as handled: it is asked again after the wait', async () => {
    let fail = true;
    const { engine, calls } = engineOf(() => (fail ? { fail: 'down' } : { actions: [] }));
    const w = await world({ engine });
    const made = (await w.c.create({ commandId: 'c1', title: 'job', project: 'alpha', body: { prompt: 'job', ...body }, lane: 'normal', actor: 'user', state: 'ready', tier: 'small' } as never)) as unknown as { id: string };
    await w.round();
    w.advance(1000);
    await w.c.addThread({ commandId: 't', taskId: made.id, by: 'user', kind: 'comment', text: 'please' } as never);
    await w.round();
    expect(calls).toHaveLength(1);
    fail = false;
    w.advance(2 * 60 * 1000);
    await w.round();
    expect(calls).toHaveLength(2);
    w.advance(2 * 60 * 1000);
    await w.round();
    expect(calls).toHaveLength(2); // handled now
  });

  it('a judgment run that is active does not stop a ready task from starting', async () => {
    const started: string[] = [];
    const judgmentRun = { id: 'run-j', taskId: null, kind: 'judgment', status: 'running' } as unknown as RunView;
    const w = await world({
      sessions: {
        active: async () => [judgmentRun],
        reserveRun: async (r: { taskId: string | null }) => (started.push(String(r.taskId)), { run: { id: 'run-w', taskId: r.taskId, kind: 'work', status: 'reserved', runKey: 'k' } as unknown as RunView, created: true }),
        start: async () => ({ ok: false, reason: 'stop here', run: { id: 'run-w', status: 'cancelled', kind: 'work' } as unknown as RunView }),
        cancel: async () => ({ run: null }),
        byTask: async () => [],
      },
      tokens: { reserve: async () => ({ allow: true, account: 'a', reservationId: null, reasonCode: 'ok', retryAt: null }), release: async () => ({ ok: true }) },
      providers: [{ id: 'fake', capabilities: { structuredOutput: 'validated', enforces: { hooks: true, denyCommands: true, allowTools: true, allowModels: true }, context: [] } }],
      acceptNew: true,
    });
    const made = (await w.c.create({ commandId: 'c1', title: 'job', project: 'alpha', body: { prompt: 'job', ...body }, lane: 'fast', actor: 'user', tier: 'small' } as never)) as unknown as { id: string };
    await w.round();
    expect(started).toEqual([made.id]);
  });
});

describe('judgment batch: budget', () => {
  it('a judgment run reserves budget and records usage like a work run; when the account has no room the entry waits and no attempt is used', async () => {
    const calls: string[] = [];
    let allow = false;
    let status: RunView['status'] = 'running';
    const view = () => ({ id: 'run-j1', taskId: null, kind: 'judgment', status, outcome: status === 'ended' ? 'result' : null, provider: 'fake', model: 'm', account: 'acc', reservationId: 'res-1', usage: { input: 5, cachedInput: 0, output: 2 }, result: status === 'ended' ? { summary: 'x', text: JSON.stringify({ summary: 'd', actions: [{ op: 'drop', inboxId: 'id-0001', reason: 'noise' }] }), artifact: null, ack: 'auto' } : null }) as unknown as RunView;
    const sessions = {
      reserveRun: async (r: { reservationId: string | null }) => (calls.push('run:' + r.reservationId), { run: view(), created: true }),
      start: async () => ({ ok: true, reason: null, run: view() }),
      refresh: async () => ((status = 'ended'), { run: view() }),
    };
    const tokens = {
      reserve: async () => (calls.push('reserve'), allow ? { allow: true, account: 'acc', reservationId: 'res-1', reasonCode: 'ok', retryAt: null } : { allow: false, account: null, reservationId: null, reasonCode: 'window-full', retryAt: null }),
      record: async (r: { reservationId: string | null; taskId: string | null }) => (calls.push('record:' + r.reservationId + ':' + r.taskId), { ok: true, recorded: true }),
      release: async () => ({ ok: true }),
    };
    const caps = { structuredOutput: 'validated', enforces: { hooks: true, denyCommands: true, allowTools: true, allowModels: true }, context: [] };
    const { engine } = engineOf([{ run: 'judge' }]);
    const w = await world({ engine, sessions, tokens, providers: [{ id: 'fake', capabilities: caps }] });
    await w.c.addInbox({ commandId: 'a', by: 'user', text: 'noise' });
    await w.round();
    expect(calls).toEqual(['reserve']); // refused: no run, no attempt
    expect((await w.events()).some((e) => e.name === 'dispatcher.judgment.deferred' && e.reason === 'budget-window-full')).toBe(true);
    allow = true;
    w.advance(1000);
    await w.round();
    expect(calls).toEqual(['reserve', 'reserve', 'run:res-1', 'record:res-1:null']);
    expect((await w.c.inbox({ status: 'dropped' })).length).toBe(1);
  });
});
