import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CallContext, Storage } from '@kimbiseo/contracts';
import { dispatcherContract, ledgerContract, nullLogger, sessionsContract, systemClock } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, removeDirPatiently, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { createSessions } from '@kimbiseo/sessions';
import { createDispatcher } from '@kimbiseo/dispatcher';

// The claim, submit and handback sagas of dual-execution.md section 13 against the real ledger and the real sessions module.

const T0 = '2030-01-01T00:00:00.000Z';
const G1 = '0f8fad5b-d9cb-469f-a165-70867728950e';
const G2 = '1f8fad5b-d9cb-469f-a165-70867728950e';
const as = (kind: string, id: string | null = null): CallContext => ({ principal: { kind, id, credentialId: null } }) as never;
const S1 = as('declared', G1);
const S2 = as('declared', G2);
const USER = as('user');
const COORD = as('coordinator', G2);
const SN1 = `declared:${G1}`;

let storage: Storage;
let dir: string;
beforeEach(async () => {
  storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  dir = mkdtempSync(join(tmpdir(), 'kb-dx-'));
});
afterEach(async () => {
  await storage.close();
  await removeDirPatiently(dir);
});

// A workspace plugin with the conflicts capability: units are named `c<number>`, `c9` is another user's, `c0` does not exist; a new unit takes the next number.
let nextUnit = 100;
const made: string[] = [];
const discarded: string[] = [];
const fakeVcsBad = { on: false };
const fakeVcs = {
  conflictsOf: (id: string) => (id === 'workspace-fake-vcs' ? { kinds: [], adopt: true, vcs: 'p4' as const } : undefined),
  open: async () => ({
    describeUnit: async (u: { ref: string }) => ({ unitKey: Buffer.from(`k${u.ref}`).toString('hex').padEnd(16, '0').slice(0, 16), exists: u.ref !== 'c0', state: u.ref === 'c0' ? ('gone' as const) : ('pending' as const), sameIdentity: u.ref !== 'c9', files: 1 }),
    createUnit: async () => {
      const ref = `c${++nextUnit}`;
      made.push(ref);
      return { type: 'change' as const, ref, unitKey: fakeVcsBad.on ? 'not-a-key' : Buffer.from(`k${ref}`).toString('hex').padEnd(16, '0').slice(0, 16) };
    },
    discardUnit: async (u: { ref: string }) => {
      discarded.push(u.ref);
    },
  }),
} as never;

async function boot(extra: { resources?: unknown; failOpenExternal?: { on: boolean }; failRunEnd?: { on: boolean }; failClaimUnit?: { on: boolean }; units?: boolean } = {}) {
  const clock = fixedClock(T0, 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('id') });
  const sess = await createSessions({ storage: storage.namespace('sessions'), providers: { get: () => undefined, list: () => [] }, runRoot: join(dir, 'runs'), clock, ids: sequentialIds('run') });
  const lt = createInprocTransport({ validateResponses: true });
  lt.mount(ledgerContract, ledger.handlers);
  const st = createInprocTransport({ validateResponses: true });
  st.mount(sessionsContract, sess.handlers);
  const l = client(ledgerContract, lt);
  const s0 = client(sessionsContract, st);
  // A fault injected into the new claim of a handover: the call that opens the external run throws once the switch is on.
  const s = new Proxy(s0, { get: (target, op) => (op === 'openExternal' && extra.failOpenExternal?.on ? async () => { throw new Error('injected storage error'); } : (target as never)[op as never]) });
  const d = await createDispatcher({
    storage: storage.namespace('dispatcher'),
    // A fault injected after the session ended the run: the ledger step that applies the end throws while the switch is on.
    ledger: new Proxy(l, { get: (target, op) => (op === 'transition' && extra.failClaimUnit?.on ? async (req: { event: string }) => { if (req.event === 'claim-unit') throw new Error('injected ledger error'); return (target as never as { transition: (r: unknown) => unknown }).transition(req); } : op === 'transition' && extra.failRunEnd?.on ? async (req: { event: string }) => { if (req.event.startsWith('run-end')) throw new Error('injected ledger error'); return (target as never as { transition: (r: unknown) => unknown }).transition(req); } : (target as never)[op as never]) }),
    sessions: s,
    tokens: new Proxy({}, { get: (_t, op) => async () => (op === 'reserve' ? { allow: false, reservationId: null, account: null, reasonCode: 'test' } : op === 'record' ? { ok: true, recorded: true } : {}) }) as never,
    providers: () => [],
    profiles: {},
    workDir: dir,
    clock,
    waits: false,
    ...(extra.resources ? { resources: extra.resources } : {}),
    ...(extra.units ? { placement: { machineId: 'm1', machines: { schemaVersion: 3, machines: { m1: { workspaces: { core: { plugin: 'workspace-fake-vcs', options: {} } } } } } }, workspaces: fakeVcs } : {}),
  } as never);
  const dt = createInprocTransport({ validateResponses: true });
  dt.mount(dispatcherContract, d.handlers);
  const call = (ctx: CallContext) => client(dispatcherContract, { call: (m, op, req) => dt.call(m, op, req, ctx) });
  let n = 0;
  const cid = () => `c${++n}`;
  await l.putProject({ commandId: cid(), id: 'core', title: 'core', status: 'active', goal: {}, settings: { executor: 'external' } } as never);
  await l.putProject({ commandId: cid(), id: 'plain', title: 'plain', status: 'active', goal: {}, settings: {} } as never);
  const mk = async (project: string | null = 'core', ack: 'auto' | 'user' = 'auto') => {
    const r = await l.create({ commandId: cid(), title: 't', lane: 'normal', actor: 'user', ack, state: 'ready', project, blockedBy: [], origin: 'local' });
    if (!r.ok) throw new Error(r.reason);
    return r.id;
  };
  const claim = (ctx: CallContext, taskId: string, over: Record<string, unknown> = {}) => call(ctx).claim({ commandId: cid(), taskId, actor: 'user', ...over } as never);
  const submit = (ctx: CallContext, taskId: string, over: Record<string, unknown> = {}) => call(ctx).submit({ commandId: cid(), taskId, actor: 'user', outcome: 'result', resultKind: 'done', text: 'done it', ...over } as never);
  const handover = (ctx: CallContext, taskId: string, over: Record<string, unknown> = {}) => call(ctx).handover({ commandId: cid(), taskId, actor: 'user', ...over } as never);
  const handback = (ctx: CallContext, taskId: string, over: Record<string, unknown> = {}) => call(ctx).handback({ commandId: cid(), taskId, actor: 'user', ...over } as never);
  return { l, s, d, clock, mk, claim, submit, handback, handover, cid, call };
}

