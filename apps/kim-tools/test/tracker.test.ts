// The tracker engine against the real ledger and the fake tracker plugin (loaded through the registry).
// Only the clock is scripted. Every behaviour of core 4.10 that the milestone promises has a test here.
import { afterEach, describe, expect, it } from 'vitest';

import { MIN, T0, boot, closeOpen, links, run, task, taken, asking } from './tracker-helpers.js';
import type { H, World } from './tracker-helpers.js';

afterEach(closeOpen);

describe('chat assignment (S5)', () => {
  it('links the issue, writes the mark first, and creates a task the tracker owns', async () => {
    const h = await boot();
    const issue = h.world.addIssue({ title: 'Fix the thing', body: 'details here', priority: 321 });
    const cmd = h.cid();
    const r = await h.tracker.assign({ commandId: cmd, tracker: 'fake', externalId: issue.id, via: 'entry-9' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const t = await task(h, r.taskId);
    expect(t).toMatchObject({ title: 'Fix the thing', priority: 321, origin: 'tracker:fake', lane: 'normal', state: 'ready' });
    expect(t.body).toMatchObject({ prompt: 'details here' });
    const transitions = await h.ledger.transitions({ taskId: r.taskId });
    expect(transitions[0]).toMatchObject({ rule: 'V1', actor: 'tracker:fake', evidence: expect.objectContaining({ via: 'entry-9' }) });
    expect(h.world.issues.get(issue.id)?.linkMark).toBe(cmd);
    const [link] = await links(h);
    expect(link).toMatchObject({ taskId: r.taskId, tracker: 'fake', externalId: issue.id, syncState: 'ok', mark: cmd });
    expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ commandId: cmd, state: 'done', taskId: r.taskId })]);
  });

  it('repeating the same command returns the same task and does nothing more', async () => {
    const h = await boot();
    const { ext, taskId, cmd } = await taken(h);
    const again = await h.tracker.assign({ commandId: cmd, tracker: 'fake', externalId: ext, via: 'user-entry-1' });
    expect(again).toMatchObject({ ok: true, taskId });
    expect(await h.ledger.find({ limit: 10 })).toHaveLength(1);
    expect(h.world.writes.filter((w) => w.op === 'mark')).toHaveLength(1);
  });

  const refusals: Array<[string, Record<string, unknown>, RegExp]> = [
    ['an issue that is closed', { closed: 'done' }, /closed/],
    ['an issue with a live session in the other system', { liveSession: true }, /session/],
    ['an issue that is not ready or backlog', { status: 'in-progress' }, /in-progress/],
    ['an issue that already carries a link mark', { linkMark: 'someone-else' }, /mark/],
  ];
  for (const [name, over, why] of refusals) {
    it(`refuses ${name}, and writes nothing`, async () => {
      const h = await boot();
      const issue = h.world.addIssue(over);
      const r = await h.tracker.assign({ commandId: h.cid(), tracker: 'fake', externalId: issue.id, via: 'e' });
      expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(why) });
      expect(await h.tracker.assignments({})).toEqual([]);
      expect(await links(h)).toEqual([]);
      expect(await h.ledger.find({ limit: 10 })).toEqual([]);
      expect(h.world.writes).toEqual([]);
    });
  }

  it('refuses an issue that is already linked and one that does not exist', async () => {
    const h = await boot();
    const { ext } = await taken(h);
    expect(await h.tracker.assign({ commandId: h.cid(), tracker: 'fake', externalId: ext, via: 'e' })).toMatchObject({ ok: false });
    expect(await h.tracker.assign({ commandId: h.cid(), tracker: 'fake', externalId: 'nope', via: 'e' })).toMatchObject({ ok: false, reason: expect.stringMatching(/not found/) });
    expect(await h.tracker.assign({ commandId: h.cid(), tracker: 'missing-plugin', externalId: 'x', via: 'e' })).toMatchObject({ ok: false });
  });

  it('a session that starts between the check and the mark makes the conditional mark refuse: no task, no mark', async () => {
    let issueId = '';
    const h = await boot({
      tracker: {
        unsafeTestAfterAssignStep: (step) => {
          if (step === 'intent') (hRef.world.issues.get(issueId) as { liveSession: boolean }).liveSession = true;
        },
      },
    });
    const hRef = h;
    issueId = h.world.addIssue().id;
    const r = await h.tracker.assign({ commandId: h.cid(), tracker: 'fake', externalId: issueId, via: 'e' });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/session/) });
    expect(h.world.issues.get(issueId)?.linkMark).toBeNull();
    expect(await h.ledger.find({ limit: 10 })).toEqual([]);
    expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'cancelled' })]);
  });

  it('a mark that cannot be written conditionally is checked again, and removed when the condition broke', async () => {
    let issueId = '';
    let h: H;
    const nonConditional = (base: TrackerLookup): TrackerLookup => ({
      get: (id) => base.get(id),
      list: () => base.list().map((e) => ({ ...e, capabilities: { ...e.capabilities, conditionalMark: false } })),
    });
    h = await boot({
      lookup: nonConditional,
      tracker: {
        unsafeTestAfterAssignStep: (step) => {
          if (step === 'mark') (h.world.issues.get(issueId) as { liveSession: boolean }).liveSession = true;
        },
      },
    });
    issueId = h.world.addIssue().id;
    const r = await h.tracker.assign({ commandId: h.cid(), tracker: 'fake', externalId: issueId, via: 'e' });
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/session/) });
    expect(h.world.issues.get(issueId)?.linkMark).toBeNull();
    expect(await h.ledger.find({ limit: 10 })).toEqual([]);
  });

  it('lists the loaded tracker plugins with their declared capabilities', async () => {
    const h = await boot();
    expect(await h.tracker.plugins({})).toEqual([expect.objectContaining({ id: 'fake', capabilities: expect.objectContaining({ mark: true }) })]);
  });

  it('a synchronization round does not continue an interrupted assignment: only the same assign sent again does (one recovery path)', async () => {
    let armed = true;
    const h = await boot({
      tracker: {
        unsafeTestAfterAssignStep: (s) => {
          if (armed && s === 'mark') throw new Error('process stopped');
        },
      },
    });
    const issue = h.world.addIssue();
    await expect(h.tracker.assign({ commandId: h.cid(), tracker: 'fake', externalId: issue.id, via: 'e' })).rejects.toThrow(/stopped/);
    armed = false;
    await h.sync();
    expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'assigning' })]);
    expect(await h.ledger.find({ limit: 10 })).toEqual([]);
    await h.recover();
    expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'done' })]);
  });

  describe('fault injection: the process stops between the steps', () => {
    for (const step of ['intent', 'mark', 'create'] as const) {
      it(`stopped after ${step}: the coordinator's next round finishes it with one task, one link and no orphan mark`, async () => {
        let armed = true;
        const h = await boot({
          tracker: {
            unsafeTestAfterAssignStep: (s) => {
              if (armed && s === step) throw new Error('process stopped');
            },
          },
        });
        const issue = h.world.addIssue();
        const cmd = h.cid();
        await expect(h.tracker.assign({ commandId: cmd, tracker: 'fake', externalId: issue.id, via: 'e' })).rejects.toThrow(/stopped/);
        expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ commandId: cmd, state: 'assigning' })]);
        armed = false;
        await h.recover();
        expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'done' })]);
        expect(await h.ledger.find({ limit: 10 })).toHaveLength(1);
        expect(await links(h)).toHaveLength(1);
        expect(h.world.issues.get(issue.id)?.linkMark).toBe(cmd);
        // and asking again changes nothing
        await h.tracker.assign({ commandId: cmd, tracker: 'fake', externalId: issue.id, via: 'e' });
        expect(await h.ledger.find({ limit: 10 })).toHaveLength(1);
      });
    }

    for (const [name, change] of [
      ['the issue was closed meanwhile', (w: World, id: string) => w.close(id)],
      ['the issue shows a blocking state meanwhile', (w: World, id: string) => {
        (w.issues.get(id) as { status: string }).status = 'blocked';
      }],
    ] as const) {
      it(`stopped after the task was created and ${name}: the assignment finishes with the link, no orphan task, the mark stays`, async () => {
        let armed = true;
        const h = await boot({
          tracker: {
            unsafeTestAfterAssignStep: (s) => {
              if (armed && s === 'create') throw new Error('process stopped');
            },
          },
        });
        const issue = h.world.addIssue();
        const cmd = h.cid();
        await expect(h.tracker.assign({ commandId: cmd, tracker: 'fake', externalId: issue.id, via: 'e' })).rejects.toThrow(/stopped/);
        armed = false;
        change(h.world, issue.id);
        await h.recover();
        const tasks = await h.ledger.find({ limit: 10 });
        expect(tasks).toHaveLength(1);
        expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'done', taskId: tasks[0]?.id })]);
        expect(await links(h)).toEqual([expect.objectContaining({ taskId: tasks[0]?.id })]);
        expect(h.world.issues.get(issue.id)?.linkMark).toBe(cmd);
      });
    }

    it('stopped after the mark, and the issue was closed meanwhile: the mark is removed and the intent is cancelled', async () => {
      let armed = true;
      const h = await boot({
        tracker: {
          unsafeTestAfterAssignStep: (s) => {
            if (armed && s === 'mark') throw new Error('process stopped');
          },
        },
      });
      const issue = h.world.addIssue();
      await expect(h.tracker.assign({ commandId: h.cid(), tracker: 'fake', externalId: issue.id, via: 'e' })).rejects.toThrow();
      expect(h.world.issues.get(issue.id)?.linkMark).not.toBeNull();
      armed = false;
      h.world.close(issue.id);
      await h.recover();
      expect(h.world.issues.get(issue.id)?.linkMark).toBeNull();
      expect(await h.tracker.assignments({})).toEqual([expect.objectContaining({ state: 'cancelled' })]);
      expect(await h.ledger.find({ limit: 10 })).toEqual([]);
      expect(await links(h)).toEqual([]);
    });
  });
});

