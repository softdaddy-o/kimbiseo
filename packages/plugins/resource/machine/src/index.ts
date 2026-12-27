import { createHash } from 'node:crypto';
import { statfs } from 'node:fs/promises';
import { freemem } from 'node:os';
import { connect } from 'node:net';
import { z } from 'zod';
import { readWithin, runProgram, shareNext } from '@kimbiseo/contracts';
import type { ResourceDef, ResourceObservation, ResourcePlugin, ResourcePluginObject } from '@kimbiseo/contracts';

// Machine resource plugin (grant-decisions.md section 9.1). It only reads: reachability, free memory and disk,
// and (when the resource file asks for it) how long the user has been idle. It never starts, stops or signals anything.

export const manifest: ResourcePluginObject['manifest'] = {
  slot: 'resource',
  apiVersion: '1.0.0',
  capabilities: { bind: false, stop: false, availability: true },
};

const ReachSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local') }).strict(),
  z
    .object({
      kind: z.literal('tcp'),
      host: z.string().min(1),
      port: z.number().int().min(1).max(65535),
      timeoutMs: z.number().int().min(100).max(10_000).default(2000),
    })
    .strict(),
]);

/** What `match` in a machine resource file may say. */
export const MachineMatchSchema = z
  .object({
    reach: ReachSchema.default({ kind: 'local' }),
    /** A folder on the volume whose free space is reported. */
    disk: z.string().min(1).optional(),
    /** The machine is not available while the user's last input is younger than this many minutes. */
    presence: z.object({ idleMin: z.number().min(0) }).strict().optional(),
  })
  .strict()
  .superRefine((m, ctx) => {
    if (m.reach.kind !== 'local' && m.presence !== undefined) ctx.addIssue({ code: 'custom', message: 'presence needs reach local' });
    if (m.reach.kind !== 'local' && m.disk !== undefined) ctx.addIssue({ code: 'custom', message: 'disk needs reach local' });
  });
export type MachineMatch = z.infer<typeof MachineMatchSchema>;

/** The readings, injectable so that tests run without a process or a socket. */
export interface MachineReaders {
  /** Can the machine be reached now. Never throws: a failure is `false`. */
  reachable(reach: MachineMatch['reach']): Promise<boolean>;
  /** Free memory in GiB, or null when it cannot be read. */
  freeMemGiB(): Promise<number | null>;
  /** Free disk in GiB of the volume holding `path`, or null when it cannot be read. */
  freeDiskGiB(path: string): Promise<number | null>;
  /** Minutes since the last keyboard or mouse input. Throws when it cannot be read. */
  idleMin(): Promise<number>;
}

const GIB = 1024 ** 3;

function tcpReachable(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const IDLE_SOURCE =
  'using System;using System.Runtime.InteropServices;public static class KbIdle{[StructLayout(LayoutKind.Sequential)]public struct LII{public uint cbSize;public uint dwTime;}[DllImport("user32.dll")]public static extern bool GetLastInputInfo(ref LII p);public static long Idle(){LII l=new LII();l.cbSize=(uint)Marshal.SizeOf(l);if(!GetLastInputInfo(ref l))return -1;return (long)((uint)Environment.TickCount-l.dwTime);}}';

/**
 * The idle query compiles `IDLE_SOURCE` once into a small assembly and loads it on later calls, so a call costs the start of PowerShell and not a compile.
 * - Where: a folder of the user (`%LOCALAPPDATA%\kimbiseo\cache`), not the shared temp folder, so another user cannot plant a file there.
 * - Name: `idle-<hash of the source>.dll`, so a changed source never loads an old assembly. Next to it is `<name>.sha256`, the hash of the assembly itself;
 *   the assembly is loaded only when its hash equals that file, and a missing or different file is rebuilt and moved over the old one, never deleted first, so a call that is using the file is not hurt (a corrupt cache repairs itself).
 *   A move over the file is not atomic on Windows, so a reader retries a load a few times; a file that never loads is left for the next call to replace (its hash does not match). The hash detects damage and accidental replacement. It does not stop a process of the same user that can write both files; that user can run code anyway.
 * - Concurrency: each first call compiles into its own file `idle-<hash>.<pid>.dll` (an extension that Add-Type accepts), then moves it into place.
 *   A call that loses the race deletes its own file and uses the winner's. A call that crashes between the steps can leave an `idle-*.<pid>.*` file, which the next
 *   rebuild deletes when it is older than a day.
 */
const IDLE_HASH = createHash('sha256').update(IDLE_SOURCE).digest('hex').slice(0, 16);
export const IDLE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$base = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { [IO.Path]::GetTempPath() }",
  "$dir = Join-Path $base 'kimbiseo\\cache'",
  'New-Item -ItemType Directory -Force -Path $dir | Out-Null',
  `$dll = Join-Path $dir 'idle-${IDLE_HASH}.dll'`,
  '$sum = "$dll.sha256"',
  'function Test-Cache { try { if (-not ((Test-Path -LiteralPath $dll) -and (Test-Path -LiteralPath $sum))) { return $false }; $want = (Get-Content -LiteralPath $sum -Raw).Trim(); return ((Get-FileHash -LiteralPath $dll -Algorithm SHA256).Hash -eq $want) } catch { return $false } }',
  'if (-not (Test-Cache)) {',
  `  Get-ChildItem -LiteralPath $dir -Filter 'idle-*' -ErrorAction SilentlyContinue | Where-Object { (-not $_.Name.StartsWith('idle-${IDLE_HASH}.')) -or ($_.Name -match '\\.\\d+\\.dll(\\.sha256)?$' -and $_.LastWriteTime -lt (Get-Date).AddDays(-1)) } | Remove-Item -Force -ErrorAction SilentlyContinue`,
  `  $tmp = Join-Path $dir "idle-${IDLE_HASH}.$PID.dll"`,
  `  Add-Type -OutputAssembly $tmp -TypeDefinition '${IDLE_SOURCE}'`,
  '  Set-Content -LiteralPath "$tmp.sha256" -Value (Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash',
  '  if (-not (Test-Cache)) { try { Move-Item -LiteralPath $tmp -Destination $dll -Force -ErrorAction Stop; Move-Item -LiteralPath "$tmp.sha256" -Destination $sum -Force -ErrorAction Stop } catch { } }',
  '  if (Test-Path -LiteralPath $tmp) { if (Test-Cache) { Remove-Item -LiteralPath $tmp, "$tmp.sha256" -Force -ErrorAction SilentlyContinue } else { $dll = $tmp } }',
  '}',
  '$loaded = $false; for ($i = 0; $i -lt 5 -and -not $loaded; $i++) { try { Add-Type -Path $dll; $loaded = $true } catch { if ($i -eq 4) { throw }; Start-Sleep -Milliseconds 200 } }',
  '[KbIdle]::Idle()',
].join('\n');