describe('claim', () => {
  it('a session claims a ready external task: the task runs, the run is external, and the V4 evidence names the claimer', async () => {
    const h = await boot();
    const id = await h.mk();
    const r = await h.claim(S1, id);
    expect(r).toMatchObject({ ok: true, state: 'running', run: { kind: 'external', status: 'running', claimedBy: SN1, workerKind: 'session' } });
    expect(await h.l.get({ id })).toMatchObject({ state: 'running', runId: r.run!.id });
    const v4 = (await h.l.transitions({ taskId: id })).filter((t) => t.event === 'run-start').at(-1)!;
    expect(v4.evidence).toMatchObject({ runId: r.run!.id, claimedBy: SN1 });
    // a repeat by the claimer returns the same run
    expect(await h.claim(S1, id)).toMatchObject({ ok: true, run: { id: r.run!.id } });
  });

  it('refuses a second claimer, a kim task, an unknown caller, the user as a session, and a non-ready task', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    expect(await h.claim(S2, id)).toMatchObject({ ok: false, reason: 'task-has-live-run' });
    const kim = await h.mk('plain');
    expect(await h.claim(S1, kim)).toMatchObject({ ok: false, reason: 'autonomous-task' });
    const id2 = await h.mk();
    expect(await h.claim(as('unknown'), id2)).toMatchObject({ ok: false, reason: 'identity-required' });
    expect(await h.claim(USER, id2)).toMatchObject({ ok: false, reason: 'claimer-must-be-a-session' });
    expect(await h.claim(COORD, id2)).toMatchObject({ ok: false, reason: 'claimer-must-be-a-session' });
    await h.l.transition({ commandId: 'h', taskId: id2, event: 'hold', rev: (await h.l.get({ id: id2 }))!.rev, actor: 'user', evidence: { reason: 'later' } });
    expect(await h.claim(S1, id2)).toMatchObject({ ok: false, reason: 'not-ready:held' });
  });

  it('a person is delegated by a coordinator or the user, the owner only by the user; neither has a lease', async () => {
    const h = await boot();
    const a = await h.mk();
    expect(await h.claim(S1, a, { workerKind: 'person', workerId: 'person:Mina' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.claim(COORD, a, { workerKind: 'person', workerId: 'Mina' })).toMatchObject({ ok: false, reason: 'person-id-invalid' });
    const r = await h.claim(COORD, a, { workerKind: 'person', workerId: 'person:Mina' });
    expect(r).toMatchObject({ ok: true, run: { workerKind: 'person', workerId: 'person:Mina', leaseTtlSec: null, claimedBy: `coordinator:${G2}` } });
    expect(r.run!.due).toBe('2030-01-08T00:00:00.000Z');
    const b = await h.mk();
    expect(await h.claim(COORD, b, { workerKind: 'owner' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.claim(USER, b, { workerKind: 'owner' })).toMatchObject({ ok: true, run: { workerKind: 'owner', workerId: 'owner' } });
    h.clock.advance(60 * 86_400_000);
    await h.d.handlers.tick({});
    expect(await h.l.get({ id: a })).toMatchObject({ state: 'running' });
  });
});

describe('claim of a task the dispatcher cannot place (2063)', () => {
  it('a session may claim a kim task of a project no machine maps; a project that is mapped stays with the dispatcher', async () => {
    const h = await boot({ units: true });
    // 'plain' has no workspace on machine m1 (only 'core' is mapped), so the dispatcher passes it over in every round.
    const unmapped = await h.mk('plain');
    expect(await h.claim(S1, unmapped)).toMatchObject({ ok: true, state: 'running', run: { kind: 'external', claimedBy: SN1 } });
    // the same task of a mapped project but with the dispatcher as executor is still refused
    const mapped = await h.mk('core');
    await h.l.setAssignees({ commandId: h.cid(), taskId: mapped, actor: 'user', assignees: ['kimbiseo:auto'], reason: '' });
    expect(await h.claim(S2, mapped)).toMatchObject({ ok: false, reason: 'autonomous-task' });
  });
  it('without placement configured nothing is unplaceable', async () => {
    const h = await boot();
    expect(await h.claim(S1, await h.mk('plain'))).toMatchObject({ ok: false, reason: 'autonomous-task' });
  });
});

describe('A2: the assignees decide who may claim', () => {
  it('a named set admits only its members; a class admits the whole kind; the owner may still review; a set of one autonomous actor admits nobody', async () => {
    const h = await boot();
    const id = await h.mk();
    const assign = (taskId: string, assignees: string[] | null) => h.l.setAssignees({ commandId: h.cid(), taskId, actor: 'user', assignees, reason: '' });
    expect(await assign(id, ['person:Mina'])).toMatchObject({ ok: true });
    expect(await h.claim(S1, id)).toMatchObject({ ok: false, reason: 'not-assignee' });
    expect(await h.claim(COORD, id, { workerKind: 'person', workerId: 'person:Bo' })).toMatchObject({ ok: false, reason: 'not-assignee' });
    expect(await h.claim(COORD, id, { workerKind: 'person', workerId: 'person:Mina' })).toMatchObject({ ok: true, run: { workerKind: 'person', workerId: 'person:Mina' } });
    const b = await h.mk();
    await assign(b, ['session:*']);
    expect(await h.claim(S1, b)).toMatchObject({ ok: true });
    const c = await h.mk();
    await assign(c, ['kimbiseo:auto']);
    expect(await h.claim(S1, c)).toMatchObject({ ok: false, reason: 'autonomous-task' });
  });

  it('a local model is claimed by the session that drives it, as llm:<label>, and only when llm is an assignee', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.claim(S1, id, { workerKind: 'llm', workerId: null })).toMatchObject({ ok: false, reason: 'llm-id-invalid' });
    expect(await h.claim(USER, id, { workerKind: 'llm', workerId: 'llm:local-7b' })).toMatchObject({ ok: false, reason: 'claimer-must-be-a-session' });
    const only = await h.mk();
    await h.l.setAssignees({ commandId: h.cid(), taskId: only, actor: 'user', assignees: ['person:*'], reason: '' });
    expect(await h.claim(S1, only, { workerKind: 'llm', workerId: 'llm:local-7b' })).toMatchObject({ ok: false, reason: 'not-assignee' });
    const r = await h.claim(S1, id, { workerKind: 'llm', workerId: 'llm:local-7b' });
    expect(r).toMatchObject({ ok: true, run: { workerKind: 'llm', workerId: 'llm:local-7b', claimedBy: SN1 } });
    // the owner is not a proxy for a model run
    expect(await h.submit(USER, id)).toMatchObject({ ok: false });
    expect(await h.submit(S1, id)).toMatchObject({ ok: true });
  });
});

describe('A2: lease of a model run, repeat, and handover checks', () => {
  it('a repeat llm claim returns the same run and the claim lapses with its lease like a session claim', async () => {
    const h = await boot();
    const id = await h.mk();
    const r = await h.claim(S1, id, { workerKind: 'llm', workerId: 'llm:local-7b' });
    expect(r).toMatchObject({ ok: true, run: { leaseTtlSec: 3600 } });
    expect(await h.claim(S1, id, { workerKind: 'llm', workerId: 'llm:local-7b' })).toMatchObject({ ok: true, run: { id: r.run!.id } });
    h.clock.advance(2 * 3600_000);
    await h.d.handlers.tick({});
    expect(await h.l.get({ id })).toMatchObject({ state: 'ready' });
  });

  it('a handover to someone who is not an assignee is refused before the claimer loses its run', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.l.setAssignees({ commandId: h.cid(), taskId: id, actor: 'user', assignees: ['session:*', 'person:Mina'], reason: '' });
    expect(await h.claim(S1, id)).toMatchObject({ ok: true });
    expect(await h.handover(USER, id, { to: 'person:Bo' })).toMatchObject({ ok: false, reason: 'not-assignee' });
    expect(await h.l.get({ id })).toMatchObject({ state: 'running' });
    expect(await h.handover(USER, id, { to: 'person:Mina' })).toMatchObject({ ok: true });
  });
});