describe('push: the current state, once', () => {
  it('writes the mapped state and a summary after the first round', async () => {
    const h = await boot();
    const { ext } = await taken(h);
    const r = await h.sync();
    expect(r.pushed).toBe(1);
    expect(h.world.issues.get(ext)?.state).toBe('ready');
    expect(h.statusWrites()).toBe(1);
  });

  it('many local changes before a round give one write of the final value', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    await h.sync();
    const before = h.statusWrites();
    const runId = await run(h, taskId);
    const t = await task(h, taskId);
    await h.ledger.transition({ commandId: h.cid(), taskId, event: 'hold', rev: t.rev, actor: 'user', evidence: { reason: 'pause' } });
    void runId;
    await h.sync();
    expect(h.statusWrites()).toBe(before + 1);
    expect(h.world.issues.get(ext)?.state).toBe('on-hold');
  });

  it('a second round with nothing changed writes nothing (our own value comes back as an echo)', async () => {
    const h = await boot();
    await taken(h);
    await h.sync();
    h.clock.advance(3 * MIN);
    const writes = h.world.writes.length;
    const r = await h.sync();
    expect(r.pulled).toBe(1);
    expect(r.conflicts).toBe(0);
    expect(h.world.writes.length).toBe(writes);
    expect((await links(h))[0]?.conflictCount).toBe(0);
  });

  it('projects a waiting task with its wait label and an open question with how to answer it', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    await asking(h, taskId);
    await h.sync();
    const issue = h.world.issues.get(ext) as unknown as { summaries: string[] };
    expect(issue.summaries.at(-1)).toMatch(/question .*Which way\?.*\/answer <a\|b>/);
  });

  it('copies a local comment to the external issue once, by local reference', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    await h.ledger.addThread({ commandId: h.cid(), taskId, by: 'user', kind: 'comment', text: 'please look at the logs' });
    await h.sync();
    h.clock.advance(3 * MIN);
    await h.sync();
    const mine = h.world.issues.get(ext)?.comments.filter((c) => c.text === 'please look at the logs');
    expect(mine).toHaveLength(1);
    // the pulled copy of our own comment is not copied back into the thread
    const thread = await h.ledger.thread({ taskId, limit: 50 });
    expect(thread.filter((r) => r.text === 'please look at the logs')).toHaveLength(1);
  });

  it('a plugin that is turned off cannot synchronize: the link turns lagging after the lag time and status says why', async () => {
    let off = false;
    const h = await boot({ lookup: (base) => ({ get: (id) => (off ? undefined : base.get(id)), list: () => base.list() }) });
    await taken(h);
    off = true;
    expect(await h.sync()).toMatchObject({ pulled: 0, pushed: 0 });
    for (let i = 0; i < 4; i += 1) {
      h.clock.advance(10 * MIN);
      await h.sync();
    }
    const st = await h.tracker.status({});
    expect(st.links.lagging).toBe(1);
    // a missing plugin is a fault of the installation, said by `missingPlugins`; it is not lag
    expect(st.missingPlugins).toHaveLength(1);
    expect(st.reasons).not.toContain('plugin-missing');
    expect(st.maxLagSec).toBe(0);
    off = false;
    h.clock.advance(10 * MIN);
    await h.sync();
    expect((await h.tracker.status({})).links.ok).toBe(1);
  });
});

