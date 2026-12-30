// One scenario per row of the transition table (09 5.3). The table itself is data (src/model.ts);
// this file walks it, runs each row's scenario, and then checks the stored transition against the row.
import { describe, expect, it } from 'vitest';
import { formatTaskId } from '@kimbiseo/contracts';
import { TRANSITION_TABLE } from '@kimbiseo/ledger';
import { HOUR, MIN, artifact, boot, conflictEvidence, unitClaim, vcsConflict, extWait, get, lastTransition, mk, ok, start, toAsking, toWaiting, tr } from './helpers.js';
import type { H } from './helpers.js';

type Scenario = (h: H) => Promise<string>;

const projectWithReview = async (h: H) => {
  await h.c.putProject({ commandId: h.cid(), id: 'p-review', title: 'p', status: 'active', settings: { requireReview: true } });
  return 'p-review';
};

/** running with a result artifact, ready to be applied. */
async function running(h: H, o: Parameters<typeof mk>[1] = {}) {
  const t = await mk(h, o);
  const runId = await start(h, t.id);
  return { id: t.id, runId };
}

/** Escalate an external wait into a question (V13e) and return the ids. */
async function escalated(h: H, wait: Partial<Parameters<typeof extWait>[1]> = {}) {
  const w = await toWaiting(h, {}, { onExpire: 'escalate_user', ...wait });
  h.clock.advance(31 * MIN);
  const r = await ok(tr(h, w.id, 'wait-expired', 'dispatcher', { waitId: w.waitId }));
  return { id: w.id, askId: r.askId as string, waitId: w.waitId };
}