describe('a judgment wait that nothing else ends (#1993)', () => {
  it('after a policy stop: wake refused, hold and resume return to waiting, claim refused; the owner clears the wait and the task is claimed again', async () => {
    const h = await boot();
    const id = await h.mk();
    const r = await h.claim(S1, id);
    expect(r).toMatchObject({ ok: true, state: 'running' });
    const rev = async () => (await h.l.get({ id }))!.rev;
    // the run ends with a policy or guard violation; the dispatcher's next round applies it: V11 puts the task in a judgment wait
    expect(await h.s.endExternal({ commandId: h.cid(), runId: r.run!.id, outcome: 'policy', result: null })).toMatchObject({ ended: true });
    await h.d.handlers.tick({});
    expect(await h.l.get({ id })).toMatchObject({ state: 'waiting' });
    expect((await h.l.transitions({ taskId: id })).at(-1)).toMatchObject({ rule: 'V11', event: 'run-end:policy', actor: 'dispatcher' });
    expect((await h.l.waits({ taskId: id, open: true }))[0]).toMatchObject({ kind: 'judgment' });
    // the ways out tried on the live tasks
    expect(await h.l.setWake({ commandId: h.cid(), taskId: id, actor: 'user', at: '2030-01-02T00:00:00.000Z' })).toMatchObject({ ok: false, reason: 'already-waiting' });
    expect(await h.l.transition({ commandId: h.cid(), taskId: id, event: 'hold', rev: await rev(), actor: 'user', evidence: { reason: 'look at it' } })).toMatchObject({ ok: true, state: 'held' });
    expect(await h.l.transition({ commandId: h.cid(), taskId: id, event: 'resume', rev: await rev(), actor: 'user', evidence: {} })).toMatchObject({ ok: true, state: 'waiting' });
    expect(await h.claim(S1, id)).toMatchObject({ ok: false, reason: 'not-ready:waiting' });
    // V35: a session may not end it; the owner (or a coordinator) does, in one transition waiting -> ready
    expect(await h.l.clearWait({ commandId: h.cid(), taskId: id, actor: SN1, reason: 'mine' })).toMatchObject({ ok: false, reason: 'not-owner' });
    const before = (await h.l.transitions({ taskId: id })).length;
    expect(await h.l.clearWait({ commandId: h.cid(), taskId: id, actor: `coordinator:${G2}`, reason: 'the guard was a false alarm' })).toMatchObject({ ok: true, state: 'ready' });
    const all = await h.l.transitions({ taskId: id });
    expect(all).toHaveLength(before + 1);
    expect(all.at(-1)).toMatchObject({ rule: 'V35', event: 'clear-wait', from: 'waiting', to: 'ready', actor: `coordinator:${G2}`, evidence: { reason: 'the guard was a false alarm' } });
    expect(await h.l.waits({ taskId: id, open: true })).toHaveLength(0);
    const trace = (await h.l.traceOutbox({ afterSeq: 0, limit: 1000 })).filter((e) => e.taskId === id && e.name === 'ledger.transition.applied');
    expect(trace.at(-1)).toMatchObject({ actor: `coordinator:${G2}`, inputs: { event: 'clear-wait', evidence: { reason: 'the guard was a false alarm' } } });
    // the next claim (or dispatcher round) picks it up
    expect(await h.claim(S1, id)).toMatchObject({ ok: true, state: 'running' });
  });
});

describe('submit', () => {
  it('a result ends the run and finishes the task; another caller cannot submit; the user submits for a person', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    expect(await h.submit(S2, id)).toMatchObject({ ok: false, reason: 'not-claimer' });
    expect(await h.submit(S1, id, { commandId: 'same' })).toMatchObject({ ok: true, state: 'done' });
    expect((await h.s.byTask({ taskId: id }))[0]).toMatchObject({ status: 'ended', outcome: 'result' });
    expect((await h.l.artifactsList({ taskId: id } as never)).length).toBe(1);
    expect(await h.submit(S1, id, { commandId: 'same' })).toMatchObject({ ok: true, reason: 'already-ended' });
    expect(await h.submit(S1, id)).toMatchObject({ ok: false, reason: 'no-claim' });
    const p = await h.mk();
    await h.claim(COORD, p, { workerKind: 'person', workerId: 'person:Mina' });
    expect(await h.submit(S1, p)).toMatchObject({ ok: false, reason: 'not-claimer' });
    expect(await h.submit(USER, p)).toMatchObject({ ok: true, state: 'done' });
  });

  it('the kind a worker gives its result reaches the owner question as its conclusion; no kind is unstated, never done; progress asks nobody', async () => {
    const h = await boot();
    const a = await h.mk('core', 'user');
    await h.claim(S1, a);
    // a blocked result is a question for the owner without a recommendation; a progress result is no question at all (V7p, #1998)
    expect(await h.submit(S1, a, { ack: 'user', resultKind: 'blocked' })).toMatchObject({ ok: true });
    expect((await h.l.asks({ taskId: a, status: 'open' }))[0]).toMatchObject({ decision: 'accept-result', conclusion: { resultKind: 'blocked' }, recommend: null });
    const b = await h.mk('core', 'user');
    await h.claim(S1, b);
    await h.submit(S1, b, { ack: 'user', resultKind: 'done' });
    expect((await h.l.asks({ taskId: b, status: 'open' }))[0]).toMatchObject({ conclusion: { resultKind: 'done' }, recommend: 'approve' });
    for (const ack of ['user', 'auto'] as const) {
      const u = await h.mk('core', ack);
      await h.claim(S1, u);
      expect(await h.submit(S1, u, { ack, resultKind: undefined })).toMatchObject({ ok: true, state: 'running' });
      expect((await h.l.asks({ taskId: u, status: 'open' }))[0]).toMatchObject({ decision: 'accept-result', conclusion: { resultKind: 'unstated' }, recommend: null });
      const c = await h.mk('core', ack);
      await h.claim(S1, c);
      expect(await h.submit(S1, c, { ack, resultKind: 'progress' })).toMatchObject({ ok: true, state: 'ready' });
      expect(await h.l.asks({ taskId: c, status: 'open' })).toHaveLength(0);
      expect((await h.l.get({ id: c }))!.nextStep).toMatchObject({ kind: 'work' });
    }
  });

  it('O2: a result with no conclusion line or evidence is accepted with a warning line in the thread; a complete one adds none', async () => {
    const h = await boot();
    const weak = await h.mk();
    await h.claim(S1, weak);
    expect(await h.submit(S1, weak, { text: '## Notes' })).toMatchObject({ ok: true, state: 'done' });
    const lines = (await h.l.thread({ taskId: weak, limit: 50 })).filter((e) => e.kind === 'system' && e.text.startsWith('The result lacks'));
    expect(lines).toHaveLength(1);
    expect(lines[0]!.text).toContain('conclusion, evidence');
    const full = await h.mk();
    await h.claim(S1, full);
    expect(await h.submit(S1, full, { text: '# Report\n\n## Conclusion\nIt works.\n\n## Evidence\n- https://example.invalid/report' })).toMatchObject({ ok: true, state: 'done' });
    expect((await h.l.thread({ taskId: full, limit: 50 })).filter((e) => e.text.startsWith('The result lacks'))).toHaveLength(0);
  });

  it('a result that wants the owner is waiting for the owner, a next step puts the task back to ready, a failure is not retried (a judgment wait)', async () => {
    const h = await boot();
    const a = await h.mk();
    await h.claim(S1, a);
    expect(await h.submit(S1, a, { ack: 'user' })).toMatchObject({ ok: true });
    expect((await h.l.get({ id: a }))!.state).not.toBe('running');
    const b = await h.mk();
    await h.claim(S1, b);
    expect(await h.submit(S1, b, { outcome: 'next', text: 'continue with the tests' })).toMatchObject({ ok: true, state: 'ready' });
    expect((await h.l.get({ id: b }))!.nextStep).toMatchObject({ text: 'continue with the tests' });
    const c = await h.mk();
    await h.claim(S1, c);
    expect(await h.submit(S1, c, { outcome: 'fail', text: 'the editor crashed' })).toMatchObject({ ok: true });
    expect((await h.l.get({ id: c }))!.state).toBe('waiting');
  });

  it('a lease that ran out returns the task to ready in the next round; the late submit is told the claim lapsed', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    h.clock.advance(3700 * 1000);
    await h.d.handlers.tick({});
    expect(await h.l.get({ id })).toMatchObject({ state: 'ready', runId: null });
    expect(await h.submit(S1, id)).toMatchObject({ ok: false, reason: 'claim-lapsed' });
    // the task can be claimed again
    expect(await h.claim(S1, id)).toMatchObject({ ok: true, state: 'running' });
  });
});