describe('status ignores a link of a finished task', () => {
  it('a link whose plugin is off adds neither lag nor a missing plugin once its task is done, and does again for an unfinished task', async () => {
    let off = false;
    const h = await boot({ lookup: (base) => ({ get: (id) => (off ? undefined : base.get(id)), list: () => base.list() }) });
    const { ext, taskId } = await taken(h);
    off = true;
    for (let i = 0; i < 4; i += 1) {
      h.clock.advance(10 * MIN);
      await h.sync();
    }
    expect((await h.tracker.status({})).missingPlugins).toHaveLength(1);
    // the task ends in KimBiseo (the external closure is pulled while the plugin works; here the task is closed by the owner)
    off = false;
    h.world.close(ext);
    h.clock.advance(3 * MIN);
    await h.sync();
    expect(((await h.ledger.get({ id: taskId })) as { state: string }).state).toBe('done');
    off = true;
    h.clock.advance(10 * MIN);
    await h.sync();
    const st = await h.tracker.status({});
    expect(st.missingPlugins).toEqual([]);
    expect(st.maxLagSec).toBe(0);
    // nothing of this finished task is listed as a link that needs somebody, whatever its sync state
    expect(st.openLinks).toEqual([]);
  });
});

describe('pull: the external side is the authority for content and closure', () => {
  it('an external closure that also drops the link mark is a closure (V17), not an unlink', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    h.world.close(ext);
    h.world.removeMark(ext);
    h.clock.advance(3 * MIN);
    await h.sync();
    expect(((await h.ledger.get({ id: taskId })) as { state: string }).state).toBe('done');
    expect((await links(h))[0]?.syncState).toBe('ok');
  });
  it('copies title, body and priority edits into the task without raising its revision', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    await h.sync();
    const rev = (await task(h, taskId)).rev;
    h.world.edit(ext, { title: 'New title', body: 'New body', priority: 77 });
    h.clock.advance(3 * MIN);
    const r = await h.sync();
    expect(r.applied).toBeGreaterThan(0);
    const t = await task(h, taskId);
    expect(t).toMatchObject({ title: 'New title', priority: 77, rev });
    expect(t.body).toMatchObject({ prompt: 'New body' });
    const tr = await h.ledger.transitions({ taskId });
    expect(tr.at(-1)).toMatchObject({ rule: 'V22', actor: 'tracker:fake' });
  });

  describe('priority is three-way: the owner may set it (V24), the tracker wins only when it changes', () => {
    const setByOwner = (h: H, taskId: string, priority: number) => h.ledger.setPriority({ commandId: h.cid(), taskId, actor: 'user', priority, reason: 'owner decision' });

    it('keeps the owner priority when the tracker sends a new version with the same external priority', async () => {
      const h = await boot();
      const { ext, taskId } = await taken(h, { priority: 321 });
      await h.sync();
      expect(await setByOwner(h, taskId, 900)).toMatchObject({ ok: true });
      h.world.edit(ext, { title: 'Renamed on the tracker' });
      h.clock.advance(3 * MIN);
      await h.sync();
      expect(await task(h, taskId)).toMatchObject({ title: 'Renamed on the tracker', priority: 900 });
      h.clock.advance(3 * MIN);
      await h.sync();
      expect((await task(h, taskId)).priority).toBe(900);
    });

    it('follows the tracker when the external priority changes, even after an owner change', async () => {
      const h = await boot();
      const { ext, taskId } = await taken(h, { priority: 321 });
      await h.sync();
      await setByOwner(h, taskId, 900);
      h.world.edit(ext, { priority: 77 });
      h.clock.advance(3 * MIN);
      await h.sync();
      expect((await task(h, taskId)).priority).toBe(77);
      expect((await h.ledger.transitions({ taskId })).at(-1)).toMatchObject({ rule: 'V22', actor: 'tracker:fake' });
      // and an owner change after that stays again
      await setByOwner(h, taskId, 640);
      h.clock.advance(3 * MIN);
      await h.sync();
      expect((await task(h, taskId)).priority).toBe(640);
    });

    it('with no stored value the task follows the external priority as before, and the baseline is recorded', async () => {
      const h = await boot();
      const { ext, taskId } = await taken(h, { priority: 321 });
      await h.storage.namespace('tracker').transaction(async (tx) => {
        const [l] = await tx.find('links', { limit: 5 });
        await tx.update('links', l!.id as string, { fieldHashes: {} });
      });
      h.world.edit(ext, { priority: 77 });
      h.clock.advance(3 * MIN);
      await h.sync();
      expect((await task(h, taskId)).priority).toBe(77);
      expect((await links(h))[0]!.fieldHashes.priority).toEqual(expect.any(String));
    });

    it('with no stored value an owner set (V24) wins, the baseline is recorded and the next external change is followed', async () => {
      const h = await boot();
      const { ext, taskId } = await taken(h, { priority: 321 });
      await h.storage.namespace('tracker').transaction(async (tx) => {
        const [l] = await tx.find('links', { limit: 5 });
        await tx.update('links', l!.id as string, { fieldHashes: {} });
      });
      expect((await links(h))[0]!.fieldHashes.priority).toBeUndefined();
      await setByOwner(h, taskId, 900);
      h.world.edit(ext, { priority: 77 });
      h.clock.advance(3 * MIN);
      await h.sync();
      expect((await task(h, taskId)).priority).toBe(900);
      expect((await links(h))[0]!.fieldHashes.priority).toEqual(expect.any(String));
      // from the baseline on, the next external change is followed
      h.world.edit(ext, { priority: 55 });
      h.clock.advance(3 * MIN);
      await h.sync();
      expect((await task(h, taskId)).priority).toBe(55);
    });
  });

  describe('the title is three-way like the priority: the owner may rename (V36), the tracker wins only when its title changes', () => {
    const rename = (h: H, taskId: string, title: string) => h.ledger.setTitle({ commandId: h.cid(), taskId, actor: 'user', title });

    it('keeps the owner title when the tracker sends a new version with the same external title, and follows a new external title', async () => {
      const h = await boot();
      const { ext, taskId } = await taken(h, { priority: 321 });
      await h.sync();
      expect(await rename(h, taskId, 'Owner title')).toMatchObject({ ok: true });
      h.world.edit(ext, { priority: 400 });
      h.clock.advance(3 * MIN);
      await h.sync();
      expect(await task(h, taskId)).toMatchObject({ title: 'Owner title', priority: 400 });
      h.world.edit(ext, { title: 'Renamed on the tracker' });
      h.clock.advance(3 * MIN);
      await h.sync();
      expect((await task(h, taskId)).title).toBe('Renamed on the tracker');
      await rename(h, taskId, 'Owner again');
      h.clock.advance(3 * MIN);
      await h.sync();
      expect((await task(h, taskId)).title).toBe('Owner again');
    });

    it('with no stored title a link follows the tracker as before, unless the owner renamed it (V36), which then wins; the baseline is recorded', async () => {
      const h = await boot();
      const { ext, taskId } = await taken(h, { priority: 321 });
      const clear = () => h.storage.namespace('tracker').transaction(async (tx) => {
        const [l] = await tx.find('links', { limit: 5 });
        await tx.update('links', l!.id as string, { fieldHashes: {} });
      });
      await clear();
      h.world.edit(ext, { title: 'External one' });
      h.clock.advance(3 * MIN);
      await h.sync();
      expect((await task(h, taskId)).title).toBe('External one');
      expect((await links(h))[0]!.fieldHashes.title).toEqual(expect.any(String));
      await clear();
      await rename(h, taskId, 'Owner title');
      h.world.edit(ext, { title: 'External two' });
      h.clock.advance(3 * MIN);
      await h.sync();
      expect((await task(h, taskId)).title).toBe('Owner title');
      expect((await links(h))[0]!.fieldHashes.title).toEqual(expect.any(String));
      h.world.edit(ext, { title: 'External three' });
      h.clock.advance(3 * MIN);
      await h.sync();
      expect((await task(h, taskId)).title).toBe('External three');
    });
  });

  it('an external closure closes the task (V17) and is not pushed back', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    await h.sync();
    const writes = h.world.writes.length;
    h.world.close(ext, 'cancelled');
    h.clock.advance(3 * MIN);
    await h.sync();
    const t = await task(h, taskId);
    expect(t.state).toBe('done');
    const tr = await h.ledger.transitions({ taskId });
    expect(tr.at(-1)).toMatchObject({ rule: 'V17', actor: 'tracker:fake', evidence: expect.objectContaining({ reason: 'external-cancelled' }) });
    expect(h.world.writes.length).toBe(writes);
  });

  it('an external reopening reopens a task that the closure closed (V18)', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    await h.sync();
    h.world.close(ext);
    h.clock.advance(3 * MIN);
    await h.sync();
    expect((await task(h, taskId)).state).toBe('done');
    h.world.reopen(ext);
    h.clock.advance(3 * MIN);
    await h.sync();
    expect((await task(h, taskId)).state).toBe('ready');
  });

  it('an external comment becomes a thread entry once, tied to its external id', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    const cid = h.world.comment(ext, 'a person says hi', 'alice');
    await h.sync();
    h.clock.advance(3 * MIN);
    await h.sync();
    const rows = (await h.ledger.thread({ taskId, limit: 50 })).filter((r) => r.text === 'a person says hi');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ by: 'tracker:fake', ref: { tracker: 'fake', externalCommentId: cid } });
  });

  it('an explicit /answer comment answers the open question (V14); other comments do not', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    const askId = await asking(h, taskId);
    h.world.comment(ext, 'I think a is fine');
    h.world.comment(ext, '/answer zzz');
    await h.sync();
    expect((await h.ledger.asks({ taskId, status: 'open' })).map((a) => a.id)).toEqual([askId]);
    h.world.comment(ext, '/answer b');
    h.clock.advance(3 * MIN);
    await h.sync();
    const [ask] = await h.ledger.asks({ taskId });
    expect(ask).toMatchObject({ id: askId, status: 'answered', answer: { option: 'b' } });
    const tr = await h.ledger.transitions({ taskId });
    expect(tr.at(-1)).toMatchObject({ rule: 'V14', evidence: expect.objectContaining({ via: 'c3' }) });
  });

  it('an /answer with no open question is just a comment', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    h.world.comment(ext, '/answer yes');
    await h.sync();
    expect((await task(h, taskId)).state).toBe('ready');
    expect((await h.ledger.thread({ taskId, limit: 50 })).some((r) => r.text === '/answer yes')).toBe(true);
  });
});

