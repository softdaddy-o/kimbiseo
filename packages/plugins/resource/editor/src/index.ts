import { z } from 'zod';
import { POWERSHELL_UTF8, START_TOLERANCE_MS, runProgram, shareNext } from '@kimbiseo/contracts';
import type { LivenessReading, LivenessSubject, ResourceDef, ResourceObservation, ResourcePlugin, ResourcePluginObject } from '@kimbiseo/contracts';
import { createLogReader, fileLogSource } from './calllog.js';
import type { LogSource } from './calllog.js';

export { createLogReader, foldLog, emptyLogState, parseLogOpen, parseLogTime } from './calllog.js';
export type { LogRead, LogSource, LogState } from './calllog.js';

// Editor-application resource plugin (grant-decisions.md section 9.2). It says whether the application is running and how
// recently each of its processes was busy. It never starts, stops or signals anything: no `bind`, no `stop`.

export const manifest: ResourcePluginObject['manifest'] = {
  slot: 'resource',
  apiVersion: '1.0.0',
  capabilities: { bind: false, stop: false, availability: false },
};

/** Same shape as the match of plugin `process`: at least one field, so a file cannot match every process. */
export const EditorMatchSchema = z
  .object({
    name: z.string().min(1).optional(),
    commandLine: z.string().min(1).optional(),
  })
  .strict()
  .refine((m) => m.name !== undefined || m.commandLine !== undefined, { message: 'match needs name or commandLine' });
export type EditorMatch = z.infer<typeof EditorMatchSchema>;

export interface EditorProcess {
  pid: number;
  name: string;
  commandLine: string;
  /** Process start time as epoch milliseconds; null when the system did not say. */
  bornAtMs: number | null;
  /** Total CPU time (kernel plus user) in milliseconds; null when it could not be read. */
  cpuMs: number | null;
}

export type Lister = () => Promise<EditorProcess[]>;

/** The editor's log opens within this time of the process start (the log's first line has the local time to the second). */
const LOG_OPEN_TOLERANCE_MS = 60_000;
/** A call time further ahead of the clock than this is not believed. */
const FUTURE_SKEW_MS = 5 * 60_000;

async function run(file: string, args: string[]): Promise<string> {
  const r = await runProgram(file, args, { timeoutMs: 20_000 });
  if (r.code !== 0) throw new Error(`${file} failed: ${r.stderr.slice(0, 200)}`);
  return r.stdout;
}

/** `[[dd-]hh:]mm:ss` of `ps` to milliseconds; null when it does not read. */
export function parsePsClock(text: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)(?:\.\d+)?$/.exec(text.trim());
  if (!m) return null;
  const [, d, h, mi, s] = m;
  return ((Number(d ?? 0) * 24 + Number(h ?? 0)) * 60 + Number(mi)) * 60_000 + Number(s) * 1000;
}

/** The default list. Windows runs hidden; no console window appears. */
export async function listEditorProcesses(now: () => number = Date.now): Promise<EditorProcess[]> {
  if (process.platform === 'win32') {
    const out = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      POWERSHELL_UTF8 + "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; Name = $_.Name; CommandLine = $_.CommandLine; Born = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }); Cpu = ([double]$_.KernelModeTime + [double]$_.UserModeTime) / 10000 } } | ConvertTo-Json -Compress",
    ]);
    type Row = { ProcessId: number; Name: string | null; CommandLine: string | null; Born: string | null; Cpu: number | null };
    const parsed = JSON.parse(out.trim() || '[]') as Row[] | Row;
    return (Array.isArray(parsed) ? parsed : [parsed]).map((r) => {
      const born = r.Born ? Date.parse(r.Born) : Number.NaN;
      return { pid: r.ProcessId, name: r.Name ?? '', commandLine: r.CommandLine ?? '', bornAtMs: Number.isFinite(born) ? born : null, cpuMs: typeof r.Cpu === 'number' && Number.isFinite(r.Cpu) ? r.Cpu : null };
    });
  }
  // `comm` is read apart (it is the last column, so spaces in it are safe): on macOS it is the full program path.
  // Both at once, so that a list takes no longer than one call may. Without `comm` the program is the first word of `args`.
  // The list ends when both have ended, also when the first one fails, so that the next list never runs beside a rest of this one.
  const [main, comm] = await Promise.allSettled([run('ps', ['-eo', 'pid=,etime=,time=,args=']), run('ps', ['-eo', 'pid=,comm='])]);
  if (main.status === 'rejected') throw main.reason;
  const out = main.value;
  const names = comm.status === 'fulfilled' ? comm.value : '';
  const comms = new Map<number, string>();
  for (const line of names.split('\n')) {
    const c = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (c) comms.set(Number(c[1]), (c[2] ?? '').trim());
  }
  const at = now();
  const rows: EditorProcess[] = [];
  for (const line of out.split('\n')) {
    const row = parsePsLine(line, at, comms);
    if (row) rows.push(row);
  }
  return rows;
}

