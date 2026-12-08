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

async function world(o: { engine?: JudgmentEngine | null; minGapSec?: number; dailyMax?: number; sessions?: Record<string, unknown>; providers?: unknown[]; tokens?: Record<string, unknown>; maxAttempts?: number; acceptNew?: boolean } = {}) {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('id') });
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
      ledger: c,
      sessions: sessions as never,
      tokens: (o.tokens ?? {}) as never,
      providers: () => (o.providers ?? []) as never,
      profiles: { judgment: PROFILE, 'worker-small': { ...PROFILE } },
      workDir: 'work',
      clock,
      logger: nullLogger,
      acceptNew: () => o.acceptNew ?? false,
      judgment: { engines: () => lookup, sandboxDir: 'sandbox', threadScanMs: 0, pollMs: 1, minGapSec: o.minGapSec ?? 0, dailyMax: o.dailyMax ?? 200, ...(o.maxAttempts ? { maxAttempts: o.maxAttempts } : {}) },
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
    expect((await w.events()).some((e) => e.name === 'dispatcher.judgment.failed')).toBe(true);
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
  }, 60_000);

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
  }, 15_000); // a reader that ignores afterSeq must fail here by time, not hang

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