describe('feedback loop: at most two overwrites an hour, then conflict', () => {
  it('an automation that keeps changing the state is overwritten twice and then the link stops', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    await h.sync();
    const fight = async () => {
      h.world.setState(ext, 'automation-says-so');
      h.clock.advance(3 * MIN);
      return h.sync();
    };
    expect((await fight()).conflicts).toBe(1);
    expect(h.world.issues.get(ext)?.state).toBe('ready');
    expect((await fight()).conflicts).toBe(1);
    expect(h.world.issues.get(ext)?.state).toBe('ready');
    const writes = h.world.writes.length;
    expect((await fight()).conflicts).toBe(1);
    expect(h.world.issues.get(ext)?.state).toBe('automation-says-so');
    expect(h.world.writes.length).toBe(writes);
    const [link] = await links(h);
    expect(link).toMatchObject({ syncState: 'conflict', conflictCount: 3 });
    expect(await h.trace()).toContain('tracker.sync.conflict:overwrite-cap');
    // the task keeps running in KimBiseo and synchronization of this link stays stopped
    await run(h, taskId);
    h.clock.advance(3 * MIN);
    const r = await h.sync();
    expect(r).toMatchObject({ pulled: 0, pushed: 0 });
    expect((await task(h, taskId)).state).toBe('running');
    expect((await h.tracker.status({})).links).toMatchObject({ conflict: 1 });
    expect(await h.tracker.status({})).toMatchObject({ openLinks: [expect.objectContaining({ syncState: 'conflict' })] });
    // when the task is closed the link stays in `conflict` but needs nobody: it is not an open conflict (the health signal reads this count)
    const t = await task(h, taskId);
    const c = await h.ledger.transition({ commandId: h.cid(), taskId, event: 'close', rev: t.rev, actor: 'user', evidence: { reason: 'done' } });
    expect(c.ok).toBe(true);
    expect(await h.tracker.status({})).toMatchObject({ links: { conflict: 1 }, openLinks: [] });
  });

  it('relink after a person fixed the cause starts the count again and pushes the state', async () => {
    const h = await boot();
    const { ext } = await taken(h);
    await h.sync();
    for (let i = 0; i < 3; i++) {
      h.world.setState(ext, 'automation-says-so');
      h.clock.advance(3 * MIN);
      await h.sync();
    }
    expect((await links(h))[0]?.syncState).toBe('conflict');
    expect(await h.tracker.relink({ commandId: h.cid(), tracker: 'fake', externalId: ext })).toEqual({ ok: true });
    h.clock.advance(3 * MIN);
    await h.sync();
    expect((await links(h))[0]).toMatchObject({ syncState: 'ok', overwrites: {} });
    expect(h.world.issues.get(ext)?.state).toBe('ready');
  });

  it('overwrites older than an hour do not count', async () => {
    const h = await boot();
    const { ext } = await taken(h);
    await h.sync();
    for (let i = 0; i < 4; i++) {
      h.world.setState(ext, 'automation-says-so');
      h.clock.advance(31 * MIN);
      await h.sync();
    }
    expect((await links(h))[0]?.syncState).toBe('ok');
  });

  it('a change by the other side that already matches what we want is accepted, not fought', async () => {
    const h = await boot();
    const { ext } = await taken(h);
    await h.sync();
    h.world.setState(ext, 'ready');
    h.clock.advance(3 * MIN);
    const r = await h.sync();
    expect(r.conflicts).toBe(0);
  });
});