const scenarios: Record<string, Scenario> = {
  V1: async (h) => {
    const r = await ok(h.c.create({ commandId: h.cid(), title: 'x', actor: 'user' }));
    expect(r.state).toBe('backlog');
    const fast = await ok(h.c.create({ commandId: h.cid(), title: 'x', actor: 'user', lane: 'fast' }));
    expect(fast.state).toBe('ready');
    return r.id as string;
  },
  V2: async (h) => {
    const t = await mk(h, { state: 'backlog' });
    await ok(tr(h, t.id, 'promote', 'user'));
    return t.id;
  },
  V3: async (h) => {
    const t = await mk(h);
    await ok(tr(h, t.id, 'demote', 'judgment'));
    return t.id;
  },
  V4: async (h) => {
    const t = await mk(h);
    await start(h, t.id);
    expect((await get(h, t.id)).runId).not.toBeNull();
    return t.id;
  },
  V5: async (h) => {
    const { id, runId } = await running(h, { ack: 'user' });
    const art = await artifact(h, id, 'result');
    const r = await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done' }));
    const t = await get(h, id);
    expect(t).toMatchObject({ state: 'running', runId: null });
    const asks = await h.c.asks({ taskId: id, status: 'open' });
    expect(asks).toHaveLength(1);
    expect(asks[0]).toMatchObject({ kind: 'result_review', id: r.askId });
    return id;
  },
  V6: async (h) => {
    const { id, runId } = await running(h, { ack: 'auto' });
    const art = await artifact(h, id, 'result');
    await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done' }));
    expect(await get(h, id)).toMatchObject({ state: 'done', runId: null, nextStep: null });
    return id;
  },
  V7: async (h) => {
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'run-end:next', 'dispatcher', { runId, next: { text: 'then do b', tier: 'large' } }));
    const t = await get(h, id);
    expect(t).toMatchObject({ state: 'ready', runId: null, tier: 'large' });
    expect(t.nextStep).toMatchObject({ kind: 'work', text: 'then do b', by: 'dispatcher' });
    return id;
  },
  V7p: async (h) => {
    const { id, runId } = await running(h);
    const art = await artifact(h, id, 'result');
    await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'progress', summary: 'part 1 of 3 is done' }));
    const t = await get(h, id);
    expect(t).toMatchObject({ state: 'ready', runId: null });
    expect(t.nextStep).toMatchObject({ kind: 'work', text: 'part 1 of 3 is done', by: 'dispatcher' });
    expect(await h.c.asks({ taskId: id, status: 'open' })).toHaveLength(0); // nobody is asked to accept a result that is not finished
    return id;
  },
  V7r: async (h) => {
    const project = await projectWithReview(h);
    const { id, runId } = await running(h, { project });
    const art = await artifact(h, id, 'result');
    await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done' }));
    const t = await get(h, id);
    expect(t.state).toBe('ready');
    expect(t.nextStep).toMatchObject({ kind: 'review', resultArtifact: art, authorRunId: runId });
    return id;
  },
  V7c: async (h) => {
    const project = await projectWithReview(h);
    const { id, runId } = await running(h, { project });
    const art = await artifact(h, id, 'result');
    await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done' }));
    const review = await start(h, id);
    const rv = await artifact(h, id, 'review', { verdict: 'changes', of: art, notes: 'fix the tests' });
    await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId: review, artifactId: rv, resultKind: 'done' }));
    const t = await get(h, id);
    expect(t).toMatchObject({ state: 'ready' });
    expect(t.nextStep).toMatchObject({ kind: 'work', text: 'fix the tests', reviewArtifact: rv });
    expect(t.nextStep).not.toHaveProperty('resultArtifact');
    return id;
  },
  V8: async (h) => {
    const w = await toWaiting(h);
    const waits = await h.c.waits({ taskId: w.id, open: true });
    expect(waits).toHaveLength(1);
    expect(waits[0]).toMatchObject({ kind: 'external', onExpire: 'recheck_extend', span: 1800, extendCount: 0 });
    return w.id;
  },
  V9: async (h) => {
    const a = await toAsking(h);
    expect(await get(h, a.id)).toMatchObject({ state: 'running', runId: null });
    expect((await h.c.asks({ taskId: a.id, status: 'open' }))[0]).toMatchObject({ subject: 'which-way' });
    return a.id;
  },
  V10: async (h) => {
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'run-end:fail', 'dispatcher', { runId, attempt: 1, retryable: true }));
    expect(await get(h, id)).toMatchObject({ state: 'ready', nextRunAt: h.iso(5 * MIN) });
    return id;
  },
  V11: async (h) => {
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'run-end:policy', 'dispatcher', { runId, reason: 'forbidden model' }));
    const waits = await h.c.waits({ taskId: id, open: true });
    expect(waits[0]).toMatchObject({ kind: 'judgment', onExpire: 'judgment', span: 3600 });
    return id;
  },
  V11e: async (h) => {
    const { id, runId } = await running(h);
    const art = await artifact(h, id, 'result');
    await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done', workEvidence: 'waiting_only', summary: 'waiting for input' }));
    expect(await get(h, id)).toMatchObject({ state: 'waiting' });
    expect((await h.c.waits({ taskId: id, open: true }))[0]).toMatchObject({ kind: 'judgment' });
    return id;
  },
  ...Object.fromEntries(
    [['V9n', 'run-end:next', { next: { text: 'go on' } }], ['V9w', 'run-end:wait', { wait: { kind: 'time', on: { at: '2031-01-01T00:00:00.000Z' }, label: 'later' } }], ['V9f', 'run-end:fail', { attempt: 1, retryable: true }], ['V9i', 'run-end:invalid', { attempt: 1 }], ['V9l', 'run-end:lost', { attempt: 1 }]].map(([row, event, extra]) => [
      row as string,
      (async (h) => {
        const { id, runId } = await running(h);
        await ok(tr(h, id, event as never, 'dispatcher', { runId, ...(extra as object), policyAsk: { action: 'command', key: `push-${String(row)}`, reason: 'needs a decision' } }));
        expect(await get(h, id)).toMatchObject({ state: 'running', runId: null });
        expect(await h.c.asks({ taskId: id, status: 'open' })).toHaveLength(1);
        return id;
      }) as Scenario,
    ]),
  ),
  V10i: async (h) => {
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'run-end:invalid', 'dispatcher', { runId, attempt: 1, detail: 'no result' }));
    expect(await get(h, id)).toMatchObject({ state: 'ready', nextRunAt: h.iso(5 * MIN) });
    return id;
  },
  V10l: async (h) => {
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'run-end:lost', 'dispatcher', { runId, attempt: 1, detail: 'lost' }));
    expect(await get(h, id)).toMatchObject({ state: 'ready', nextRunAt: h.iso(5 * MIN) });
    return id;
  },
  V11f: async (h) => {
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'run-end:fail', 'dispatcher', { runId, attempt: 1, retryable: false, reason: 'other', detail: 'broken' }));
    expect((await h.c.waits({ taskId: id, open: true }))[0]).toMatchObject({ kind: 'judgment', onExpire: 'judgment' });
    return id;
  },
  V11i: async (h) => {
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'run-end:invalid', 'dispatcher', { runId, attempt: 99, detail: 'no result' }));
    expect((await h.c.waits({ taskId: id, open: true }))[0]).toMatchObject({ kind: 'judgment', onExpire: 'judgment' });
    return id;
  },
  V11l: async (h) => {
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'run-end:lost', 'dispatcher', { runId, attempt: 99, detail: 'lost' }));
    expect((await h.c.waits({ taskId: id, open: true }))[0]).toMatchObject({ kind: 'judgment', onExpire: 'judgment' });
    return id;
  },
  V11s: async (h) => {
    const t = await mk(h);
    const r = await ok(tr(h, t.id, 'start-failed', 'dispatcher', { failures: 3, lastReason: 'no such program' }));
    expect(r.state).toBe('waiting');
    const waits = await h.c.waits({ taskId: t.id, open: true });
    expect(waits[0]).toMatchObject({ kind: 'judgment', onExpire: 'judgment', label: 'start failed 3 times: no such program' });
    return t.id;
  },
  V12: async (h) => {
    const w = await toWaiting(h);
    await ok(tr(h, w.id, 'wait-met', 'dispatcher', { waitId: w.waitId }));
    expect(await get(h, w.id)).toMatchObject({ state: 'ready' });
    expect((await h.c.waits({ taskId: w.id }))[0]).toMatchObject({ resolution: 'met' });
    return w.id;
  },
  V12h: async (h) => {
    const w = await toWaiting(h);
    await ok(tr(h, w.id, 'hold', 'user', { reason: 'later' }));
    await ok(tr(h, w.id, 'wait-met', 'dispatcher', { waitId: w.waitId }));
    expect(await get(h, w.id)).toMatchObject({ state: 'held' });
    expect((await h.c.waits({ taskId: w.id, open: true }))).toHaveLength(0);
    return w.id;
  },
  V13r: async (h) => {
    const w = await toWaiting(h);
    const before = (await h.c.waits({ taskId: w.id }))[0]!;
    h.clock.advance(31 * MIN);
    await ok(tr(h, w.id, 'wait-expired', 'dispatcher', { waitId: w.waitId }));
    const after = (await h.c.waits({ taskId: w.id }))[0]!;
    expect(Date.parse(after.until) - Date.parse(before.until)).toBe(before.span * 1000);
    expect(after).toMatchObject({ extendCount: 1, escalateAfter: before.escalateAfter, resolvedAt: null });
    expect((await get(h, w.id)).state).toBe('waiting');
    return w.id;
  },
  V29t: async (h) => {
    const { id, runId } = await running(h);
    const lock = vcsConflict('lock', { kind: 'unit-busy', holder: { unit: { type: 'lock-file', ref: 'index.lock' }, sameIdentity: true } });
    await ok(tr(h, id, 'run-end:conflict', 'dispatcher', conflictEvidence(runId, [lock])));
    expect(await get(h, id)).toMatchObject({ state: 'ready', runId: null });
    expect((await get(h, id)).nextRunAt).not.toBeNull();
    return id;
  },
  V29w: async (h) => {
    const { id, runId } = await running(h);
    const r = await ok(tr(h, id, 'run-end:conflict', 'dispatcher', conflictEvidence(runId, [vcsConflict('task')])));
    expect(await get(h, id)).toMatchObject({ state: 'waiting', runId: null });
    const w = (await h.c.waits({ taskId: id, open: true }))[0]!;
    expect(w).toMatchObject({ id: r.waitId, kind: 'vcs', onExpire: 'recheck_extend', span: 900 });
    expect(w.on).toMatchObject({ plugin: 'workspace-x', conflicts: [{ holderKind: 'task' }] });
    return id;
  },
  V29a: async (h) => {
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'run-end:conflict', 'dispatcher', conflictEvidence(runId, [vcsConflict('other-identity')])));
    expect(await get(h, id)).toMatchObject({ state: 'running', runId: null });
    const ask = (await h.c.asks({ taskId: id, status: 'open' }))[0]!;
    expect(ask.subject).toMatch(/^vcs-conflict:[0-9a-f]{16}:1$/);
    expect(ask).toMatchObject({ kind: 'decision', options: ['keep-waiting', 'hold', 'proceed', 'close'], recommend: 'keep-waiting', reversible: true });
    expect(ask.fromWait).toMatchObject({ kind: 'vcs', span: 900 });
    return id;
  },
  V29r: async (h) => {
    const { id, runId } = await running(h);
    const d = vcsConflict('unknown', { kind: 'content-diverged', holder: { sameIdentity: true } });
    await ok(tr(h, id, 'run-end:conflict', 'dispatcher', conflictEvidence(runId, [d])));
    const t = await get(h, id);
    expect(t).toMatchObject({ state: 'ready', runId: null });
    expect(t.nextStep).toMatchObject({ kind: 'work', by: 'dispatcher' });
    expect((t.nextStep as { text: string }).text).toContain('re-plan');
    return id;
  },
  V29c: async (h) => {
    const { id, runId } = await running(h);
    const r = await ok(tr(h, id, 'run-end:conflict', 'dispatcher', conflictEvidence(runId, [vcsConflict('other-identity')])));
    await ok(tr(h, id, 'conflict-cleared', 'dispatcher', { askId: r.askId }));
    expect(await get(h, id)).toMatchObject({ state: 'ready', runId: null });
    expect((await h.c.asks({ taskId: id }))[0]).toMatchObject({ status: 'cancelled', answer: { cleared: true } });
    return id;
  },
  V30: async (h) => {
    const { id, runId } = await running(h);
    const unclaimed = vcsConflict('unclaimed');
    const r = await ok(tr(h, id, 'run-end:conflict', 'dispatcher', conflictEvidence(runId, [unclaimed], { adopt: true, machine: 'm1', project: 'P-x' })));
    await ok(tr(h, id, 'answer', 'user', { askId: r.askId, answer: { choice: 'adopt', describe: [{ unitKey: '1111111111111111', exists: true, state: 'pending', sameIdentity: true }] } }));
    expect(await get(h, id)).toMatchObject({ state: 'ready', runId: null });
    expect(((await get(h, id)).nextStep as { text: string }).text).toBe('adopted 72471');
    const changes = (await h.c.artifactsList({ taskId: id, kind: 'change' })) as Array<{ meta: Record<string, unknown> }>;
    expect(changes).toHaveLength(1);
    expect(changes[0]!.meta).toMatchObject({ vcs: 'p4', ref: '72471', state: 'opened', unitKey: '1111111111111111', machine: 'm1', project: 'P-x', via: 'claim' });
    return id;
  },
  V31: async (h) => {
    const t = await mk(h);
    await ok(tr(h, t.id, 'claim-unit', 'dispatcher', unitClaim('user')));
    expect((await h.c.artifactsList({ taskId: t.id, kind: 'change' }))).toHaveLength(1);
    expect(await get(h, t.id)).toMatchObject({ state: 'ready', rev: 1 });
    return t.id;
  },
  V31r: async (h) => {
    const t = await mk(h);
    await ok(tr(h, t.id, 'claim-unit', 'dispatcher', unitClaim('user')));
    await ok(tr(h, t.id, 'release-unit', 'dispatcher', { requestedBy: 'user', unitKey: '2222222222222222' }));
    const changes = (await h.c.artifactsList({ taskId: t.id, kind: 'change' })) as Array<{ meta: Record<string, unknown> }>;
    expect(changes.map((c) => c.meta.state)).toEqual(['opened', 'released']);
    return t.id;
  },
  V13e: async (h) => {
    const e = await escalated(h);
    expect(await get(h, e.id)).toMatchObject({ state: 'running', runId: null });
    expect((await h.c.waits({ taskId: e.id }))[0]).toMatchObject({ resolution: 'expired' });
    const ask = (await h.c.asks({ taskId: e.id, status: 'open' }))[0]!;
    expect(ask).toMatchObject({ subject: `wait-expired:${e.waitId}`, options: ['keep-waiting', 'hold', 'close', 'proceed'] });
    expect(ask.fromWait).toMatchObject({ kind: 'external', span: 1800 });
    return e.id;
  },
  V13f: async (h) => {
    const w = await toWaiting(h, {}, { onExpire: 'fail' });
    h.clock.advance(31 * MIN);
    await ok(tr(h, w.id, 'wait-expired', 'dispatcher', { waitId: w.waitId }));
    expect(await get(h, w.id)).toMatchObject({ state: 'ready' });
    expect((await h.c.waits({ taskId: w.id }))[0]).toMatchObject({ resolution: 'expired' });
    return w.id;
  },
  V12j: async (h) => {
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'run-end:policy', 'dispatcher', { runId }));
    const w = (await h.c.waits({ taskId: id, open: true }))[0]!;
    await ok(tr(h, id, 'resolve-judgment', 'judgment', { waitId: w.id, verdict: 'met' }));
    expect(await get(h, id)).toMatchObject({ state: 'ready' });
    return id;
  },
  V13j: async (h) => {
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'run-end:policy', 'dispatcher', { runId }));
    const w = (await h.c.waits({ taskId: id, open: true }))[0]!;
    await ok(tr(h, id, 'resolve-judgment', 'judgment', { waitId: w.id, verdict: 'extend', until: h.iso(2 * HOUR) }));
    const after = (await h.c.waits({ taskId: id, open: true }))[0]!;
    expect(after.until).toBe(h.iso(2 * HOUR));
    expect(after.extendCount).toBe(1);
    expect((await get(h, id)).state).toBe('waiting');
    return id;
  },
  V13je: async (h) => {
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'run-end:policy', 'dispatcher', { runId }));
    const w = (await h.c.waits({ taskId: id, open: true }))[0]!;
    await ok(tr(h, id, 'resolve-judgment', 'judgment', { waitId: w.id, verdict: 'escalate' }));
    expect(await get(h, id)).toMatchObject({ state: 'running' });
    expect(await h.c.asks({ taskId: id, status: 'open' })).toHaveLength(1);
    return id;
  },
  V14: async (h) => {
    const a = await toAsking(h);
    await ok(tr(h, a.id, 'answer', 'user', { askId: a.askId, answer: { choice: 'a' } }));
    expect(await get(h, a.id)).toMatchObject({ state: 'ready' });
    expect((await h.c.asks({ taskId: a.id }))[0]).toMatchObject({ status: 'answered', answer: { choice: 'a' }, answeredBy: 'user' });
    return a.id;
  },
  'V14:approve': async (h) => {
    const { id, runId } = await running(h, { ack: 'user' });
    const art = await artifact(h, id, 'result');
    const r = await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done' }));
    await ok(tr(h, id, 'answer', 'user', { askId: r.askId, answer: { approve: true } }));
    expect(await get(h, id)).toMatchObject({ state: 'done' });
    return id;
  },
  'V14:changes': async (h) => {
    const { id, runId } = await running(h, { ack: 'user' });
    const art = await artifact(h, id, 'result');
    const r = await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done' }));
    await ok(tr(h, id, 'answer', 'user', { askId: r.askId, answer: { choice: 'changes', text: 'Do it again, shorter.' } }));
    expect(await get(h, id)).toMatchObject({ state: 'ready', nextStep: { kind: 'work', text: 'Do it again, shorter.' } });
    // 2212: the words of the answer are in the task thread as the owner's comment, so the task page shows them
    expect((await h.c.thread({ taskId: id })).filter((p) => p.kind === 'comment').map((p) => [p.by, p.text])).toEqual([['user', 'Do it again, shorter.']]);
    return id;
  },
  'V14:continue': async (h) => {
    const { id, runId } = await running(h, { ack: 'user' });
    const art = await artifact(h, id, 'result');
    const r = await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done' }));
    // the words are required: there is no next step without them, and the question stays open
    expect(await tr(h, id, 'answer', 'user', { askId: r.askId, answer: { choice: 'continue' } })).toMatchObject({ ok: false, reason: 'text-required' });
    await ok(tr(h, id, 'answer', 'user', { askId: r.askId, answer: { choice: 'continue', text: 'The design is fine. Start the implementation.' } }));
    expect(await get(h, id)).toMatchObject({ state: 'ready', nextStep: { kind: 'work', text: 'The design is fine. Start the implementation.' } });
    expect((await h.c.asks({ taskId: id }))[0]).toMatchObject({ status: 'answered', answer: { choice: 'continue' } });
    expect((await h.c.thread({ taskId: id })).filter((p) => p.kind === 'comment').map((p) => [p.by, p.text])).toEqual([['user', 'The design is fine. Start the implementation.']]);
    return id;
  },
  'V14:words': async (h) => {
    const e = await escalated(h);
    await ok(tr(h, e.id, 'answer', 'user', { askId: e.askId, answer: { text: 'wait for Kim, then go on' } }));
    expect(await get(h, e.id)).toMatchObject({ state: 'waiting' });
    return e.id;
  },
  'V14:keep-waiting': async (h) => {
    const e = await escalated(h);
    const r = await ok(tr(h, e.id, 'answer', 'user', { askId: e.askId, answer: { choice: 'keep-waiting' } }));
    expect(await get(h, e.id)).toMatchObject({ state: 'waiting' });
    const w = (await h.c.waits({ taskId: e.id, open: true }))[0]!;
    expect(w).toMatchObject({ id: r.waitId, kind: 'external', span: 1800, createdAt: h.iso(), extendCount: 0 });
    return e.id;
  },
  'V14:proceed': async (h) => {
    const e = await escalated(h);
    await ok(tr(h, e.id, 'answer', 'user', { askId: e.askId, answer: { choice: 'proceed' } }));
    expect(await get(h, e.id)).toMatchObject({ state: 'ready' });
    return e.id;
  },
  'V14:hold': async (h) => {
    const e = await escalated(h);
    await ok(tr(h, e.id, 'answer', 'user', { askId: e.askId, answer: { choice: 'hold' } }));
    expect(await get(h, e.id)).toMatchObject({ state: 'held', heldFrom: 'running' });
    return e.id;
  },
  'V14:close': async (h) => {
    const e = await escalated(h);
    await ok(tr(h, e.id, 'answer', 'user', { askId: e.askId, answer: { choice: 'close' } }));
    expect(await get(h, e.id)).toMatchObject({ state: 'done' });
    return e.id;
  },
  V15: async (h) => {
    const t = await mk(h);
    await ok(tr(h, t.id, 'hold', 'user', { reason: 'not now', decider: 'person:mina' }));
    expect(await get(h, t.id)).toMatchObject({ state: 'held', heldFrom: 'ready', heldAt: h.iso(), holdUntil: null });
    expect((await h.c.holds({ limit: 10, taskId: t.id })).rows[0]).toMatchObject({ reason: 'not now', decider: 'person:mina', heldBy: 'owner' });
    return t.id;
  },
  V16: async (h) => {
    const w = await toWaiting(h);
    const before = (await h.c.waits({ taskId: w.id }))[0]!;
    await ok(tr(h, w.id, 'hold', 'user', { reason: 'pause' }));
    h.clock.advance(3 * HOUR);
    await ok(tr(h, w.id, 'resume', 'user'));
    expect((await get(h, w.id)).state).toBe('waiting');
    const after = (await h.c.waits({ taskId: w.id }))[0]!;
    // The hold period does not count toward the clock that sends the wait to the user.
    expect(Date.parse(after.escalateAfter) - Date.parse(before.escalateAfter)).toBe(3 * HOUR);
    expect(Date.parse(after.until)).toBeGreaterThanOrEqual(h.now() + before.span * 1000);
    return w.id;
  },
  V17: async (h) => {
    const w = await toWaiting(h);
    await ok(tr(h, w.id, 'close', 'user', { reason: 'not needed' }));
    expect(await get(h, w.id)).toMatchObject({ state: 'done' });
    expect((await h.c.waits({ taskId: w.id }))[0]).toMatchObject({ resolution: 'cancelled' });
    return w.id;
  },
  V18: async (h) => {
    const t = await mk(h, { ack: 'auto' });
    const runId = await start(h, t.id);
    await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId, artifactId: await artifact(h, t.id, 'result'), resultKind: 'done' }));
    await ok(tr(h, t.id, 'reopen', 'user', { text: 'one more thing' }));
    expect((await get(h, t.id)).state).toBe('ready');
    // The user's words are posted in the same transaction.
    expect((await h.c.thread({ taskId: t.id })).map((p) => [p.by, p.text])).toEqual([['user', 'one more thing']]);
    return t.id;
  },
  V21: async (h) => {
    const a = await mk(h);
    const b = await mk(h);
    const before = await get(h, b.id);
    await ok(h.c.setBlockedBy({ commandId: h.cid(), taskId: b.id, rev: before.rev, actor: 'user', blockedBy: [a.id] }));
    const after = await get(h, b.id);
    expect(after.blockedBy).toEqual([a.id]);
    expect(after.rev).toBe(before.rev);
    return b.id;
  },
  V22: async (h) => {
    const t = await mk(h, { actor: 'tracker:jira', origin: 'tracker:jira' });
    const before = await get(h, t.id);
    await ok(h.c.syncUpdate({ commandId: h.cid(), taskId: t.id, actor: 'tracker:jira', fields: { title: 'renamed', priority: 900 }, version: 'v2' }));
    const after = await get(h, t.id);
    expect(after).toMatchObject({ title: 'renamed', priority: 900, rev: before.rev });
    return t.id;
  },
  V24: async (h) => {
    const t = await mk(h);
    const before = await get(h, t.id);
    const r = await ok(h.c.setPriority({ commandId: h.cid(), taskId: t.id, actor: 'user', priority: 900, reason: 'customer is waiting' }));
    expect(r.priority).toEqual({ from: before.priority, to: 900 });
    expect(await get(h, t.id)).toMatchObject({ priority: 900, rev: before.rev, state: before.state });
    return t.id;
  },
  V36: async (h) => {
    const t = await mk(h);
    const before = await get(h, t.id);
    const r = await ok(h.c.setTitle({ commandId: h.cid(), taskId: t.id, actor: 'user', title: 'A clearer title' }));
    expect(r.title).toEqual({ from: before.title, to: 'A clearer title' });
    expect(await get(h, t.id)).toMatchObject({ title: 'A clearer title', rev: before.rev, state: before.state });
    return t.id;
  },
  V37: async (h) => {
    const t = await mk(h);
    const before = await get(h, t.id);
    await ok(h.c.setBody({ commandId: h.cid(), taskId: t.id, actor: 'user', description: 'A fuller description' }));
    expect(await get(h, t.id)).toMatchObject({ body: { description: 'A fuller description' }, rev: before.rev, state: before.state });
    return t.id;
  },
  V25: async (h) => {
    const t = await mk(h);
    const before = await get(h, t.id);
    expect(before.executor).toBeNull();
    await ok(h.c.setExecutor({ commandId: h.cid(), taskId: t.id, actor: 'user', executor: 'external', reason: 'my own fix' }));
    expect(await get(h, t.id)).toMatchObject({ executor: 'external', rev: before.rev, state: before.state });
    return t.id;
  },
  V33: async (h) => {
    const r = (await h.c.importTask({ commandId: h.cid(), source: 'legacy', sourceId: 'L-33', title: 'held import', body: {}, state: 'held', createdAt: '2029-05-01T08:00:00.000Z', updatedAt: '2029-06-02T10:00:00.000Z', thread: [], artifacts: [] })) as { id: string };
    await ok(h.c.releaseImportHold({ commandId: h.cid(), taskId: r.id, actor: 'user', reason: '' }));
    expect(await get(h, r.id)).toMatchObject({ state: 'backlog' });
    return r.id;
  },
  V32: async (h) => {
    const t = await mk(h);
    const before = await get(h, t.id);
    const to = before.tier === 'large' ? 'small' : 'large';
    await ok(h.c.setTier({ commandId: h.cid(), taskId: t.id, actor: 'user', tier: to, reason: 'needs more time' }));
    expect(await get(h, t.id)).toMatchObject({ tier: to, rev: before.rev, state: before.state });
    return t.id;
  },
  V26: async (h) => {
    const t = await mk(h);
    const before = await get(h, t.id);
    await ok(h.c.setWake({ commandId: h.cid(), taskId: t.id, actor: 'user', at: h.iso(HOUR), note: 'look again', for: 'task' }));
    expect(await get(h, t.id)).toMatchObject({ state: 'waiting', wakeAt: null, rev: before.rev + 1 });
    expect((await h.c.waits({ taskId: t.id, open: true }))[0]).toMatchObject({ kind: 'time', on: { at: h.iso(HOUR), note: 'look again' } });
    return t.id;
  },
  V26c: async (h) => {
    const t = await mk(h);
    await ok(h.c.setWake({ commandId: h.cid(), taskId: t.id, actor: 'user', at: h.iso(HOUR) }));
    await ok(h.c.setWake({ commandId: h.cid(), taskId: t.id, actor: 'user', clear: true }));
    expect(await get(h, t.id)).toMatchObject({ state: 'ready' });
    expect(await h.c.waits({ taskId: t.id, open: true })).toHaveLength(0);
    return t.id;
  },
  V26l: async (h) => {
    const t = await mk(h);
    await h.storage.namespace('ledger').transaction((tx) => tx.update('tasks', t.id, { wakeAt: h.iso(HOUR), wakeNote: 'old' }));
    const before = await get(h, t.id);
    await ok(h.c.setWake({ commandId: h.cid(), taskId: t.id, actor: 'user', clear: true }));
    expect(await get(h, t.id)).toMatchObject({ state: 'ready', wakeAt: null, wakeNote: null, rev: before.rev });
    return t.id;
  },
  V34: async (h) => {
    const a = await mk(h);
    const t = await mk(h);
    await ok(h.c.setWait({ commandId: h.cid(), taskId: t.id, actor: 'user', reason: 'needs the editor', kind: 'task', on: { mode: 'all' }, blockedBy: [a.id] }));
    expect(await get(h, t.id)).toMatchObject({ state: 'waiting', blockedBy: [a.id] });
    return t.id;
  },
  V35: async (h) => {
    const t = await mk(h);
    await ok(h.c.setWait({ commandId: h.cid(), taskId: t.id, actor: 'user', reason: 'later', kind: 'time', on: { at: h.iso(HOUR) } }));
    await ok(h.c.clearWait({ commandId: h.cid(), taskId: t.id, actor: 'user', reason: 'now' }));
    expect(await get(h, t.id)).toMatchObject({ state: 'ready' });
    return t.id;
  },
  V35u: async (h) => {
    const a = await mk(h);
    const t = await mk(h);
    await ok(h.c.setWait({ commandId: h.cid(), taskId: t.id, actor: 'user', reason: 'needs the editor', kind: 'task', on: { mode: 'all' }, blockedBy: [a.id] }));
    await ok(h.c.clearWait({ commandId: h.cid(), taskId: t.id, actor: 'user', reason: 'not needed', clearBlockedBy: true }));
    expect(await get(h, t.id)).toMatchObject({ state: 'ready', blockedBy: [] });
    return t.id;
  },
  V28: async (h) => {
    await ok(h.c.putProject({ commandId: h.cid(), id: 'p28', title: 'p28', status: 'active', goal: {}, settings: {} }));
    const t = await mk(h);
    const before = await get(h, t.id);
    await ok(h.c.setProject({ commandId: h.cid(), taskId: t.id, actor: 'user', project: 'p28', reason: 'group' }));
    expect(await get(h, t.id)).toMatchObject({ project: 'p28', rev: before.rev, state: before.state });
    return t.id;
  },
};

