import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JudgmentEngine, JudgmentInput, JudgmentLookup, RunView } from '@kimbiseo/contracts';
import { ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { createDispatcher, decideWait } from '@kimbiseo/dispatcher';
import type { WaitFacts } from '@kimbiseo/dispatcher';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';

// The wait engine (M6 6.2) against a real ledger: release by code and the expiry policies of core-schema 5.2, in dispatcher rounds.

const MIN = 60_000;
const HOUR = 60 * MIN;
const T0 = '2030-01-01T00:00:00.000Z';

async function world(o: { afterCandidate?: () => Promise<void>; leases?: Record<string, string>; engine?: JudgmentEngine; waitMinGapMin?: number; waitDailyMax?: number; dailyMax?: number } = {}) {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const clock = fixedClock(T0, 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('id') });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  const c = client(ledgerContract, t);
  // `afterCandidate` runs once the wait site has read its candidate (the capped read of the open waits, then the task), before the prompt is built.
  let sawWaits = false;
  const watched = new Proxy(c, {
    get: (target, name) => async (req: { limit?: number }) => {
      const r = await (target as unknown as Record<string, (x: unknown) => Promise<unknown>>)[name as string]!(req);
      if (name === 'waits' && req.limit === 5) sawWaits = true;
      else if (name === 'get' && sawWaits) {
        sawWaits = false;
        await o.afterCandidate!();
      }
      return r;
    },
  });
  const resources = o.leases ? { lease: async ({ leaseId }: { leaseId: string }) => (o.leases![leaseId] ? { state: o.leases![leaseId] } : null) } : undefined;
  const d = await createDispatcher({
    storage: storage.namespace('dispatcher'),
    ledger: o.afterCandidate ? watched : c,
    sessions: { active: async () => [] as RunView[], byTask: async () => [] as RunView[] } as never,
    tokens: {} as never,
    ...(resources ? { resources: resources as never } : {}),
    providers: () => [],
    profiles: { 'worker-small': { model: 'm', timeoutSec: 60, prefer: [] }, judgment: { model: 'm', timeoutSec: 60, prefer: [] } },
    ...(o.engine ? { judgment: { engines: (): JudgmentLookup => ({ get: (id) => (id === 'fake' ? o.engine : undefined), list: () => [{ id: 'fake', llm: false }] }), sandboxDir: 'sandbox', threadScanMs: 0, pollMs: 1, minGapSec: 0, ...(o.waitMinGapMin !== undefined ? { waitMinGapMin: o.waitMinGapMin } : {}), ...(o.waitDailyMax !== undefined ? { waitDailyMax: o.waitDailyMax } : {}), ...(o.dailyMax !== undefined ? { dailyMax: o.dailyMax } : {}) } } : {}),
    workDir: 'work',
    clock,
    logger: nullLogger,
    acceptNew: () => false,
    waits: { scanMs: 0 },
  });
  let n = 0;
  const cid = () => `c${++n}`;
  const get = async (id: string) => (await c.get({ id }))!;
  async function mk(blockedBy: string[] = []) {
    const r = await c.create({ commandId: cid(), title: 't', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project: null, blockedBy, origin: 'local' });
    if (!r.ok) throw new Error(r.reason);
    return r.id;
  }
  /** ready -> running -> waiting with the given wait (as a run would end). */
  async function waiting(wait: Record<string, unknown>, blockedBy: string[] = []) {
    const id = await mk(blockedBy);
    const t = await get(id);
    const s = await c.transition({ commandId: cid(), taskId: id, event: 'run-start', rev: t.rev, actor: 'dispatcher', evidence: { runId: `run-${id}` } });
    if (!s.ok) throw new Error(s.reason);
    const w = await c.transition({ commandId: cid(), taskId: id, event: 'run-end:wait', rev: (await get(id)).rev, actor: 'dispatcher', evidence: { runId: `run-${id}`, wait: { label: 'w', ...wait } } });
    if (!w.ok) throw new Error(w.reason);
    return { id, waitId: (w as unknown as { waitId: string }).waitId };
  }
  const close = async (id: string) => {
    const r = await c.transition({ commandId: cid(), taskId: id, event: 'close', rev: (await get(id)).rev, actor: 'user', evidence: { reason: 'done' } });
    if (!r.ok) throw new Error(r.reason);
  };
  const round = async () => {
    await d.tick();
    await d.judgmentIdle();
  };
  const wait = async (id: string) => (await c.waits({ taskId: id }))[0]!;
  const events = async () => [...(await d.handlers.traceOutbox({ afterSeq: 0, limit: 1000 })), ...(await c.traceOutbox({ afterSeq: 0, limit: 1000 }))] as unknown as Array<{ name: string; reason?: string; outcome?: string }>;
  return { c, d, clock, round, waiting, close, mk, get, wait, events, iso: (ms = 0) => new Date(clock.now().getTime() + ms).toISOString() };
}