describe('plugin failure is fail-open', () => {
  it('tasks keep running while the tracker is down; the link lags after ten minutes and one projection catches up on recovery', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    await h.sync();
    h.world.down = true;
    // local work goes on
    await run(h, taskId);
    h.clock.advance(3 * MIN);
    expect((await h.sync()).failures).toBe(1);
    let [link] = await links(h);
    expect(link).toMatchObject({ syncState: 'ok', attempts: 1 });
    // inside the backoff nothing is tried
    expect((await h.sync()).failures).toBe(0);
    // a round every 5 minutes keeps failing; after 10 minutes of failing the link is lagging
    for (let i = 0; i < 4; i++) {
      h.clock.advance(5 * MIN);
      await h.sync();
    }
    [link] = await links(h);
    expect(link?.syncState).toBe('lagging');
    const st = await h.tracker.status({});
    expect(st.links).toMatchObject({ lagging: 1 });
    expect(st.maxLagSec).toBeGreaterThanOrEqual(600);
    expect(st.reasons).toContain('plugin-error');
    expect(await h.trace()).toContain('tracker.sync.failed:plugin-error');
    // more local work during the outage
    const t = await task(h, taskId);
    await h.ledger.transition({ commandId: h.cid(), taskId, event: 'hold', rev: t.rev, actor: 'user', evidence: { reason: 'later' } });
    // recovery
    h.world.down = false;
    h.clock.advance(20 * MIN);
    const before = h.statusWrites();
    const r = await h.sync();
    expect(r.recovered).toBe(1);
    expect(h.statusWrites()).toBe(before + 1);
    expect(h.world.issues.get(ext)?.state).toBe('on-hold');
    [link] = await links(h);
    expect(link).toMatchObject({ syncState: 'ok', attempts: 0, failingSince: null, error: null });
    expect((await h.tracker.status({})).reasons).toEqual([]);
  });

  it('the retry delay doubles up to the cap', async () => {
    const h = await boot();
    await taken(h);
    await h.sync();
    h.world.down = true;
    const delays: number[] = [];
    for (let i = 0; i < 6; i++) {
      h.clock.advance(20 * MIN);
      await h.sync();
      const [l] = await links(h);
      delays.push(Date.parse(l!.nextAttemptAt as string) - h.clock.now().getTime());
    }
    expect(delays).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 160_000]);
  });

  it('a stale external version fails once, then the next round pulls the new version and succeeds', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    await h.sync();
    h.world.edit(ext, { title: 'edited by a person' });
    const t = await task(h, taskId);
    await h.ledger.transition({ commandId: h.cid(), taskId, event: 'hold', rev: t.rev, actor: 'user', evidence: { reason: 'x' } });
    expect((await h.sync()).failures).toBe(1);
    h.clock.advance(MIN);
    const r = await h.sync();
    expect(r.failures).toBe(0);
    expect(h.world.issues.get(ext)?.state).toBe('on-hold');
  });

  it('a failure in one link does not stop another', async () => {
    const h = await boot();
    await taken(h);
    const second = await taken(h);
    await h.sync();
    h.world.failNext = 1;
    h.world.edit(second.ext, { title: 'second changed' });
    h.clock.advance(3 * MIN);
    const r = await h.sync();
    expect(r.failures).toBe(1);
    expect(r.pulled).toBe(1);
  });
});