const covered = new Set<string>();

describe('transition table: one scenario per row', () => {
  it('has a scenario for every row and no scenario without a row', () => {
    expect(Object.keys(scenarios).sort()).toEqual(TRANSITION_TABLE.map((r) => r.id).sort());
  });

  for (const row of TRANSITION_TABLE) {
    it(`${row.id} ${row.event}: ${row.summary}`, async () => {
      const h = await boot();
      const taskId = await scenarios[row.id]!(h);
      const last = await lastTransition(h, taskId);
      expect(last, 'a transition was stored').toBeDefined();
      expect(last!.rule).toBe(row.rule);
      expect(last!.event).toBe(row.event);
      if (row.from === 'none') expect(last!.from).toBeNull();
      else expect(row.from).toContain(last!.from);
      if (row.to === 'same') expect(last!.to).toBe(last!.from);
      else expect(row.to).toContain(last!.to);
      // Every applied transition leaves one decision event that can be found by the task id.
      const trace = (await h.c.traceOutbox({ afterSeq: 0, limit: 1000 })).filter((e) => e.taskId === taskId && e.name === 'ledger.transition.applied');
      const stored = await h.c.transitions({ taskId });
      expect(trace).toHaveLength(stored.length);
      expect(trace.every((e) => e.kind === 'decision')).toBe(true);
      covered.add(row.id);
    });
  }

  it('covers every row of the table', () => {
    expect([...covered].sort()).toEqual(TRANSITION_TABLE.map((r) => r.id).sort());
  });
});