describe('wait engine: release by code (V12)', () => {
  it('a time wait is released when its time comes, not before', async () => {
    const w = await world();
    const t = await w.waiting({ kind: 'time', on: { at: w.iso(20 * MIN) } });
    await w.round();
    expect((await w.get(t.id)).state).toBe('waiting');
    w.clock.advance(20 * MIN);
    await w.round();
    expect((await w.get(t.id)).state).toBe('ready');
    expect(await w.wait(t.id)).toMatchObject({ resolution: 'met' });
  });

  it('a task wait (all) is released when every blockedBy task is done; any needs one', async () => {
    const w = await world();
    const a = await w.mk();
    const b = await w.mk();
    const all = await w.waiting({ kind: 'task', on: { mode: 'all' }, until: w.iso(HOUR) }, [a, b]);
    const any = await w.waiting({ kind: 'task', on: { mode: 'any' }, until: w.iso(HOUR) }, [a, b]);
    await w.round();
    expect((await w.get(all.id)).state).toBe('waiting');
    await w.close(a);
    await w.round();
    expect((await w.get(any.id)).state).toBe('ready');
    expect((await w.get(all.id)).state).toBe('waiting');
    await w.close(b);
    await w.round();
    expect((await w.get(all.id)).state).toBe('ready');
  });

  it('a file wait is released when the file exists with a time not older than `after`', async () => {
    const w = await world();
    const dir = mkdtempSync(join(tmpdir(), 'kim-wait-'));
    const path = join(dir, 'out.txt');
    const t = await w.waiting({ kind: 'file', on: { path, after: '2020-01-01T00:00:00.000Z' }, until: w.iso(HOUR) });
    await w.round();
    expect((await w.get(t.id)).state).toBe('waiting');
    writeFileSync(path, 'x');
    await w.round();
    expect((await w.get(t.id)).state).toBe('ready');
  });

  it('a lease wait is released when every lease is granted; without the resources module it is never released by code', async () => {
    const leases: Record<string, string> = { l1: 'granted', l2: 'requested' };
    const w = await world({ leases });
    const t = await w.waiting({ kind: 'lease', on: { leaseIds: ['l1', 'l2'] }, until: w.iso(HOUR) });
    await w.round();
    expect((await w.get(t.id)).state).toBe('waiting');
    leases.l2 = 'granted';
    await w.round();
    expect((await w.get(t.id)).state).toBe('ready');

    const bare = await world();
    const u = await bare.waiting({ kind: 'lease', on: { leaseIds: ['l1'] }, until: bare.iso(HOUR) });
    await bare.round();
    await bare.round();
    expect((await bare.get(u.id)).state).toBe('waiting');
    expect((await bare.events()).filter((e) => e.name === 'dispatcher.wait.undecided')).toHaveLength(1);
  });

  it('a composite wait (any) is released by its time part; (all) waits for the task part too', async () => {
    const w = await world();
    const a = await w.mk();
    const any = await w.waiting({ kind: 'composite', on: { mode: 'any', parts: [{ kind: 'time', on: { at: w.iso(10 * MIN) } }, { kind: 'external', on: { source: 's', key: 'k' } }] }, until: w.iso(HOUR) });
    const all = await w.waiting({ kind: 'composite', on: { mode: 'all', parts: [{ kind: 'time', on: { at: w.iso(10 * MIN) } }, { kind: 'task', on: { mode: 'all' } }] }, until: w.iso(HOUR) }, [a]);
    w.clock.advance(10 * MIN);
    await w.round();
    expect((await w.get(any.id)).state).toBe('ready');
    expect((await w.get(all.id)).state).toBe('waiting');
    await w.close(a);
    await w.round();
    expect((await w.get(all.id)).state).toBe('ready');
  });

  it('a wait met while the task is held closes and the task stays held', async () => {
    const w = await world();
    const t = await w.waiting({ kind: 'time', on: { at: w.iso(10 * MIN) } });
    const r = await w.c.transition({ commandId: 'h1', taskId: t.id, event: 'hold', rev: (await w.get(t.id)).rev, actor: 'user', evidence: { reason: 'pause' } });
    expect(r.ok).toBe(true);
    w.clock.advance(10 * MIN);
    await w.round();
    expect((await w.get(t.id)).state).toBe('held');
    expect(await w.wait(t.id)).toMatchObject({ resolution: 'met' });
  });
});

