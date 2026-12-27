import { describe, expect, it } from 'vitest';
import { ResourceDefSchema } from '@kimbiseo/contracts';
import { resourceCases, runCases } from '@kimbiseo/sdk/testing';
import type { ResourceDef } from '@kimbiseo/contracts';
import { createEditorPlugin, manifest, matchesEditor, createLogReader, parseLogOpen, parseLogTime, parsePsClock, parsePsLine, programPath } from '@kimbiseo/resource-editor';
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

  it('ME-h: resources and leases that ask together share one process list; a list that failed fails only for those who shared it', async () => {
    let lists = 0;
    const p = createEditorPlugin(async () => {
      await new Promise((r) => setImmediate(r));
      if (++lists === 2) throw new Error('no list');
      return [ed(11)];
    });
    const d = def({ name: 'Editor.exe' });
    const first = p.observe(d);
    const shared = [p.observe(d), p.observe(d), p.observe(d)];
    expect((await first).present).toBe(true);
    expect((await Promise.allSettled(shared)).map((r) => r.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(lists).toBe(2);
    expect((await p.observe(d)).present).toBe(true);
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

describe('editor tool-call log (editor-call-log.md)', () => {
  const stamp = (ms: number) => {
    const d = new Date(ms);
    const p = (n: number, w = 2) => String(n).padStart(w, '0');
    return `[${d.getUTCFullYear()}.${p(d.getUTCMonth() + 1)}.${p(d.getUTCDate())}-${p(d.getUTCHours())}.${p(d.getUTCMinutes())}.${p(d.getUTCSeconds())}:${p(d.getUTCMilliseconds(), 3)}][  0]`;
  };
  const localOpen = (ms: number) => {
    const d = new Date(ms);
    const p = (n: number) => String(n).padStart(2, '0');
    return `Log file open, ${p(d.getMonth() + 1)}/${p(d.getDate())}/${p(d.getFullYear() % 100)} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  };
  const head = (bornMs: number) => `\uFEFF${localOpen(bornMs + 2000)}\n${stamp(bornMs + 3000)}LogInit: Display: start\n`;
  const canaryLine = (ms: number) => `${stamp(ms)}LogModelContextProtocol: Tool search enabled: registered 3 meta-tools (1 toolsets discoverable via list_toolsets)\n`;
  const callLine = (ms: number, tool = 'call_tool') => `${stamp(ms)}LogModelContextProtocol: Running tool: '${tool}'\n`;

  /** An in-memory log file the test appends to or replaces; the source counts what it was asked to read. */
  function file(initial: string) {
    const f = { text: initial, id: 'a', reads: [] as number[] };
    const source = async (_path: string, from: number) => {
      if (f.text === '\u0000missing') throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
      const buf = Buffer.from(f.text, 'utf8');
      f.reads.push(from);
      const identity = `${f.id}|${f.text.split(/\r?\n/)[0] ?? ''}`;
      if (buf.length < from) return { size: buf.length, text: '', bytes: 0, identity };
      const part = buf.subarray(from);
      return { size: buf.length, text: part.toString('utf8'), bytes: part.length, identity };
    };
    return { f, source };
  }
  const withLog = (path: string | undefined) => {
    const base = def({ name: 'Editor.exe' });
    return { ...base, options: path === undefined ? {} : { editorLog: path } } as ResourceDef;
  };
  const subject = (over: Partial<{ since: string; processes: Array<{ pid: number; bornAt: string }> }> = {}) => ({ since: iso(T0 - 3_600_000), processes: [{ pid: 11, bornAt: iso(BORN) }], ...over });
  const plugin = (source: Parameters<typeof createEditorPlugin>[2], procs: EditorProcess[] = [ed(11)]) => createEditorPlugin(async () => procs, () => T0, source);
  const unread = { process: 'present', useReadable: false, lastUseAt: null, signals: [{ name: 'editor-log-call', readable: false, at: null, kind: 'direct' }] };

  it('parses the engine log time (UTC, milliseconds) and the log open line (local time)', () => {
    expect(parseLogTime("[2026.12.19-07.53.02:058][806]LogModelContextProtocol: Running tool: 'list_toolsets'")).toBe(Date.UTC(2026, 11, 19, 7, 53, 2, 58));
    expect(parseLogTime('LogInit: no time')).toBeNull();
    expect(parseLogOpen('Log file open, 12/19/26 16:50:21')).toBe(new Date(2026, 11, 19, 16, 50, 21).getTime());
    expect(parseLogOpen('something else')).toBeNull();
  });

  it('a time that only rolls over is not a time: month 13, day 32, day 31 of a short month, hour 24, year 0000; the same for the open line', () => {
    for (const bad of ['[0000.01.01-00.00.00:000]', '[2026.13.01-00.00.00:000]', '[2026.12.32-00.00.00:000]', '[2026.11.31-00.00.00:000]', '[2026.12.19-24.00.00:000]', '[2026.12.19-07.60.00:000]', '[2026.12.19-07.00.60:000]', '[1999.12.19-07.00.00:000]']) {
      expect(parseLogTime(`${bad}[  0]LogModelContextProtocol: Running tool: 'x'`), bad).toBeNull();
    }
    expect(parseLogTime("[2024.02.29-23.59.59:999][  0]x")).toBe(Date.UTC(2024, 1, 29, 23, 59, 59, 999));
    expect(parseLogTime("[2026.02.29-00.00.00:000][  0]x")).toBeNull();
    expect(parseLogOpen('Log file open, 13/19/26 16:50:21')).toBeNull();
    expect(parseLogOpen('Log file open, 02/30/26 16:50:21')).toBeNull();
    expect(parseLogOpen('Log file open, 12/19/26 25:50:21')).toBeNull();
  });

  it('a call line whose time cannot be read, or a call time in the future, makes the log unread: never "no call", so never idle', async () => {
    const bad = head(BORN) + canaryLine(BORN + 5000) + "[0000.01.01-00.00.00:000][  0]LogModelContextProtocol: Running tool: 'call_tool'\n";
    expect(await plugin(file(bad).source).liveness!(withLog('e.log'), subject())).toEqual(unread);
    const future = head(BORN) + canaryLine(BORN + 5000) + callLine(T0 + 3_600_000);
    expect(await plugin(file(future).source).liveness!(withLog('e.log'), subject())).toEqual(unread);
    // a call a little ahead of the clock (skew) is still read
    const skew = head(BORN) + canaryLine(BORN + 5000) + callLine(T0 + 60_000);
    expect(await plugin(file(skew).source).liveness!(withLog('e.log'), subject())).toMatchObject({ useReadable: true });
  });

  it('the newest call line is the use: call lines of every tool count, list lines and other categories do not', async () => {
    const text = head(BORN) + canaryLine(BORN + 5000) + callLine(T0 - 600_000, 'list_toolsets') + `${stamp(T0 - 300_000)}LogModelContextProtocol: Listing tools (3)\n` + callLine(T0 - 120_000) + `${stamp(T0 - 60_000)}LogTemp: Running tool: 'x'\n`;
    const r = await plugin(file(text).source).liveness!(withLog('e.log'), subject());
    expect(r).toEqual({ process: 'present', useReadable: true, lastUseAt: iso(T0 - 120_000), signals: [{ name: 'editor-log-call', readable: true, at: iso(T0 - 120_000), kind: 'direct' }] });
  });

  it('no call since the editor started: the signal is read and shows no use; a call before the grant is not the holder use', async () => {
    const none = await plugin(file(head(BORN) + canaryLine(BORN + 5000)).source).liveness!(withLog('e.log'), subject());
    expect(none).toMatchObject({ process: 'present', useReadable: true, lastUseAt: null, signals: [{ readable: true, at: null }] });
    const old = await plugin(file(head(BORN) + canaryLine(BORN + 5000) + callLine(T0 - 7_200_000)).source).liveness!(withLog('e.log'), subject());
    expect(old).toMatchObject({ useReadable: true, lastUseAt: null, signals: [{ readable: true, at: iso(T0 - 7_200_000) }] });
  });

  it('a log that does not answer in time is unreadable, is read by one call at a time, and is read again once it answers', async () => {
    const { source } = file(head(BORN) + canaryLine(BORN + 5000));
    let go: () => void = () => undefined;
    const gate = new Promise<void>((r) => (go = r));
    let calls = 0;
    const read = createLogReader(async (path, from) => { calls++; await gate; return source(path, from); }, 20);
    expect(await Promise.all([read('e.log'), read('e.log'), read('e.log')])).toEqual(Array(3).fill({ ok: false, reason: 'unreadable' }));
    expect(await read('e.log')).toEqual({ ok: false, reason: 'unreadable' });
    expect(calls).toBe(1);
    go();
    await new Promise((r) => setImmediate(r));
    expect(await read('e.log')).toMatchObject({ ok: true, canary: true });
  });

  it('reads only the new bytes on the next read, keeps an incomplete line for later, and starts over when the file became smaller', async () => {
    const { f, source } = file(head(BORN) + canaryLine(BORN + 5000));
    const read = createLogReader(source);
    expect((await read('e.log'))).toMatchObject({ ok: true, canary: true, lastCallAtMs: null });
    const before = Buffer.byteLength(f.text);
    const line = callLine(T0 - 60_000);
    f.text += line.slice(0, 20);
    expect(await read('e.log')).toMatchObject({ lastCallAtMs: null });
    f.text += line.slice(20);
    expect(await read('e.log')).toMatchObject({ lastCallAtMs: T0 - 60_000 });
    expect(f.reads.slice(0, 2)).toEqual([0, before]);
    f.text = head(BORN + 1_000_000);
    expect(await read('e.log')).toMatchObject({ ok: true, canary: false, lastCallAtMs: null });
  });

  it('a replaced file is a new editor start: state is reset whether the new file is smaller, larger or the same size; the new log is validated again', async () => {
    const oldLog = head(BORN) + canaryLine(BORN + 5000) + callLine(T0 - 60_000);
    const newBorn = BORN + 5_000_000;
    // larger: a new log that is longer than the old offset, with a call but with no canary (call lines may be off): the old canary must not carry over
    const { f, source } = file(oldLog);
    const read = createLogReader(source);
    expect(await read('e.log')).toMatchObject({ canary: true, lastCallAtMs: T0 - 60_000 });
    f.text = head(newBorn) + `${stamp(newBorn + 6000)}LogInit: Display: filler line to be longer than the old file\n`.repeat(20) + callLine(T0 - 30_000);
    expect(Buffer.byteLength(f.text)).toBeGreaterThan(Buffer.byteLength(oldLog));
    expect(await read('e.log')).toMatchObject({ ok: true, canary: false, lastCallAtMs: T0 - 30_000, openAtMs: new Date(newBorn + 2000).getTime() - (new Date(newBorn + 2000).getMilliseconds()) });
    // same size: only the open line differs
    const a = head(BORN) + canaryLine(BORN + 5000) + callLine(T0 - 60_000);
    const b = head(BORN + 60_000_000) + canaryLine(BORN + 60_005_000) + callLine(T0 - 61_000);
    expect(Buffer.byteLength(a)).toBe(Buffer.byteLength(b));
    const same = file(a);
    const read2 = createLogReader(same.source);
    expect(await read2('e.log')).toMatchObject({ lastCallAtMs: T0 - 60_000 });
    same.f.text = b;
    expect(await read2('e.log')).toMatchObject({ lastCallAtMs: T0 - 61_000, openAtMs: new Date(BORN + 60_002_000).getTime() - new Date(BORN + 60_002_000).getMilliseconds() });
    // the same text under another file identity (a re-created file with the same first line)
    same.f.id = 'b';
    expect(await read2('e.log')).toMatchObject({ ok: true, lastCallAtMs: T0 - 61_000 });
    expect(same.f.reads.at(-1)).toBe(0);
  });

  it('an open line that arrives in two reads is parsed once complete (the first read stops inside it)', async () => {
    const text = head(BORN) + canaryLine(BORN + 5000) + callLine(T0 - 60_000);
    const cut = 15;
    const { f, source } = file(text.slice(0, cut));
    const read = createLogReader(source);
    expect(await read('e.log')).toMatchObject({ ok: true, openAtMs: null, canary: false, lastCallAtMs: null });
    f.text = text;
    const r = await read('e.log');
    expect(r).toMatchObject({ ok: true, canary: true, lastCallAtMs: T0 - 60_000 });
    expect(r.ok && r.openAtMs).toBe(new Date(BORN + 2000).getTime() - new Date(BORN + 2000).getMilliseconds());
  });

  it('fail-open: no configured path, a missing file, no canary line (call lines may be switched off), and a log of another process are an unread signal, never use', async () => {
    const good = head(BORN) + canaryLine(BORN + 5000) + callLine(T0 - 60_000);
    expect(await plugin(file(good).source).liveness!(withLog(undefined), subject())).toEqual(unread);
    expect(await plugin(file('\u0000missing').source).liveness!(withLog('e.log'), subject())).toEqual(unread);
    expect(await plugin(file(head(BORN) + callLine(T0 - 60_000)).source).liveness!(withLog('e.log'), subject())).toEqual(unread);
    // an earlier editor's log (opened an hour before this process started)
    expect(await plugin(file(head(BORN - 3_600_000) + canaryLine(BORN - 3_595_000) + callLine(T0 - 60_000)).source).liveness!(withLog('e.log'), subject())).toEqual(unread);
    // no open line
    expect(await plugin(file(`${stamp(BORN)}LogInit: x\n` + canaryLine(BORN + 5000)).source).liveness!(withLog('e.log'), subject())).toEqual(unread);
  });

  it('process: a relaunched editor is another process (the lease process is gone); no editor at all is gone; a failed list is unreadable', async () => {
    const good = head(BORN) + canaryLine(BORN + 5000) + callLine(T0 - 60_000);
    const relaunched = await plugin(file(good).source, [ed(11, { bornAtMs: BORN + 3_600_000 })]).liveness!(withLog('e.log'), subject());
    expect(relaunched.process).toBe('absent');
    expect((await plugin(file(good).source, []).liveness!(withLog('e.log'), subject())).process).toBe('absent');
    const failing = createEditorPlugin(async () => { throw new Error('ps failed'); }, () => T0);
    expect((await failing.liveness!(withLog('e.log'), subject())).process).toBe('unreadable');
  });

  describe('an excerpt of a real editor log', () => {
    // Lines copied in shape from a real editor log (tool names generalised): the first line has the local open time, the MCP lines come at start, and calls are logged one line each.
    const REAL = [
      '\uFEFFLog file open, 12/19/26 16:50:21',
      '[2026.12.19-07.50.31:405][  0]LogZenServiceInstance: Display: Launching executable zenserver',
      '[2026.12.19-07.51.20:480][  0]LogModelContextProtocol: Tool search enabled: registered 3 meta-tools (1 toolsets discoverable via list_toolsets)',
      '[2026.12.19-07.51.20:486][  0]LogModelContextProtocol: Starting MCP server on port 8000 (override with -ModelContextProtocolPort=N).',
      '[2026.12.19-07.53.02:058][806]LogModelContextProtocol: Running tool: \'list_toolsets\'',
      '[2026.12.19-07.53.06:194][927]LogModelContextProtocol: Running tool: \'list_toolsets\'',
      '[2026.12.19-07.54.10:001][ 12]LogModelContextProtocol: Running tool: \'call_tool\'',
      '[2026.12.19-07.54.10:002][ 12]LogModelContextProtocol: Dispatching toolset tool: \'Agent.PythonToolset.RunPythonScript\'',
      '[2026.12.19-08.00.55:470][334]LogModelContextProtocol: Running tool: \'call_tool\'',
      '[2026.12.19-08.04.16:285][334]LogTexture: Display: Waiting for textures to be ready 4/6 (/Game/A/T_B_R) ...',
      '',
    ].join('\r\n');
    const born = new Date(2026, 11, 19, 16, 50, 19).getTime();
    const proc = ed(11, { bornAtMs: born });
    const sub = { since: '2026-12-19T07:50:00Z', processes: [{ pid: 11, bornAt: new Date(born).toISOString() }] };
    const run = (text: string, procs: EditorProcess[] = [proc]) => createEditorPlugin(async () => procs, () => Date.UTC(2026, 11, 19, 8, 5, 0), async (_p, from) => {
      const part = Buffer.from(text, 'utf8').subarray(from);
      return { size: Buffer.byteLength(text), text: part.toString('utf8'), bytes: part.length, identity: `a|${text.split(/\r?\n/)[0] ?? ''}` };
    }).liveness!(withLog('e.log'), sub);

    it('the newest call line gives the use time (CRLF and a byte order mark included)', async () => {
      expect(await run(REAL)).toMatchObject({ process: 'present', useReadable: true, lastUseAt: '2026-12-19T08:00:55.470Z' });
    });

    it('without the start-up canary lines the log is unread, never idle', async () => {
      const noCanary = REAL.split('\r\n').filter((l) => !/Tool search|Starting MCP server/.test(l)).join('\r\n');
      expect(await run(noCanary)).toMatchObject({ process: 'present', useReadable: false, lastUseAt: null });
    });

    it('a rotated backup of an earlier editor does not count for a later process, and a foreign birth time does not match', async () => {
      const later = ed(11, { bornAtMs: born + 3_600_000 });
      expect(await run(REAL, [later])).toMatchObject({ process: 'absent' });
      // the same pid and recorded start, but the log was opened an hour away from the process start
      const shifted = REAL.replace('16:50:21', '15:40:21');
      expect(await run(shifted)).toMatchObject({ process: 'present', useReadable: false, lastUseAt: null });
    });
  });
});
