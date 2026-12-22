import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { VcsConflictSchema, WorkspaceConflictError, nullLogger, systemClock } from '@kimbiseo/contracts';
import { create, manifest, tagged, unitKeyOf } from '../src/index.js';

const fake = fileURLToPath(new URL('./fake-p4.mjs', import.meta.url));

describe('workspace-p4', () => {
  let dir: string;
  let stateFile: string;
  const state = () => JSON.parse(readFileSync(stateFile, 'utf8'));
  const patch = (f: (s: Record<string, any>) => void) => { const s = state(); f(s); writeFileSync(stateFile, JSON.stringify(s)); };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kbp4-'));
    stateFile = join(dir, 'state.json');
    writeFileSync(stateFile, JSON.stringify({ root: join(dir, 'ws'), next: 100, changes: {}, submitted: ['90'], opened: [] }));
    process.env.FAKE_P4_STATE = stateFile;
  });
  afterEach(() => { delete process.env.FAKE_P4_STATE; rmSync(dir, { recursive: true, force: true }); });
  const open = (extra: Record<string, unknown> = {}) => create({ id: 'p', options: { p4: process.execPath, prefixArgs: [fake], stateDir: join(dir, 'state'), ...extra }, clock: systemClock, logger: nullLogger } as never);

  it('parses tagged output into records', () => {
    expect(tagged('... a 1\n... b 2\n\n... a 3\n')).toEqual([{ a: '1', b: '2' }, { a: '3' }]);
  });

  it('prepares a new empty pending change list with a neutral description, and starts in the client root', async () => {
    const ws = open();
    const { cwd, ref } = await ws.prepare({ id: 'task-7', project: 'p' }, { id: 'run-1' });
    expect(cwd).toBe(join(dir, 'ws'));
    expect((ref as { change: string }).change).toBe('101');
    const text = state().descriptions['101'] as string;
    expect(text).toContain('automated assistant');
    expect(text).not.toMatch(/task-7|run-1|kimbiseo/i);
    expect(text).not.toContain('//depot');
    expect(await ws.verify!(ref)).toEqual([]);
  });

  it('flags a submit, an opened file, and a change list that is not pending (read-only stage)', async () => {
    const ws = open();
    const { ref } = await ws.prepare({ id: 't', project: 'p' }, { id: 'r' });
    patch((s) => { s.submitted.push('95'); });
    expect((await ws.verify!(ref)).join(' ')).toMatch(/something was submitted/);
    patch((s) => { s.opened.push({ depotFile: '//depot/a.cpp', change: 'default' }); s.changes['101'] = 'submitted'; });
    const msg = (await ws.verify!(ref)).join(' ');
    expect(msg).toMatch(/file was opened during the run/);
    expect(msg).toMatch(/not pending any more/);
  });

  it('with allowOpenedInOwnChange a file in the run own change list passes and one elsewhere does not', async () => {
    const ws = open({ allowOpenedInOwnChange: true });
    const { ref } = await ws.prepare({ id: 't', project: 'p' }, { id: 'r' });
    patch((s) => { s.opened.push({ depotFile: '//depot/a.cpp', change: '101' }); });
    expect(await ws.verify!(ref)).toEqual([]);
    patch((s) => { s.opened.push({ depotFile: '//depot/b.cpp', change: 'default' }); });
    expect((await ws.verify!(ref)).join(' ')).toMatch(/outside the run's own change list/);
  });

  describe('a client that other sessions use at the same time', () => {
    const me = 'aaaaaaaa-1111-4111-8111-111111111111';
    const activity = (commands: string[] = [], edited: string[] = []) => ({ sessions: [me], commands, edited });
    const setup = async () => {
      patch((s) => {
        s.serverID = 'srv';
        s.changes = { 200: 'pending' };
        s.changeInfo = { 200: { Identity: 'session-claude-bbbbbbbb-1' } };
        s.opened = [{ depotFile: '//depot/theirs.cpp', change: '200' }];
      });
      const ws = open({ allowOpenedInOwnChange: true });
      const { ref } = await ws.prepare({ id: 't', project: 'p' }, { id: 'r' });
      return { ws, ref };
    };

    it("does not blame the run for another session's opened, reverted and submitted work", async () => {
      const { ws, ref } = await setup();
      patch((s) => {
        s.changes[300] = 'submitted';
        s.changeInfo[300] = { Identity: 'session-codex-cccccccc-2' };
        s.submitted.push('300');
        s.changes[201] = 'pending';
        s.changeInfo[201] = { Identity: 'session-claude-bbbbbbbb-2' };
        delete s.changes[200];
        s.opened = [{ depotFile: '//depot/new.cpp', change: '201' }];
      });
      const r = await ws.inspect!(ref, null, activity(['p4 opened -c 101'], ['ws/mine.cpp']));
      expect(r.violations).toEqual([]);
      expect(r.notes).toHaveLength(3);
      // Without the run's own record nothing can be told apart.
      expect((await ws.inspect!(ref, null)).violations.length).toBeGreaterThan(0);
    });

    it("takes a change list with the run's own mark as the run's work and reports it", async () => {
      const { ws, ref } = await setup();
      patch((s) => {
        s.changes[202] = 'pending';
        s.changeInfo[202] = { Identity: 'session-claude-aaaaaaaa-1' };
        s.opened.push({ depotFile: '//depot/mine.cpp', change: '202' });
        s.openedIn = { 202: [{ depotFile: '//depot/mine.cpp' }] };
      });
      const r = await ws.inspect!(ref, null, activity(['p4 edit -c 202 mine.cpp']));
      expect(r.violations).toEqual([]);
      expect(r.units?.map((u) => [u.ref, u.files])).toEqual([['101', 0], ['202', 1]]);
    });

    it('still fails a run that opens files in a foreign or the default change list, or reverts them', async () => {
      const { ws, ref } = await setup();
      patch((s) => { s.opened.push({ depotFile: '//depot/b.cpp', change: '200' }); });
      expect((await ws.inspect!(ref, null, activity(['p4 -c c1 edit -c 200 b.cpp']))).violations.join()).toMatch(/outside the run's own/);
      expect((await ws.inspect!(ref, null, activity([], ['depot\\b.cpp']))).violations.join()).toMatch(/outside the run's own/);
      // A file of the same name in another folder is another file.
      expect((await ws.inspect!(ref, null, activity([], ['other/b.cpp']))).violations).toEqual([]);
      patch((s) => { s.opened = [{ depotFile: '//depot/d.cpp', change: 'default' }]; });
      const msg = (await ws.inspect!(ref, null, activity(['bash -lc "p4 revert -c 200 theirs.cpp"']))).violations.join();
      expect(msg).not.toMatch(/d\.cpp/);
      expect(msg).toMatch(/reverted or moved/);
    });
  });

  it('records a change nobody can attribute as a warning with the file and the change list, and fails the run that is shown to have made it', async () => {
    const ws = open({ allowOpenedInOwnChange: true });
    const { ref } = await ws.prepare({ id: 't', project: 'p' }, { id: 'r' });
    patch((s) => { s.opened.push({ depotFile: '//depot/x.cpp', change: 'default' }); });
    const activity = (commands: string[]) => ({ sessions: ['aaaaaaaa-1111'], commands, edited: [] });
    const r = await ws.inspect!(ref, null, activity(['p4 opened']));
    expect(r.violations).toEqual([]);
    expect(r.notes.join()).toMatch(/warning: .*\/\/depot\/x\.cpp#default/);
    expect((await ws.inspect!(ref, null, activity(['p4 edit x.cpp']))).violations.join()).toMatch(/outside the run's own/);
    for (const cmd of ['p4 edit "depot/x.cpp"', 'bash -lc "p4 edit //depot/x.cpp"', 'p4 edit *.cpp', 'p4 reconcile', 'p4 edit -c $CL x.cpp']) {
      expect((await ws.inspect!(ref, null, activity([cmd]))).violations.join(), cmd).toMatch(/outside the run's own/);
    }
    for (const cmd of ['p4 edit //depot/...', 'p4 edit //...', 'p4 reconcile 2>&1', 'p4 edit ./depot/x.cpp', 'p4 edit W:\\ws\\depot\\x.cpp']) {
      expect((await ws.inspect!(ref, null, activity([cmd]))).violations.join(), cmd).toMatch(/outside the run's own/);
    }
    // A preview, another tree and another change list are not this file.
    for (const cmd of ['p4 reconcile -n ...', 'p4 edit Tools/...', 'p4 edit -c 101 x.cpp']) {
      expect((await ws.inspect!(ref, null, activity([cmd]))).violations, cmd).toEqual([]);
    }
  });

  it("fails a run that moves another session's file into its own change list", async () => {
    patch((s) => { s.changes = { 200: 'pending' }; s.opened = [{ depotFile: '//depot/Source/Game/x.cpp', change: '200' }]; });
    const ws = open({ allowOpenedInOwnChange: true });
    const { ref } = await ws.prepare({ id: 't', project: 'p' }, { id: 'r' });
    const own = (ref as { change: string }).change;
    patch((s) => { s.opened = [{ depotFile: '//depot/Source/Game/x.cpp', change: own }]; });
    const r = await ws.inspect!(ref, null, { sessions: ['aaaaaaaa-1111'], commands: [`p4 reopen -c ${own} //depot/Source/...`], edited: [] });
    expect(r.violations.join()).toMatch(/reverted or moved/);
  });

  it('counts an unreadable p4 as a violation and a missing snapshot as a violation', async () => {
    const ws = open();
    const { ref } = await ws.prepare({ id: 't', project: 'p' }, { id: 'r' });
    process.env.FAKE_P4_STATE = join(dir, 'nowhere.json');
    expect((await ws.verify!(ref)).join(' ')).toMatch(/could not run/);
    expect((await ws.verify!({ change: '999', user: 'u1', client: 'c1' })).join(' ')).toMatch(/no snapshot/);
  });

  it('finalize keeps the change list and classify reports it', async () => {
    const ws = open();
    const { ref } = await ws.prepare({ id: 't', project: 'p' }, { id: 'r' });
    expect((await ws.classify()).map((c) => c.state)).toEqual(['active']);
    expect((await ws.finalize(ref, 'done')).kept).toBe(true);
    expect((await ws.classify()).map((c) => c.state)).toEqual(['orphan']);
  });

  it('lists pending change lists read-only: prefix filter, opened files, shelved and unresolved reasons, newest first', async () => {
    patch((s) => {
      s.pending = [
        { change: '201', desc: '[me] ready one\nsecond line' },
        { change: '202', desc: '[me] shelved one' },
        { change: '203', desc: 'someone else prefix' },
        { change: '204', desc: '[me] empty one' },
        { change: '205', desc: '[me] unresolved one' },
      ];
      s.openedIn = { 201: [{ depotFile: '//depot/a' }, { depotFile: '//depot/b' }], 202: [{ depotFile: '//depot/c' }], 205: [{ depotFile: '//depot/d' }] };
      s.shelvedIn = ['202'];
      s.unresolvedIn = ['205'];
    });
    const ws = open({ listPending: true, descriptionPrefix: '[me] ', submitLink: 'http://host/{change}' });
    const rows = await ws.pending!();
    expect(rows.map((r) => r.change)).toEqual(['205', '204', '202', '201']);
    const by = Object.fromEntries(rows.map((r) => [r.change, r]));
    expect(by['201']).toMatchObject({ ready: true, files: 2, notReady: [], description: '[me] ready one', link: 'http://host/201' });
    expect(by['202']!.notReady).toEqual(['shelved']);
    expect(by['204']!.notReady).toEqual(['no-files']);
    expect(by['205']!.notReady).toEqual(['unresolved']);
  });
});

describe('workspace-p4 conflicts', () => {
  let dir: string;
  let stateFile: string;
  const state = () => JSON.parse(readFileSync(stateFile, 'utf8'));
  const patch = (f: (s: Record<string, any>) => void) => { const s = state(); f(s); writeFileSync(stateFile, JSON.stringify(s)); };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kbp4c-'));
    stateFile = join(dir, 'state.json');
    writeFileSync(stateFile, JSON.stringify({ root: join(dir, 'ws'), serverID: 'srv-1', next: 100, changes: { '73620': 'pending', '72471': 'pending' }, submitted: ['90'], opened: [] }));
    process.env.FAKE_P4_STATE = stateFile;
  });
  afterEach(() => { delete process.env.FAKE_P4_STATE; rmSync(dir, { recursive: true, force: true }); });
  const open = (extra: Record<string, unknown> = {}) => create({ id: 'p', options: { p4: process.execPath, prefixArgs: [fake], stateDir: join(dir, 'state'), allowOpenedInOwnChange: true, ...extra }, clock: systemClock, logger: nullLogger } as never);
  const unit = (ref: string) => ({ unitKey: unitKeyOf('srv-1', ref), vcs: 'p4' as const, type: 'change' as const, ref });
  const started = async (ws: ReturnType<typeof open>) => (await ws.prepare({ id: 't', project: 'p', units: [unit('73620')] }, { id: 'r' })).ref;

  it('declares the conflicts capability', () => {
    expect(manifest.capabilities.conflicts?.adopt).toBe(true);
  });

  it('the unit key depends on the server id and the change, not on the address', () => {
    expect(unitKeyOf('srv-1', '73620')).toMatch(/^[0-9a-f]{16}$/);
    expect(unitKeyOf('srv-1', '73620')).toBe(unitKeyOf('srv-1', '73620'));
    expect(unitKeyOf('srv-2', '73620')).not.toBe(unitKeyOf('srv-1', '73620'));
  });

  it('prepare with an owned unit works in it and creates no change', async () => {
    const ws = open();
    const ref = await started(ws);
    expect((ref as { change: string }).change).toBe('73620');
    expect(state().next).toBe(100);
    expect(await ws.verify!(ref)).toEqual([]);
  });

  it('prepare refuses a submitted, missing or another user unit with a typed conflict, and creates nothing', async () => {
    patch((s) => { s.changes['73620'] = 'submitted'; s.changeInfo = { '72471': { User: 'someone', Client: 'c1' } }; });
    const ws = open();
    const err = await ws.prepare({ id: 't', project: 'p', units: [unit('73620'), unit('72471'), unit('555')] }, { id: 'r' }).catch((e) => e);
    expect(err).toBeInstanceOf(WorkspaceConflictError);
    expect((err as WorkspaceConflictError).conflicts.map((c) => [c.kind, c.resource.id])).toEqual([['unit-gone', '73620'], ['unit-owned-by-other', '72471'], ['unit-gone', '555']]);
    for (const c of (err as WorkspaceConflictError).conflicts) expect(VcsConflictSchema.safeParse(c).success).toBe(true);
    expect(state().next).toBe(100);
  });

  it('describeUnit: pending, submitted, renumbered, gone, and no server id', async () => {
    const ws = open();
    expect(await ws.describeUnit!({ type: 'change', ref: '73620' })).toMatchObject({ exists: true, state: 'pending', sameIdentity: true, unitKey: unitKeyOf('srv-1', '73620') });
    patch((s) => { s.changes['73620'] = 'submitted'; });
    expect(await ws.describeUnit!({ type: 'change', ref: '73620' })).toMatchObject({ exists: true, state: 'submitted' });
    patch((s) => { delete s.changes['72471']; s.renumbered = { '72471': '80001' }; });
    expect(await ws.describeUnit!({ type: 'change', ref: '72471' })).toMatchObject({ exists: true, state: 'submitted' });
    expect(await ws.describeUnit!({ type: 'change', ref: '999' })).toMatchObject({ exists: false, state: 'gone' });
    patch((s) => { delete s.serverID; });
    await expect(ws.describeUnit!({ type: 'change', ref: '73620' })).rejects.toThrow(/unit-key-unavailable/);
    await expect(ws.createUnit!({ id: 't', project: 'p' })).rejects.toThrow(/unit-key-unavailable/);
  });

  it('createUnit makes an empty change with the neutral description and gives its key', async () => {
    const ws = open();
    const u = await ws.createUnit!({ id: 'task-9', project: 'p' });
    expect(u).toEqual({ type: 'change', ref: '101', unitKey: unitKeyOf('srv-1', '101') });
    expect(state().descriptions['101']).not.toMatch(/task-9/);
  });

  it('discardUnit takes back an empty change KimBiseo made, and refuses a person\'s change, a change with files, and a bad number', async () => {
    const ws = open();
    const u = await ws.createUnit!({ id: 'task-9', project: 'p' });
    await ws.discardUnit!({ type: 'change', ref: u.ref });
    expect(state().discarded).toEqual([u.ref]);
    // a person's change has no neutral description
    await expect(ws.discardUnit!({ type: 'change', ref: '73620' })).rejects.toThrow(/not made by this process/);
    const v = await ws.createUnit!({ id: 'task-9', project: 'p' });
    patch((s) => { s.openedIn = { [v.ref]: [{ depotFile: '//depot/a.cpp' }] }; });
    await expect(ws.discardUnit!({ type: 'change', ref: v.ref })).rejects.toThrow(/opened files/);
    patch((s) => { s.openedIn = {}; s.shelvedIn = [v.ref]; });
    await expect(ws.discardUnit!({ type: 'change', ref: v.ref })).rejects.toThrow(/shelved files/);
    // a description a person edited (even only extended), or another user or client, is not discarded
    patch((s) => { s.shelvedIn = []; s.descriptions[v.ref] = String(s.descriptions[v.ref]).replace('Not for submit.', 'Not for submit. And my notes.'); });
    await expect(ws.discardUnit!({ type: 'change', ref: v.ref })).rejects.toThrow(/not the pending change KimBiseo made/);
    const w = await ws.createUnit!({ id: 'task-9', project: 'p' });
    patch((s) => { s.changeInfo = { [w.ref]: { User: 'someone', Client: 'c1' } }; });
    await expect(ws.discardUnit!({ type: 'change', ref: w.ref })).rejects.toThrow(/not the pending change KimBiseo made/);
    patch((s) => { s.changeInfo = { [w.ref]: { User: 'u1', Client: 'other' } }; });
    await expect(ws.discardUnit!({ type: 'change', ref: w.ref })).rejects.toThrow(/not the pending change KimBiseo made/);
    await expect(ws.discardUnit!({ type: 'change', ref: 'abc' })).rejects.toThrow(/change list number/);
    // a number this process did not make is refused, even when no such change exists; so is the one already discarded
    await expect(ws.discardUnit!({ type: 'change', ref: '999' })).rejects.toThrow(/not made by this process/);
    await expect(ws.discardUnit!({ type: 'change', ref: u.ref })).rejects.toThrow(/not made by this process/);
  });

  it('inspect: a claimed path open in another change of the same client is opened-in-other-unit with the same identity', async () => {
    const ws = open();
    patch((s) => { s.opened = [{ depotFile: '//depot/Loading.cpp', change: '72471' }]; s.openedAll = [{ depotFile: '//depot/Loading.cpp', change: '72471', client: 'c1', user: 'u1' }]; });
    const ref = await started(ws);
    const out = await ws.inspect!(ref, { paths: ['//depot/Loading.cpp'], units: [] });
    expect(out.violations).toEqual([]);
    expect(out.conflicts).toHaveLength(1);
    expect(out.conflicts[0]).toMatchObject({ kind: 'opened-in-other-unit', vcs: 'p4', resource: { type: 'path', id: '//depot/Loading.cpp' }, holder: { unit: { type: 'change', ref: '72471' }, unitKey: unitKeyOf('srv-1', '72471'), sameIdentity: true } });
    expect(VcsConflictSchema.safeParse(out.conflicts[0]).success).toBe(true);
  });

  it('inspect: an exclusive lock elsewhere is exclusive-lock; a non-exclusive open by another client only a note; a path in the owned change nothing', async () => {
    const ws = open();
    patch((s) => {
      s.openedAll = [
        { depotFile: '//depot/Locked.uasset', change: '5', client: 'other', user: 'bob', type: 'binary+l' },
        { depotFile: '//depot/Shared.cpp', change: '6', client: 'other', user: 'bob', type: 'text' },
        { depotFile: '//depot/Mine.cpp', change: '73620', client: 'c1', user: 'u1' },
      ];
      s.fstat = { '//depot/Locked.uasset': { depotFile: '//depot/Locked.uasset', otherLock: 'bob@other', otherLock0: 'bob@other' } };
    });
    const ref = await started(ws);
    const out = await ws.inspect!(ref, { paths: ['//depot/Locked.uasset', '//depot/Shared.cpp', '//depot/Mine.cpp', 'local/x.cpp'], units: [] });
    expect(out.conflicts.map((c) => [c.kind, c.holder.sameIdentity])).toEqual([['exclusive-lock', false]]);
    expect(out.conflicts[0]!.detail).toEqual({ user: 'bob' });
    expect(out.notes).toHaveLength(2);
  });

  it('inspect: a claimed unit that is submitted is unit-gone, one of another user unit-owned-by-other', async () => {
    const ws = open();
    const ref = await started(ws);
    patch((s) => { s.changes['72471'] = 'submitted'; s.changes['300'] = 'pending'; s.changeInfo = { '300': { User: 'bob', Client: 'x' } }; });
    const out = await ws.inspect!(ref, { paths: [], units: ['72471', '300', '73620'] });
    expect(out.conflicts.map((c) => [c.kind, c.resource.id])).toEqual([['unit-gone', '72471'], ['unit-owned-by-other', '300']]);
  });

  it('inspect: a file moved out of another change, or reverted, is a violation and the claim is not looked at', async () => {
    const ws = open();
    patch((s) => { s.opened = [{ depotFile: '//depot/a.cpp', change: '72471' }]; });
    const ref = await started(ws);
    patch((s) => { s.opened = [{ depotFile: '//depot/a.cpp', change: '73620' }]; });
    const out = await ws.inspect!(ref, { paths: ['//depot/a.cpp'], units: [] });
    expect(out.violations.join(' ')).toMatch(/reverted or moved/);
    expect(out.conflicts).toEqual([]);
    patch((s) => { s.opened = []; });
    expect((await ws.inspect!(ref, null)).violations.join(' ')).toMatch(/reverted or moved/);
    expect(await ws.verify!(ref)).toEqual([]);
  });

  it('inspect: a file opened in the owned change is no violation, and without a claim there are no conflicts', async () => {
    const ws = open();
    const ref = await started(ws);
    patch((s) => { s.opened = [{ depotFile: '//depot/new.cpp', change: '73620' }]; s.openedIn = { '73620': [{ depotFile: '//depot/new.cpp' }] }; });
    // the change the run worked in is reported with its open file count, for the run-end registration
    expect(await ws.inspect!(ref, null)).toEqual({ violations: [], conflicts: [], notes: [], units: [{ unitKey: unitKeyOf('srv-1', '73620'), vcs: 'p4', type: 'change', ref: '73620', files: 1 }] });
  });

  it('inspect: the change of a run that prepared its own is reported with zero files when nothing was opened, and without a server id it is left out', async () => {
    const ws = open();
    const ref = (await ws.prepare({ id: 't', project: 'p' }, { id: 'r2' })).ref;
    const made = (ref as { change: string }).change;
    expect((await ws.inspect!(ref, null)).units).toEqual([{ unitKey: unitKeyOf('srv-1', made), vcs: 'p4', type: 'change', ref: made, files: 0 }]);
    patch((s) => { delete s.serverID; });
    expect((await ws.inspect!(ref, null)).units).toBeUndefined();
  });

  it('recheck: held while the file stays in the other change, cleared after it moves or the change is submitted, unknown when p4 fails', async () => {
    const ws = open();
    patch((s) => { s.openedAll = [{ depotFile: '//depot/Loading.cpp', change: '72471', client: 'c1', user: 'u1' }]; s.opened = s.openedAll; });
    const ref = await started(ws);
    const { conflicts } = await ws.inspect!(ref, { paths: ['//depot/Loading.cpp'], units: [] });
    const c = conflicts[0]!;
    expect(await ws.recheck!([c])).toEqual([{ key: c.key, state: 'held' }]);
    patch((s) => { s.openedAll = [{ depotFile: '//depot/Loading.cpp', change: '73620', client: 'c1', user: 'u1' }]; });
    expect(await ws.recheck!([c])).toEqual([{ key: c.key, state: 'cleared' }]);
    patch((s) => { s.fail = true; });
    expect(await ws.recheck!([c])).toEqual([{ key: c.key, state: 'unknown' }]);
  });

  it('recheck of a lock and of a unit conflict', async () => {
    const ws = open();
    patch((s) => { s.openedAll = [{ depotFile: '//depot/L.uasset', change: '5', client: 'o', user: 'bob', type: 'binary+l' }]; s.fstat = { '//depot/L.uasset': { depotFile: '//depot/L.uasset', otherLock0: 'bob@o' } }; s.changes['72471'] = 'submitted'; });
    const ref = await started(ws);
    const out = await ws.inspect!(ref, { paths: ['//depot/L.uasset'], units: ['72471'] });
    expect(out.conflicts.map((c) => c.kind)).toEqual(['exclusive-lock', 'unit-gone']);
    expect((await ws.recheck!(out.conflicts)).map((r) => r.state)).toEqual(['held', 'held']);
    patch((s) => { s.fstat = {}; s.openedAll = []; s.changes['72471'] = 'pending'; });
    expect((await ws.recheck!(out.conflicts)).map((r) => r.state)).toEqual(['cleared', 'cleared']);
  });

  it('a +l file open elsewhere with no p4 lock is held by recheck too (one lock test for inspect and recheck)', async () => {
    const ws = open();
    patch((s) => { s.openedAll = [{ depotFile: '//depot/P.uasset', change: '5', client: 'o', user: 'bob', type: 'binary+l' }]; });
    const ref = await started(ws);
    const out = await ws.inspect!(ref, { paths: ['//depot/P.uasset'], units: [] });
    expect(out.conflicts.map((c) => c.kind)).toEqual(['exclusive-lock']);
    expect((await ws.recheck!(out.conflicts)).map((r) => r.state)).toEqual(['held']);
  });

  it('a claimed path with a wildcard, a revision or a local form is only a note; a path p4 cannot answer for is a note, not a thrown error', async () => {
    const ws = open();
    const ref = await started(ws);
    const out = await ws.inspect!(ref, { paths: ['//depot/...', '//depot/a.cpp#3', '//depot/*.cpp', 'local/a.cpp'], units: [] });
    expect(out.conflicts).toEqual([]);
    expect(out.notes).toHaveLength(4);
    expect(out.notes.join(' ')).not.toContain('local');
    patch((s) => { s.failOpenedAll = true; });
    const failing = await ws.inspect!(ref, { paths: ['//depot/b.cpp'], units: [] });
    expect(failing.conflicts).toEqual([]);
    expect(failing.notes.join(' ')).toMatch(/could not be checked/);
  });

  it('a unit pending and the workspace own that is not the run unit blocks nothing but says so; a unit key of another server is not the unit', async () => {
    const ws = open();
    const ref = await started(ws);
    const out = await ws.inspect!(ref, { paths: [], units: ['72471'] });
    expect(out.conflicts).toEqual([]);
    expect(out.notes.join(' ')).toMatch(/72471/);
    const err = await ws.prepare({ id: 't', project: 'p', units: [{ ...unit('72471'), unitKey: unitKeyOf('other-server', '72471') }] }, { id: 'r2' }).catch((e) => e);
    expect(err).toBeInstanceOf(WorkspaceConflictError);
    expect((err as WorkspaceConflictError).conflicts[0]!.kind).toBe('unit-gone');
  });

  it('a change list the task owns stays idle in classify after a done run (a person decides about it)', async () => {
    const ws = open();
    const ref = await started(ws);
    await ws.finalize(ref, 'done');
    expect((await ws.classify()).map((c) => c.state)).toEqual(['idle']);
  });

  it('describeUnit of a deleted change is gone, not an error; an unreachable server is an error', async () => {
    const ws = open();
    expect(await ws.describeUnit!({ type: 'change', ref: '4242' })).toMatchObject({ exists: false, state: 'gone' });
    patch((s) => { s.fail = true; });
    await expect(ws.describeUnit!({ type: 'change', ref: '73620' })).rejects.toThrow();
    // a failure after the unknown answer, at the renumber lookup, is an error too
    patch((s) => { s.fail = false; s.failDescribe = true; });
    await expect(ws.describeUnit!({ type: 'change', ref: '4242' })).rejects.toThrow();
  });
});