describe('wait engine: expiry (V13)', () => {
  it('recheck_extend moves until by one span up to escalateAfter, then escalates to a user question exactly at escalateAfter', async () => {
    const w = await world();
    const t = await w.waiting({ kind: 'external', on: { source: 's', key: 'k' }, until: w.iso(30 * MIN) });
    const first = await w.wait(t.id);
    expect(first.span).toBe(30 * 60);
    w.clock.advance(30 * MIN);
    await w.round();
    const second = await w.wait(t.id);
    expect(second).toMatchObject({ resolvedAt: null, extendCount: 1, until: w.iso(30 * MIN) });
    expect((await w.get(t.id)).state).toBe('waiting');
    // A second round at the same time writes nothing (idempotent).
    await w.round();
    expect((await w.wait(t.id)).extendCount).toBe(1);
    // Rechecks every span until escalateAfter (24 hours after creation), then one question.
    for (let i = 0; i < 100 && (await w.get(t.id)).state === 'waiting'; i++) {
      w.clock.advance(30 * MIN);
      await w.round();
    }
    const last = await w.wait(t.id);
    expect(last).toMatchObject({ resolution: 'expired' });
    expect(last.extendCount).toBe(47);
    expect(Date.parse(last.resolvedAt!)).toBe(Date.parse(T0) + 24 * HOUR);
    expect((await w.get(t.id)).state).toBe('running');
    const asks = await w.c.asks({ taskId: t.id, status: 'open' });
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ subject: `wait-expired:${t.waitId}`, options: ['keep-waiting', 'hold', 'close', 'proceed'] });
  });

  it('escalate_user asks at the first expiry; fail returns the task to ready', async () => {
    const w = await world();
    const esc = await w.waiting({ kind: 'external', on: { source: 's', key: 'k' }, until: w.iso(30 * MIN), onExpire: 'escalate_user' });
    const fail = await w.waiting({ kind: 'external', on: { source: 's', key: 'k2' }, until: w.iso(30 * MIN), onExpire: 'fail' });
    w.clock.advance(30 * MIN);
    await w.round();
    expect((await w.get(esc.id)).state).toBe('running');
    expect(await w.c.asks({ taskId: esc.id, status: 'open' })).toHaveLength(1);
    expect((await w.get(fail.id)).state).toBe('ready');
    expect(await w.wait(fail.id)).toMatchObject({ resolution: 'expired' });
  });

  it('a held task has no deadline processing', async () => {
    const w = await world();
    const t = await w.waiting({ kind: 'external', on: { source: 's', key: 'k' }, until: w.iso(30 * MIN) });
    await w.c.transition({ commandId: 'h1', taskId: t.id, event: 'hold', rev: (await w.get(t.id)).rev, actor: 'user', evidence: { reason: 'pause' } });
    w.clock.advance(2 * HOUR);
    await w.round();
    expect(await w.wait(t.id)).toMatchObject({ resolvedAt: null, extendCount: 0 });
    expect((await w.events()).filter((e) => e.name === 'dispatcher.wait.refused')).toHaveLength(0);
  });

  it('a judgment wait at its until is extended and put in the judgment queue (the event wait.judgment-queued)', async () => {
    const w = await world();
    const t = await w.waiting({ kind: 'judgment', on: { question: 'is the build fixed?' }, until: w.iso(HOUR) });
    const before = await w.wait(t.id);
    w.clock.advance(Date.parse(before.until) - w.clock.now().getTime());
    await w.round();
    const after = await w.wait(t.id);
    expect(after.extendCount).toBe(1);
    expect((await w.get(t.id)).state).toBe('waiting');
    const queued = (await w.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'wait.judgment-queued');
    expect(queued).toHaveLength(1);
    expect(queued[0]!.payload).toMatchObject({ waitId: t.waitId });
  });
});

