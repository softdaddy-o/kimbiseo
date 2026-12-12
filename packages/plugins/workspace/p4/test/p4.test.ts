import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { create, tagged } from '../src/index.js';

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
