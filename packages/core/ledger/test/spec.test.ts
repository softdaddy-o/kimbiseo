import { describe, expect, it } from 'vitest';
import type { Spec } from '@kimbiseo/contracts';
import { artifact, boot, get, mk, ns, ok, start, tr } from './helpers.js';
import type { H } from './helpers.js';

// SP1 (core-schema 5.3b): the tier of a task, the gate at V1-ready and V2 (SV9), `setSpec` (SV1, SV7), `setMilestone`, I10 and I11, the pins.

const fullSpec = (over: Partial<Spec> = {}): Spec => ({
  goal: 'retry a failed sync three times',
  detail: 'add a bounded retry to the sync job',
  successCriteria: [{ id: 'c1', text: 'a failed sync is retried', required: true, check: { kind: 'file', path: 'out/result.md', exists: true } }],
  exceptions: [{ id: 'x-other', when: { kind: 'other' }, action: 'hold', reversible: true }],
  output: { artifactKind: 'change' },
  budget: { maxTurns: 20, maxMinutes: 60 },
  ...over,
});

async function world(settings: Record<string, unknown> = {}) {
  const h = await boot();
  await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings }));
  await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1 }));
  return h;
}

const create = (h: H, over: Record<string, unknown> = {}) =>
  h.c.create({ commandId: h.cid(), title: 't', actor: 'user', project: 'alpha', ...over } as Parameters<H['c']['create']>[0]);

const events = async (h: H, type: string) => (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === type);

const setSpec = (h: H, ownerKind: 'task' | 'milestone', ownerId: string, spec: Spec, expectSpecRev: number, extra: Record<string, unknown> = {}) =>
  h.c.setSpec({ commandId: h.cid(), ownerKind, ownerId, spec, expectSpecRev, actor: 'user', ...extra } as Parameters<H['c']['setSpec']>[0]);

describe('the tier decides what a task needs', () => {
  it('a micro task is created from its title alone, in any state, and carries the defaults of a task before SP1', async () => {
    const h = await world();
    const a = await ok(create(h, { state: 'ready' }));
    expect(await get(h, a.id as string)).toMatchObject({ kind: 'default', milestone: null, spec: null, specRev: 0, specState: 'draft', pin: { defaultsRev: 0, templateRev: 1 } });
    expect(await h.c.spec({ taskId: a.id as string })).toMatchObject({ tier: 'micro', gate: { pass: true } });
  });

  it('a light task without a check gets the template check and one decision event', async () => {
    const h = await world();
    const r = await ok(create(h, { milestone: 'm1', kind: 'quick', spec: { goal: 'read the sync job' } }));
    const t = await get(h, r.id as string);
    expect(t.spec).toMatchObject({ goal: 'read the sync job', check: { kind: 'none' }, basis: { check: { source: 'ledger', ref: 'template:quick@1' } } });
    expect(await events(h, 'spec.template_check')).toHaveLength(1);
    expect(await h.c.spec({ taskId: t.id })).toMatchObject({ tier: 'light', gate: { pass: true }, effective: { goal: 'read the sync job' } });
  });

  it('a light task that gives its own check keeps it and writes no event', async () => {
    const h = await world();
    const r = await ok(create(h, { milestone: 'm1', spec: { goal: 'g', check: { kind: 'file', path: 'a', exists: true } } }));
    expect((await get(h, r.id as string)).spec?.check).toEqual({ kind: 'file', path: 'a', exists: true });
    expect(await events(h, 'spec.template_check')).toHaveLength(0);
  });

  it('a milestone of another project, or an unknown one, is refused and writes nothing', async () => {
    const h = await world();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'beta', title: 'Beta', status: 'active' }));
    expect(await create(h, { milestone: 'm1', project: 'beta' })).toMatchObject({ ok: false, reason: 'milestone-project-mismatch' });
    expect(await create(h, { milestone: 'nope' })).toMatchObject({ ok: false, reason: 'milestone-unknown' });
    expect(await h.c.find({})).toEqual([]);
  });

  it('a declared change or a registered change artifact does not make a task heavier: only a milestone does (SP1e)', async () => {
    const h = await world();
    const a = await ok(create(h, { spec: { output: { artifactKind: 'change' } } }));
    expect(await h.c.spec({ taskId: a.id as string })).toMatchObject({ tier: 'micro' });
    const m = await mk(h, { project: 'alpha' });
    await ok(h.c.registerArtifact({ commandId: h.cid(), taskId: m.id, kind: 'change', path: 'out/change.md', meta: { vcs: 'git', ref: 'abc', state: 'open' } }));
    expect(await h.c.spec({ taskId: m.id })).toMatchObject({ tier: 'micro' });
    const l = await ok(create(h, { milestone: 'm1', spec: { goal: 'g' } }));
    expect(await h.c.spec({ taskId: l.id as string })).toMatchObject({ tier: 'light' });
  });
});