describe('decideWait (pure)', () => {
  const facts = (o: Partial<WaitFacts> = {}): WaitFacts => ({ taskState: async () => 'done', leaseState: async () => 'granted', fileMtimeMs: async () => 0, ...o });
  it('an empty blockedBy is never met; a relative file path and an external wait cannot be decided', async () => {
    expect(await decideWait({ kind: 'task', on: { mode: 'all' } }, { blockedBy: [] }, 0, facts())).toBe(false);
    expect(await decideWait({ kind: 'file', on: { path: 'rel/out.txt', after: T0 } }, { blockedBy: [] }, 0, facts())).toBeNull();
    expect(await decideWait({ kind: 'external', on: { source: 's', key: 'k' } }, { blockedBy: [] }, 0, facts())).toBeNull();
    // A network or device path is never opened.
    let opened = 0;
    const counting = facts({ fileMtimeMs: async () => (opened++, 0) });
    for (const path of ['\\\\host\\share\\x', '//host/share/x', '\\\\?\\C:\\x']) expect(await decideWait({ kind: 'file', on: { path, after: T0 } }, { blockedBy: [] }, 0, counting)).toBeNull();
    expect(opened).toBe(0);
  });
  it('a lease that cannot be read keeps the wait undecided unless another lease already refuses it', async () => {
    const two = { kind: 'lease' as const, on: { leaseIds: ['a', 'b'] } };
    expect(await decideWait(two, { blockedBy: [] }, 0, facts({ leaseState: async (id) => (id === 'a' ? null : 'granted') }))).toBeNull();
    expect(await decideWait(two, { blockedBy: [] }, 0, facts({ leaseState: async (id) => (id === 'a' ? null : 'released') }))).toBe(false);
  });
  it('composite all with an undecided part and a false part is false; any with a true part is true', async () => {
    const parts = [{ kind: 'external', on: {} }, { kind: 'time', on: { at: '2100-01-01T00:00:00.000Z' } }];
    expect(await decideWait({ kind: 'composite', on: { mode: 'all', parts } }, { blockedBy: [] }, 0, facts())).toBe(false);
    expect(await decideWait({ kind: 'composite', on: { mode: 'any', parts: [{ kind: 'external', on: {} }, { kind: 'time', on: { at: T0 } }] } }, { blockedBy: [] }, Date.parse(T0), facts())).toBe(true);
  });
});

function scripted(answer: (i: JudgmentInput) => Array<Record<string, unknown> & { op: string }>) {
  const calls: JudgmentInput[] = [];
  const engine: JudgmentEngine = {
    capabilities: { llm: false },
    async prepare(input) {
      calls.push(input);
      return { kind: 'result', result: { summary: 'scripted', actions: answer(input) } };
    },
  };
  return { engine, calls };
}

