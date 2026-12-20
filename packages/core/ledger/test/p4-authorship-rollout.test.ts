import { describe, expect, it } from 'vitest';
import { boot, mk, ok, tr } from './helpers.js';

// The rollout of the authorship rules (vcs-conflicts.md 14): `warn` records what `on` would refuse, counted from the stored rows.

type H = Awaited<ReturnType<typeof boot>>;
const checks = (reviewedBy: string) => ({ shelved: true, built: true, tested: true, reviewedBy });
const reg = (h: H, taskId: string, by: string, meta: Record<string, unknown>, runId?: string) =>
  h.c.registerArtifact({ commandId: h.cid(), taskId, kind: 'change', path: 'c', by, ...(runId !== undefined ? { runId } : {}), meta: { vcs: 'p4', ref: '100', ...meta } });
async function withRun(h: H) {
  const t = await mk(h);
  await ok(tr(h, t.id, 'run-start', 'dispatcher', { runId: 'run-ext-1', claimedBy: 'declared:s1' }));
  return t;
}

describe('change authorship rollout', () => {
  it('warn (the default): a registration without a run, with another one\'s run, and a free-text reviewer are accepted and each is one counted record; a compliant one is not', async () => {
    const h = await boot();
    const t = await withRun(h);
    expect((await h.c.changeAuthorship({ sinceHours: 168 })).readyToSwitch).toBe(false); // nothing seen yet
    await ok(reg(h, t.id, 'declared:s1', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' }, 'run-ext-1'));
    expect(await h.c.changeAuthorship({ sinceHours: 168 })).toMatchObject({ mode: 'warn', registrations: 1, wouldRefuse: 0, readyToSwitch: true });
    await ok(reg(h, t.id, 'declared:s1', { state: 'shelved' }));
    await ok(reg(h, t.id, 'declared:s2', { state: 'shelved' }, 'run-ext-1'));
    await ok(reg(h, t.id, 'declared:s3', { state: 'submit_ready', checks: checks('reviewer') }));
    const r = await h.c.changeAuthorship({ sinceHours: 168 });
    expect(r).toMatchObject({ wouldRefuse: 3, readyToSwitch: false, byReason: { 'change-run-missing': 1, 'change-run-not-caller': 1, 'change-reviewer-invalid': 1 } });
  });

  it('the id of a run that has ended does not make a registration the caller\'s: counted in warn, refused in on', async () => {
    for (const mode of ['warn', 'on'] as const) {
      const h = await boot({ changeAuthorship: mode });
      const t = await withRun(h);
      await ok(reg(h, t.id, 'declared:s1', { state: 'shelved', description: 'd' }, 'run-ext-1')); // live: fine
      await ok(tr(h, t.id, 'run-end:next', 'dispatcher', { runId: 'run-ext-1', next: { text: 'later' } }));
      const late = await reg(h, t.id, 'declared:s1', { state: 'shelved', description: 'd2' }, 'run-ext-1');
      if (mode === 'on') expect(late).toMatchObject({ ok: false, reason: 'change-run-not-caller' });
      else expect(late).toMatchObject({ ok: true });
      // a new run of the same task: its own id is accepted, the old one still is not
      await ok(tr(h, t.id, 'run-start', 'dispatcher', { runId: 'run-ext-2', claimedBy: 'declared:s1' }));
      expect(await reg(h, t.id, 'declared:s1', { state: 'shelved', description: 'd3' }, 'run-ext-1')).toMatchObject(mode === 'on' ? { ok: false, reason: 'change-run-not-caller' } : { ok: true });
      await ok(reg(h, t.id, 'declared:s1', { state: 'shelved', description: 'd4' }, 'run-ext-2'));
      expect((await h.c.changeAuthorship({ sinceHours: 168 })).wouldRefuse).toBe(mode === 'warn' ? 2 : 0);
    }
  });

  it('a self-review stays refused as change-self-review (the older rule first) in every spelling of the author, and warn still counts an invalid reviewer of a refused request', async () => {
    const h = await boot();
    const t = await withRun(h);
    await ok(reg(h, t.id, 'declared:s1', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' }, 'run-ext-1'));
    // the author reviews himself by the principal name: not an actor reference of a known kind, and a self-review
    expect(await reg(h, t.id, 'declared:s9', { state: 'submit_ready', checks: checks('declared:s1') })).toMatchObject({ ok: false, reason: 'change-self-review' });
    // the same session named by its actor reference is the same author
    expect(await reg(h, t.id, 'declared:s9', { state: 'submit_ready', checks: checks('session:s1') })).toMatchObject({ ok: false, reason: 'change-self-review' });
    expect(await reg(h, t.id, 'session:s1', { state: 'submit_ready', checks: checks('session:s2') })).toMatchObject({ ok: false, reason: 'change-self-review' });
    // a plain name from the author is refused for the self-review too
    expect(await reg(h, t.id, 'declared:s1', { state: 'submit_ready', checks: checks('plain') })).toMatchObject({ ok: false, reason: 'change-self-review' });
    const r = await h.c.changeAuthorship({ sinceHours: 168 });
    expect(r.byReason['change-reviewer-invalid']).toBe(2); // declared:s1 and plain; session:s1 and session:s2 are well formed
    expect(r.readyToSwitch).toBe(false);
    // another session by its reference reviews it
    await ok(reg(h, t.id, 'declared:s9', { state: 'submit_ready', checks: checks('session:s2') }));
  });

  it('the owner, a coordinator and the dispatcher are not asked for a run; an actor reference as reviewer is fine', async () => {
    const h = await boot();
    const t = await mk(h);
    await ok(reg(h, t.id, 'user', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' }));
    await ok(reg(h, t.id, 'coordinator', { state: 'shelved' }));
    await ok(reg(h, t.id, 'declared:s9', { state: 'submit_ready', checks: checks('llm:codex') }));
    expect(await h.c.changeAuthorship({ sinceHours: 168 })).toMatchObject({ wouldRefuse: 0 });
  });

  it('on: the same registrations are refused with the reason and nothing is stored; off: nothing is checked or counted', async () => {
    const on = await boot({ changeAuthorship: 'on' });
    const t = await withRun(on);
    expect(await reg(on, t.id, 'declared:s1', { state: 'shelved', description: 'd' })).toMatchObject({ ok: false, reason: 'change-run-missing' });
    expect(await reg(on, t.id, 'declared:s2', { state: 'shelved', description: 'd' }, 'run-ext-1')).toMatchObject({ ok: false, reason: 'change-run-not-caller' });
    expect(await reg(on, t.id, 'declared:s1', { state: 'shelved', description: 'd' }, 'no-such-run')).toMatchObject({ ok: false, reason: 'change-run-not-caller' });
    await ok(reg(on, t.id, 'declared:s1', { state: 'shelved', intent: 'deliverable', basis: 'T-1', description: 'd' }, 'run-ext-1'));
    expect(await reg(on, t.id, 'declared:s2', { state: 'submit_ready', checks: checks('worker') })).toMatchObject({ ok: false, reason: 'change-reviewer-invalid' });
    await ok(reg(on, t.id, 'declared:s2', { state: 'submit_ready', checks: checks('llm:codex') }));
    expect(await on.c.changeAuthorship({ sinceHours: 168 })).toMatchObject({ mode: 'on', wouldRefuse: 0, readyToSwitch: false });
    const off = await boot({ changeAuthorship: 'off' });
    const u = await mk(off);
    await ok(reg(off, u.id, 'declared:s1', { state: 'shelved' }));
    expect(await off.c.changeAuthorship({ sinceHours: 168 })).toMatchObject({ mode: 'off', wouldRefuse: 0, readyToSwitch: false });
  });
});