describe('review of an external result', () => {
  it('a review step needs a verdict, is refused for the author, and ends the task when another worker approves', async () => {
    const h = await boot();
    await h.l.putProject({ commandId: h.cid(), id: 'rev', title: 'rev', status: 'active', goal: {}, settings: { executor: 'external', requireReview: true } } as never);
    const id = await h.mk('rev');
    await h.claim(S1, id);
    expect(await h.submit(S1, id, { verdict: 'approve' })).toMatchObject({ ok: false, reason: 'verdict-not-allowed' });
    expect(await h.submit(S1, id)).toMatchObject({ ok: true, state: 'ready' });
    expect((await h.l.get({ id }))!.nextStep).toMatchObject({ kind: 'review' });
    expect(await h.claim(S1, id)).toMatchObject({ ok: false, reason: 'self-review' });
    await h.claim(S2, id);
    expect(await h.submit(S2, id)).toMatchObject({ ok: false, reason: 'verdict-required' });
    expect(await h.submit(S2, id, { verdict: 'approve', text: 'looks right' })).toMatchObject({ ok: true, state: 'done' });
  });
});

describe('handback', () => {
  it('the claimer gives the task back with a note; with to kim the owner also sets the executor, which a session may not', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    expect(await h.handback(S2, id)).toMatchObject({ ok: false, reason: 'not-claimer' });
    expect(await h.handback(S1, id, { to: 'kim' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.handback(S1, id, { note: 'blocked on the editor' })).toMatchObject({ ok: true, state: 'ready' });
    expect((await h.l.get({ id }))!.nextStep).toMatchObject({ text: 'blocked on the editor' });
    await h.claim(S1, id);
    expect(await h.handback(COORD, id, { to: 'kim', force: true })).toMatchObject({ ok: true, state: 'ready' });
    expect(await h.l.get({ id })).toMatchObject({ executor: 'kim' });
    expect(await h.claim(S1, id)).toMatchObject({ ok: false, reason: 'autonomous-task' });
  });

  it('only the owner or a coordinator takes a run from its claimer, and the run is cancelled', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    expect(await h.handback(COORD, id)).toMatchObject({ ok: false, reason: 'not-claimer' });
    expect(await h.handback(COORD, id, { force: true })).toMatchObject({ ok: true, state: 'ready' });
    expect((await h.s.byTask({ taskId: id }))[0]).toMatchObject({ status: 'cancelled' });
  });
});