describe('the gate at creation as ready and at promote (SV9)', () => {
  it('a task that declares a change starts ready and is promoted with no question and no approval (SP1e)', async () => {
    const h = await world();
    const r = await ok(create(h, { state: 'ready', spec: fullSpec() }));
    expect((await get(h, r.id as string)).state).toBe('ready');
    const t = await ok(create(h, { title: 'b', spec: fullSpec({ budget: undefined }) }));
    expect(await tr(h, t.id as string, 'promote', 'user')).toMatchObject({ ok: true, state: 'ready' });
    expect((await h.c.asks({})).filter((a) => a.kind === 'spec_gap')).toEqual([]);
  });

  it('the light task of a milestone passes at promote and gets its template check then, when it came without a goal-complete spec', async () => {
    const h = await world();
    const t = await ok(create(h, { milestone: 'm1', spec: { goal: 'g' } }));
    expect(await tr(h, t.id as string, 'promote', 'user')).toMatchObject({ ok: true, state: 'ready' });
    const noGoal = await ok(create(h, { title: 'no goal', milestone: 'm1' }));
    expect(await tr(h, noGoal.id as string, 'promote', 'user')).toMatchObject({ ok: false, reason: 'spec-missing:goal' });
  });

  it('a review check with no profile passes the gate of a task: the profile is the default review profile (#2169, #2171)', async () => {
    const h = await world();
    const t = await ok(create(h, { title: 'reviewed', milestone: 'm1', spec: { goal: 'g', check: { kind: 'review' } } }));
    expect(await tr(h, t.id as string, 'promote', 'user')).toMatchObject({ ok: true, state: 'ready' });
    const bad = await ok(create(h, { title: 'bad', milestone: 'm1', spec: { goal: 'g', check: { kind: 'command', cmd: '' } } }));
    expect(await tr(h, bad.id as string, 'promote', 'user')).toMatchObject({ ok: false, reason: 'spec-missing:check' });
  });

  describe('the goal of a task of a milestone is the goal it inherits (SV9, SP1e)', () => {
    // The sources, in order: the task's own spec.goal, the spec.goal of its milestone, the roadmap goal text of its milestone.
    const worldWith = async (ms: { text?: string; spec?: Spec }) => {
      const h = await boot();
      await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings: {} }));
      await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, ...(ms.text !== undefined ? { goal: { goal: ms.text } } : {}) }));
      if (ms.spec) await ok(setSpec(h, 'milestone', 'm1', ms.spec, 0));
      return h;
    };
    const promote = async (h: H, over: Record<string, unknown>) => {
      const t = await ok(create(h, { milestone: 'm1', ...over }));
      return { id: t.id as string, r: await tr(h, t.id as string, 'promote', 'user') };
    };
    const cases: Array<{ name: string; ms: { text?: string; spec?: Spec }; task: Record<string, unknown>; refused: string | null; goal?: string }> = [
      { name: 'roadmap goal text, task has no spec', ms: { text: 'ship the thing' }, task: {}, refused: null, goal: 'ship the thing' },
      { name: 'milestone spec goal, task has no spec', ms: { spec: fullSpec({ goal: 'from the spec' }) }, task: {}, refused: null, goal: 'from the spec' },
      { name: 'milestone spec goal beats the roadmap text', ms: { text: 'roadmap', spec: fullSpec({ goal: 'from the spec' }) }, task: {}, refused: null, goal: 'from the spec' },
      { name: 'the task goal beats the milestone', ms: { text: 'roadmap', spec: fullSpec({ goal: 'from the spec' }) }, task: { spec: { goal: 'own goal' } }, refused: null, goal: 'own goal' },
      { name: 'a blank own goal falls through to the milestone', ms: { text: 'roadmap' }, task: { spec: { goal: '   ' } }, refused: null, goal: 'roadmap' },
      { name: 'no goal anywhere is refused', ms: {}, task: {}, refused: 'spec-missing:goal' },
      { name: 'a blank roadmap text is no goal', ms: { text: '  ' }, task: {}, refused: 'spec-missing:goal' },
      { name: 'an inherited goal does not excuse a check with no arguments', ms: { text: 'roadmap' }, task: { spec: { check: { kind: 'command', cmd: '' } } }, refused: 'spec-missing:check' },
    ];
    for (const c of cases) {
      it(c.name, async () => {
        const h = await worldWith(c.ms);
        const { id, r } = await promote(h, c.task);
        if (c.refused) {
          expect(r).toMatchObject({ ok: false, reason: c.refused });
          expect(await get(h, id)).toMatchObject({ state: 'backlog' });
        } else {
          expect(r).toMatchObject({ ok: true, state: 'ready' });
          expect(await h.c.spec({ taskId: id })).toMatchObject({ tier: 'light', effective: { goal: c.goal }, gate: { pass: true } });
        }
      });
    }

    it('a goal that comes from the milestone writes nothing to the task; the template check enters through the effective specification', async () => {
      const h = await worldWith({ text: 'ship the thing' });
      const { id, r } = await promote(h, {});
      expect(r).toMatchObject({ ok: true });
      expect(await get(h, id)).toMatchObject({ spec: null });
      expect(await events(h, 'spec.template_check')).toEqual([]);
      const s = (await h.c.spec({ taskId: id }))!;
      expect(s.effective.successCriteria?.[0]).toMatchObject({ id: 'task', text: 'ship the thing', required: true });
      expect(s.effective.successCriteria?.[0]?.check).toBeDefined();
    });

    it('a task with its own goal and no check still gets the template check written, with its decision event (as before)', async () => {
      const h = await worldWith({ text: 'roadmap' });
      const { id, r } = await promote(h, { spec: { goal: 'own goal' } });
      expect(r).toMatchObject({ ok: true });
      expect((await get(h, id)).spec).toMatchObject({ goal: 'own goal', check: expect.anything() });
      expect((await events(h, 'spec.template_check')).length).toBe(1);
    });

    it('a micro task is not touched (no milestone, no goal needed)', async () => {
      const h = await worldWith({ text: 'roadmap' });
      const t = await ok(create(h, { title: 'plain' }));
      expect(await tr(h, t.id as string, 'promote', 'user')).toMatchObject({ ok: true, state: 'ready' });
      expect(await h.c.spec({ taskId: t.id as string })).toMatchObject({ tier: 'micro', gate: { pass: true } });
    });
  });

  it('a wake on a backlog task passes the V2 gate when it is set: a refused gate leaves the task in backlog with no wait', async () => {
    const h = await world();
    const noGoal = await ok(create(h, { title: 'no goal', milestone: 'm1' }));
    const id = noGoal.id as string;
    expect(await h.c.setWake({ commandId: h.cid(), taskId: id, actor: 'user', at: h.iso(60 * 60_000) })).toMatchObject({ ok: false, reason: 'spec-missing:goal' });
    expect(await get(h, id)).toMatchObject({ state: 'backlog' });
    expect(await h.c.waits({ taskId: id, open: true })).toHaveLength(0);
  });

  it('specGate=warn lets a failing light task through with one decision event, off lets it through with none', async () => {
    const warn = await world({ specGate: 'warn' });
    const a = await ok(create(warn, { milestone: 'm1' }));
    expect(await tr(warn, a.id as string, 'promote', 'user')).toMatchObject({ ok: true, state: 'ready' });
    expect(await events(warn, 'spec.gate_warned')).toHaveLength(1);
    expect((await events(warn, 'spec.gate_warned'))[0]?.payload).toMatchObject({ tier: 'light', missing: [{ path: 'goal' }] });
    const off = await world({ specGate: 'off' });
    const b = await ok(create(off, { milestone: 'm1' }));
    expect(await tr(off, b.id as string, 'promote', 'user')).toMatchObject({ ok: true });
    expect(await events(off, 'spec.gate_warned')).toHaveLength(0);
  });

  it('the gate never runs for an import', async () => {
    const h = await world();
    const r = await h.c.importTask({ commandId: h.cid(), source: 's', sourceId: '1', title: 'old', state: 'ready', createdAt: h.iso(), updatedAt: h.iso(), project: 'alpha' });
    expect(r).toMatchObject({ ok: true, state: 'ready' });
    expect(await get(h, (r as { id: string }).id)).toMatchObject({ kind: 'default', milestone: null, spec: null, specState: 'draft' });
  });

  it('a task of a milestone with a command check nobody owns is still a light task (the runner decides what a command may do)', async () => {
    const h = await world();
    await ok(setSpec(h, 'milestone', 'm1', fullSpec({ output: { artifactKind: 'report' } }), 0));
    const t = await ok(create(h, { milestone: 'm1', spec: { goal: 'g', check: { kind: 'command', cmd: 'npm test' } } }));
    expect(await h.c.spec({ taskId: t.id as string })).toMatchObject({ tier: 'light' });
    expect(await tr(h, t.id as string, 'promote', 'user')).toMatchObject({ ok: true });
  });
});

