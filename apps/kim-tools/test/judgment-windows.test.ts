import { describe, expect, it } from 'vitest';
import type { JudgmentEngine, JudgmentInput, JudgmentLookup, JudgmentPrepared, RunView } from '@kimbiseo/contracts';
import { ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { createDispatcher, createJudgmentBatch } from '@kimbiseo/dispatcher';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';

// The owner acts while the dispatcher works on a judgment entry (core.md, "Settling a judgment run"). The dispatcher works in calls: to the ledger and to its own storage. `at(k, act)` runs the owner's act
// right before the k-th call, so a test that walks k over every call forces each interleaving there is, with no sleeps and no knowledge of which call does what.

const HOUR = 60 * 60 * 1000;
type Action = Record<string, unknown> & { op: string };

async function world(reply: (i: JudgmentInput, n: number) => Action[]) {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('id') });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  const c = client(ledgerContract, t);
  await c.putProject({ commandId: 'p1', id: 'alpha', title: 'Alpha', status: 'active' });

  const calls: string[] = [];
  let plan: { k: number; act: () => Promise<void> } | null = null;
  let acting = false;
  const step = async (name: string): Promise<void> => {
    if (acting) return;
    calls.push(name);
    if (plan && calls.length === plan.k) {
      const { act } = plan;
      plan = null;
      acting = true;
      await act();
      acting = false;
    }
  };
  const watch = <T extends object>(target: T): T =>
    new Proxy(target, { get: (o, name) => { const f = (o as Record<string | symbol, unknown>)[name]; return typeof f === 'function' ? async (...a: unknown[]) => (await step(String(name)), (f as (...x: unknown[]) => unknown).apply(o, a)) : f; } });
  const own = storage.namespace('dispatcher');

  const prompts: JudgmentInput[] = [];
  const engine: JudgmentEngine = {
    capabilities: { llm: false },
    async prepare(input): Promise<JudgmentPrepared> {
      prompts.push(structuredClone(input));
      return { kind: 'result', result: { summary: 's', actions: reply(input, prompts.length) } };
    },
  };
  const lookup: JudgmentLookup = { get: () => engine, list: () => [{ id: 'fake', llm: false }] };
  const profile = { model: 'm', timeoutSec: 60, prefer: [] };
  // Defines the collections of the dispatcher; its rounds are not used.
  await createDispatcher({
    storage: own,
    ledger: c,
    sessions: { active: async () => [] as RunView[], byTask: async () => [] as RunView[] } as never,
    tokens: {} as never,
    providers: () => [],
    profiles: { judgment: profile, 'worker-small': profile },
    workDir: 'work',
    clock,
    logger: nullLogger,
    acceptNew: () => false,
    waits: { scanMs: 0 },
    judgment: { engines: () => lookup, sandboxDir: 'sandbox', threadScanMs: 0, pollMs: 1, minGapSec: 0, waitMinGapMin: 0, maxAttempts: 1 },
  });
  const traces: Array<{ reason?: string; outcome?: string }> = [];
  // The batch alone, on the same storage, with both of its stores watched: other steps of the round make no calls here.
  const batch = createJudgmentBatch({
    ledger: watch(c),
    sessions: { active: async () => [] } as never,
    tokens: {} as never,
    storage: watch(own),
    clock,
    opts: { engines: () => lookup, sandboxDir: 'sandbox', threadScanMs: 0, pollMs: 1, minGapSec: 0, waitMinGapMin: 0, maxAttempts: 1 },
    profile: profile as never,
    providers: () => [],
    pickProvider: () => ({ fit: [] }),
    trace: async (x) => void traces.push(x as never),
    say: () => {},
  });
  const round = async (): Promise<string[]> => {
    calls.length = 0;
    await batch.tick();
    await batch.idle();
    plan = null;
    return [...calls];
  };
  const get = async (id: string) => (await c.get({ id }))!;
  let n = 0;
  const tr = async (id: string, event: string, evidence: Record<string, unknown>, actor = 'dispatcher') => {
    const r = await c.transition({ commandId: `t${++n}`, taskId: id, event, rev: (await get(id)).rev, actor, evidence } as never);
    if (!r.ok) throw new Error(`${event}: ${r.reason}`);
  };
  const mk = async (): Promise<string> => {
    const r = await c.create({ commandId: `m${++n}`, title: `job ${n}`, project: 'alpha', body: { prompt: 'job' }, lane: 'normal', actor: 'user', state: 'ready', tier: 'small' } as never);
    if (!r.ok) throw new Error(r.reason);
    return r.id;
  };
  /** What the traces say became of the judgment runs, wherever they are written. */
  const said = async () => [...traces, ...((await c.traceOutbox({ afterSeq: 0, limit: 1000 })) as unknown as Array<{ name: string; reason?: string; outcome?: string }>).filter((e) => e.name.includes('.judgment.'))];
  return { c, clock, round, prompts, positions: () => batch.positions(), at: (k: number, act: () => Promise<void>) => void (plan = { k, act }), get, tr, mk, said };
}