describe('review fixes', () => {
  it('a worker or runner principal cannot claim as a session', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.claim(as('worker', 'run1'), id)).toMatchObject({ ok: false, reason: 'claimer-must-be-a-session' });
  });

  it('a repeated submit is told the run ended and the apply is finished; a submit after the task moved is not reported as applied', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    expect(await h.submit(S1, id, { commandId: 'same' })).toMatchObject({ ok: true, state: 'done' });
    expect(await h.submit(S1, id, { commandId: 'same' })).toMatchObject({ ok: true, reason: 'already-ended', state: 'done' });
    const id2 = await h.mk();
    await h.claim(S1, id2);
    await h.l.transition({ commandId: 'hold2', taskId: id2, event: 'hold', rev: (await h.l.get({ id: id2 }))!.rev, actor: 'user', evidence: { reason: 'later' } });
    const r = await h.submit(S1, id2);
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/^task-moved:|^claim-/);
  });

  it('the author cannot even claim the review', async () => {
    const h = await boot();
    await h.l.putProject({ commandId: h.cid(), id: 'rev', title: 'rev', status: 'active', goal: {}, settings: { executor: 'external', requireReview: true } } as never);
    const id = await h.mk('rev');
    await h.claim(S1, id);
    await h.submit(S1, id);
    expect(await h.claim(S1, id)).toMatchObject({ ok: false, reason: 'self-review' });
    expect(await h.claim(S2, id)).toMatchObject({ ok: true });
  });

  it('R1: an llm author is the actor of its run: the same llm cannot review its own result, another session or llm can', async () => {
    const h = await boot();
    await h.l.putProject({ commandId: h.cid(), id: 'rev', title: 'rev', status: 'active', goal: {}, settings: { executor: 'external', requireReview: true } } as never);
    const id = await h.mk('rev');
    expect(await h.claim(S1, id, { workerKind: 'llm', workerId: 'llm:codex' })).toMatchObject({ ok: true });
    expect(await h.submit(S1, id)).toMatchObject({ ok: true, state: 'ready' });
    // Another session driving the same llm is the same actor.
    expect(await h.claim(S2, id, { workerKind: 'llm', workerId: 'llm:codex' })).toMatchObject({ ok: false, reason: 'self-review' });
    expect(await h.claim(S2, id, { workerKind: 'llm', workerId: 'llm:other' })).toMatchObject({ ok: true });
  });

  it('R1: a task whose only asked actor is the owner, who wrote the result, shows no-eligible-reviewer until an assignee is added', async () => {
    const h = await boot();
    await h.l.putProject({ commandId: h.cid(), id: 'rev', title: 'rev', status: 'active', goal: {}, settings: { executor: 'external', requireReview: true } } as never);
    const id = await h.mk('rev');
    expect(await h.call(USER).setAssignees({ commandId: h.cid(), taskId: id, actor: 'user', assignees: ['person:owner'], reason: 'mine' } as never)).toMatchObject({ ok: true });
    expect(await h.claim(USER, id, { workerKind: 'owner' })).toMatchObject({ ok: true });
    expect(await h.submit(USER, id)).toMatchObject({ ok: true, state: 'ready' });
    expect((await h.call(USER).queue({ limit: 10 } as never)).rows.find((r: { taskId: string }) => r.taskId === id)).toMatchObject({ noEligibleReviewer: true });
    expect(await h.call(USER).setAssignees({ commandId: h.cid(), taskId: id, actor: 'user', assignees: ['person:owner', 'person:mina'], reason: 'review please' } as never)).toMatchObject({ ok: true });
    expect((await h.call(USER).queue({ limit: 10 } as never)).rows.find((r: { taskId: string }) => r.taskId === id)).toMatchObject({ noEligibleReviewer: false });
  });

  it('handback --to kim keeps the note on the executor change and a retry is answered ok', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    expect(await h.handback(COORD, id, { to: 'kim', force: true, note: 'kim can do this' })).toMatchObject({ ok: true, state: 'ready' });
    expect((await h.l.get({ id }))!.executor).toBe('kim');
    expect(await h.handback(COORD, id, { to: 'kim', force: true, note: 'kim can do this' })).toMatchObject({ ok: true });
  });

  it('A5: handback --to actors sets the assignees in a second step, for the owner or a coordinator; a session, a wait or the old to kim at the same time are refused', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    expect(await h.handback(S1, id, { assignTo: { assignees: ['person:mina'] } })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.handback(COORD, id, { force: true, to: 'kim', assignTo: { assignees: ['person:mina'] } })).toMatchObject({ ok: false, reason: 'to-conflict' });
    // Nothing of the claim was touched by the refusals.
    expect(await h.l.get({ id })).toMatchObject({ state: 'running' });
    const res = await h.handback(COORD, id, { commandId: 'a5-1', force: true, note: 'mina knows this', assignTo: { assignees: ['person:mina'] } });
    expect(res).toMatchObject({ ok: true, state: 'ready' });
    expect((await h.l.get({ id }))!.assignees).toEqual(['person:mina']);
    // A retry with the same command id resumes at the second step and answers ok without changing anything.
    expect(await h.handback(COORD, id, { commandId: 'a5-1', force: true, note: 'mina knows this', assignTo: { assignees: ['person:mina'] } })).toMatchObject({ ok: true, state: 'ready' });
    expect((await h.l.get({ id }))!.assignees).toEqual(['person:mina']);
  });

  it('A5: the assignees are set with the end of the run, so a claim that comes before a retry does not lose them, and the retry answers from the receipt', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    const req = { commandId: 'a5-atomic', force: true, note: 'to mina', assignTo: { assignees: ['person:mina', 'session:*'] } };
    expect(await h.handback(COORD, id, req)).toMatchObject({ ok: true, state: 'ready' });
    // The assignees came with the end: no second step exists that another claim could make fail.
    expect((await h.l.get({ id }))!.assignees).toEqual(['person:mina', 'session:*']);
    expect(await h.claim(S2, id)).toMatchObject({ ok: true });
    // A retry of the first request answers from its receipt and does not end the run that claimed after it.
    expect(await h.handback(COORD, id, req)).toMatchObject({ ok: true });
    expect(await h.l.get({ id })).toMatchObject({ state: 'running' });
    expect((await h.l.get({ id }))!.assignees).toEqual(['person:mina', 'session:*']);
  });

  it('A5: a crash after the session ended the run and before the ledger applied it is finished by a retry with the same command id', async () => {
    const fault = { on: false };
    const h = await boot({ failRunEnd: fault });
    const id = await h.mk();
    await h.claim(S1, id);
    const req = { commandId: 'a5-crash', force: true, note: 'to mina', assignTo: { assignees: ['person:mina'] } };
    fault.on = true;
    await expect(h.handback(COORD, id, req)).rejects.toThrow();
    expect(await h.l.get({ id })).toMatchObject({ state: 'running' });
    fault.on = false;
    expect(await h.handback(COORD, id, req)).toMatchObject({ ok: true, state: 'ready' });
    expect((await h.l.get({ id }))!.assignees).toEqual(['person:mina']);
    // The same crash for a plain hand-back by the claimer.
    const id2 = await h.mk();
    await h.claim(S1, id2);
    fault.on = true;
    await expect(h.handback(S1, id2, { commandId: 'hb-crash', note: 'n' })).rejects.toThrow();
    fault.on = false;
    expect(await h.handback(S1, id2, { commandId: 'hb-crash', note: 'n' })).toMatchObject({ ok: true, state: 'ready' });
  });

  it('R1: an empty assignee set cannot be stored, so the no-eligible-reviewer flag never reads one', async () => {
    const h = await boot();
    const id = await h.mk();
    await expect(h.call(USER).setAssignees({ commandId: h.cid(), taskId: id, actor: 'user', assignees: [], reason: '' } as never)).rejects.toThrow();
    await expect(h.l.setAssignees({ commandId: h.cid(), taskId: id, actor: 'user', assignees: [], reason: '' } as never)).rejects.toThrow();
    expect((await h.l.get({ id }))!.assignees ?? null).toBeNull();
  });

  it('A5: an invalid assignee set is refused before the run is touched', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    expect(await h.handback(COORD, id, { force: true, assignTo: { assignees: ['kimbiseo:auto', 'person:mina'] } })).toMatchObject({ ok: false });
    expect(await h.l.get({ id })).toMatchObject({ state: 'running' });
  });

  it('A5: --to inherit clears the assignees of the task', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    expect(await h.handback(COORD, id, { force: true, assignTo: { assignees: ['person:mina'] } })).toMatchObject({ ok: true });
    expect((await h.l.get({ id }))!.assignees).toEqual(['person:mina']);
    expect(await h.claim(USER, id, { workerKind: 'person', workerId: 'person:mina' })).toMatchObject({ ok: true });
    expect(await h.handback(USER, id, { assignTo: { assignees: null } })).toMatchObject({ ok: true, state: 'ready' });
    expect((await h.l.get({ id }))!.assignees ?? null).toBeNull();
  });

  it('a different submit after the run ended is refused, not reported as applied; a plain handback retry is answered ok', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    expect(await h.submit(S1, id, { outcome: 'next', text: 'x' })).toMatchObject({ ok: true, state: 'ready' });
    expect(await h.submit(S1, id, { outcome: 'result', text: 'final' })).toMatchObject({ ok: false, reason: 'no-claim' });
    const id2 = await h.mk();
    await h.claim(S1, id2);
    const first = await h.handback(S1, id2, { commandId: 'hb-same', note: 'n' });
    expect(first).toMatchObject({ ok: true, state: 'ready' });
    expect(await h.handback(S1, id2, { commandId: 'hb-same', note: 'n' })).toMatchObject({ ok: true, state: 'ready' });
    // Another request on the same run does not resume the end of the first one.
    expect(await h.handback(S1, id2, { commandId: 'hb-other', note: 'n' })).toMatchObject({ ok: false, reason: 'no-claim' });
  });

  it('a person run on a running task survives the rounds', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(COORD, id, { workerKind: 'person', workerId: 'person:Mina' });
    h.clock.advance(3 * 86_400_000);
    await h.d.handlers.tick({});
    await h.d.handlers.tick({});
    expect(await h.l.get({ id })).toMatchObject({ state: 'running' });
  });

  it('after the owner took a claim away, the claimer is not told the handback went through', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    expect(await h.handback(COORD, id, { force: true })).toMatchObject({ ok: true, state: 'ready' });
    expect(await h.handback(S1, id)).toMatchObject({ ok: false, reason: 'no-claim' });
  });

  it('handback with a wait parks the task: waiting with a time wait; a past time or a task wait with nothing blocking is refused and keeps the claim', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    const past = '2029-12-31T00:00:00.000Z';
    expect(await h.handback(S1, id, { waitFor: { kind: 'time', on: { at: past } } })).toMatchObject({ ok: false, reason: 'wait-time-not-in-future' });
    expect(await h.handback(S1, id, { waitFor: { kind: 'task', on: { mode: 'all' } } })).toMatchObject({ ok: false, reason: 'nothing-to-wait-for' });
    expect(await h.handback(COORD, id, { force: true, waitFor: { kind: 'time', on: { at: '2030-01-02T00:00:00.000Z' } } })).toMatchObject({ ok: false, reason: 'wait-excludes-to-and-force' });
    expect(await h.l.get({ id })).toMatchObject({ state: 'running' });
    const at = '2030-01-02T00:00:00.000Z';
    // a note says who it is for, and only the owner or a coordinator names the owner; a refusal keeps the claim (2198)
    expect(await h.handback(S1, id, { note: 'back tomorrow', waitFor: { kind: 'time', on: { at } } })).toMatchObject({ ok: false, reason: 'wake-for-required' });
    expect(await h.handback(S1, id, { note: 'n'.repeat(501), waitFor: { kind: 'time', on: { at }, for: 'task' } })).toMatchObject({ ok: false, reason: 'wait-note-too-long' });
    expect(await h.handback(S1, id, { waitFor: { kind: 'task', on: { mode: 'all' }, for: 'task' } })).toMatchObject({ ok: false, reason: 'wait-on-invalid' });
    expect(await h.handback(S1, id, { note: 'ask the owner', waitFor: { kind: 'time', on: { at }, for: 'owner' } })).toMatchObject({ ok: false, reason: 'wake-not-owner' });
    expect(await h.l.get({ id })).toMatchObject({ state: 'running' });
    const r = await h.handback(S1, id, { note: 'back tomorrow', waitFor: { kind: 'time', on: { at }, for: 'task' } });
    expect(r).toMatchObject({ ok: true, state: 'waiting' });
    expect(await h.l.get({ id })).toMatchObject({ state: 'waiting', runId: null });
    expect((await h.l.waits({ taskId: id, open: true }))[0]).toMatchObject({ kind: 'time', on: { at, note: 'back tomorrow' } });
  });

  it('a hand-back with a wait for the owner assigns the task to the owner in the step that ends the run (2198)', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.claim(USER, id, { workerKind: 'owner' })).toMatchObject({ ok: true });
    expect(await h.handback(USER, id, { note: 'ask the vendor', waitFor: { kind: 'time', on: { at: '2030-01-02T00:00:00.000Z' }, for: 'owner' } })).toMatchObject({ ok: true, state: 'waiting' });
    expect(await h.l.get({ id })).toMatchObject({ state: 'waiting', runId: null, assignees: ['person:owner'] });
    // when the time comes, the note is the next step and the task is on the list of the owner
    h.clock.advance(2 * 86_400_000);
    const wait = (await h.l.waits({ taskId: id, open: true }))[0]!;
    await h.l.transition({ commandId: h.cid(), taskId: id, event: 'wait-met', rev: (await h.l.get({ id }))!.rev, actor: 'dispatcher', evidence: { waitId: wait.id } });
    expect(await h.l.get({ id })).toMatchObject({ state: 'ready', nextStep: { kind: 'work', text: 'ask the vendor' } });
    expect((await h.l.todo({ actor: 'person:owner' })).map((i) => i.taskId)).toContain(id);
  });

  it('a task wait with an open blocker parks the task; a wait with a bad shape is refused before the run ends', async () => {
    const h = await boot();
    const blocker = await h.mk('plain');
    const r = await h.l.create({ commandId: 'mkb', title: 'blocked', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project: 'core', blockedBy: [blocker], origin: 'local' } as never);
    if (!r.ok) throw new Error(r.reason);
    const id = r.id;
    const claimed = await h.claim(S1, id);
    expect(claimed.ok).toBe(true);
    expect(await h.handback(S1, id, { waitFor: { kind: 'time', on: { at: '2030-01-02T00:00:00+09:00' } } })).toMatchObject({ ok: false, reason: 'wait-on-invalid' });
    expect(await h.handback(S1, id, { waitFor: { kind: 'time', on: { at: '2030-01-02T00:00:00.000Z', note: 'x' } } })).toMatchObject({ ok: false, reason: 'wait-on-invalid' });
    expect(await h.handback(S1, id, { waitFor: { kind: 'task', on: { mode: 'all' }, until: 'x' } })).toMatchObject({ ok: false, reason: 'wait-on-invalid' });
    expect(await h.l.get({ id })).toMatchObject({ state: 'running' });
    expect(await h.handback(S1, id, { waitFor: { kind: 'task', on: { mode: 'all' } } })).toMatchObject({ ok: true, state: 'waiting' });
  });
});