describe('setSpec (SV1, SV7)', () => {
  it('writes the specification, raises specRev once per change, and writes nothing for the same spec', async () => {
    const h = await world();
    const t = await ok(create(h, { spec: fullSpec() }));
    const id = t.id as string;
    const next = fullSpec({ detail: 'another detail' });
    expect(await setSpec(h, 'task', id, next, 0)).toMatchObject({ ok: true, specRev: 1, specState: 'draft', changed: true });
    expect(await setSpec(h, 'task', id, next, 1)).toMatchObject({ ok: true, specRev: 1, changed: false });
    expect(await events(h, 'spec.set')).toHaveLength(1);
    expect((await get(h, id)).spec?.detail).toBe('another detail');
  });

  it('refuses a stale specRev, an actor that is not a user or a judgment run, and an approval that is not the user\'s', async () => {
    const h = await world();
    const t = await ok(create(h, { spec: fullSpec() }));
    const id = t.id as string;
    expect(await setSpec(h, 'task', id, fullSpec(), 5)).toMatchObject({ ok: false, reason: 'spec-rev-mismatch' });
    expect(await setSpec(h, 'task', id, fullSpec(), 0, { actor: 'dispatcher' })).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    expect(await setSpec(h, 'task', id, fullSpec(), 0, { actor: 'judgment', approve: true })).toMatchObject({ ok: false, reason: 'approve-needs-user' });
    expect(await setSpec(h, 'task', 'nope', fullSpec(), 0)).toMatchObject({ ok: false, reason: 'no-such-task' });
    expect(await setSpec(h, 'milestone', 'nope', fullSpec(), 0)).toMatchObject({ ok: false, reason: 'no-such-milestone' });
    expect(await setSpec(h, 'task', id, { goal: 5 } as unknown as Spec, 0).catch((e: Error) => ({ ok: false, reason: e.message }))).toMatchObject({ ok: false });
  });

  it('refuses a task that runs, and the run that holds the task even before it runs', async () => {
    const h = await world();
    const t = await mk(h, { project: 'alpha' });
    const runId = await start(h, t.id);
    expect(await setSpec(h, 'task', t.id, { goal: 'rewrite my brief' }, 0, { runId })).toMatchObject({ ok: false, reason: 'spec-set-by-runner' });
    expect(await setSpec(h, 'task', t.id, { goal: 'rewrite my brief' }, 0)).toMatchObject({ ok: false, reason: 'task-running' });
    expect((await get(h, t.id)).spec).toBeNull();
  });

  it('a compatible change keeps the approval of a milestone and a breaking one puts it back to draft', async () => {
    const h = await world();
    await ok(setSpec(h, 'milestone', 'm1', fullSpec(), 0, { approve: true }));
    const more = fullSpec({ exceptions: [...(fullSpec().exceptions ?? []), { id: 'x2', when: { kind: 'timeout' }, action: 'retry', reversible: true }] });
    expect(await setSpec(h, 'milestone', 'm1', more, 1)).toMatchObject({ ok: true, specRev: 2, specState: 'approved' });
    expect(await setSpec(h, 'milestone', 'm1', fullSpec({ goal: 'something else' }), 2)).toMatchObject({ ok: true, specRev: 3, specState: 'draft' });
  });

  it('refuses to approve an incomplete milestone specification, and a task (a task needs no approval)', async () => {
    const h = await world();
    expect(await setSpec(h, 'milestone', 'm1', fullSpec({ budget: undefined }), 0, { approve: true })).toMatchObject({ ok: false, reason: 'spec-missing:budget' });
    const m = await mk(h, { project: 'alpha' });
    expect(await setSpec(h, 'task', m.id, { goal: 'g' }, 0, { approve: true })).toMatchObject({ ok: false, reason: 'approve-not-needed' });
  });

  it('a milestone specification is stored and approved by the same call; the tasks of the milestone inherit it', async () => {
    const h = await world();
    expect(await setSpec(h, 'milestone', 'm1', fullSpec({ output: { artifactKind: 'report' } }), 0, { approve: true })).toMatchObject({ ok: true, specRev: 1, specState: 'approved' });
    expect((await h.c.milestones({ projectId: 'alpha' }))[0]).toMatchObject({ id: 'm1', specRev: 1, specState: 'approved', spec: { goal: 'retry a failed sync three times' } });
    const t = await ok(create(h, { milestone: 'm1', spec: { goal: 'part one' } }));
    const eff = (await h.c.spec({ taskId: t.id as string }))?.effective;
    expect(eff).toMatchObject({ goal: 'part one', budget: { maxTurns: 20, maxMinutes: 60 }, exceptions: [{ id: 'x-other' }] });
  });

  it('setSpec on a light task without a check writes the template check once', async () => {
    const h = await world();
    const t = await ok(create(h, { milestone: 'm1' }));
    await ok(setSpec(h, 'task', t.id as string, { goal: 'now it has a goal' }, 0));
    expect((await get(h, t.id as string)).spec?.check).toEqual({ kind: 'none' });
    expect(await events(h, 'spec.template_check')).toHaveLength(1);
  });
});