/** A task with one comment of the owner that J2 is about to read. */
async function commented(reply: (taskId: string, i: JudgmentInput, n: number) => Action[]) {
  let taskId = '';
  const w = await world((i, n) => reply(taskId, i, n));
  taskId = await w.mk();
  await w.round(); // sets the start of the batch
  w.clock.advance(1000);
  await w.c.addThread({ commandId: 'say', taskId, by: 'user', kind: 'comment', text: 'the words of the owner' } as never);
  const hold = () => w.tr(taskId, 'hold', { reason: 'later' }, 'user');
  const notes = async () => (await w.c.thread({ taskId, limit: 50 })).filter((e) => e.text === 'noted').length;
  return { ...w, taskId, hold, notes };
}

/** The calls of a round in which nothing interferes. */
const callsOf = async (setup: () => Promise<{ round: () => Promise<string[]> }>): Promise<string[]> => (await setup()).round();

/** Runs `check` once for every call of the round, with the owner's act right before it. */
async function everyCall<W extends { round: () => Promise<string[]>; at: (k: number, act: () => Promise<void>) => void }>(setup: () => Promise<W>, act: (w: W) => Promise<void>, check: (w: W, k: number) => Promise<void>): Promise<string[]> {
  const calls = await callsOf(setup);
  expect(calls.length).toBeGreaterThan(4); // the scan, the start and the end: there is something to interleave with
  for (let k = 1; k <= calls.length; k++) {
    const w = await setup();
    w.at(k, () => act(w));
    await w.round();
    await check(w, k);
  }
  return calls;
}