describe('each row refuses what its conditions forbid', () => {
  it('V1: fast lane needs the user; an external origin needs its own tracker; unknown blockers are refused', async () => {
    const h = await boot();
    expect(await h.c.create({ commandId: h.cid(), title: 'x', lane: 'fast', actor: 'dispatcher' })).toMatchObject({ ok: false, reason: 'fast-lane-requires-user' });
    expect(await h.c.create({ commandId: h.cid(), title: 'x', actor: 'user', origin: 'tracker:jira' })).toMatchObject({ ok: false, reason: 'origin-actor-mismatch' });
    expect(await h.c.create({ commandId: h.cid(), title: 'x', actor: 'tracker:jira' })).toMatchObject({ ok: false, reason: 'origin-actor-mismatch' });
    expect(await h.c.create({ commandId: h.cid(), title: 'x', actor: 'user', blockedBy: ['nope'] })).toMatchObject({ ok: false, reason: 'blockedBy-unknown' });
  });

  it('V2 and V3 need backlog and ready', async () => {
    const h = await boot();
    const t = await mk(h);
    expect(await tr(h, t.id, 'promote', 'user')).toMatchObject({ ok: false, reason: 'not-backlog' });
    const b = await mk(h, { state: 'backlog' });
    expect(await tr(h, b.id, 'demote', 'user')).toMatchObject({ ok: false, reason: 'not-ready' });
  });

  it('V4 needs a ready task and the current rev', async () => {
    const h = await boot();
    const t = await mk(h, { state: 'backlog' });
    expect(await tr(h, t.id, 'run-start', 'dispatcher', { runId: 'r' })).toMatchObject({ ok: false, reason: 'not-ready' });
    const u = await mk(h);
    expect(await tr(h, u.id, 'run-start', 'dispatcher', {})).toMatchObject({ ok: false, reason: 'evidence-invalid:runId' });
    expect(await tr(h, u.id, 'run-start', 'dispatcher', { runId: 'r' }, 99)).toMatchObject({ ok: false, reason: 'rev-mismatch' });
  });

  it('run results need the run that holds the task', async () => {
    const h = await boot();
    const { id } = await toAsking(h);
    // question open, no run: a late result is refused
    expect(await tr(h, id, 'run-end:next', 'dispatcher', { runId: 'r', next: { text: 'x' } })).toMatchObject({ ok: false, reason: 'not-running' });
    const t = await mk(h);
    const runId = await start(h, t.id);
    expect(await tr(h, t.id, 'run-end:next', 'dispatcher', { runId: 'other', next: { text: 'x' } })).toMatchObject({ ok: false, reason: 'run-mismatch' });
    expect(await tr(h, t.id, 'run-end:result', 'dispatcher', { runId, artifactId: 'missing' })).toMatchObject({ ok: false, reason: 'artifact-missing' });
  });

  it('V7p and V5 by result kind (#1998): progress goes on without a question, blocked and a result that does not state its kind always ask, whatever ack and requireReview say', async () => {
    const h = await boot();
    await h.c.putProject({ commandId: h.cid(), id: 'rv', title: 'rv', status: 'active', settings: { requireReview: true } });
    // progress: ready with its summary (or the fallback text when there is none), no question, no review step, with ack auto or user, with or without requireReview
    for (const [project, ack] of [[null, 'auto'], [null, 'user'], ['rv', 'auto'], ['rv', 'user']] as const) {
      const { id, runId } = await running(h, { project, ack });
      const art = await artifact(h, id, 'result');
      await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'progress', summary: 'half done' }));
      const t = await get(h, id);
      expect(t).toMatchObject({ state: 'ready', runId: null });
      expect(t.nextStep).toMatchObject({ kind: 'work', text: 'half done' });
      expect(await h.c.asks({ taskId: id, status: 'open' })).toHaveLength(0);
    }
    const bare = await running(h);
    await ok(tr(h, bare.id, 'run-end:result', 'dispatcher', { runId: bare.runId, artifactId: await artifact(h, bare.id, 'result'), resultKind: 'progress', summary: '  ' }));
    expect((await get(h, bare.id)).nextStep).toMatchObject({ kind: 'work', text: 'The run reported progress; continue the work.' });
    // blocked, no kind at all, or a word that is no kind: the owner is asked, with no recommendation, never done (ack auto) and never sent to review
    for (const [said, kind] of [[{ resultKind: 'blocked' }, 'blocked'], [{}, 'unstated'], [{ resultKind: 'finished' }, 'unstated']] as const) for (const [project, ack] of [[null, 'auto'], [null, 'user'], ['rv', 'auto']] as const) {
      const { id, runId } = await running(h, { project, ack });
      const art = await artifact(h, id, 'result');
      await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId, artifactId: art, ...said, summary: 'no access' }));
      expect(await get(h, id)).toMatchObject({ state: 'running', runId: null });
      expect(await h.c.asks({ taskId: id, status: 'open' })).toMatchObject([{ decision: 'accept-result', conclusion: { resultKind: kind }, recommend: null }]);
    }
    // a review run's own result is never taken for progress or blocked work: it still needs its verdict
    const project = await projectWithReview(h);
    const { id, runId } = await running(h, { project });
    const art = await artifact(h, id, 'result');
    await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done' }));
    const review = await start(h, id);
    const rv = await artifact(h, id, 'review', { verdict: 'changes', of: art, notes: 'fix it' });
    await ok(tr(h, id, 'run-end:result', 'dispatcher', { runId: review, artifactId: rv, resultKind: 'progress', summary: 'ignored' }));
    expect((await get(h, id)).nextStep).toMatchObject({ kind: 'work', text: 'fix it', reviewArtifact: rv });
  });

  it('V5/V6 with review: a result needs a review first, and a review of another result is refused', async () => {
    const h = await boot();
    await h.c.putProject({ commandId: h.cid(), id: 'p', title: 'p', status: 'active', settings: { requireReview: true } });
    const t = await mk(h, { project: 'p', ack: 'auto' });
    const r1 = await start(h, t.id);
    const res = await artifact(h, t.id, 'result');
    await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId: r1, artifactId: res, resultKind: 'done' }));
    expect((await get(h, t.id)).state).toBe('ready');
    const r2 = await start(h, t.id);
    // a work step cannot be reported while the next step is a review
    expect(await tr(h, t.id, 'run-end:result', 'dispatcher', { runId: r2, artifactId: res, resultKind: 'done', step: 'work' })).toMatchObject({ ok: false, reason: 'step-mismatch' });
    // a progress result does not slip past that check either
    expect(await tr(h, t.id, 'run-end:result', 'dispatcher', { runId: r2, artifactId: res, step: 'work', resultKind: 'progress', summary: 'half' })).toMatchObject({ ok: false, reason: 'step-mismatch' });
    const wrong = await artifact(h, t.id, 'review', { verdict: 'approve', of: 'someone-else' });
    expect(await tr(h, t.id, 'run-end:result', 'dispatcher', { runId: r2, artifactId: wrong, resultKind: 'done' })).toMatchObject({ ok: false, reason: 'review-of-mismatch' });
    const good = await artifact(h, t.id, 'review', { verdict: 'approve', of: res });
    await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId: r2, artifactId: good, resultKind: 'done' }));
    expect(await get(h, t.id)).toMatchObject({ state: 'done', nextStep: null });
    // the stored evidence names both artifacts
    expect((await lastTransition(h, t.id))!.evidence).toMatchObject({ resultArtifact: res, reviewArtifact: good });
  });

  it('V7 keeps the review fields of a review step that must be redone', async () => {
    const h = await boot();
    await h.c.putProject({ commandId: h.cid(), id: 'p', title: 'p', status: 'active', settings: { requireReview: true } });
    const t = await mk(h, { project: 'p' });
    const r1 = await start(h, t.id);
    const res = await artifact(h, t.id, 'result');
    await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId: r1, artifactId: res, resultKind: 'done' }));
    const r2 = await start(h, t.id);
    await ok(tr(h, t.id, 'run-end:next', 'dispatcher', { runId: r2, next: { text: 'review again later' } }));
    expect((await get(h, t.id)).nextStep).toMatchObject({ kind: 'review', resultArtifact: res, authorRunId: r1, text: 'review again later' });
    // a reminder on a review keeps what is to be reviewed: only the words change (2198)
    await ok(h.c.setWake({ commandId: h.cid(), taskId: t.id, actor: 'user', at: h.iso(HOUR), note: 'review it now', for: 'task' }));
    h.clock.advance(HOUR);
    const w = (await h.c.waits({ taskId: t.id, open: true }))[0]!;
    await ok(tr(h, t.id, 'wait-met', 'dispatcher', { waitId: w.id }));
    expect((await get(h, t.id)).nextStep).toMatchObject({ kind: 'review', resultArtifact: res, authorRunId: r1, text: 'review it now' });
  });

  it('V8 refuses a malformed wait, a task wait without blockers, and a blocker cycle', async () => {
    const h = await boot();
    const t = await mk(h);
    const runId = await start(h, t.id);
    const run = (wait: unknown) => tr(h, t.id, 'run-end:wait', 'dispatcher', { runId, wait });
    expect(await run({ kind: 'external', on: { source: 's' }, until: h.iso(MIN) })).toMatchObject({ ok: false, reason: 'wait-on-invalid' });
    expect(await run({ kind: 'external', on: { source: 's', key: 'k' } })).toMatchObject({ ok: false, reason: 'wait-until-required' });
    expect(await run({ kind: 'task', on: { mode: 'all' }, until: h.iso(MIN) })).toMatchObject({ ok: false, reason: 'task-wait-needs-blockedBy' });
    expect((await get(h, t.id)).state).toBe('running');
  });

  it('V9: the same question key is not asked twice; an answered key comes back as the answer', async () => {
    const h = await boot();
    const t = await mk(h);
    const r1 = await start(h, t.id);
    const ask = { kind: 'direction', subject: 'k1', question: 'q?', options: [] };
    const first = await ok(tr(h, t.id, 'run-end:ask', 'dispatcher', { runId: r1, ask }));
    await ok(tr(h, t.id, 'answer', 'user', { askId: first.askId, answer: { choice: 'yes' } }));
    const r2 = await start(h, t.id);
    const again = await ok(tr(h, t.id, 'run-end:ask', 'dispatcher', { runId: r2, ask }));
    expect(again).toMatchObject({ state: 'ready', askId: first.askId, answer: { choice: 'yes' } });
    expect(await h.c.asks({ taskId: t.id, status: 'open' })).toHaveLength(0);
  });

  it('V9: a policy question overrides the reported outcome (policyAsk)', async () => {
    const h = await boot();
    const t = await mk(h);
    const runId = await start(h, t.id);
    const art = await artifact(h, t.id, 'result');
    const r = await ok(tr(h, t.id, 'run-end:result', 'dispatcher', { runId, artifactId: art, resultKind: 'done', policyAsk: { action: 'command', key: 'push', reason: 'needs a decision' } }));
    expect(r.state).toBe('running');
    const [ask] = await h.c.asks({ taskId: t.id, status: 'open' });
    expect(ask).toMatchObject({ subject: 'policy:command:push' });
    expect((await h.c.thread({ taskId: t.id }))[0]).toMatchObject({ kind: 'note' });
  });

  it('V10 backs off, caps, and the exhausted case follows the exhaustion setting', async () => {
    const h = await boot({ retry: { baseMs: 5 * MIN, capMs: 8 * MIN, maxAttempts: 3 }, exhaustion: 'reject' });
    const t = await mk(h);
    const r1 = await start(h, t.id);
    await ok(tr(h, t.id, 'run-end:lost', 'dispatcher', { runId: r1, attempt: 1 }));
    expect((await get(h, t.id)).nextRunAt).toBe(h.iso(5 * MIN));
    const r2 = await start(h, t.id);
    await ok(tr(h, t.id, 'run-end:invalid', 'dispatcher', { runId: r2, attempt: 2 }));
    expect((await get(h, t.id)).nextRunAt).toBe(h.iso(8 * MIN));
    const r3 = await start(h, t.id);
    // `reject` (a ledger used without a dispatcher): the run end is refused
    expect(await tr(h, t.id, 'run-end:fail', 'dispatcher', { runId: r3, attempt: 3, retryable: true })).toMatchObject({ ok: false, reason: 'retry-exhausted' });
    expect(await tr(h, t.id, 'run-end:fail', 'dispatcher', { runId: r3, attempt: 1, retryable: false })).toMatchObject({ ok: false, reason: 'retry-exhausted' });
  });

  it('V11 is what exhaustion=judgment does with a run that cannot be retried', async () => {
    const h = await boot({ exhaustion: 'judgment' });
    const t = await mk(h);
    const runId = await start(h, t.id);
    const r = await ok(tr(h, t.id, 'run-end:fail', 'dispatcher', { runId, attempt: 3, retryable: true }));
    expect(r.state).toBe('waiting');
    expect(await h.c.waits({ taskId: t.id, open: true })).toHaveLength(1);
    // no further start until a judgment resolves the wait
    expect(await tr(h, t.id, 'run-start', 'dispatcher', { runId: 'again' })).toMatchObject({ ok: false, reason: 'not-ready' });
  });

  it('V12 needs the open wait; a task wait is met only when its blockers are done', async () => {
    const h = await boot();
    const blocker = await mk(h);
    const t = await mk(h, { blockedBy: [blocker.id] });
    const runId = await start(h, t.id);
    const w = await ok(tr(h, t.id, 'run-end:wait', 'dispatcher', { runId, wait: { kind: 'task', on: { mode: 'all' }, until: h.iso(HOUR), label: 'blocker' } }));
    expect(await tr(h, t.id, 'wait-met', 'dispatcher', { waitId: 'wrong' })).toMatchObject({ ok: false, reason: 'no-such-open-wait' });
    expect(await tr(h, t.id, 'wait-met', 'dispatcher', { waitId: w.waitId })).toMatchObject({ ok: false, reason: 'wait-not-met' });
    const br = await start(h, blocker.id);
    await ok(tr(h, blocker.id, 'run-end:result', 'dispatcher', { runId: br, artifactId: await artifact(h, blocker.id, 'result'), resultKind: 'done' }));
    await ok(tr(h, t.id, 'wait-met', 'dispatcher', { waitId: w.waitId }));
    expect((await get(h, t.id)).state).toBe('ready');
  });

  it('V12: a time wait is met only at its time; a judgment wait only by a judgment', async () => {
    const h = await boot();
    const t = await mk(h);
    const runId = await start(h, t.id);
    const w = await ok(tr(h, t.id, 'run-end:wait', 'dispatcher', { runId, wait: { kind: 'time', on: { at: h.iso(HOUR) } } }));
    expect(await tr(h, t.id, 'wait-met', 'dispatcher', { waitId: w.waitId })).toMatchObject({ ok: false, reason: 'wait-not-met' });
    h.clock.advance(HOUR);
    await ok(tr(h, t.id, 'wait-met', 'dispatcher', { waitId: w.waitId }));
    const j = await mk(h);
    const jr = await start(h, j.id);
    await ok(tr(h, j.id, 'run-end:policy', 'dispatcher', { runId: jr }));
    const jw = (await h.c.waits({ taskId: j.id, open: true }))[0]!;
    expect(await tr(h, j.id, 'wait-met', 'dispatcher', { waitId: jw.id })).toMatchObject({ ok: false, reason: 'judgment-wait-needs-judgment' });
  });

  it('V13: the deadline is not the release, and nothing expires before it is due or while held', async () => {
    const h = await boot();
    const w = await toWaiting(h);
    expect(await tr(h, w.id, 'wait-expired', 'dispatcher', { waitId: w.waitId })).toMatchObject({ ok: false, reason: 'not-due' });
    const t = await mk(h);
    const runId = await start(h, t.id);
    const tw = await ok(tr(h, t.id, 'run-end:wait', 'dispatcher', { runId, wait: { kind: 'time', on: { at: h.iso(HOUR) } } }));
    h.clock.advance(HOUR);
    // the condition is already true: it has to be released, not expired
    expect(await tr(h, t.id, 'wait-expired', 'dispatcher', { waitId: tw.waitId })).toMatchObject({ ok: false, reason: 'wait-already-met' });
    h.clock.advance(HOUR);
    await ok(tr(h, w.id, 'hold', 'user', { reason: 'later' }));
    expect(await tr(h, w.id, 'wait-expired', 'dispatcher', { waitId: w.waitId })).toMatchObject({ ok: false, reason: 'not-waiting' });
  });

  it('V13r walks to escalateAfter in spans and then escalates exactly once', async () => {
    const h = await boot({ waits: { escalateMinMs: HOUR } });
    const w = await toWaiting(h, {}, { until: h.iso(10 * MIN) });
    const first = (await h.c.waits({ taskId: w.id }))[0]!;
    expect(Date.parse(first.escalateAfter) - h.now()).toBe(HOUR);
    let extensions = 0;
    for (;;) {
      h.clock.advance(16 * MIN);
      const r = await ok(tr(h, w.id, 'wait-expired', 'dispatcher', { waitId: w.waitId }));
      if (r.state === 'running') break;
      extensions++;
      // the same deadline cannot expire twice
      const moved = (await h.c.waits({ taskId: w.id }))[0]!;
      expect(Date.parse(moved.until)).toBeLessThanOrEqual(Date.parse(first.escalateAfter));
      if (Date.parse(moved.until) > h.now()) expect(await tr(h, w.id, 'wait-expired', 'dispatcher', { waitId: w.waitId })).toMatchObject({ ok: false, reason: 'not-due' });
    }
    expect(extensions).toBeGreaterThanOrEqual(3);
    expect((await h.c.waits({ taskId: w.id }))[0]).toMatchObject({ extendCount: extensions, resolution: 'expired' });
    expect(await h.c.asks({ taskId: w.id, status: 'open' })).toHaveLength(1);
    expect(await tr(h, w.id, 'wait-expired', 'dispatcher', { waitId: w.waitId })).toMatchObject({ ok: false, reason: 'not-waiting' });
  });

  it('V13r on a judgment wait queues it for a judgment run', async () => {
    const h = await boot();
    const t = await mk(h);
    const runId = await start(h, t.id);
    await ok(tr(h, t.id, 'run-end:policy', 'dispatcher', { runId }));
    const w = (await h.c.waits({ taskId: t.id, open: true }))[0]!;
    h.clock.advance(HOUR + MIN);
    await ok(tr(h, t.id, 'wait-expired', 'dispatcher', { waitId: w.id }));
    const events = await h.c.events({ afterSeq: 0, limit: 100 });
    expect(events.filter((e) => e.type === 'wait.judgment-queued')).toHaveLength(1);
  });

  it('resolve-judgment: extend is cut at escalateAfter, and past it moves the limit', async () => {
    const h = await boot();
    const t = await mk(h);
    const runId = await start(h, t.id);
    await ok(tr(h, t.id, 'run-end:policy', 'dispatcher', { runId }));
    const w = (await h.c.waits({ taskId: t.id, open: true }))[0]!;
    await ok(tr(h, t.id, 'resolve-judgment', 'judgment', { waitId: w.id, verdict: 'extend', until: h.iso(1000 * HOUR) }));
    const cut = (await h.c.waits({ taskId: t.id, open: true }))[0]!;
    expect(cut.until).toBe(w.escalateAfter);
    // already at the limit: a further extend moves the limit; only an explicit `escalate` asks the owner
    const r = await ok(tr(h, t.id, 'resolve-judgment', 'judgment', { waitId: w.id, verdict: 'extend' }));
    expect(r.state).toBe('waiting');
  });

  it('V14 needs the open question, the current rev and a valid choice', async () => {
    const h = await boot();
    const a = await toAsking(h);
    expect(await tr(h, a.id, 'answer', 'user', { askId: 'x', answer: {} })).toMatchObject({ ok: false, reason: 'ask-mismatch' });
    expect(await tr(h, a.id, 'answer', 'user', { askId: a.askId, answer: {} }, 99)).toMatchObject({ ok: false, reason: 'rev-mismatch' });
    expect(await tr(h, a.id, 'answer', 'judgment', { askId: a.askId, answer: {} })).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    const e = await escalated(h);
    expect(await tr(h, e.id, 'answer', 'user', { askId: e.askId, answer: { choice: 'maybe' } })).toMatchObject({ ok: false, reason: 'invalid-choice' });
    expect((await h.c.asks({ taskId: e.id, status: 'open' }))).toHaveLength(1);
  });

  it('V14 keep-waiting that cannot rebuild its wait proceeds and says why', async () => {
    const h = await boot();
    const blocker = await mk(h);
    const t = await mk(h, { blockedBy: [blocker.id] });
    const runId = await start(h, t.id);
    const w = await ok(tr(h, t.id, 'run-end:wait', 'dispatcher', { runId, wait: { kind: 'task', on: { mode: 'all' }, until: h.iso(MIN), label: 'b', onExpire: 'escalate_user' } }));
    h.clock.advance(HOUR);
    const e = await ok(tr(h, t.id, 'wait-expired', 'dispatcher', { waitId: w.waitId }));
    const t0 = await get(h, t.id);
    await ok(h.c.setBlockedBy({ commandId: h.cid(), taskId: t.id, rev: t0.rev, actor: 'user', blockedBy: [] }));
    await ok(tr(h, t.id, 'answer', 'user', { askId: e.askId, answer: { choice: 'keep-waiting' } }));
    expect((await get(h, t.id)).state).toBe('ready');
    expect((await h.c.thread({ taskId: t.id })).map((p) => p.kind)).toEqual(['system']);
  });

  it('V15 from every open state; a held or done task cannot be held again; questions and waits stay', async () => {
    const h = await boot();
    const states = [await mk(h, { state: 'backlog' }), await mk(h), (await toAsking(h)), await toWaiting(h)];
    for (const t of states) await ok(tr(h, t.id, 'hold', 'user', { reason: 'r' }));
    expect(await tr(h, states[0]!.id, 'hold', 'user', { reason: 'r' })).toMatchObject({ ok: false, reason: 'not-holdable' });
    expect(await tr(h, states[0]!.id, 'hold', 'user', {})).toMatchObject({ ok: false, reason: 'evidence-invalid:reason' });
    expect(await h.c.asks({ status: 'open' })).toHaveLength(1);
    expect(await h.c.waits({ open: true })).toHaveLength(1);
  });

  it('V15 on a running task asks the dispatcher to cancel the run, and a late result is refused', async () => {
    const h = await boot();
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'hold', 'user', { reason: 'stop' }));
    const events = await h.c.events({ afterSeq: 0, limit: 100 });
    expect(events.find((e) => e.type === 'task.run-cancel-requested')?.payload).toMatchObject({ runId });
    expect(await tr(h, id, 'run-end:next', 'dispatcher', { runId, next: { text: 'late' } })).toMatchObject({ ok: false, reason: 'not-running' });
  });

  it('V16 follows what is still open: question, wait, or nothing; holds with no end do not expire', async () => {
    const h = await boot();
    const a = await toAsking(h);
    await ok(tr(h, a.id, 'hold', 'user', { reason: 'r' }));
    await ok(tr(h, a.id, 'resume', 'user'));
    expect(await get(h, a.id)).toMatchObject({ state: 'running', runId: null });
    const t = await mk(h);
    await ok(tr(h, t.id, 'hold', 'user', { reason: 'r' }));
    expect(await tr(h, t.id, 'hold-expired', 'dispatcher')).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    expect(await tr(h, t.id, 'resume', 'dispatcher')).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    expect(await tr(h, (await mk(h)).id, 'resume', 'user')).toMatchObject({ ok: false, reason: 'not-held' });
  });

  it('V17 needs a reason; a judgment run cannot close a task that has an open question, but the user can', async () => {
    const h = await boot();
    const a = await toAsking(h);
    expect(await tr(h, a.id, 'close', 'user', {})).toMatchObject({ ok: false, reason: 'evidence-invalid:reason' });
    expect(await tr(h, a.id, 'close', 'judgment', { reason: 'r' })).toMatchObject({ ok: false, reason: 'open-ask-user-only' });
    await ok(tr(h, a.id, 'close', 'user', { reason: 'r' }));
    expect(await h.c.asks({ taskId: a.id })).toMatchObject([{ status: 'cancelled' }]);
    expect(await tr(h, a.id, 'close', 'user', { reason: 'r' })).toMatchObject({ ok: false, reason: 'already-done' });
  });

  it('V17 of a running task asks the dispatcher to cancel its run', async () => {
    const h = await boot();
    const { id, runId } = await running(h);
    await ok(tr(h, id, 'close', 'judgment', { reason: 'obsolete' }));
    const events = await h.c.events({ afterSeq: 0, limit: 100 });
    expect(events.find((e) => e.type === 'task.run-cancel-requested')?.payload).toMatchObject({ runId });
  });

  it('V18: only a user post (with words) or the task\'s own tracker reopens a task', async () => {
    const h = await boot();
    const t = await mk(h);
    await ok(tr(h, t.id, 'close', 'user', { reason: 'r' }));
    expect(await tr(h, t.id, 'reopen', 'user', {})).toMatchObject({ ok: false, reason: 'evidence-invalid:text' });
    expect(await tr(h, t.id, 'reopen', 'judgment', { text: 'x' })).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    expect(await tr(h, t.id, 'reopen', 'dispatcher', { text: 'x' })).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    const x = await mk(h, { actor: 'tracker:jira', origin: 'tracker:jira' });
    await ok(tr(h, x.id, 'close', 'tracker:jira', { reason: 'closed outside' }));
    expect(await tr(h, x.id, 'reopen', 'tracker:other', { version: '3' })).toMatchObject({ ok: false, reason: 'wrong-tracker' });
    expect(await tr(h, x.id, 'reopen', 'tracker:jira', {})).toMatchObject({ ok: false, reason: 'evidence-invalid:version' });
    await ok(tr(h, x.id, 'reopen', 'tracker:jira', { version: '3' }));
    expect((await get(h, x.id)).state).toBe('ready');
  });

  it('V21 refuses cycles, self, unknown ids, done and running tasks, and an emptied list under a task wait', async () => {
    const h = await boot();
    const a = await mk(h);
    const b = await mk(h, { blockedBy: [a.id] });
    const set = async (id: string, blockedBy: string[], actor = 'user') => h.c.setBlockedBy({ commandId: h.cid(), taskId: id, rev: (await get(h, id)).rev, actor, blockedBy });
    expect(await set(a.id, [b.id])).toMatchObject({ ok: false, reason: 'blockedBy-cycle' });
    expect(await set(a.id, [a.id])).toMatchObject({ ok: false, reason: 'blockedBy-self' });
    expect(await set(a.id, ['nope'])).toMatchObject({ ok: false, reason: 'blockedBy-unknown' });
    expect(await set(a.id, [], 'dispatcher')).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    const runId = await start(h, a.id);
    expect(await set(a.id, [])).toMatchObject({ ok: false, reason: 'running-task' });
    await ok(tr(h, a.id, 'run-end:result', 'dispatcher', { runId, artifactId: await artifact(h, a.id, 'result'), resultKind: 'done' }));
    expect(await set(a.id, [])).toMatchObject({ ok: false, reason: 'done-task' });
    const rb = await start(h, b.id);
    await ok(tr(h, b.id, 'run-end:wait', 'dispatcher', { runId: rb, wait: { kind: 'task', on: { mode: 'all' }, until: h.iso(HOUR) } }));
    expect(await set(b.id, [])).toMatchObject({ ok: false, reason: 'task-wait-needs-blockedBy' });
    // blockedBy survives every other transition
    await ok(tr(h, b.id, 'hold', 'user', { reason: 'r' }));
    await ok(tr(h, b.id, 'resume', 'user'));
    expect((await get(h, b.id)).blockedBy).toEqual([a.id]);
  });

  it('V22 changes only the external fields, only by the task\'s tracker, and never the rev (I8)', async () => {
    const h = await boot();
    const local = await mk(h);
    const ext = await mk(h, { actor: 'tracker:jira', origin: 'tracker:jira' });
    const sync = (taskId: string, actor: string, fields: Record<string, unknown>) => h.c.syncUpdate({ commandId: h.cid(), taskId, actor, fields: fields as never });
    expect(await sync(local.id, 'tracker:jira', { title: 'x' })).toMatchObject({ ok: false, reason: 'not-external' });
    expect(await sync(ext.id, 'tracker:other', { title: 'x' })).toMatchObject({ ok: false, reason: 'wrong-tracker' });
    expect(await sync(ext.id, 'user', { title: 'x' })).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    await expect(sync(ext.id, 'tracker:jira', { state: 'done' })).rejects.toThrow();
    // a running run's result is not discarded by a title change
    const runId = await start(h, ext.id);
    await ok(sync(ext.id, 'tracker:jira', { title: 'renamed mid-run' }));
    await ok(tr(h, ext.id, 'run-end:result', 'dispatcher', { runId, artifactId: await artifact(h, ext.id, 'result'), resultKind: 'done' }));
  });

  it('refuses an actor outside the row\'s actor list for every event', async () => {
    const h = await boot();
    const t = await mk(h);
    expect(await tr(h, t.id, 'run-start', 'user', { runId: 'r' })).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    expect(await tr(h, t.id, 'promote', 'stranger')).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    expect(await tr(h, t.id, 'hold', 'tracker:jira', { reason: 'x' })).toMatchObject({ ok: true });
  });

  it('records a rejected transition as a failure trace and writes no transition row', async () => {
    const h = await boot();
    const t = await mk(h);
    const before = (await h.c.transitions({ taskId: t.id })).length;
    await tr(h, t.id, 'run-end:next', 'dispatcher', { runId: 'r', next: { text: 'x' } });
    expect((await h.c.transitions({ taskId: t.id })).length).toBe(before);
    const rejected = (await h.c.traceOutbox({ afterSeq: 0, limit: 100 })).filter((e) => e.name === 'ledger.transition.rejected' && e.taskId === t.id);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ kind: 'failure', reason: 'not-running' });
  });
});