describe('handover: the grants of the old claim when the new claim fails', () => {
  const leasesOf = () => {
    const rows = [{ id: 'g1', holder: G1, taskId: '', resourceId: 'm1', state: 'granted' }];
    return {
      rows,
      client: {
        leases: async (q: { holder?: string }) => rows.filter((l) => !q.holder || l.holder === q.holder),
        release: async (req: { leaseId: string }) => {
          const l = rows.find((x) => x.id === req.leaseId)!;
          l.state = 'released';
          return { lease: l, refusal: null, next: null, alreadyReleased: false };
        },
      },
    };
  };

  it('an exception in the new claim still gives the old holder\'s grants back and rethrows', async () => {
    const fault = { on: false };
    const r = leasesOf();
    const h = await boot({ resources: r.client, failOpenExternal: fault });
    const id = await h.mk();
    r.rows[0]!.taskId = id;
    expect(await h.claim(S1, id)).toMatchObject({ ok: true });
    fault.on = true;
    await expect(h.handover(S1, id, { to: 'person:Mina' })).rejects.toThrow(/injected storage error/);
    expect(r.rows[0]!.state).toBe('released');
  });

  it('with keepGrants the exception leaves the grant held', async () => {
    const fault = { on: false };
    const r = leasesOf();
    const h = await boot({ resources: r.client, failOpenExternal: fault });
    const id = await h.mk();
    r.rows[0]!.taskId = id;
    expect(await h.claim(S1, id)).toMatchObject({ ok: true });
    fault.on = true;
    await expect(h.handover(S1, id, { to: 'person:Mina', keepGrants: true })).rejects.toThrow(/injected/);
    expect(r.rows[0]!.state).toBe('granted');
  });
});