describe('J3: the judgment wait site', () => {
  const waitIdOf = (i: JudgmentInput) => (i.bundle.context as { wait: { id: string } }).wait.id;

  it('a queued judgment wait wakes one J3 run with the wait site prompt and the resolve-judgment op; met returns the task to ready', async () => {
    const { engine, calls } = scripted((i) => [{ op: 'resolve-judgment', waitId: waitIdOf(i), verdict: 'met' }]);
    const w = await world({ engine });
    const t = await w.waiting({ kind: 'judgment', on: { question: 'is the build fixed?' }, until: w.iso(HOUR) });
    await w.round();
    expect(calls).toHaveLength(0);
    w.clock.advance(HOUR);
    await w.round();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.site).toBe('wait');
    expect(calls[0]!.persona.allowedOps).toEqual(['resolve-judgment', 'hold', 'close']);
    expect(calls[0]!.persona.sitePrompt).toMatch(/^Site J3/);
    expect(calls[0]!.bundle.entries[0]).toMatchObject({ id: `wait:${t.waitId}`, text: 'is the build fixed?', taskId: t.id });
    expect((await w.get(t.id)).state).toBe('ready');
    expect(await w.wait(t.id)).toMatchObject({ resolution: 'met' });
    await w.round();
    expect(calls).toHaveLength(1);
  });

  it('the owner answers a wait that ran out in words alone: J3 reads them in the next round, with the question, without waiting for a deadline', async () => {
    const { engine, calls } = scripted((i) => (i.site === 'wait' ? [{ op: 'resolve-judgment', waitId: waitIdOf(i), verdict: 'met' }] : []));
    const w = await world({ engine });
    const t = await w.waiting({ kind: 'external', on: { source: 's', key: 'k' }, until: w.iso(HOUR), onExpire: 'escalate_user', label: 'the build' });
    w.clock.advance(HOUR);
    await w.round();
    const ask = (await w.c.asks({ taskId: t.id, status: 'open' }))[0]!;
    const r = await w.c.answerTodo({ commandId: 'own', itemId: `ask:${ask.id}`, actor: 'user', text: 'Use the old build and go on.' });
    expect(r).toMatchObject({ ok: true, state: 'waiting' });
    for (let i = 0; i < 3; i++) await w.round();
    const read = calls.filter((x) => x.site === 'wait');
    expect(read).toHaveLength(1);
    expect(read[0]!.bundle.entries[0]!.text).toContain('Use the old build and go on.');
    expect(read[0]!.bundle.entries[0]!.text).toContain('the build');
    expect(read[0]!.persona.sitePrompt).toContain('own words');
    expect((await w.get(t.id)).state).toBe('ready');
    expect(calls.filter((x) => x.site === 'thread')).toHaveLength(0); // one reader: the comment of these words does not wake J2
  });

  it('words that stop the task: J3 holds it itself', async () => {
    const { engine } = scripted((i) => {
      const x = i.bundle.context as { task: { id: string; rev: number } };
      return i.site === 'wait' ? [{ op: 'hold', taskId: x.task.id, rev: x.task.rev, reason: 'the owner said stop' }] : [];
    });
    const w = await world({ engine });
    const t = await w.waiting({ kind: 'external', on: { source: 's', key: 'k' }, until: w.iso(HOUR), onExpire: 'escalate_user' });
    w.clock.advance(HOUR);
    await w.round();
    const ask = (await w.c.asks({ taskId: t.id, status: 'open' }))[0]!;
    await w.c.answerTodo({ commandId: 'stop', itemId: `ask:${ask.id}`, actor: 'user', text: 'Stop this for now.' });
    for (let i = 0; i < 3; i++) await w.round();
    expect((await w.get(t.id)).state).toBe('held');
    expect((await w.c.waits({ taskId: t.id, open: true, limit: 5 })).length).toBe(0); // read: a later resume goes on
  });

  it.each([
    ['clears the wait', 'hold', 'ready'],
    ['holds the task', 'close', 'held'],
  ] as const)('the owner %s while the prompt is built: J3 cannot %s the task any more', async (_what, op, state) => {
    let armed = false;
    let rev = 0;
    let id = '';
    const { engine, calls } = scripted((i) => (i.site === 'wait' ? [op === 'hold' ? { op, taskId: id, rev, reason: 'the owner said stop' } : { op, taskId: id, rev, evidence: 'the owner said stop' }] : []));
    const w: Awaited<ReturnType<typeof world>> = await world({
      engine,
      afterCandidate: async () => {
        if (!armed) return;
        armed = false;
        const act = op === 'hold' ? w.c.clearWait({ commandId: 'clear', taskId: id, reason: 'go on now', actor: 'user' }) : w.c.transition({ commandId: 'clear', taskId: id, event: 'hold', rev: (await w.get(id)).rev, actor: 'user', evidence: { reason: 'later' } });
        expect(await act).toMatchObject({ ok: true });
        rev = (await w.get(id)).rev;
      },
    });
    ({ id } = await w.waiting({ kind: 'external', on: { source: 's', key: 'k' }, until: w.iso(HOUR), onExpire: 'escalate_user' }));
    w.clock.advance(HOUR);
    await w.round();
    const ask = (await w.c.asks({ taskId: id, status: 'open' }))[0]!;
    await w.c.answerTodo({ commandId: 'stop', itemId: `ask:${ask.id}`, actor: 'user', text: 'Stop this for now.' });
    armed = true;
    for (let i = 0; i < 3; i++) await w.round();
    expect(armed).toBe(false);
    expect(calls.filter((x) => x.site === 'wait')).toEqual([]); // nothing is left to decide, so no run is started
    expect((await w.get(id)).state).toBe(state);
  });

  it.each(['close', 'resolve-judgment'] as const)('the owner holds the task while J3 reads its words: `%s` is refused, whatever revision the reply names', async (op) => {
    let id = '';
    let armed = true;
    const engine: JudgmentEngine = {
      capabilities: { llm: false },
      async prepare(i) {
        if (i.site !== 'wait' || !armed) return { kind: 'result', result: { summary: 's', actions: [] } };
        armed = false;
        expect(await w.c.transition({ commandId: 'later', taskId: id, event: 'hold', rev: (await w.get(id)).rev, actor: 'user', evidence: { reason: 'later' } })).toMatchObject({ ok: true });
        const rev = (await w.get(id)).rev;
        return { kind: 'result', result: { summary: 's', actions: [op === 'close' ? { op, taskId: id, rev, evidence: 'done' } : { op, waitId: waitIdOf(i), rev, verdict: 'met' }] } };
      },
    };
    const w = await world({ engine });
    ({ id } = await w.waiting({ kind: 'external', on: { source: 's', key: 'k' }, until: w.iso(HOUR), onExpire: 'escalate_user' }));
    w.clock.advance(HOUR);
    await w.round();
    const ask = (await w.c.asks({ taskId: id, status: 'open' }))[0]!;
    await w.c.answerTodo({ commandId: 'done', itemId: `ask:${ask.id}`, actor: 'user', text: 'This is done.' });
    for (let i = 0; i < 3; i++) await w.round();
    expect(armed).toBe(false);
    expect((await w.get(id)).state).toBe('held');
    expect((await w.events()).some((e) => e.name === 'ledger.judgment.settled' && e.reason === 'task-changed')).toBe(true);
  });

  it('a verdict on a wait that moved on while J3 read it (same state, new revision) is refused and the wait is read again', async () => {
    let reads = 0;
    let id = '';
    const engine: JudgmentEngine = {
      capabilities: { llm: false },
      async prepare(i) {
        if (i.site !== 'wait') return { kind: 'result', result: { summary: 's', actions: [] } };
        if (++reads === 1) {
          const until = Date.parse((await w.c.waits({ taskId: id, open: true, limit: 5 }))[0]!.until);
          w.clock.advance(until - w.clock.now().getTime());
          expect(await w.c.transition({ commandId: 'moved', taskId: id, event: 'wait-expired', rev: (await w.get(id)).rev, actor: 'dispatcher', evidence: { waitId: waitIdOf(i) } })).toMatchObject({ ok: true, state: 'waiting' });
        }
        return { kind: 'result', result: { summary: 's', actions: [{ op: 'resolve-judgment', waitId: waitIdOf(i), verdict: 'met' }] } };
      },
    };
    const w = await world({ engine });
    ({ id } = await w.waiting({ kind: 'judgment', on: { question: 'q?' }, until: w.iso(HOUR), onExpire: 'judgment' }));
    w.clock.advance(HOUR);
    await w.round();
    expect((await w.get(id)).state).toBe('waiting');
    w.clock.advance(31 * 60 * 1000);
    await w.round();
    expect(reads).toBe(2);
    expect((await w.get(id)).state).toBe('ready');
  });

  it('extend moves until (cut to escalateAfter) and the same queueing is not asked again; the next until queues it again', async () => {
    const asked = new Date(Date.parse(T0) + 90 * HOUR).toISOString();
    const { engine, calls } = scripted((i) => [{ op: 'resolve-judgment', waitId: waitIdOf(i), verdict: 'extend', until: asked }]);
    const w = await world({ engine, waitMinGapMin: 0 });
    const t = await w.waiting({ kind: 'judgment', on: { question: 'q' }, until: w.iso(HOUR) });
    w.clock.advance(HOUR);
    await w.round();
    expect(calls).toHaveLength(1);
    const after = await w.wait(t.id);
    expect(after.until).toBe(after.escalateAfter);
    await w.round();
    expect(calls).toHaveLength(1);
    // At escalateAfter the owner is not asked: the wait goes on with a new limit and the thread tells the coordinator.
    w.clock.advance(Date.parse(after.escalateAfter) - w.clock.now().getTime());
    await w.round();
    expect((await w.get(t.id)).state).toBe('waiting');
    expect(await w.c.asks({ taskId: t.id, status: 'open' })).toHaveLength(0);
    expect(Date.parse((await w.wait(t.id)).escalateAfter)).toBeGreaterThan(Date.parse(after.escalateAfter));
  });

  it('escalate asks the user; a reply naming another wait is refused and counts as a failed attempt', async () => {
    const { engine } = scripted((i) => [{ op: 'resolve-judgment', waitId: waitIdOf(i), verdict: 'escalate' }]);
    const w = await world({ engine });
    const t = await w.waiting({ kind: 'judgment', on: { question: 'q' }, until: w.iso(HOUR) });
    w.clock.advance(HOUR);
    await w.round();
    expect((await w.get(t.id)).state).toBe('running');
    expect((await w.c.asks({ taskId: t.id, status: 'open' }))[0]).toMatchObject({ subject: `wait-expired:${t.waitId}` });

    const bad = scripted(() => [{ op: 'resolve-judgment', waitId: 'nope', verdict: 'met' }]);
    const v = await world({ engine: bad.engine });
    const u = await v.waiting({ kind: 'judgment', on: { question: 'q' }, until: v.iso(HOUR) });
    v.clock.advance(HOUR);
    await v.round();
    expect(bad.calls.length).toBeGreaterThanOrEqual(1);
    expect((await v.get(u.id)).state).toBe('waiting');
    expect((await v.events()).some((e) => e.name === 'ledger.judgment.settled' && e.outcome === 'failed')).toBe(true);
  });

  it('J3 keeps its own minimum interval of judgmentMinGapMin between two wait runs', async () => {
    const { engine, calls } = scripted((i) => [{ op: 'resolve-judgment', waitId: waitIdOf(i), verdict: 'met' }]);
    const w = await world({ engine, waitMinGapMin: 10 });
    const a = await w.waiting({ kind: 'judgment', on: { question: 'a' }, until: w.iso(HOUR) });
    const b = await w.waiting({ kind: 'judgment', on: { question: 'b' }, until: w.iso(HOUR) });
    w.clock.advance(HOUR);
    await w.round();
    await w.round();
    expect(calls).toHaveLength(1);
    expect((await w.events()).some((e) => e.name === 'dispatcher.judgment.deferred' && e.reason === 'wait-min-gap')).toBe(true);
    w.clock.advance(10 * MIN);
    await w.round();
    expect(calls).toHaveLength(2);
    expect((await w.get(a.id)).state).toBe('ready');
    expect((await w.get(b.id)).state).toBe('ready');
  });

  it('J3 has its own daily cap, apart from the user sites: a user entry is still judged when J3 used its cap', async () => {
    const { engine, calls } = scripted((i) => (i.site === 'wait' ? [{ op: 'resolve-judgment', waitId: waitIdOf(i), verdict: 'extend' }] : [{ op: 'drop', inboxId: i.bundle.entries[0]!.id, reason: 'noise' }]));
    const w = await world({ engine, waitMinGapMin: 0, waitDailyMax: 1, dailyMax: 1 });
    await w.waiting({ kind: 'judgment', on: { question: 'a' }, until: w.iso(HOUR) });
    await w.waiting({ kind: 'judgment', on: { question: 'b' }, until: w.iso(HOUR) });
    w.clock.advance(HOUR);
    await w.round();
    await w.round();
    expect(calls.filter((c) => c.site === 'wait')).toHaveLength(1);
    expect((await w.events()).some((e) => e.name === 'dispatcher.judgment.deferred' && e.reason === 'wait-daily-cap')).toBe(true);
    await w.c.addInbox({ commandId: 'in1', by: 'user', text: 'hello' });
    await w.round();
    expect(calls.filter((c) => c.site === 'inbox')).toHaveLength(1);
  });
});
