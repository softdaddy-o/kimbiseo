import { z } from 'zod';
import { START_TOLERANCE_MS, runProgram } from '@kimbiseo/contracts';
import type { ResourceDef, ResourceObservation, ResourcePlugin, ResourcePluginObject } from '@kimbiseo/contracts';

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
      "Get-CimInstance Win32_Process | ForEach-Object { [pscustomobject]@{ ProcessId = $_.ProcessId; Name = $_.Name; CommandLine = $_.CommandLine; Born = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }); Cpu = ([double]$_.KernelModeTime + [double]$_.UserModeTime) / 10000 } } | ConvertTo-Json -Compress",
    ]);
    type Row = { ProcessId: number; Name: string | null; CommandLine: string | null; Born: string | null; Cpu: number | null };
    const parsed = JSON.parse(out.trim() || '[]') as Row[] | Row;
    return (Array.isArray(parsed) ? parsed : [parsed]).map((r) => {
      const born = r.Born ? Date.parse(r.Born) : Number.NaN;
      return { pid: r.ProcessId, name: r.Name ?? '', commandLine: r.CommandLine ?? '', bornAtMs: Number.isFinite(born) ? born : null, cpuMs: typeof r.Cpu === 'number' && Number.isFinite(r.Cpu) ? r.Cpu : null };
    });
  }
  const out = await run('ps', ['-eo', 'pid=,etime=,time=,comm=,args=']);
  const at = now();
  const rows: EditorProcess[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s*(.*)$/.exec(line);
    if (!m) continue;
    const up = parsePsClock(m[2] ?? '');
    rows.push({ pid: Number(m[1]), name: m[4] ?? '', commandLine: m[5] ?? '', bornAtMs: up === null ? null : at - up, cpuMs: parsePsClock(m[3] ?? '') });
  }
  return rows;
}

function programName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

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
export function createEditorPlugin(list: Lister = () => listEditorProcesses(), now: () => number = Date.now): ResourcePlugin {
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
  };
}

export function create(): ResourcePlugin {
  return createEditorPlugin();
}
