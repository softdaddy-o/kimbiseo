import { describe, expect, it } from 'vitest';
import { ResourceDefSchema } from '@kimbiseo/contracts';
import type { ResourceDef } from '@kimbiseo/contracts';
import { createEditorPlugin, manifest, parsePsClock } from '@kimbiseo/resource-editor';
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
});