describe('handover (X12)', () => {
  it('the claimer hands its task to a person; the new run is a person run, the old one ended; a repeat does not undo it', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    const r = await h.handover(S1, id, { commandId: 'ho1', to: 'person:Mina', note: 'needs the editor' });
    expect(r).toMatchObject({ ok: true, state: 'running', run: { workerKind: 'person', workerId: 'person:Mina', claimedBy: SN1 } });
    const runs = await h.s.byTask({ taskId: id });
    expect(runs.map((x) => [x.status, x.workerKind])).toEqual([['ended', 'session'], ['running', 'person']]);
    expect(await h.handover(S1, id, { commandId: 'ho1', to: 'person:Mina' })).toMatchObject({ ok: true, run: { id: r.run!.id } });
    expect((await h.s.byTask({ taskId: id })).filter((x) => x.status === 'running')).toHaveLength(1);
  });

  it('a session cannot hand over somebody else\'s task or a task it does not hold; the owner can take a run from anyone', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    expect(await h.handover(S2, id, { to: 'person:Mina' })).toMatchObject({ ok: false });
    expect((await h.s.byTask({ taskId: id })).filter((x) => x.status === 'running')[0]).toMatchObject({ workerKind: 'session' });
    const idle = await h.mk();
    expect(await h.handover(S2, idle, { to: 'person:Mina' })).toMatchObject({ ok: false, reason: 'no-claim' });
    expect(await h.handover(S1, id, { to: 'Mina' })).toMatchObject({ ok: false, reason: 'person-id-invalid' });
    expect(await h.handover(USER, id, { to: 'person:Mina' })).toMatchObject({ ok: true, run: { workerKind: 'person', claimedBy: 'user' } });
    expect(await h.handover(USER, id, { to: 'owner' })).toMatchObject({ ok: true, run: { workerKind: 'owner' } });
  });

  it('a stale repeat of an old handover does not end the newer run, and a session that handed its claim back cannot delegate the task', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    await h.handover(S1, id, { commandId: 'ho1', to: 'person:Bob' });
    const carol = await h.handover(USER, id, { commandId: 'ho2', to: 'person:Carol' });
    expect(carol).toMatchObject({ ok: true, run: { workerId: 'person:Carol' } });
    await h.handover(S1, id, { commandId: 'ho1', to: 'person:Bob' });
    const live = (await h.s.byTask({ taskId: id })).filter((x) => x.status === 'running');
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ workerId: 'person:Carol' });
    const id2 = await h.mk();
    await h.claim(S1, id2);
    await h.handback(S1, id2, { note: 'no' });
    expect(await h.handover(S1, id2, { commandId: 'ho9', to: 'person:Bob' })).toMatchObject({ ok: false, reason: 'no-claim' });
  });

  it('the usage of a handover belongs to the run\'s own worker: the owner ending a session run records none', async () => {
    const h = await boot();
    const usage = { input: 10, cachedInput: 20, output: 5 };
    const a = await h.mk();
    await h.claim(S1, a);
    await h.handover(USER, a, { to: 'person:Mina', usage });
    expect((await h.s.byTask({ taskId: a }))[0]!.usage ?? null).toBeNull();
    const b = await h.mk();
    await h.claim(S1, b);
    await h.handover(S1, b, { to: 'person:Mina', usage });
    expect((await h.s.byTask({ taskId: b }))[0]!.usage).toMatchObject(usage);
  });

  it('the handover keeps the earlier next step in the new worker note', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    await h.handback(S1, id, { note: 'do the parser first' });
    await h.claim(S1, id);
    await h.handover(S1, id, { to: 'person:Mina', note: 'needs the editor' });
    expect((await h.l.get({ id }))!.nextStep).toMatchObject({ text: expect.stringContaining('do the parser first') });
  });

  it('a retry after step 1 only finishes the handover; a command id of another task changes nothing', async () => {
    const h = await boot();
    const id = await h.mk();
    const r1 = await h.claim(S1, id);
    // step 1 done by an earlier call that then crashed
    await h.s.endExternal({ commandId: `handover:${SN1}:ho5:end`, runId: r1.run!.id, outcome: 'next', result: { summary: 'x', text: 'handed over to person:Bob', artifact: null, ack: 'auto' } as never, usage: null });
    await h.l.transition({ commandId: 'sync', taskId: id, event: 'run-end:next', rev: (await h.l.get({ id }))!.rev, actor: 'dispatcher', evidence: { runId: r1.run!.id, attempt: 1, next: { text: 'handed over to person:Bob' } } });
    expect(await h.handover(S1, id, { commandId: 'ho5', to: 'person:Bob' })).toMatchObject({ ok: true, run: { workerId: 'person:Bob' } });
    // the same command id for another task starts nothing and cancels nothing
    const other = await h.mk();
    await h.claim(S1, other);
    const reused = await h.handover(S1, other, { commandId: 'ho5', to: 'person:Bob' });
    expect(reused.ok).toBe(false);
    expect((await h.s.byTask({ taskId: id })).filter((x) => x.status === 'running')).toHaveLength(1);
    expect((await h.s.byTask({ taskId: other })).filter((x) => x.status === 'running')).toHaveLength(1);
  });

  it('a handover that step 2 would refuse is refused before the claimer loses its run', async () => {
    const h = await boot();
    const id = await h.mk();
    await h.claim(S1, id);
    await h.l.putProject({ commandId: 'pj', id: 'core', title: 'core', status: 'active', goal: {}, settings: { executor: 'kim' } } as never);
    const r = await h.handover(S1, id, { to: 'person:Bob' });
    expect(r).toMatchObject({ ok: false, reason: 'autonomous-task' });
    expect((await h.s.byTask({ taskId: id })).filter((x) => x.status === 'running')).toHaveLength(1);
  });
});