describe('disconnection', () => {
  it('a removed link mark unlinks the link and holds the task so two sides do not run it', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    await h.sync();
    h.world.removeMark(ext);
    h.clock.advance(3 * MIN);
    await h.sync();
    expect((await links(h))[0]?.syncState).toBe('unlinked');
    expect(await task(h, taskId)).toMatchObject({ state: 'held', heldFrom: 'ready' });
    const tr = await h.ledger.transitions({ taskId });
    expect(tr.at(-1)).toMatchObject({ rule: 'V15', actor: 'tracker:fake', evidence: { reason: 'unlinked' } });
    // an unlinked link is left alone
    h.world.edit(ext, { title: 'ignored' });
    h.clock.advance(3 * MIN);
    expect(await h.sync()).toMatchObject({ pulled: 0, pushed: 0 });
    expect(await h.trace()).toContain('tracker.link.unlinked:mark-removed');
  });

  it('release removes the mark, unlinks and holds the task; asking again is harmless', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    await h.sync();
    expect(await h.tracker.release({ commandId: h.cid(), tracker: 'fake', externalId: ext })).toEqual({ ok: true });
    expect(h.world.issues.get(ext)?.linkMark).toBeNull();
    expect((await links(h))[0]?.syncState).toBe('unlinked');
    expect((await task(h, taskId)).state).toBe('held');
    expect(await h.tracker.release({ commandId: h.cid(), tracker: 'fake', externalId: ext })).toEqual({ ok: true });
    expect(await h.tracker.release({ commandId: h.cid(), tracker: 'fake', externalId: 'nope' })).toMatchObject({ ok: false });
  });

  it('relink writes the mark again and synchronization resumes; the task stays held until the user resumes it', async () => {
    const h = await boot();
    const { ext, taskId } = await taken(h);
    await h.sync();
    await h.tracker.release({ commandId: h.cid(), tracker: 'fake', externalId: ext });
    const cmd = h.cid();
    expect(await h.tracker.relink({ commandId: cmd, tracker: 'fake', externalId: ext })).toEqual({ ok: true });
    expect(h.world.issues.get(ext)?.linkMark).toBe(cmd);
    h.clock.advance(3 * MIN);
    await h.sync();
    expect((await links(h))[0]?.syncState).toBe('ok');
    expect((await task(h, taskId)).state).toBe('held');
    expect(h.world.issues.get(ext)?.state).toBe('on-hold');
  });
});