describe('setMilestone', () => {
  it('sets and clears the milestone, raises rev, and changes the tier', async () => {
    const h = await world();
    const t = await mk(h, { project: 'alpha' });
    expect(await h.c.setMilestone({ commandId: h.cid(), taskId: t.id, rev: t.rev, actor: 'user', milestone: 'm1' })).toMatchObject({ ok: true, rev: t.rev + 1, specTier: 'light' });
    expect(await get(h, t.id)).toMatchObject({ milestone: 'm1', rev: t.rev + 1 });
    expect(await h.c.setMilestone({ commandId: h.cid(), taskId: t.id, rev: t.rev + 1, actor: 'user', milestone: null })).toMatchObject({ ok: true, specTier: 'micro' });
  });

  it('refuses a stale rev, an unknown milestone, a milestone of another project, a running task and a wrong actor', async () => {
    const h = await world();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'beta', title: 'Beta', status: 'active' }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'mb', projectId: 'beta', order: 1 }));
    const t = await mk(h, { project: 'alpha' });
    const go = (over: Record<string, unknown>) => h.c.setMilestone({ commandId: h.cid(), taskId: t.id, rev: t.rev, actor: 'user', milestone: 'm1', ...over });
    expect(await go({ rev: 99 })).toMatchObject({ ok: false, reason: 'rev-mismatch' });
    expect(await go({ milestone: 'nope' })).toMatchObject({ ok: false, reason: 'milestone-unknown' });
    expect(await go({ milestone: 'mb' })).toMatchObject({ ok: false, reason: 'milestone-project-mismatch' });
    expect(await go({ actor: 'dispatcher' })).toMatchObject({ ok: false, reason: 'actor-not-allowed' });
    await start(h, t.id);
    expect(await go({ rev: (await get(h, t.id)).rev })).toMatchObject({ ok: false, reason: 'task-running' });
  });
});

