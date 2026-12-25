import { spawn } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { ResourceDefSchema, nullLogger, sleep } from '@kimbiseo/contracts';
import type { ResourceDef } from '@kimbiseo/contracts';
import { createProcessPlugin, listProcesses, manifest, matches, programName } from '@kimbiseo/resource-process';
import type { ProcessInfo } from '@kimbiseo/resource-process';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';

const def = (match: Record<string, unknown> | undefined): ResourceDef => {
  const { schemaVersion: _v, ...rest } = ResourceDefSchema.parse({ schemaVersion: 1, id: 'editor-main', plugin: 'process', capacity: 1, readCapacity: 1, startWithinMin: null, ...(match ? { match } : {}) });
  return rest;
};

const procs: ProcessInfo[] = [
  { pid: 11, name: 'C:\\Tools\\Editor.exe', commandLine: 'Editor.exe -project demo' },
  { pid: 12, name: 'other.exe', commandLine: 'other.exe --flag' },
  { pid: 13, name: 'Editor.exe', commandLine: 'Editor.exe -project second' },
];

describe('resource-process', () => {
  it('declares itself as a resource plugin without bind or stop', () => {
    expect(manifest).toEqual({ slot: 'resource', apiVersion: '1.0.0', capabilities: { bind: false, stop: false, availability: false } });
    const p = createProcessPlugin(async () => []);
    expect(p.kind).toBe('process');
    expect(p.bind).toBeUndefined();
    expect(p.stop).toBeUndefined();
  });

  it.each([
    ['name, with no case and no folder', { name: 'editor.EXE' }, [11, 13]],
    ['name and command line together', { name: 'Editor.exe', commandLine: 'second' }, [13]],
    ['command line only', { commandLine: '--flag' }, [12]],
  ])('matches by %s', async (_n, match, pids) => {
    const o = await createProcessPlugin(async () => procs).observe(def(match));
    expect(o).toEqual({ present: true, pids });
  });

  it('says not present when nothing matches', async () => {
    expect(await createProcessPlugin(async () => procs).observe(def({ name: 'nothing.exe' }))).toEqual({ present: false });
  });

  it('never reports the host process itself', async () => {
    const self: ProcessInfo = { pid: process.pid, name: 'Editor.exe', commandLine: 'Editor.exe' };
    expect(await createProcessPlugin(async () => [self]).observe(def({ name: 'Editor.exe' }))).toEqual({ present: false });
  });

  it('refuses a file with no match, so a file can never match every process', async () => {
    await expect(createProcessPlugin(async () => procs).observe(def(undefined))).rejects.toThrow(/expected object/);
    await expect(createProcessPlugin(async () => procs).observe(def({}))).rejects.toThrow(/match needs name or commandLine/);
    await expect(createProcessPlugin(async () => procs).observe(def({ name: 'x', extra: 1 }))).rejects.toThrow();
  });

  it.each([
    ['C:\\Tools\\Editor.exe', 'Editor.exe'],
    ['/usr/bin/editor', 'editor'],
    ['Editor.exe', 'Editor.exe'],
    ['dir/mixed\\path/Editor.exe', 'Editor.exe'],
  ])('programName(%s) is the same on every platform', (path, want) => {
    expect(programName(path)).toBe(want);
  });

  it('matches() is the same rule the plugin uses', () => {
    expect(matches(procs[0]!, { name: 'editor.exe' })).toBe(true);
    expect(matches(procs[1]!, { name: 'editor.exe' })).toBe(false);
  });

  it('a one-line resource file is valid and needs no code', () => {
    const parsed = ResourceDefSchema.parse({ schemaVersion: 1, id: 'editor-main', plugin: 'process', match: { name: 'Editor.exe' }, capacity: 1, readCapacity: 1, startWithinMin: null, userProtected: true });
    expect(parsed).toMatchObject({ id: 'editor-main', capacity: 1, userProtected: true, enabled: true, exclusiveWith: [], gatedBy: [] });
  });

  it('sees a real process by its command line, and sees it gone after it ends (own child, ended by pid)', async () => {
    const token = `kb-probe-${process.pid}-${Date.now()}`;
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)', token], { stdio: 'ignore', windowsHide: true });
    try {
      const probe = def({ commandLine: token });
      const plugin = createProcessPlugin(listProcesses);
      let seen = await plugin.observe(probe);
      for (let i = 0; i < 20 && !seen.present; i++) {
        await sleep(300);
        seen = await plugin.observe(probe);
      }
      expect(seen.present).toBe(true);
      expect(seen.pids).toContain(child.pid);
    } finally {
      child.kill();
    }
    await new Promise((r) => child.once('exit', r));
    const after = await createProcessPlugin(listProcesses).observe(def({ commandLine: token }));
    expect(after.present).toBe(false);
  });

  it('reads a command line in any language as it is: one such process does not break the list', async () => {
    // Hangul, a letter that the Korean code page has not, and the won sign, which that code page turns into a plain backslash (invalid JSON: no process was seen any more).
    const token = `kb-probe-${process.pid}-\ud55c\uae00-\u00fc-\u20a9-end`;
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)', token], { stdio: 'ignore', windowsHide: true });
    try {
      let mine: ProcessInfo | undefined;
      for (let i = 0; i < 20 && !mine; i++) {
        mine = (await listProcesses()).find((p) => p.pid === child.pid);
        if (!mine) await sleep(300);
      }
      expect(mine?.commandLine).toContain(token);
    } finally {
      child.kill();
    }
    await new Promise((r) => child.once('exit', r));
  });

  it('loads through the registry and passes the resource conformance suite', async () => {
    const registry = await createTestRegistry({ plugins: [{ id: 'resource-process', package: '@kimbiseo/resource-process' }], logger: nullLogger });
    expect(registry.failures).toEqual([]);
    expect(registry.manifestOf('resource-process')).toMatchObject({ slot: 'resource' });
    expect(registry.resources.get('process')?.kind).toBe('process');
    const results = await runConformance(registry, 'resource-process', { resourceDef: def({ commandLine: 'kimbiseo-conformance-probe-does-not-exist' }) });
    expect(results.filter((r) => r.status === 'fail')).toEqual([]);
    expect(results.filter((r) => r.status === 'pass').length).toBeGreaterThanOrEqual(5);
  });
});