describe('policy before external writes', () => {
  const rule = (f: (a: { kind: string; payload: unknown }) => { verdict: 'allow' | 'deny' | 'ask'; reason: string; rewrite?: unknown }): PolicyPlugin => ({
    actions: ['tracker.write'],
    irreversible: [],
    check: async (a) => f(a),
  });

  it('deny skips that field of that task, raises policy-deny, and does not judge the same content again', async () => {
    let asked = 0;
    const h = await boot({ policies: [rule((a) => (asked++, (a.payload as { field: string }).field === 'state' ? { verdict: 'deny', reason: 'no state writes' } : { verdict: 'allow', reason: 'ok' }))] });
    const { ext, taskId } = await taken(h);
    await h.ledger.addThread({ commandId: h.cid(), taskId, by: 'user', kind: 'comment', text: 'comments still go' });
    await h.sync();
    expect(h.statusWrites()).toBe(0);
    expect(h.world.issues.get(ext)?.comments.map((c) => c.text)).toContain('comments still go');
    expect((await h.tracker.status({})).reasons).toContain('policy-deny');
    expect(await h.tracker.policyHolds({ state: 'denied' })).toHaveLength(1);
    const calls = asked;
    h.clock.advance(3 * MIN);
    await h.sync();
    expect(asked).toBe(calls);
    // changed content is judged again
    const t = await task(h, taskId);
    await h.ledger.transition({ commandId: h.cid(), taskId, event: 'hold', rev: t.rev, actor: 'user', evidence: { reason: 'x' } });
    await h.sync();
    expect(asked).toBeGreaterThan(calls);
    expect(h.statusWrites()).toBe(0);
  });

  it('an allowed ask is checked again before sending, and anything but an explicit allow keeps the hold', async () => {
    const h = await boot({ policies: [rule(() => ({ verdict: 'ask', reason: 'always asks, also after an answer' }))] });
    const { ext } = await taken(h);
    await h.sync();
    const [hold] = await h.tracker.policyHolds({ state: 'pending' });
    await h.tracker.policyAnswer({ commandId: h.cid(), key: hold!.key, verdict: 'allow' });
    h.clock.advance(3 * MIN);
    await h.sync();
    expect(h.statusWrites()).toBe(0);
    expect(h.world.issues.get(ext)?.state).toBeNull();
    expect(await h.trace()).toContain('tracker.write.held:policy-recheck');
    expect(await h.tracker.policyHolds({ state: 'allowed' })).toHaveLength(1);
  });

  it('ask holds the write until the user answers; allow sends it', async () => {
    const h = await boot({ policies: [{ actions: ['tracker.write'], irreversible: [], check: async (a, ctx) => ((a.payload as { field: string }).field === 'state' && ctx.answer !== 'allow' ? { verdict: 'ask', reason: 'confirm' } : { verdict: 'allow', reason: 'ok' }) }] });
    const { ext } = await taken(h);
    await h.sync();
    expect(h.statusWrites()).toBe(0);
    expect((await h.tracker.status({})).reasons).toContain('policy-ask');
    const [hold] = await h.tracker.policyHolds({ state: 'pending' });
    expect(hold).toBeDefined();
    expect(await h.tracker.policyAnswer({ commandId: h.cid(), key: hold!.key, verdict: 'allow' })).toEqual({ ok: true });
    await h.sync();
    expect(h.statusWrites()).toBe(1);
    expect(h.world.issues.get(ext)?.state).toBe('ready');
    expect((await h.tracker.status({})).reasons).toEqual([]);
    expect(await h.tracker.policyAnswer({ commandId: h.cid(), key: 'nope', verdict: 'allow' })).toMatchObject({ ok: false });
  });

  it('ask answered deny skips the write for good', async () => {
    const h = await boot({ policies: [rule(() => ({ verdict: 'ask', reason: 'confirm' }))] });
    await taken(h);
    await h.sync();
    const [hold] = await h.tracker.policyHolds({ state: 'pending' });
    await h.tracker.policyAnswer({ commandId: h.cid(), key: hold!.key, verdict: 'deny' });
    await h.sync();
    expect(h.statusWrites()).toBe(0);
    expect(await h.tracker.policyHolds({ state: 'denied' })).toHaveLength(1);
  });

  it('rewrite changes what goes out, for example masking a trace of a private system', async () => {
    const h = await boot({ policies: [rule((a) => ((a.payload as { field: string }).field === 'state' ? { verdict: 'allow', reason: 'mask', rewrite: { ...(a.payload as object), summary: 'masked' } } : { verdict: 'allow', reason: 'ok' }))] });
    const { ext } = await taken(h);
    await h.sync();
    expect((h.world.issues.get(ext) as unknown as { summaries: string[] }).summaries).toEqual(['masked']);
  });

  it('with no policy plugin writes go out unchanged', async () => {
    const h = await boot({ policies: [] });
    const { ext } = await taken(h);
    await h.sync();
    expect((h.world.issues.get(ext) as unknown as { summaries: string[] }).summaries[0]).toMatch(/^state: ready/);
  });
});

describe('one issue through one tracker: sites, unreadable and missing plugins, relink', () => {
  it('a readable holder on another site does not block; an unreadable holder blocks (the safe side)', async () => {
    const h = await boot({ second: true });
    const { ext } = await taken(h, { site: 'a.example' });
    h.world2!.addIssue({ id: ext, site: 'b.example' });
    // The holder is readable and names another site: allowed.
    expect(await h.tracker2Assign(ext)).toEqual({ ok: true });
    const h2 = await boot({ second: true });
    const t2 = await taken(h2, { site: 'a.example' });
    h2.world2!.addIssue({ id: t2.ext, site: 'b.example' });
    h2.world.down = true;
    expect(await h2.tracker2Assign(t2.ext)).toMatchObject({ ok: false, reason: expect.stringMatching(/already linked through the tracker fake/) });
  });

  it('a holder whose plugin is not loaded blocks the link (the safe side)', async () => {
    let dropped = false;
    const h = await boot({ second: true, lookup: (base) => ({ get: (id) => (dropped && id === 'fake' ? undefined : base.get(id)), list: () => base.list() }) });
    const { ext } = await taken(h, { site: 'a.example' });
    dropped = true;
    h.world2!.addIssue({ id: ext, site: 'b.example' });
    expect(await h.tracker2Assign(ext)).toMatchObject({ ok: false, reason: expect.stringMatching(/already linked through the tracker fake/) });
  });

  it('relink checks the site: another site may keep its link, the same site may not', async () => {
    const h = await boot({ second: true });
    const { ext } = await taken(h, { site: 'a.example' });
    await h.tracker.release({ commandId: h.cid(), tracker: 'fake', externalId: ext });
    h.world2!.addIssue({ id: ext, site: 'b.example' });
    expect(await h.tracker2Assign(ext)).toEqual({ ok: true });
    expect(await h.tracker.relink({ commandId: h.cid(), tracker: 'fake', externalId: ext })).toEqual({ ok: true });
    const g = await boot({ second: true });
    const t = await taken(g, { site: 'a.example' });
    await g.tracker.release({ commandId: g.cid(), tracker: 'fake', externalId: t.ext });
    g.world2!.addIssue({ id: t.ext, site: 'a.example' });
    expect(await g.tracker2Assign(t.ext)).toEqual({ ok: true });
    expect(await g.tracker.relink({ commandId: g.cid(), tracker: 'fake', externalId: t.ext })).toMatchObject({ ok: false, reason: expect.stringMatching(/already linked through the tracker fake2/) });
  });
});