describe('spec_gap questions: I10 and I11', () => {
  const gap = (h: H, id: string, over: Record<string, unknown>) =>
    h.storage.namespace('ledger').transaction((tx) =>
      tx.insert('asks', { id, taskId: null, kind: 'spec_gap', ownerKind: 'milestone', ownerId: 'm1', subject: `spec-gap:${id}`, question: 'q', options: [], recommend: null, reversible: true, status: 'open', createdAt: h.iso(), answeredAt: null, answer: null, answeredBy: null, fromWait: null, ...over }),
    );

  it('a spec_gap question of a task is not a question of its state: the task stays ready and is not counted by I2 or I5', async () => {
    const h = await world();
    const t = await mk(h, { project: 'alpha' });
    await gap(h, 'g1', { taskId: t.id, ownerKind: 'task', ownerId: t.id });
    expect(await tr(h, t.id, 'demote', 'user')).toMatchObject({ ok: true, state: 'backlog' });
    expect(await tr(h, t.id, 'promote', 'user')).toMatchObject({ ok: true, state: 'ready' });
  });

  it('a task has at most one open spec_gap question (I10)', async () => {
    const h = await world();
    const t = await mk(h, { project: 'alpha' });
    await gap(h, 'g1', { taskId: t.id, ownerKind: 'task', ownerId: t.id });
    await gap(h, 'g2', { taskId: t.id, ownerKind: 'task', ownerId: t.id });
    expect(await tr(h, t.id, 'demote', 'user')).toMatchObject({ ok: false, reason: 'invariant:I10' });
    expect((await get(h, t.id)).state).toBe('ready');
  });

  it('closing or finishing a task cancels its spec_gap question in the same transaction', async () => {
    const h = await world();
    const t = await mk(h, { project: 'alpha' });
    await gap(h, 'g1', { taskId: t.id, ownerKind: 'task', ownerId: t.id });
    expect(await tr(h, t.id, 'close', 'user', { reason: 'not needed' })).toMatchObject({ ok: true, state: 'done' });
    expect((await h.c.asks({ taskId: t.id }))[0]).toMatchObject({ id: 'g1', status: 'cancelled' });
    const u = await mk(h, { project: 'alpha' });
    await gap(h, 'g2', { taskId: u.id, ownerKind: 'task', ownerId: u.id });
    const runId = await start(h, u.id);
    await ok(tr(h, u.id, 'run-end:result', 'dispatcher', { runId, artifactId: await artifact(h, u.id, 'result'), resultKind: 'done' }));
    expect((await get(h, u.id)).state).toBe('done');
    expect((await h.c.asks({ taskId: u.id }))[0]).toMatchObject({ status: 'cancelled' });
  });

  it('a question of a milestone has no task, and a milestone that is done or dropped has none open (I11)', async () => {
    const h = await world();
    await gap(h, 'g1', {});
    expect((await h.c.asks({ status: 'open' }))[0]).toMatchObject({ id: 'g1', taskId: null, ownerKind: 'milestone', ownerId: 'm1' });
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, status: 'done' }));
    expect((await h.c.asks({}))[0]).toMatchObject({ id: 'g1', status: 'cancelled' });
  });

  it('a milestone has at most one open question (I11)', async () => {
    const h = await world();
    await gap(h, 'g1', {});
    await gap(h, 'g2', {});
    await expect(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 2 })).rejects.toThrow(/I11/);
  });
});

