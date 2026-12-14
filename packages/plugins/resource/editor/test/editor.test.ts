import { describe, expect, it } from 'vitest';
import { ResourceDefSchema } from '@kimbiseo/contracts';
import { resourceCases, runCases } from '@kimbiseo/sdk/testing';
import type { ResourceDef } from '@kimbiseo/contracts';
import { createEditorPlugin, manifest, matchesEditor, parsePsClock, parsePsLine, programPath } from '@kimbiseo/resource-editor';
import type { EditorProcess } from '@kimbiseo/resource-editor';

const def = (match: Record<string, unknown> | undefined): ResourceDef => {
  const { schemaVersion: _v, ...rest } = ResourceDefSchema.parse({ schemaVersion: 1, id: 'editor-1', plugin: 'app-editor', capacity: 1, readCapacity: 1, startWithinMin: null, userProtected: true, ...(match ? { match } : {}) });
  return rest;
};

const T0 = Date.parse('2026-12-09T00:00:00Z');
const BORN = Date.parse('2026-12-08T20:00:00Z');
const ed = (pid: number, over: Partial<EditorProcess> = {}): EditorProcess => ({ pid, name: 'C:\\Tools\\Editor.exe', commandLine: 'Editor.exe -project demo', bornAtMs: BORN, cpuMs: 1000, ...over });
const iso = (ms: number) => new Date(ms).toISOString();

/** A plugin over a list that the test changes between observations, and a clock that it moves. */
function rig(initial: EditorProcess[]) {
  const state = { procs: initial, now: T0 };
  const plugin = createEditorPlugin(
    async () => state.procs,
    () => state.now,
  );
  return { state, plugin };
}