describe('the owner acts at any point of a judgment', () => {
  it('window 1: a comment is not lost on the last attempt: whatever the moment, a task that changed before the end was written is read again', async () => {
    const setup = () => commented((taskId, _i, n) => (n <= 2 ? [{ op: 'note', taskId: 'not-this-task', text: 'x' }] : [{ op: 'note', taskId, text: 'noted' }])); // an unusable reply, tried twice in one judgment
    await everyCall(setup, (w) => w.hold(), async (w, k) => {
      const before = w.prompts.length;
      w.clock.advance(HOUR);
      await w.round();
      w.clock.advance(HOUR);
      await w.round();
      const states = w.prompts.map((p) => (p.bundle.context.task as { state: string }).state);
      expect({ k, before, last: states.at(-1) }).toEqual({ k, before, last: 'held' });
    });
  });

  it('window 2: the trace of a reply about a changed task says task-changed, and nothing else is said of it', async () => {
    // Every action is refused by the ledger for a reason of its own (a hold has no end time).
    const setup = () => commented((taskId, i) => ((i.bundle.context.task as { state: string }).state === 'ready' ? [{ op: 'hold', taskId, rev: 1, reason: 'x', until: '2031-01-01T00:00:00.000Z' }] : []));
    await everyCall(setup, (w) => w.hold(), async (w, k) => {
      const read = w.prompts.map((p) => (p.bundle.context.task as { state: string }).state);
      const said = (await w.said()).map((e) => (e.reason === 'task-changed' ? 'task-changed' : e.outcome));
      // Read before the change: the reply is about a state that is gone. Read after it: a normal reply.
      expect({ k, said }).toEqual({ k, said: read[0] === 'ready' ? ['task-changed'] : ['applied'] });
    });
  });

  it.each([
    ['a note alone', (taskId: string): Action[] => [{ op: 'note', taskId, text: 'noted' }], 1],
    ['a note and a hold', (taskId: string): Action[] => [{ op: 'note', taskId, text: 'noted' }, { op: 'promote', taskId, rev: 1, reason: 'x' }], 1],
    ['an empty reply', (): Action[] => [], 0],
  ])('window 3: %s about a changed task leaves nothing behind and is read again, once', async (_what, reply, want) => {
    const setup = () => commented((taskId) => reply(taskId));
    await everyCall(setup, (w) => w.hold(), async (w, k) => {
      const first = (w.prompts[0]?.bundle.context.task as { state: string } | undefined)?.state;
      if (first === 'ready') expect({ k, notes: await w.notes() }).toEqual({ k, notes: 0 });
      for (let i = 0; i < 3; i++) {
        w.clock.advance(HOUR);
        await w.round();
      }
      expect({ k, notes: await w.notes(), prompts: w.prompts.length }).toEqual({ k, notes: want, prompts: first === 'ready' ? 2 : 1 });
    });
  });

  it('a title edited at any moment: the task is never closed on its old text', async () => {
    const setup = () => commented((taskId, i) => ((i.bundle.context.task as { title: string }).title === 'CSV and Excel' ? [] : [{ op: 'close', taskId, rev: 1, evidence: 'only covers CSV' }]));
    let edits = 0;
    await everyCall(setup, async (w) => {
      const { state } = await w.get(w.taskId);
      if (state === 'done') return; // closed before the edit: the reply was about the text of that moment
      expect(await w.c.setTitle({ commandId: 'edit', taskId: w.taskId, actor: 'user', title: 'CSV and Excel' } as never)).toMatchObject({ ok: true });
      edits++;
    }, async (w, k) => {
      for (let i = 0; i < 2; i++) {
        w.clock.advance(HOUR);
        await w.round();
      }
      const t = await w.get(w.taskId);
      expect({ k, state: t.state }).toEqual({ k, state: t.title === 'CSV and Excel' ? 'ready' : 'done' });
    });
    expect(edits).toBeGreaterThan(4);
  });

  it('the read positions the rollback check compares with: the comment that was read is behind the position after the next scan', async () => {
    const w = await commented(() => []);
    await w.round();
    const seq = (await w.c.thread({ taskId: w.taskId, limit: 50 })).find((e) => e.kind === 'comment')!.seq;
    w.clock.advance(HOUR);
    await w.round();
    expect((await w.positions()).find((p) => p.taskId === w.taskId)!.seq).toBeGreaterThanOrEqual(seq);
  });

  it('window 4: a wait the owner clears is not given to a run: a prompt shows the wait, the task and the thread of one moment, at which the wait was open', async () => {
    const setup = async () => {
      const w = await world(() => []);
      const id = await w.mk();
      await w.tr(id, 'run-start', { runId: 'r1' });
      await w.tr(id, 'run-end:wait', { runId: 'r1', wait: { kind: 'judgment', on: { question: 'q?' }, until: new Date(w.clock.now().getTime() + HOUR).toISOString(), label: 'w', onExpire: 'judgment' } });
      await w.round();
      w.clock.advance(HOUR);
      const waitId = (await w.c.waits({ taskId: id, open: true, limit: 5 }))[0]!.id;
      await w.tr(id, 'wait-expired', { waitId });
      return { ...w, id };
    };
    const startedAt: number[] = [];
    const clear = async (w: Awaited<ReturnType<typeof setup>>) => void expect(await w.c.clearWait({ commandId: 'clear', taskId: w.id, reason: 'CLEARED', actor: 'user' })).toMatchObject({ ok: true });
    const calls = await everyCall(setup, clear, async (w, k) => {
      for (const p of w.prompts) {
        startedAt.push(k);
        const ctx = p.bundle.context as { task: { state: string } | null; lastThread: Array<{ text: string }> };
        expect({ k, state: ctx.task?.state, cleared: ctx.lastThread.some((e) => e.text.includes('CLEARED')) }).toEqual({ k, state: 'waiting', cleared: false });
      }
      expect((await w.get(w.id)).state).toBe('ready');
    });
    // Cleared before the claim, also right before it: no run is started. Later the run has its snapshot, and its reply is refused (the state above).
    const claim = calls.indexOf('claimJudgment') + 1;
    expect(claim).toBeGreaterThan(0);
    expect(startedAt).toEqual(calls.map((_, i) => i + 1).filter((k) => k > claim));
  });
});