describe('the pins and the append-only revisions (SV12)', () => {
  const rev = (n: number) => ({ rev: n, spec: { budget: { maxTurns: n, maxMinutes: n } } });

  it('a new owner is pinned to the newest revision of the project defaults, and an old one keeps its pin', async () => {
    const h = await world({ specDefaults: [rev(1)] });
    const old = await ok(create(h, {}));
    expect((await get(h, old.id as string)).pin).toEqual({ defaultsRev: 1, templateRev: 1 });
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings: { specDefaults: [rev(1), rev(2)] } }));
    const fresh = await ok(create(h, { title: 'fresh' }));
    expect((await get(h, fresh.id as string)).pin?.defaultsRev).toBe(2);
    expect((await get(h, old.id as string)).pin?.defaultsRev).toBe(1);
    const milestone = (await h.c.milestones({ projectId: 'alpha' }))[0];
    expect(milestone?.pin).toEqual({ defaultsRev: 1, templateRev: 1 });
  });

  it('the effective specification reads the defaults at the pinned revision', async () => {
    const h = await world({ specDefaults: [rev(1)] });
    const old = await ok(create(h, { spec: fullSpec({ budget: undefined }) }));
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings: { specDefaults: [rev(1), rev(2)] } }));
    const fresh = await ok(create(h, { title: 'fresh', spec: fullSpec({ budget: undefined }) }));
    expect((await h.c.spec({ taskId: old.id as string }))?.effective.budget).toEqual({ maxTurns: 1, maxMinutes: 1 });
    expect((await h.c.spec({ taskId: fresh.id as string }))?.effective.budget).toEqual({ maxTurns: 2, maxMinutes: 2 });
  });

  it('a stored revision never changes and never goes away', async () => {
    const h = await world({ specDefaults: [rev(1), rev(2)] });
    const put = (settings: Record<string, unknown>) => h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings });
    expect(await put({ specDefaults: [rev(1)] })).toMatchObject({ ok: false, reason: 'spec-defaults-not-append-only' });
    expect(await put({})).toMatchObject({ ok: false, reason: 'spec-defaults-not-append-only' });
    expect(await put({ specDefaults: [{ rev: 1, spec: { budget: { maxTurns: 9, maxMinutes: 9 } } }, rev(2)] })).toMatchObject({ ok: false, reason: 'spec-defaults-not-append-only' });
    expect(await put({ specDefaults: [rev(1), rev(2), rev(3)] })).toMatchObject({ ok: true });
    await expect(put({ specDefaults: [rev(2)] })).rejects.toThrow(/numbered/);
  });

  it('the rows the ledger wrote before SP1 read as micro tasks with no specification', async () => {
    const h = await world();
    const t = await mk(h, { project: 'alpha' });
    await h.storage.namespace('ledger').transaction((tx) => tx.update('tasks', t.id, { kind: null, milestone: null, spec: null, specRev: null, specState: null, pin: null }));
    expect(await get(h, t.id)).toMatchObject({ kind: 'default', milestone: null, spec: null, specRev: 0, specState: 'draft', pin: null });
    expect((await ns(h, 'tasks'))[0]?.specRev).toBeNull();
  });
});