/** Idle time of the interactive user. Windows only; elsewhere it is not readable, which the plugin reports as unknown (R5). */
function windowsIdleMin(): Promise<number> {
  if (process.platform !== 'win32') return Promise.reject(new Error('user idle time is readable on Windows only'));
  return runProgram('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', IDLE_SCRIPT], { timeoutMs: 12_000 }).then((r) => {
    const ms = Number(r.stdout.trim());
    if (r.code !== 0 || !Number.isFinite(ms) || ms < 0) throw new Error(`user idle time could not be read${r.stderr ? `: ${r.stderr.trim().slice(0, 300)}` : ''}`);
    return ms / 60_000;
  });
}

/**
 * Free disk space, null when it cannot be read. A network drive may hang: a disk without an answer in time counts as not read, and because a hanging call holds one of the few
 * file-system threads of the process, a disk has one call at a time.
 */
export function createDiskReader(read: (path: string) => Promise<{ bavail: number; bsize: number }> = (path) => statfs(path), timeoutMs = 5_000): MachineReaders['freeDiskGiB'] {
  const byPath = new Map<string, () => Promise<{ bavail: number; bsize: number }>>();
  return async (path) => {
    let one = byPath.get(path);
    if (!one) byPath.set(path, (one = shareNext(readWithin(() => read(path), timeoutMs))));
    try {
      const s = await one();
      const v = (Number(s.bavail) * Number(s.bsize)) / GIB;
      return Number.isFinite(v) ? v : null;
    } catch {
      return null;
    }
  };
}

export const defaultReaders: MachineReaders = {
  reachable: async (reach) => (reach.kind === 'local' ? true : tcpReachable(reach.host, reach.port, reach.timeoutMs)),
  freeMemGiB: async () => {
    const v = freemem() / GIB;
    return Number.isFinite(v) ? v : null;
  },
  freeDiskGiB: createDiskReader(),
  idleMin: windowsIdleMin,
};

/** The observation as a pure function of the readings (grant-decisions.md 9.1, table "Observation"). */
export async function observeMachine(def: ResourceDef, readers: MachineReaders): Promise<ResourceObservation> {
  const parsed = MachineMatchSchema.safeParse(def.match ?? {});
  if (!parsed.success) throw new Error(`resource ${def.id}: ${parsed.error.issues.map((i) => i.message).join('; ')}`);
  const m = parsed.data;
  if (!(await readers.reachable(m.reach))) {
    return { present: false, available: false, busyReason: 'unreachable', free: { memGiB: null, diskGiB: null } };
  }
  const local = m.reach.kind === 'local';
  // All at once: an answer that takes longer than half of the 30 s it counts would leave gaps in which the machine has no usable answer (9.4).
  // A failed idle reading throws: the module holds a gated request as presence-unknown (R5); it is never read as available.
  const [memGiB, diskGiB, idle] = await Promise.all([local ? readers.freeMemGiB().catch(() => null) : null, local && m.disk !== undefined ? readers.freeDiskGiB(m.disk).catch(() => null) : null, m.presence ? readers.idleMin() : null]);
  const free = { memGiB, diskGiB };
  if (m.presence && idle !== null && idle < m.presence.idleMin) return { present: true, available: false, busyReason: 'user-active', free };
  return { present: true, available: true, free };
}

export function createMachinePlugin(readers: MachineReaders = defaultReaders): ResourcePlugin {
  return {
    kind: 'machine',
    observe: (def) => observeMachine(def, readers),
  };
}

export function create(): ResourcePlugin {
  return createMachinePlugin();
}