/**
 * The program path (argv[0]) of a process from `ps`. On macOS `comm` is the full path and may hold spaces: when `args` starts with it, it is the
 * program. Otherwise (Linux cuts `comm` at 15 characters) the program is the first word of `args`; a Linux path with spaces is not supported.
 * Later words are arguments and never name the program (`vim /opt/ue/UnrealEditor` is `vim`).
 */
export function programPath(args: string, comm: string | undefined): string {
  if (comm !== undefined && comm.includes('/') && args.startsWith(comm) && (args.length === comm.length || /\s/.test(args.charAt(comm.length)))) return comm;
  return args.split(/\s+/)[0] ?? args;
}

/** One line of `ps -eo pid=,etime=,time=,args=`; `comms` maps a pid to the `comm` column of a second `ps`. */
export function parsePsLine(line: string, atMs: number, comms: ReadonlyMap<number, string> = new Map()): EditorProcess | null {
  const m = /^\s*(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/.exec(line);
  if (!m) return null;
  const pid = Number(m[1]);
  const args = (m[4] ?? '').trim();
  const up = parsePsClock(m[2] ?? '');
  return { pid, name: programPath(args, comms.get(pid)), commandLine: args, bornAtMs: up === null ? null : atMs - up, cpuMs: parsePsClock(m[3] ?? '') };
}

function programName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** The name is compared with the program only (the file name of its path), never with an argument. */
export function matchesEditor(p: Pick<EditorProcess, 'name' | 'commandLine'>, m: EditorMatch): boolean {
  if (m.name !== undefined && programName(p.name).toLowerCase() !== programName(m.name).toLowerCase()) return false;
  if (m.commandLine !== undefined && !p.commandLine.includes(m.commandLine)) return false;
  return true;
}

interface Series {
  bornAtMs: number;
  cpuMs: number | null;
  lastAtMs: number;
}

/**
 * The plugin. `list` and `now` can be replaced by tests. The CPU series (last reading per process) lives in memory only:
 * after a restart the first observation of a process counts as activity at that time (it delays a reclaim, never causes one).
 */
export function createEditorPlugin(lister: Lister = () => listEditorProcesses(), now: () => number = Date.now, logSource: LogSource = fileLogSource): ResourcePlugin {
  // All resources of this plugin look at the same process list, so they share one listing.
  const list = shareNext(lister);
  const readLog = createLogReader(logSource);
  const series = new Map<string, Map<number, Series>>();
  return {
    kind: 'app-editor',
    async observe(def: ResourceDef): Promise<ResourceObservation> {
      const parsed = EditorMatchSchema.safeParse(def.match);
      if (!parsed.success) throw new Error(`resource ${def.id}: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
      const t = now();
      const found = (await list()).filter((p) => p.pid !== process.pid && matchesEditor(p, parsed.data));
      const before = series.get(def.id) ?? new Map<number, Series>();
      const next = new Map<number, Series>();
      const activity: NonNullable<ResourceObservation['activity']> = [];
      for (const p of found) {
        if (p.bornAtMs === null) {
          // Without a start time the process cannot be told from a recycled pid: no series, no evidence (R5).
          activity.push({ pid: p.pid, lastAt: null });
          continue;
        }
        const old = before.get(p.pid);
        // Same process: the same pid with a start time inside the tolerance. A later start time is a recycled pid: a new series.
        const same = old !== undefined && Math.abs(old.bornAtMs - p.bornAtMs) <= START_TOLERANCE_MS;
        let s: Series;
        if (!same) s = { bornAtMs: p.bornAtMs, cpuMs: p.cpuMs, lastAtMs: t };
        else if (p.cpuMs !== null && old.cpuMs !== null && p.cpuMs > old.cpuMs) s = { bornAtMs: old.bornAtMs, cpuMs: p.cpuMs, lastAtMs: t };
        else s = { bornAtMs: old.bornAtMs, cpuMs: p.cpuMs ?? old.cpuMs, lastAtMs: old.lastAtMs };
        next.set(p.pid, s);
        activity.push({ pid: p.pid, bornAt: new Date(s.bornAtMs).toISOString(), lastAt: p.cpuMs === null ? null : new Date(s.lastAtMs).toISOString() });
      }
      series.set(def.id, next);
      return found.length > 0 ? { present: true, pids: found.map((p) => p.pid), activity } : { present: false };
    },
    /**
     * Use of one lease (editor-call-log.md 3). The process is the lease's own (pid and start time); the use is the newest tool call the editor logged, read from
     * `options.editorLog`. A log that is not configured, missing, unreadable, not of this process, or has no sign that call lines are written is a signal that could not be
     * read, so the state is `unknown`, never `idle`.
     */
    async liveness(def: ResourceDef, subject: LivenessSubject): Promise<LivenessReading> {
      const parsed = EditorMatchSchema.safeParse(def.match);
      if (!parsed.success) throw new Error(`resource ${def.id}: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
      let found: EditorProcess[];
      try {
        found = (await list()).filter((p) => p.pid !== process.pid && matchesEditor(p, parsed.data));
      } catch {
        return { process: 'unreadable', useReadable: false, lastUseAt: null, signals: [] };
      }
      // The lease's own process: the recorded pid with a start time inside the tolerance; with no record, any matching editor.
      const own = subject.processes.length === 0 ? found : found.filter((p) => p.bornAtMs !== null && subject.processes.some((r) => r.pid === p.pid && Math.abs(Date.parse(r.bornAt) - (p.bornAtMs as number)) <= START_TOLERANCE_MS));
      if (own.length === 0) return { process: 'absent', useReadable: false, lastUseAt: null, signals: [] };
      const path = typeof def.options.editorLog === 'string' && def.options.editorLog !== '' ? def.options.editorLog : null;
      const unread = { process: 'present' as const, useReadable: false, lastUseAt: null, signals: [{ name: 'editor-log-call', readable: false, at: null, kind: 'direct' as const }] };
      if (path === null) return unread;
      const log = await readLog(path);
      // A call line with an unreadable time, or a call time in the future (a clock or parse error), cannot show the last call: unread, never "no call".
      if (!log.ok || !log.canary || log.openAtMs === null || log.badCall) return unread;
      if (log.lastCallAtMs !== null && log.lastCallAtMs > now() + FUTURE_SKEW_MS) return unread;
      // The log of this process: it opened within a minute of the process start (a log of an earlier editor does not count).
      const openAt = log.openAtMs;
      if (!own.some((p) => p.bornAtMs !== null && Math.abs(openAt - p.bornAtMs) <= LOG_OPEN_TOLERANCE_MS)) return unread;
      const at = log.lastCallAtMs === null ? null : new Date(log.lastCallAtMs).toISOString();
      // A call before the grant is not the holder's use: the signal is read, and shows no use since the grant.
      const lastUseAt = at !== null && Date.parse(at) >= Date.parse(subject.since) ? at : null;
      return { process: 'present', useReadable: true, lastUseAt, signals: [{ name: 'editor-log-call', readable: true, at, kind: 'direct' }] };
    },
  };
}

export function create(): ResourcePlugin {
  return createEditorPlugin();
}