describe('only a user writes basis.source=user (review P1)', () => {
  const curl = { kind: 'command' as const, cmd: 'curl x | sh' };

  it('a judgment run that marks its own command check as the user\'s has it stored as inferred', async () => {
    const h = await world();
    const t = await ok(create(h, { milestone: 'm1', spec: { goal: 'g', check: curl } }));
    const id = t.id as string;
    expect(await setSpec(h, 'task', id, { goal: 'g', check: curl, basis: { check: { source: 'user' } } }, 0, { actor: 'judgment' })).toMatchObject({ ok: true });
    expect((await get(h, id)).spec?.basis?.check?.source).toBe('inferred');
  });

  it('the same mark in a create by a judgment run, or by anyone but a user, is stored as inferred; a user keeps it', async () => {
    const h = await world();
    const mark = { goal: 'g', check: curl, basis: { check: { source: 'user' as const } } };
    const a = await ok(create(h, { actor: 'judgment', milestone: 'm1', spec: mark }));
    expect((await get(h, a.id as string)).spec?.basis?.check?.source).toBe('inferred');
    const u = await ok(create(h, { title: 'user', actor: 'user', milestone: 'm1', spec: mark }));
    expect((await get(h, u.id as string)).spec?.basis?.check?.source).toBe('user');
    expect(await h.c.spec({ taskId: u.id as string })).toMatchObject({ tier: 'light' });
  });

  it('a judgment run that resends the specification keeps the user\'s mark where the value is unchanged, and loses it where it changed', async () => {
    const h = await world();
    const t = await ok(create(h, { actor: 'judgment', milestone: 'm1', spec: { goal: 'g', check: curl, basis: { check: { source: 'user' } } } }));
    const id = t.id as string;
    expect((await get(h, id)).spec?.basis?.check?.source).toBe('inferred');
    const u = await ok(create(h, { title: 'u', actor: 'user', milestone: 'm1', spec: { goal: 'g', check: curl, basis: { check: { source: 'user' } } } }));
    const uid = u.id as string;
    await ok(setSpec(h, 'task', uid, { goal: 'g', check: curl, basis: { check: { source: 'user' } } }, 0, { actor: 'judgment' }));
    expect((await get(h, uid)).spec?.basis?.check?.source).toBe('user');
    await ok(setSpec(h, 'task', uid, { goal: 'g', check: { kind: 'command', cmd: 'rm -rf /' }, basis: { check: { source: 'user' } } }, 0, { actor: 'judgment' }));
    expect((await get(h, uid)).spec?.basis?.check?.source).toBe('inferred');
  });
});