describe('resource-editor (grant-decisions.md 9.2)', () => {
  it('ME-g: reports only; it has no bind and no stop, and no availability of its own', () => {
    expect(manifest).toEqual({ slot: 'resource', apiVersion: '1.0.0', capabilities: { bind: false, stop: false, availability: false } });
    const p = createEditorPlugin(async () => []);
    expect(p.kind).toBe('app-editor');
    expect(p.bind).toBeUndefined();
    expect(p.stop).toBeUndefined();
  });

  it('ME-a: a running editor is present with its pid, its start time and an activity entry', async () => {
    const { plugin } = rig([ed(11), { ...ed(12), name: 'other.exe', commandLine: 'other.exe' }]);
    const o = await plugin.observe(def({ name: 'editor.EXE' }));
    expect(o).toEqual({ present: true, pids: [11], activity: [{ pid: 11, bornAt: iso(BORN), lastAt: iso(T0) }] });
    expect(o.available).toBeUndefined();
  });

  it('ME-b: nothing matching is not present and has no activity', async () => {
    expect(await rig([ed(11)]).plugin.observe(def({ name: 'nothing.exe' }))).toEqual({ present: false });
  });

  it('never reports the host process itself', async () => {
    expect(await rig([ed(process.pid)]).plugin.observe(def({ name: 'Editor.exe' }))).toEqual({ present: false });
  });

  it('refuses a file with no match or an extra field', async () => {
    const { plugin } = rig([]);
    await expect(plugin.observe(def(undefined))).rejects.toThrow();
    await expect(plugin.observe(def({}))).rejects.toThrow(/match needs name or commandLine/);
    await expect(plugin.observe(def({ name: 'x', extra: 1 }))).rejects.toThrow();
  });

  it('ME-c and ME-d: lastAt moves only when the CPU time rises', async () => {
    const { state, plugin } = rig([ed(11, { cpuMs: 1000 })]);
    const d = def({ name: 'Editor.exe' });
    await plugin.observe(d);
    state.now = T0 + 60_000;
    state.procs = [ed(11, { cpuMs: 1000 })];
    expect((await plugin.observe(d)).activity?.[0]?.lastAt).toBe(iso(T0));
    state.now = T0 + 120_000;
    state.procs = [ed(11, { cpuMs: 1500 })];
    expect((await plugin.observe(d)).activity?.[0]?.lastAt).toBe(iso(T0 + 120_000));
    state.now = T0 + 180_000;
    expect((await plugin.observe(d)).activity?.[0]?.lastAt).toBe(iso(T0 + 120_000));
  });

  it('ME-e: a CPU time that cannot be read is lastAt null; a start time that cannot be read has no bornAt and null', async () => {
    const { plugin } = rig([ed(11, { cpuMs: null }), ed(12, { bornAtMs: null })]);
    const o = await plugin.observe(def({ name: 'Editor.exe' }));
    expect(o.activity).toEqual([
      { pid: 11, bornAt: iso(BORN), lastAt: null },
      { pid: 12, lastAt: null },
    ]);
  });

  it('ME-f: the same pid with a later start time is a new process, not the old one', async () => {
    const { state, plugin } = rig([ed(11, { cpuMs: 9000 })]);
    const d = def({ name: 'Editor.exe' });
    await plugin.observe(d);
    state.now = T0 + 3_600_000;
    state.procs = [ed(11, { cpuMs: 9000, bornAtMs: T0 + 3_000_000 })];
    const o = await plugin.observe(d);
    expect(o.activity).toEqual([{ pid: 11, bornAt: iso(T0 + 3_000_000), lastAt: iso(T0 + 3_600_000) }]);
  });

  it('a start time that jitters inside the tolerance stays the same process, with a stable bornAt', async () => {
    const { state, plugin } = rig([ed(11)]);
    const d = def({ name: 'Editor.exe' });
    const first = await plugin.observe(d);
    state.now = T0 + 60_000;
    state.procs = [ed(11, { bornAtMs: BORN + 1500 })];
    const second = await plugin.observe(d);
    expect(second.activity?.[0]).toEqual({ pid: 11, bornAt: first.activity?.[0]?.bornAt, lastAt: iso(T0) });
  });

  it('the series of two resources do not mix, and an ended process is forgotten', async () => {
    const { state, plugin } = rig([ed(11)]);
    const a = def({ name: 'Editor.exe' });
    const b = { ...def({ name: 'Editor.exe' }), id: 'editor-2' };
    await plugin.observe(a);
    state.now = T0 + 60_000;
    expect((await plugin.observe(b)).activity?.[0]?.lastAt).toBe(iso(T0 + 60_000));
    state.procs = [];
    await plugin.observe(a);
    state.procs = [ed(11)];
    state.now = T0 + 120_000;
    expect((await plugin.observe(a)).activity?.[0]?.lastAt).toBe(iso(T0 + 120_000));
  });

  it.each([
    ['00:05', 5000],
    ['12:34', 754_000],
    ['01:02:03', 3_723_000],
    ['2-01:00:00', 176_400_000],
    ['garbage', null],
  ])('parsePsClock(%s)', (text, ms) => {
    expect(parsePsClock(text)).toBe(ms);
  });

  const MAC = '/opt/Epic Games/UE_5.6/UnrealEditor.app/Contents/MacOS/UnrealEditor';

  it('P2-1: a macOS program path with spaces is read from comm, and the name wanted matches it', () => {
    const p = parsePsLine(`  4321 02:10:05 00:12:30 ${MAC} -project=/data/Demo/Demo.uproject`, T0, new Map([[4321, MAC]]))!;
    expect(p.pid).toBe(4321);
    expect(p.bornAtMs).toBe(T0 - (2 * 3600 + 10 * 60 + 5) * 1000);
    expect(p.cpuMs).toBe(750_000);
    expect(p.name).toBe(MAC);
    expect(matchesEditor(p, { name: 'UnrealEditor' })).toBe(true);
    expect(matchesEditor(p, { name: 'unrealeditor', commandLine: 'Demo.uproject' })).toBe(true);
  });

  it('P2-1: a Linux name that comm cut at 15 characters is read from the first word of args', () => {
    const p = parsePsLine('77 10:00 00:01 /opt/ue/Binaries/Linux/UnrealEditor-Cmd -run=cook', T0, new Map([[77, 'UnrealEditor-Cm']]))!;
    expect(p.name).toBe('/opt/ue/Binaries/Linux/UnrealEditor-Cmd');
    expect(matchesEditor(p, { name: 'UnrealEditor-Cmd' })).toBe(true);
    expect(matchesEditor(p, { name: 'UnrealEditor' })).toBe(false);
  });

  it.each([
    ['vim', '/usr/bin/vim /opt/ue/UnrealEditor'],
    ['gdb', '/usr/bin/gdb /opt/ue/Binaries/Linux/UnrealEditor'],
    ['a flag then the program', '/usr/bin/other --open /opt/ue/UnrealEditor'],
    ['a macOS tool with the program path as an argument', `/usr/bin/lldb ${MAC}`],
  ])('P2-4: %s with the program as an argument does not match', (_n, args) => {
    const comm = args.startsWith('/usr/bin/lldb') ? '/usr/bin/lldb' : undefined;
    const p = parsePsLine(`88 10:00 00:01 ${args}`, T0, comm ? new Map([[88, comm]]) : new Map())!;
    expect(matchesEditor(p, { name: 'UnrealEditor' })).toBe(false);
  });

  it('P2-4: an unflagged argument is not part of the reported name', () => {
    const p = parsePsLine('90 10:00 00:01 /opt/ue/UnrealEditor /data/Demo.uproject', T0)!;
    expect(p.name).toBe('/opt/ue/UnrealEditor');
    expect(matchesEditor(p, { name: 'UnrealEditor' })).toBe(true);
    expect(programPath('UnrealEditor', undefined)).toBe('UnrealEditor');
    expect(matchesEditor(parsePsLine('89 10:00 00:01 /opt/ue/UnrealEditor-Cmd -x', T0)!, { name: 'UnrealEditor' })).toBe(false);
    expect(parsePsLine('not a ps line', T0)).toBeNull();
  });
  it('P2-2 and P3-1: passes the resource conformance cases, also with a running editor and with an unreadable start time', async () => {
    for (const procs of [[], [ed(11)], [ed(11, { cpuMs: null }), ed(12, { bornAtMs: null })]]) {
      const plugin = createEditorPlugin(async () => procs, () => T0);
      const results = await runCases('resource', resourceCases, { plugin, def: def({ name: 'Editor.exe' }) });
      expect(results.filter((r) => r.status !== 'pass')).toEqual([]);
      expect(results.length).toBeGreaterThanOrEqual(6);
    }
  });

  it('P3-1: the activity case refuses an entry with a lastAt and no bornAt', async () => {
    const bad = { kind: 'bad', observe: async () => ({ present: true, pids: [5], activity: [{ pid: 5, lastAt: iso(T0) }] }) };
    const results = await runCases('resource', resourceCases, { plugin: bad, def: def({ name: 'x' }) });
    expect(results.filter((r) => r.status === 'fail').map((r) => r.name)).toEqual([expect.stringContaining('activity entries')]);
  });
});