describe('held and waiting, stage W1 (held-and-waiting.md)', () => {
  const lastEvidence = async (h: H, id: string) => (await h.c.transitions({ taskId: id })).at(-1)!.evidence as Record<string, unknown>;

  it('V15 takes a reason and a decider, refuses an end time and a bad decider, and code may not hold', async () => {
    const h = await boot();
    const t = await mk(h);
    expect(await tr(h, t.id, 'hold', 'user', { reason: 'r', until: h.iso(HOUR) })).toMatchObject({ ok: false, reason: 'hold-until-removed' });
    expect(await tr(h, t.id, 'hold', 'user', { reason: 'r', decider: 'person:two words' })).toMatchObject({ ok: false, reason: 'evidence-invalid:decider' });
    expect(await tr(h, t.id, 'hold', 'user', { reason: 'x'.repeat(501) })).toMatchObject({ ok: false, reason: 'evidence-invalid:reason' });
    expect(await tr(h, t.id, 'hold', 'dispatcher', { reason: 'start-failed' })).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    await ok(tr(h, t.id, 'hold', 'user', { reason: 'r', until: null }));
    expect((await h.c.holds({ limit: 10, taskId: t.id })).rows[0]).toMatchObject({ decider: 'owner', reason: 'r' });
    const events = await h.c.events({ afterSeq: 0, limit: 100 });
    expect(events.find((e) => e.type === 'task.held')?.payload).toMatchObject({ reason: 'r', decider: 'owner' });
    for (const decider of ['owner', 'person:mina', 'session:0b1c2d3e-aaaa']) {
      const u = await mk(h);
      await ok(tr(h, u.id, 'hold', 'coordinator:c1', { reason: 'r', decider }));
      expect((await h.c.holds({ limit: 10, taskId: u.id })).rows[0]).toMatchObject({ decider, heldBy: 'coordinator' });
    }
  });

  it('V16: the owner, a coordinator or the decider session resumes; another session or a judgment run is refused', async () => {
    const h = await boot();
    const t = await mk(h);
    await ok(tr(h, t.id, 'hold', 'user', { reason: 'r', decider: 'session:s-1' }));
    expect(await tr(h, t.id, 'resume', 'session:s-2')).toMatchObject({ ok: false, reason: 'not-decider' });
    expect(await tr(h, t.id, 'resume', 'declared:s-1')).toMatchObject({ ok: false, reason: 'not-decider' });
    expect(await tr(h, t.id, 'resume', 'judgment')).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    await ok(tr(h, t.id, 'resume', 'session:s-1'));
    expect(await get(h, t.id)).toMatchObject({ state: 'ready' });
    const p = await mk(h);
    await ok(tr(h, p.id, 'hold', 'user', { reason: 'r', decider: 'person:mina' }));
    expect(await tr(h, p.id, 'resume', 'session:s-1')).toMatchObject({ ok: false, reason: 'not-decider' });
    await ok(tr(h, p.id, 'resume', 'coordinator:c1'));
    const o = await mk(h);
    await ok(tr(h, o.id, 'hold', 'user', { reason: 'r' }));
    expect(await tr(h, o.id, 'resume', 'session:s-1')).toMatchObject({ ok: false, reason: 'not-decider' });
    await ok(tr(h, o.id, 'resume', 'user'));
    expect(await tr(h, o.id, 'hold-expired', 'dispatcher')).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
  });

  it('rule X: a resume or a met wait with an unfinished predecessor waits for it instead of going to ready', async () => {
    const h = await boot();
    const before = await mk(h);
    const t = await mk(h, { blockedBy: [before.id] });
    await ok(tr(h, t.id, 'hold', 'user', { reason: 'r' }));
    const r = await ok(tr(h, t.id, 'resume', 'user'));
    expect(r.state).toBe('waiting');
    expect((await h.c.transitions({ taskId: t.id })).at(-1)).toMatchObject({ rule: 'V16', to: 'waiting' });
    expect((await h.c.waits({ taskId: t.id, open: true }))[0]).toMatchObject({ kind: 'task', on: { mode: 'all' }, onExpire: 'recheck_extend' });
    // the predecessor finishes: V12 releases the task wait to ready
    await ok(tr(h, before.id, 'close', 'user', { reason: 'done' }));
    const w = (await h.c.waits({ taskId: t.id, open: true }))[0]!;
    await ok(tr(h, t.id, 'wait-met', 'dispatcher', { waitId: w.id }));
    expect(await get(h, t.id)).toMatchObject({ state: 'ready' });
    // a time wait met while a predecessor is still open goes to a task wait
    const other = await mk(h);
    const u = await mk(h, { blockedBy: [other.id] });
    const runId = await start(h, u.id);
    await ok(tr(h, u.id, 'run-end:wait', 'dispatcher', { runId, wait: { kind: 'time', on: { at: h.iso(MIN) }, label: 'later' } }));
    h.clock.advance(MIN);
    const tw = (await h.c.waits({ taskId: u.id, open: true }))[0]!;
    const m = await ok(tr(h, u.id, 'wait-met', 'dispatcher', { waitId: tw.id }));
    expect(m.state).toBe('waiting');
    expect((await h.c.waits({ taskId: u.id, open: true }))[0]).toMatchObject({ kind: 'task' });
  });

  it('rule X leaves a met `any` task wait alone: one finished predecessor is enough', async () => {
    const h = await boot();
    const a = await mk(h);
    const b = await mk(h);
    const t = await mk(h, { blockedBy: [a.id, b.id] });
    const runId = await start(h, t.id);
    await ok(tr(h, t.id, 'run-end:wait', 'dispatcher', { runId, wait: { kind: 'task', on: { mode: 'any' }, until: h.iso(HOUR), label: 'either' } }));
    await ok(tr(h, a.id, 'close', 'user', { reason: 'done' }));
    const w = (await h.c.waits({ taskId: t.id, open: true }))[0]!;
    expect(await ok(tr(h, t.id, 'wait-met', 'dispatcher', { waitId: w.id }))).toMatchObject({ state: 'ready' });
  });

  it('V14 hold writes the reason and the decider; V11 from ready on start failures needs a ready task', async () => {
    const h = await boot();
    const e = await (async () => {
      const w = await toWaiting(h, {}, { onExpire: 'escalate_user' });
      h.clock.advance(31 * MIN);
      const r = await ok(tr(h, w.id, 'wait-expired', 'dispatcher', { waitId: w.waitId }));
      return { id: w.id, askId: r.askId as string };
    })();
    const ask = (await h.c.asks({ taskId: e.id, status: 'open' }))[0]!;
    await ok(tr(h, e.id, 'answer', 'user', { askId: e.askId, answer: { choice: 'hold' } }));
    expect(await lastEvidence(h, e.id)).toMatchObject({ reason: `answer to ${ask.subject}`, decider: 'owner' });
    expect((await h.c.holds({ limit: 10, taskId: e.id })).rows[0]).toMatchObject({ reason: `answer to ${ask.subject}`, decider: 'owner' });
    expect(await tr(h, e.id, 'start-failed', 'dispatcher', { failures: 3 })).toMatchObject({ ok: false, reason: 'not-ready' });
    const t = await mk(h);
    expect(await tr(h, t.id, 'start-failed', 'user', { failures: 3 })).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    // a second V11 after a judgment met sends it back opens a new judgment wait
    await ok(tr(h, t.id, 'start-failed', 'dispatcher', { failures: 3 }));
    const j = (await h.c.waits({ taskId: t.id, open: true }))[0]!;
    await ok(tr(h, t.id, 'resolve-judgment', 'judgment', { waitId: j.id, verdict: 'met' }));
    await ok(tr(h, t.id, 'start-failed', 'dispatcher', { failures: 3 }));
    const again = await h.c.waits({ taskId: t.id, open: true });
    expect(again).toHaveLength(1);
    expect(again[0]!.id).not.toBe(j.id);
  });

  it('stateLabels gives the one wording of every waiting and held task', async () => {
    const h = await boot();
    const before = await mk(h);
    const t = await mk(h, { blockedBy: [before.id] });
    await ok(tr(h, t.id, 'hold', 'user', { reason: 'r' }));
    await ok(tr(h, t.id, 'resume', 'user'));
    const held = await mk(h);
    await ok(tr(h, held.id, 'hold', 'user', { reason: 'waits for the editor', decider: 'person:mina' }));
    const rows = await h.c.stateLabels({});
    expect(rows.find((r) => r.taskId === t.id)).toMatchObject({ state: 'waiting', words: { key: 'waiting \u2014 {what}', vals: { what: { say: { key: 'until {task} is done', vals: { task: formatTaskId(before.id) } } } } } });
    expect(rows.find((r) => r.taskId === held.id)).toMatchObject({ state: 'held', text: 'held \u2014 decider: mina \u2014 waits for the editor' });
    expect(await h.c.stateLabels({ taskIds: [held.id] })).toHaveLength(1);
  });

  it('review fixes: a wake on a held task needs the resume rule; a judgment run cannot set a hold end; an `any` composite wait does not skip rule X', async () => {
    const h = await boot();
    const t = await mk(h);
    await ok(tr(h, t.id, 'hold', 'user', { reason: 'r', decider: 'person:mina' }));
    expect(await h.c.setWake({ commandId: h.cid(), taskId: t.id, actor: 'session:s-9', at: h.iso(HOUR) } as never)).toMatchObject({ ok: false, reason: 'not-decider' });
    expect(await h.c.setWake({ commandId: h.cid(), taskId: t.id, actor: 'judgment', at: h.iso(HOUR) } as never)).toMatchObject({ ok: false, reason: 'not-decider' });
    await ok(h.c.setWake({ commandId: h.cid(), taskId: t.id, actor: 'coordinator:c1', at: h.iso(HOUR) } as never));
    const u = await mk(h);
    const res = await h.c.applyJudgment({ commandId: h.cid(), site: 'thread', actions: [{ op: 'hold', taskId: u.id, rev: u.rev, reason: 'r', until: h.iso(HOUR) }] } as never);
    expect(res.results[0]).toMatchObject({ ok: false, reason: 'hold-until-removed' });
    const other = await mk(h);
    const v = await mk(h, { blockedBy: [other.id] });
    const runId = await start(h, v.id);
    const wait = { kind: 'composite', on: { mode: 'any', parts: [{ kind: 'time', on: { at: h.iso(MIN) } }, { kind: 'task', on: { mode: 'all' } }] }, until: h.iso(HOUR), label: 'either' };
    await ok(tr(h, v.id, 'run-end:wait', 'dispatcher', { runId, wait }));
    h.clock.advance(MIN);
    const w = (await h.c.waits({ taskId: v.id, open: true }))[0]!;
    expect(await ok(tr(h, v.id, 'wait-met', 'dispatcher', { waitId: w.id }))).toMatchObject({ state: 'waiting' });
  });

  it('rule X on a judgment verdict met (V12j) with an unfinished predecessor', async () => {
    const h = await boot();
    const other = await mk(h);
    const t = await mk(h, { blockedBy: [other.id] });
    await ok(tr(h, t.id, 'start-failed', 'dispatcher', { failures: 3 }));
    const j = (await h.c.waits({ taskId: t.id, open: true }))[0]!;
    expect(await ok(tr(h, t.id, 'resolve-judgment', 'judgment', { waitId: j.id, verdict: 'met' }))).toMatchObject({ state: 'waiting' });
    expect((await h.c.waits({ taskId: t.id, open: true }))[0]).toMatchObject({ kind: 'task' });
  });
});
