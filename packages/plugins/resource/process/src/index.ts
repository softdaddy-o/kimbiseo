import { execFile } from 'node:child_process';
import { z } from 'zod';
import { POWERSHELL_UTF8, shareNext } from '@kimbiseo/contracts';
import type { ResourceDef, ResourceObservation, ResourcePlugin, ResourcePluginObject } from '@kimbiseo/contracts';

export const manifest: ResourcePluginObject['manifest'] = {
  slot: 'resource',
  apiVersion: '1.0.0',
  capabilities: { bind: false, stop: false, availability: false },
};

export interface ProcessInfo {
  pid: number;
  name: string;
  commandLine: string;
}

/** What `match` in a resource file may say. At least one field is needed, so a file cannot match every process. */
export const ProcessMatchSchema = z
  .object({
    /** Executable name, compared without case and without a folder (`Editor.exe`). */
    name: z.string().min(1).optional(),
    /** Text that must appear in the command line. */
    commandLine: z.string().min(1).optional(),
  })
  .strict()
  .refine((m) => m.name !== undefined || m.commandLine !== undefined, { message: 'match needs name or commandLine' });
export type ProcessMatch = z.infer<typeof ProcessMatchSchema>;

type Lister = () => Promise<ProcessInfo[]>;

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 20_000, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(String(stdout));
    });
  });
}

/** The default process list. Windows runs hidden; no console window appears. */
export async function listProcesses(): Promise<ProcessInfo[]> {
  if (process.platform === 'win32') {
    const out = await run('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      POWERSHELL_UTF8 + 'Get-CimInstance Win32_Process | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress',
    ]);
    const parsed = JSON.parse(out.trim() || '[]') as Array<{ ProcessId: number; Name: string | null; CommandLine: string | null }> | { ProcessId: number; Name: string | null; CommandLine: string | null };
    const rows = Array.isArray(parsed) ? parsed : [parsed];
    return rows.map((r) => ({ pid: r.ProcessId, name: r.Name ?? '', commandLine: r.CommandLine ?? '' }));
  }
  const out = await run('ps', ['-eo', 'pid=,comm=,args=']);
  const rows: ProcessInfo[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), name: m[2] ?? '', commandLine: m[3] ?? '' });
  }
  return rows;
}

/** The file name of a program path, whatever the platform: both `/` and `\` separate folders, so a Windows path reads the same on Linux. */
export function programName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export function matches(p: ProcessInfo, m: ProcessMatch): boolean {
  if (m.name !== undefined && programName(p.name).toLowerCase() !== programName(m.name).toLowerCase()) return false;
  if (m.commandLine !== undefined && !p.commandLine.includes(m.commandLine)) return false;
  return true;
}

/** The plugin. It only says whether a matching process exists. It never starts, stops or signals anything. */
export function createProcessPlugin(lister: Lister = listProcesses): ResourcePlugin {
  const list = shareNext(lister);
  return {
    kind: 'process',
    async observe(def: ResourceDef): Promise<ResourceObservation> {
      const parsed = ProcessMatchSchema.safeParse(def.match);
      if (!parsed.success) throw new Error(`resource ${def.id}: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
      const found = (await list()).filter((p) => p.pid !== process.pid && matches(p, parsed.data));
      return { present: found.length > 0, ...(found.length > 0 ? { pids: found.map((p) => p.pid) } : {}) };
    },
  };
}

export function create(): ResourcePlugin {
  return createProcessPlugin();
}
