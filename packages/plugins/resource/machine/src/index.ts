import { statfs } from 'node:fs/promises';
import { freemem } from 'node:os';
import { connect } from 'node:net';
import { z } from 'zod';
import { runProgram } from '@kimbiseo/contracts';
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

const IDLE_SCRIPT =
  'Add-Type -TypeDefinition \'using System;using System.Runtime.InteropServices;public static class KbIdle{[StructLayout(LayoutKind.Sequential)]public struct LII{public uint cbSize;public uint dwTime;}[DllImport("user32.dll")]public static extern bool GetLastInputInfo(ref LII p);public static long Idle(){LII l=new LII();l.cbSize=(uint)Marshal.SizeOf(l);if(!GetLastInputInfo(ref l))return -1;return (long)((uint)Environment.TickCount-l.dwTime);}}\'; [KbIdle]::Idle()';

/** Idle time of the interactive user. Windows only; elsewhere it is not readable, which the plugin reports as unknown (R5). */
function windowsIdleMin(): Promise<number> {
  if (process.platform !== 'win32') return Promise.reject(new Error('user idle time is readable on Windows only'));
  return runProgram('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', IDLE_SCRIPT], { timeoutMs: 20_000 }).then((r) => {
    const ms = Number(r.stdout.trim());
    if (r.code !== 0 || !Number.isFinite(ms) || ms < 0) throw new Error('user idle time could not be read');
    return ms / 60_000;
  });
}

export const defaultReaders: MachineReaders = {
  reachable: async (reach) => (reach.kind === 'local' ? true : tcpReachable(reach.host, reach.port, reach.timeoutMs)),
  freeMemGiB: async () => {
    const v = freemem() / GIB;
    return Number.isFinite(v) ? v : null;
  },
  freeDiskGiB: async (path) => {
    try {
      const s = await statfs(path);
      const v = (Number(s.bavail) * Number(s.bsize)) / GIB;
      return Number.isFinite(v) ? v : null;
    } catch {
      return null;
    }
  },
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
  const [memGiB, diskGiB] = await Promise.all([local ? readers.freeMemGiB().catch(() => null) : null, local && m.disk !== undefined ? readers.freeDiskGiB(m.disk).catch(() => null) : null]);
  const free = { memGiB, diskGiB };
  if (m.presence) {
    // A failure here throws: the module holds a gated request as presence-unknown (R5); it is never read as available.
    const idle = await readers.idleMin();
    if (idle < m.presence.idleMin) return { present: true, available: false, busyReason: 'user-active', free };
  }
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
