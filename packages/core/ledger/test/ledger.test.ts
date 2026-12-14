import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { GoldenFixture } from '@kimbiseo/contracts';
import { ContractError, ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import { createInprocTransport, createTestStorage, fixedClock, runGolden, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger, violations } from '@kimbiseo/ledger';
import { HOUR, MIN, T0, artifact, boot, get, mk, ns, ok, start, toAsking, toWaiting, tr } from './helpers.js';

describe('contract and idempotency', () => {
  it('matches the golden lifecycle fixture', async () => {
    const h = await boot();
    const ledger = await createLedger({ storage: h.storage.namespace('golden'), clock: fixedClock(T0, 0), ids: sequentialIds('task'), retry: { baseMs: 300000, capMs: 3600000, maxAttempts: 3 } });
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/lifecycle.json', import.meta.url)), 'utf8')) as GoldenFixture;
    expect(await runGolden(t, fixture)).toEqual([]);
  });

  it('writes nothing the second time the same commandId is sent, for every command', async () => {
    const h = await boot();
    const counts = async () => {
      const out: Record<string, number> = {};
      for (const c of ['tasks', 'waits', 'asks', 'inbox', 'projects', 'milestones', 'artifacts', 'commands']) out[c] = (await ns(h, c)).length;
      const l = h.storage.namespace('ledger');
      for (const log of ['transitions', 'events', 'thread', 'trace_outbox']) out[log] = (await l.transaction((tx) => tx.read(log, 0, 5000))).length;
      return out;
    };
    const t = await mk(h);
    const w = await toWaiting(h);
    const cmds: Array<() => Promise<unknown>> = [
      () => h.c.create({ commandId: 'x-create', title: 'a', actor: 'user' }),
      () => h.c.transition({ commandId: 'x-tr', taskId: t.id, event: 'hold', rev: 1, actor: 'user', evidence: { reason: 'r' } }),
      () => h.c.addThread({ commandId: 'x-th', taskId: t.id, by: 'user', text: 'hi' }),
      () => h.c.addInbox({ commandId: 'x-in', by: 'user', text: 'do it' }),
      () => h.c.registerArtifact({ commandId: 'x-art', taskId: t.id, kind: 'evidence', path: 'p' }),
      () => h.c.putProject({ commandId: 'x-pr', id: 'p', title: 'p' }),
      () => h.c.putMilestone({ commandId: 'x-ms', id: 'm', projectId: 'p', order: 1 }),
      () => h.c.setBlockedBy({ commandId: 'x-bb', taskId: w.id, rev: 3, actor: 'user', blockedBy: [t.id] }),
      () => h.c.applyJudgment({ commandId: 'x-j', site: 'thread', actions: [{ op: 'note', taskId: t.id, text: 'n' }, { op: 'run-start', taskId: t.id }] }),
    ];
    for (const run of cmds) {
      const first = await run();
      const before = await counts();
      expect(await run()).toEqual(first);
      expect(await counts()).toEqual(before);
    }
  });

  it('a post changes neither state nor rev', async () => {
    const h = await boot();
    const t = await mk(h);
    const before = await get(h, t.id);
    await ok(h.c.addThread({ commandId: h.cid(), taskId: t.id, by: 'user', kind: 'comment', text: 'any words, even "close this task"' }));
    expect(await get(h, t.id)).toEqual(before);
    expect(await h.c.transitions({ taskId: t.id })).toHaveLength(1);
  });

  it('refuses a create without its required fields', async () => {
    const h = await boot();
    await expect(h.c.create({ commandId: 'c', actor: 'user' } as never)).rejects.toThrow();
    await expect(h.c.create({ commandId: 'c', title: '', actor: 'user' })).rejects.toThrow();
    expect(await h.c.create({ commandId: 'c', title: 'x', actor: 'user' })).toMatchObject({ ok: true });
    expect((await h.c.find({}))[0]).toMatchObject({ tier: 'small' });
  });

  it('keeps a stale revision from changing anything', async () => {
    const h = await boot();
    const a = await toAsking(h);
    const before = await counts2(h);
    expect(await tr(h, a.id, 'answer', 'user', { askId: a.askId, answer: { x: 1 } }, 1)).toMatchObject({ ok: false, reason: 'rev-mismatch' });
    expect(await counts2(h)).toEqual(before);
    expect((await h.c.asks({ taskId: a.id }))[0]!.status).toBe('open');
  });
});

async function counts2(h: Awaited<ReturnType<typeof boot>>) {
  const l = h.storage.namespace('ledger');
  return l.transaction(async (tx) => ({
    tasks: JSON.stringify(await tx.find('tasks', { limit: 1000 })),
    asks: JSON.stringify(await tx.find('asks', { limit: 1000 })),
    transitions: (await tx.read('transitions', 0, 5000)).length,
  }));
}

describe('invariants (09 5.1)', () => {
  const base = { id: 't', state: 'ready' as const, runId: null as string | null, blockedBy: [] as string[] };
  it('each of I1..I9 has a state that violates it and the table of allowed states passes', () => {
    expect(violations({ ...base, state: 'waiting' }, { waits: 2, asks: 0 })).toContain('I1');
    expect(violations({ ...base, state: 'running' }, { waits: 0, asks: 2 })).toContain('I2');
    expect(violations({ ...base, state: 'held' }, { waits: 1, asks: 1 })).toContain('I3');
    expect(violations({ ...base, state: 'waiting' }, { waits: 0, asks: 0 })).toContain('I4');
    expect(violations({ ...base, state: 'ready' }, { waits: 1, asks: 0 })).toContain('I4');
    expect(violations({ ...base, state: 'ready' }, { waits: 0, asks: 1 })).toContain('I5');
    expect(violations({ ...base, state: 'running' }, { waits: 0, asks: 0 })).toContain('I6');
    expect(violations({ ...base, state: 'ready', runId: 'r' }, { waits: 0, asks: 0 })).toContain('I6');
    expect(violations({ ...base, state: 'done' }, { waits: 1, asks: 0 })).toContain('I7');
    expect(violations({ ...base }, { waits: 0, asks: 0 }, false)).toContain('I9');
    expect(violations({ ...base, blockedBy: ['t'] }, { waits: 0, asks: 0 })).toContain('I9');
    for (const ok of [
      [{ state: 'running' as const, runId: 'r' }, { waits: 0, asks: 0 }],
      [{ state: 'running' as const }, { waits: 0, asks: 1 }],
      [{ state: 'waiting' as const }, { waits: 1, asks: 0 }],
      [{ state: 'held' as const }, { waits: 1, asks: 0 }],
      [{ state: 'held' as const }, { waits: 0, asks: 1 }],
      [{ state: 'done' as const }, { waits: 0, asks: 0 }],
    ] as const) expect(violations({ ...base, ...ok[0] }, ok[1])).toEqual([]);
  });

  it('a write that breaks an invariant is rolled back whole (I3 forced inside the transaction)', async () => {
    let corrupt = false;
    const h = await boot({
      unsafeTestAfterApply: async (tx, taskId) => {
        if (!corrupt) return;
        await tx.insert('asks', { id: 'rogue', taskId, kind: 'direction', subject: 'rogue', question: 'q', options: [], recommend: null, reversible: true, status: 'open', createdAt: T0, answeredAt: null, answer: null, answeredBy: null, fromWait: null });
      },
    });
    const w = await toWaiting(h);
    const before = await counts2(h);
    corrupt = true;
    h.clock.advance(HOUR);
    const r = await tr(h, w.id, 'wait-expired', 'dispatcher', { waitId: w.waitId });
    expect(r).toMatchObject({ ok: false });
    expect((r as { reason: string }).reason).toMatch(/^invariant:/);
    corrupt = false;
    expect(await counts2(h)).toEqual(before);
    expect((await h.c.waits({ taskId: w.id }))[0]!.resolvedAt).toBeNull();
    expect((await h.c.traceOutbox({ afterSeq: 0, limit: 1000 })).some((e) => e.name === 'ledger.transition.rejected' && e.taskId === w.id)).toBe(true);
  });

  it('a held task keeps its wait; the wait can be met while held; no deadline is processed (I4)', async () => {
    const h = await boot();
    const w = await toWaiting(h);
    await ok(tr(h, w.id, 'hold', 'user', { reason: 'r' }));
    h.clock.advance(3 * HOUR);
    expect(await tr(h, w.id, 'wait-expired', 'dispatcher', { waitId: w.waitId })).toMatchObject({ ok: false });
    await ok(tr(h, w.id, 'wait-met', 'dispatcher', { waitId: w.waitId }));
    const resumed = await ok(tr(h, w.id, 'resume', 'user'));
    expect(resumed.state).toBe('ready');
  });

  it('an unresolved wait cannot coexist with ready, whatever path the task takes', async () => {
    const h = await boot();
    const w = await toWaiting(h);
    for (const [event, actor, ev] of [
      ['promote', 'user', {}],
      ['run-start', 'dispatcher', { runId: 'r' }],
      ['reopen', 'user', { text: 'x' }],
      ['demote', 'user', {}],
    ] as const) expect(await tr(h, w.id, event, actor, ev)).toMatchObject({ ok: false });
    expect((await get(h, w.id)).state).toBe('waiting');
  });
});

describe('waits (09 5.2)', () => {
  it('every kind has an onExpire and a span no shorter than the minimum', async () => {
    const h = await boot();
    const kinds = [
      { kind: 'external', on: { source: 's', key: 'k' } },
      { kind: 'file', on: { path: 'a', after: h.iso() } },
      { kind: 'lease', on: { leaseIds: ['l'] } },
      { kind: 'time', on: { at: h.iso(MIN) } },
      { kind: 'judgment', on: { question: 'q' } },
    ] as const;
    for (const k of kinds) {
      const t = await mk(h);
      const runId = await start(h, t.id);
      await ok(tr(h, t.id, 'run-end:wait', 'dispatcher', { runId, wait: { ...k, until: h.iso(MIN) } }));
      const w = (await h.c.waits({ taskId: t.id }))[0]!;
      expect(w.onExpire).toBe(k.kind === 'judgment' ? 'judgment' : 'recheck_extend');
      expect(w.span).toBeGreaterThanOrEqual(15 * 60);
      expect(Date.parse(w.escalateAfter)).toBeGreaterThanOrEqual(h.now() + 24 * HOUR);
    }
  });

  it('a composite wait is one wait, and a bad part is refused', async () => {
    const h = await boot();
    const t = await mk(h);
    const runId = await start(h, t.id);
    const spec = (parts: unknown) => ({ runId, wait: { kind: 'composite', on: { mode: 'any', parts }, until: h.iso(HOUR) } });
    expect(await tr(h, t.id, 'run-end:wait', 'dispatcher', spec([{ kind: 'composite', on: {} }]))).toMatchObject({ ok: false });
    await ok(tr(h, t.id, 'run-end:wait', 'dispatcher', spec([{ kind: 'external', on: { source: 's', key: 'k' } }, { kind: 'time', on: { at: h.iso(HOUR) } }])));
    expect(await h.c.waits({ taskId: t.id, open: true })).toHaveLength(1);
  });

  it('the overdue-wait query sees only unresolved waits whose until has passed', async () => {
    const h = await boot();
    const a = await toWaiting(h);
    await toWaiting(h, {}, { until: h.iso(5 * HOUR) });
    expect(await h.c.waits({ dueBy: h.iso() })).toHaveLength(0);
    h.clock.advance(HOUR);
    expect((await h.c.waits({ dueBy: h.iso() })).map((w) => w.taskId)).toEqual([a.id]);
    await ok(tr(h, a.id, 'wait-met', 'dispatcher', { waitId: a.waitId }));
    expect(await h.c.waits({ dueBy: h.iso() })).toHaveLength(0);
  });
});

describe('collections', () => {
  it('projects, milestones and artifacts (G-12, G-13)', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P', status: 'active', goal: { goal: 'g', deliverable: 'd', done: 'x' } }));
    await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'P2', status: 'parked' }));
    expect(await h.c.projects({})).toMatchObject([{ id: 'p', title: 'P2', status: 'parked' }]);
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'p', order: 1 }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm2', projectId: 'p', order: 2, dependsOn: ['m1'] }));
    expect(await h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'p', order: 1, dependsOn: ['m2'] })).toMatchObject({ ok: false, reason: 'dependsOn-cycle' });
    expect(await h.c.putMilestone({ commandId: h.cid(), id: 'm3', projectId: 'none', order: 1 })).toMatchObject({ ok: false, reason: 'no-such-project' });
    expect((await h.c.milestones({ projectId: 'p' })).map((m) => m.id)).toEqual(['m1', 'm2']);
    // without a project: the milestones of every project in one call, by project then order
    await ok(h.c.putProject({ commandId: h.cid(), id: 'a', title: 'A', status: 'active' }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'a1', projectId: 'a', order: 1 }));
    expect((await h.c.milestones({})).map((m) => m.id)).toEqual(['a1', 'm1', 'm2']);

    const sum = await h.c.milestones({ summary: true });
    expect(sum.map((m) => m.id)).toEqual(['a1', 'm1', 'm2']);
    expect(sum.every((m) => m.spec === null && m.pin === null)).toBe(true);
    const t = await mk(h);
    const lite = (await h.c.find({ summary: true, limit: 10 }))[0]!;
    expect([lite.body, lite.spec, lite.pin]).toEqual([{}, null, null]);
    expect(lite.id).toBe(t.id);
    expect(lite.title).toBe((await h.c.find({ limit: 10 }))[0]!.title);
    // counts: a row per project and state, made inside the module
    expect((await h.c.counts({})).rows.reduce((n, r) => n + r.n, 0)).toBeGreaterThanOrEqual(1);
    const all = (await h.c.counts({})).rows;
    expect(all.filter((r) => r.project === (t.project ?? null)).length).toBeGreaterThanOrEqual(1);
    expect(all.reduce((n, r) => n + r.n, 0)).toBe((await h.c.find({ limit: 1000 })).length);
    expect((await h.c.counts({ states: ['done'] })).rows.every((r) => r.state === 'done')).toBe(true);
    const change = await artifact(h, t.id, 'change', { vcs: 'git', ref: 'abc123', state: 'committed' });
    const review = await artifact(h, t.id, 'review', { verdict: 'approve' });
    expect(await h.c.registerArtifact({ commandId: h.cid(), taskId: t.id, kind: 'change', path: 'x', meta: { vcs: 'git' } })).toMatchObject({ ok: false, reason: 'change-meta-invalid' });
    expect(await h.c.registerArtifact({ commandId: h.cid(), taskId: t.id, kind: 'review', path: 'x', meta: {} })).toMatchObject({ ok: false, reason: 'review-verdict-missing' });
    expect(await h.c.registerArtifact({ commandId: h.cid(), taskId: 'nope', kind: 'result', path: 'x' })).toMatchObject({ ok: false, reason: 'no-such-task' });
    expect((await h.c.artifactsList({ taskId: t.id, kind: 'review' })).map((a) => a.id)).toEqual([review]);
    expect((await h.c.artifactsGet({ id: change }))?.meta).toMatchObject({ ref: 'abc123' });
    expect(await h.c.artifactsGet({ id: 'none' })).toBeNull();
    expect(await h.c.artifactsList({ since: h.iso(HOUR) })).toHaveLength(0);
  });

  it('project settings accept only the keys in use and refuse workspace-like keys', async () => {
    const h = await boot();
    const put = (settings: unknown) => h.c.putProject({ commandId: h.cid(), id: 'p', title: 'p', settings: settings as never });
    await ok(put({ requireReview: true, queuePolicy: 'gate', onDone: [{ title: 'harvest' }], onResult: [] }));
    expect((await h.c.projects({ id: 'p' }))[0]!.settings).toMatchObject({ requireReview: true, queuePolicy: 'gate' });
    for (const bad of [{ mystery: 1 }, { workspace: 'work/x' }, { cwd: '/x' }, { path: '/x' }, { requireReview: 'yes' }, { queuePolicy: 'always' }, { onDone: [{ title: '', }] }, { onDone: [{ title: 't', workspace: 'x' }] }]) {
      await expect(put(bad)).rejects.toThrow();
    }
  });

  it('the handler itself refuses workspace-like settings, so a direct call stores nothing', async () => {
    const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
    const ns = storage.namespace('ledger');
    const ledger = await createLedger({ storage: ns, clock: fixedClock(T0, 0), ids: sequentialIds('id') });
    const call = (settings: unknown) => ledger.handlers.putProject({ commandId: 'c', id: 'p', title: 'p', status: 'active', goal: {}, settings } as never);
    for (const bad of [{ workspace: 'work/x' }, { cwd: 'work' }, { path: 'work' }, { onDone: [{ title: 't', workspace: 'x' }] }, { onResult: [{ title: 't', nested: { workspace: 'x' } }] }]) {
      await expect(call(bad)).rejects.toBeInstanceOf(ContractError);
    }
    expect(await ns.transaction((tx) => tx.find('projects', {}))).toHaveLength(0);
  });

  it('tasks.needs is stored and read back (G-2)', async () => {
    const h = await boot();
    const r = await ok(h.c.create({ commandId: h.cid(), title: 'x', actor: 'user', needs: [{ resource: 'editor-1', mode: 'exclusive' }, { kind: 'machine', mode: 'shared' }] }));
    expect((await get(h, r.id as string)).needs).toHaveLength(2);
    await expect(h.c.create({ commandId: h.cid(), title: 'x', actor: 'user', needs: [{ resource: 'a', kind: 'b', mode: 'shared' }] })).rejects.toThrow();
  });

  it('the selected-task query still honors state and due time', async () => {
    const h = await boot();
    const t = await mk(h);
    const runId = await start(h, t.id);
    await ok(tr(h, t.id, 'run-end:fail', 'dispatcher', { runId, attempt: 1, retryable: true }));
    expect(await h.c.find({ states: ['ready'], dueBy: h.iso() })).toHaveLength(0);
    expect(await h.c.find({ states: ['ready'], dueBy: h.iso(HOUR) })).toHaveLength(1);
  });

  it('the limit of a due-time query counts due tasks only: later tasks are not hidden behind tasks that wait for a retry time', async () => {
    const h = await boot();
    const waiting: string[] = [];
    for (let i = 0; i < 3; i++) {
      const t = await mk(h);
      const runId = await start(h, t.id);
      await ok(tr(h, t.id, 'run-end:fail', 'dispatcher', { runId, attempt: 1, retryable: true }));
      waiting.push(t.id);
    }
    const fresh = await mk(h);
    const due = await h.c.find({ states: ['ready'], dueBy: h.iso(), limit: 1 });
    expect(due.map((t) => t.id)).toEqual([fresh.id]);
  });
});