describe('unit-1 leftovers', () => {
  it('status().ready counts only the tasks this dispatcher would start', async () => {
    const h = await boot();
    await h.mk('core');
    await h.mk('core');
    await h.mk('plain');
    const st = await h.d.handlers.status({});
    expect(st.ready).toBe(1);
  });
});

describe('V31: kim task own and disown (dispatcher.claimUnit / releaseUnit)', () => {
  it('the owner claims an existing unit; the ledger names the task as its owner; another task is refused; disown frees it', async () => {
    const h = await boot({ units: true });
    const a = await h.mk();
    const b = await h.mk();
    const own = (ctx: CallContext, taskId: string, ref: string | null, over: Record<string, unknown> = {}) => h.call(ctx).claimUnit({ commandId: h.cid(), taskId, actor: 'user', unit: ref ? { type: 'change', ref } : null, ...over } as never);
    const r = await own(USER, a, 'c5');
    expect(r).toMatchObject({ ok: true, ref: 'c5' });
    expect((await h.l.unitOwners({})).owners).toMatchObject([{ unitKey: r.unitKey, taskId: a, vcs: 'p4', type: 'change', ref: 'c5', project: 'core' }]);
    expect(await own(USER, a, 'c5')).toMatchObject({ ok: false, reason: 'already-owned' });
    expect(await own(USER, b, 'c5')).toMatchObject({ ok: false, reason: 'unit-owned' });
    expect(await h.call(USER).releaseUnit({ commandId: h.cid(), taskId: b, actor: 'user', unitKey: r.unitKey as string })).toMatchObject({ ok: false, reason: 'not-owned' });
    expect(await h.call(S1).releaseUnit({ commandId: h.cid(), taskId: a, actor: 'user', unitKey: r.unitKey as string })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.call(USER).releaseUnit({ commandId: h.cid(), taskId: a, actor: 'user', unitKey: r.unitKey as string })).toMatchObject({ ok: true });
    expect((await h.l.unitOwners({})).owners).toEqual([]);
    expect(await own(USER, b, 'c5')).toMatchObject({ ok: true });
  });

  it('the plugin decides what exists: a gone unit and another identity are refused, a machine other than this one is not supported', async () => {
    const h = await boot({ units: true });
    const a = await h.mk();
    const own = (ref: string, over: Record<string, unknown> = {}) => h.call(USER).claimUnit({ commandId: h.cid(), taskId: a, actor: 'user', unit: { type: 'change', ref }, ...over } as never);
    expect(await own('c0')).toMatchObject({ ok: false, reason: 'unit-gone' });
    expect(await own('c9')).toMatchObject({ ok: false, reason: 'unit-other-identity' });
    expect(await own('c5', { machine: 'other' })).toMatchObject({ ok: false, reason: 'machine-unsupported' });
    expect((await h.l.unitOwners({})).owners).toEqual([]);
  });

  it('a session gets a new unit only while it holds the task, and never claims an existing one', async () => {
    const h = await boot({ units: true });
    const id = await h.mk();
    const call = (ctx: CallContext, unit: { type: string; ref: string } | null) => h.call(ctx).claimUnit({ commandId: h.cid(), taskId: id, actor: 'user', unit, machine: null } as never);
    expect(await call(S1, null)).toMatchObject({ ok: false, reason: 'not-live-claimer' });
    await h.claim(S1, id);
    expect(await call(S1, { type: 'change', ref: 'c5' })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await call(S2, null)).toMatchObject({ ok: false, reason: 'not-live-claimer' });
    const made = await call(S1, null);
    expect(made).toMatchObject({ ok: true });
    expect((await h.l.unitOwners({})).owners).toMatchObject([{ unitKey: made.unitKey, taskId: id }]);
  });

  it('a project whose workspace plugin has no conflicts capability, or no workspace at all, is refused', async () => {
    const h = await boot();
    const id = await h.mk();
    expect(await h.call(USER).claimUnit({ commandId: h.cid(), taskId: id, actor: 'user', unit: { type: 'change', ref: 'c5' }, machine: null } as never)).toMatchObject({ ok: false, reason: 'no-workspace' });
  });

  it('a unit made for a session that the ledger then refuses is discarded, and a bad answer of the plugin is refused before anything is registered', async () => {
    made.length = 0;
    discarded.length = 0;
    const fault = { on: false };
    const h = await boot({ units: true, failClaimUnit: fault });
    const id = await h.mk();
    await h.claim(S1, id);
    const ask = () => h.call(S1).claimUnit({ commandId: h.cid(), taskId: id, actor: 'user', unit: null, machine: null } as never);
    fault.on = true;
    await expect(ask()).rejects.toThrow('injected ledger error');
    expect(discarded).toEqual(made);
    expect(made).toHaveLength(1);
    fault.on = false;
    fakeVcsBad.on = true;
    expect(await ask()).toMatchObject({ ok: false, reason: 'plugin-invalid-answer' });
    fakeVcsBad.on = false;
    expect((await h.l.unitOwners({})).owners).toEqual([]);
    expect(await ask()).toMatchObject({ ok: true });
    expect(discarded).toHaveLength(1);
  });

  it('a unit that a live run of another task on this machine still carries is refused, whether the run names no machine or this one', async () => {
    const h = await boot({ units: true });
    const a = await h.mk();
    const b = await h.mk();
    const key = Buffer.from('kc5').toString('hex').padEnd(16, '0').slice(0, 16);
    for (const machine of [undefined, 'm1']) {
      const t = (await h.l.get({ id: b }))!;
      const reserved = await h.s.reserveRun({
        commandId: `rr-${machine ?? 'none'}`, runKey: `${b}:${t.rev}:${machine ?? 'none'}`, taskId: b, taskRev: t.rev, provider: 'fake', model: 'm', profile: 'worker-small', account: null, reservationId: null, attempt: 1,
        workspace: { plugin: 'workspace-fake-vcs', options: {}, project: 'core', units: [{ unitKey: key, vcs: 'p4', type: 'change', ref: 'c5' }] },
        ...(machine ? { machine } : {}),
        spec: { prompt: 'x', cwd: '/x', model: 'm', profile: 'worker-small', guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] }, timeoutSec: 5, runId: 'assigned-by-sessions' },
      } as never);
      expect(reserved.run.workspace?.units).toHaveLength(1);
      expect(await h.call(USER).claimUnit({ commandId: h.cid(), taskId: a, actor: 'user', unit: { type: 'change', ref: 'c5' }, machine: null } as never)).toMatchObject({ ok: false, reason: 'unit-in-run' });
      await h.s.cancel({ commandId: `cx-${machine ?? 'none'}`, runId: reserved.run.id, reason: 'test' });
    }
    expect(await h.call(USER).claimUnit({ commandId: h.cid(), taskId: a, actor: 'user', unit: { type: 'change', ref: 'c5' }, machine: null } as never)).toMatchObject({ ok: true });
  });
});