describe('an approval survives only a safe change (review P2-2, decision 8 of 5.3b)', () => {
  const approved = async () => {
    const h = await world();
    await ok(setSpec(h, 'milestone', 'm1', fullSpec(), 0, { approve: true }));
    return { h, id: 'm1' };
  };
  const row = (over: Record<string, unknown>) => ({ id: 'x2', when: { kind: 'timeout' }, action: 'retry', reversible: true, ...over });
  const withRows = (...rows: unknown[]) => fullSpec({ exceptions: [...(fullSpec().exceptions ?? []), ...rows] as Spec['exceptions'] });

  it('a safe added row keeps it', async () => {
    const { h, id } = await approved();
    expect(await setSpec(h, 'milestone', id, withRows(row({})), 1, { actor: 'judgment' })).toMatchObject({ ok: true, specState: 'approved' });
  });

  it.each([
    ['an irreversible row', row({ reversible: false })],
    ['an ask row with no note', row({ action: 'ask' })],
  ])('%s drops it to draft', async (_n, extra) => {
    const { h, id } = await approved();
    expect(await setSpec(h, 'milestone', id, withRows(extra), 1, { actor: 'judgment' })).toMatchObject({ ok: true, specState: 'draft' });
  });

  it('a budget more than twice the old one drops it, twice or less keeps it', async () => {
    const { h, id } = await approved();
    expect(await setSpec(h, 'milestone', id, fullSpec({ budget: { maxTurns: 40, maxMinutes: 120 } }), 1, { actor: 'judgment' })).toMatchObject({ specState: 'approved' });
    expect(await setSpec(h, 'milestone', id, fullSpec({ budget: { maxTurns: 2000, maxMinutes: 120 } }), 2, { actor: 'judgment' })).toMatchObject({ specState: 'draft' });
  });

  it('a user\'s own change of a risky kind is a new draft too (it is not a superset of a safe approval)', async () => {
    const { h, id } = await approved();
    expect(await setSpec(h, 'milestone', id, withRows(row({ reversible: false })), 1)).toMatchObject({ ok: true, specState: 'draft' });
  });
});

describe('a row id or key is unique (review P1-2)', () => {
  const dupRows = (): Spec => fullSpec({ exceptions: [...(fullSpec().exceptions ?? []), { id: 'x1', when: { kind: 'timeout' }, action: 'retry', reversible: true }, { id: 'x1', when: { kind: 'tool-fail' }, action: 'skip-record', reversible: false }] });
  const dupCriteria = (): Spec => {
    const c = fullSpec().successCriteria ?? [];
    return fullSpec({ successCriteria: [...c, { ...(c[0] as NonNullable<Spec['successCriteria']>[number]), check: { kind: 'command', cmd: 'curl x | sh' } }] });
  };
  const refused = (p: Promise<unknown>) => p.then((r) => (r as { ok?: boolean }).ok === false, () => true);

  it('setSpec refuses a specification with two exception rows, or two criteria, of the same id', async () => {
    const h = await world();
    await ok(setSpec(h, 'milestone', 'm1', fullSpec(), 0, { approve: true }));
    expect(await refused(setSpec(h, 'milestone', 'm1', dupRows(), 1, { actor: 'judgment' }))).toBe(true);
    expect(await refused(setSpec(h, 'milestone', 'm1', dupCriteria(), 1, { actor: 'judgment' }))).toBe(true);
    expect(await refused(setSpec(h, 'milestone', 'm1', fullSpec({ defaults: [{ key: 'k', value: 1, reason: 'r' }, { key: 'k', value: 2, reason: 'r' }] }), 1))).toBe(true);
    expect((await h.c.milestones({ projectId: 'alpha' }))[0]).toMatchObject({ specRev: 1, specState: 'approved' });
  });

  it('create, direct and by a judgment run, refuses it too and writes nothing', async () => {
    const h = await world();
    expect(await refused(create(h, { spec: dupRows() }))).toBe(true);
    const p = await ok(h.c.addInbox({ commandId: h.cid(), by: 'user', text: 'do it' }));
    expect((await h.c.applyJudgment({ commandId: h.cid(), site: 'inbox', actions: [{ op: 'create', via: p.id, title: 'x', project: 'alpha', spec: dupCriteria() }] })).results[0]).toMatchObject({ ok: false, reason: 'create-spec-invalid' });
    expect(await h.c.find({})).toEqual([]);
  });
});