describe('policy events and alerts for a held or denied write', () => {
  const rule = (f: (a: { payload: unknown }) => { verdict: 'allow' | 'deny' | 'ask'; reason: string }): PolicyPlugin => ({ actions: ['tracker.write'], irreversible: [], check: async (a) => f(a) });
  const hasBanned = (a: { payload: unknown }): boolean => JSON.stringify(a.payload).includes('banned-word');

  it('a deny leaves the policy event, a tracker event with the reason policy-deny, and the alert reason', async () => {
    const h = await boot({ policies: [rule((a) => (hasBanned(a) ? { verdict: 'deny', reason: 'banned content' } : { verdict: 'allow', reason: 'ok' }))] });
    const { ext, taskId } = await taken(h);
    await h.ledger.addThread({ commandId: h.cid(), taskId, by: 'user', kind: 'comment', text: 'this has a banned-word in it' });
    await h.sync();
    expect(h.world.issues.get(ext)?.comments.map((c) => c.text) ?? []).not.toContain('this has a banned-word in it');
    expect(h.policyEvents).toEqual([expect.objectContaining({ name: 'policy.verdict', outcome: 'deny' })]);
    expect(await h.trace()).toContain('tracker.write.denied:policy-deny');
    expect((await h.tracker.status({})).reasons).toContain('policy-deny');
    // the state write of the same task is not touched
    expect(h.statusWrites()).toBe(1);
  });

  it('an ask holds the write and leaves the tracker event that notification is built from', async () => {
    const h = await boot({ policies: [rule((a) => (hasBanned(a) ? { verdict: 'ask', reason: 'confirm' } : { verdict: 'allow', reason: 'ok' }))] });
    const { taskId } = await taken(h);
    await h.ledger.addThread({ commandId: h.cid(), taskId, by: 'user', kind: 'comment', text: 'banned-word' });
    await h.sync();
    expect(h.policyEvents).toEqual([expect.objectContaining({ name: 'policy.verdict', outcome: 'ask' })]);
    expect(await h.trace()).toContain('tracker.write.held:policy-ask');
    expect((await h.tracker.status({})).reasons).toContain('policy-ask');
  });

  it('the content of a held or denied write is not in the recorded events', async () => {
    const h = await boot({ policies: [rule(() => ({ verdict: 'deny', reason: 'no' }))] });
    const { taskId } = await taken(h);
    await h.ledger.addThread({ commandId: h.cid(), taskId, by: 'user', kind: 'comment', text: 'secret-looking text' });
    await h.sync();
    const out = await h.tracker.traceOutbox({ afterSeq: 0, limit: 1000 });
    expect(JSON.stringify(out)).not.toContain('secret-looking text');
  });
});

describe('one external issue is never linked through two trackers', () => {
  it('refuses to link an issue whose key an active link of another tracker plugin already holds, and writes nothing', async () => {
    const h = await boot({ second: true });
    const { ext } = await taken(h);
    const same = h.world2!.addIssue({ id: ext });
    const r = await h.tracker2Assign(same.id);
    expect(r).toMatchObject({ ok: false, reason: expect.stringMatching(/already linked through the tracker fake/) });
    expect(h.world2!.writes).toEqual([]);
    expect(await h.tracker.links({ tracker: 'fake2' })).toEqual([]);
    expect(await h.ledger.find({ limit: 10 })).toHaveLength(1);
  });

  it('a link that was sent back no longer holds the issue, so the other tracker can take it', async () => {
    const h = await boot({ second: true });
    const { ext } = await taken(h);
    await h.tracker.release({ commandId: h.cid(), tracker: 'fake', externalId: ext });
    h.world2!.addIssue({ id: ext });
    expect(await h.tracker2Assign(ext)).toEqual({ ok: true });
  });

  it('the first tracker cannot relink while the other one holds the issue (and can after that one lets go)', async () => {
    const h = await boot({ second: true });
    const { ext } = await taken(h);
    await h.tracker.release({ commandId: h.cid(), tracker: 'fake', externalId: ext });
    h.world2!.addIssue({ id: ext });
    expect(await h.tracker2Assign(ext)).toEqual({ ok: true });
    expect(await h.tracker.relink({ commandId: h.cid(), tracker: 'fake', externalId: ext })).toMatchObject({ ok: false, reason: expect.stringMatching(/already linked through the tracker fake2/) });
    await h.tracker.release({ commandId: h.cid(), tracker: 'fake2', externalId: ext });
    expect(await h.tracker.relink({ commandId: h.cid(), tracker: 'fake', externalId: ext })).toEqual({ ok: true });
  });

  it('different keys on the two trackers do not interfere', async () => {
    const h = await boot({ second: true });
    await taken(h);
    const other = h.world2!.addIssue({ id: 'OTHER-1' });
    expect(await h.tracker2Assign(other.id)).toEqual({ ok: true });
  });
});

describe('stored data and trace', () => {
  it('the tracker namespace records its schema version', async () => {
    const h = await boot();
    const row = await h.storage.namespace('tracker').transaction((tx) => tx.get('_schema', 'tracker'));
    expect(row).toMatchObject({ version: 2 });
  });

  it('assignment, push and pull leave trace events that the trace module can pull', async () => {
    const h = await boot();
    await taken(h);
    await h.sync();
    const names = (await h.trace()).map((s) => s.split(':')[0]);
    expect(names).toEqual(expect.arrayContaining(['tracker.assign.started', 'tracker.assign.done', 'tracker.sync.pulled', 'tracker.sync.pushed']));
  });
});
