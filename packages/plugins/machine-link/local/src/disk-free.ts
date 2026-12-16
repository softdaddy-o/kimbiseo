import { LinkError, runProgram } from '@kimbiseo/contracts';
import type { DiskFreeDrive } from '@kimbiseo/contracts';

// STOPGAP: cause: the resident runner (resident-runner.md) is not built, so the server has no sanctioned way to measure another machine's disk.
// Why the root fix is late: the runner is a large unit sequenced in the KimBiseo roadmap behind the current assignees units. Removal condition: delete this op
// and its collector when the runner sends disk signals for the machine. Owning task: #2003.
//
// The op `disk-free`: free and total bytes of each fixed drive. Read-only and light: one short query, nothing is written, no shell and no window.

const WINDOWS_QUERY = "Get-CimInstance -ClassName Win32_LogicalDisk -Filter 'DriveType=3' | Select-Object DeviceID,FreeSpace,Size | ConvertTo-Json -Compress";

const finiteBytes = (v: unknown): number | null => {
  const n = typeof v === 'string' && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
};

/** The answer of the CIM query (one object or an array of them, as ConvertTo-Json prints it): `DeviceID` `C:` becomes the drive `C`. */
export function parseWindowsDisks(json: string): DiskFreeDrive[] {
  const raw = JSON.parse(json.trim() === '' ? '[]' : json) as unknown;
  const rows = Array.isArray(raw) ? raw : [raw];
  const out: DiskFreeDrive[] = [];
  for (const r of rows as Array<{ DeviceID?: unknown; FreeSpace?: unknown; Size?: unknown }>) {
    const id = typeof r?.DeviceID === 'string' ? /^([A-Za-z]):$/.exec(r.DeviceID) : null;
    const free = finiteBytes(r?.FreeSpace);
    const total = finiteBytes(r?.Size);
    if (id && free !== null && total !== null) out.push({ drive: (id[1] as string).toUpperCase(), freeBytes: free, totalBytes: total });
  }
  return out;
}

/** A short stable tag of a mount path (FNV-1a, 4 hex digits): the same path always gives the same tag, whatever the order of the lines. */
export function mountTag(mount: string): string {
  let h = 0x811c9dc5;
  for (const ch of mount) h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
  return h.toString(16).padStart(8, '0').slice(0, 4);
}

/**
 * The drive name of a mount point (the pack `machine-health` has the same rule in `collect.mjs`, so both give one disk one id): `root` for `/`, else
 * `<last part of the path>_<tag of the full path>`. A non-root mount is ALWAYS tagged, not only on a collision, so a name never changes when another mount
 * appears or disappears, and `root` is never a tagged name. The last part is cut to 9 characters, so the name fits the 16 of a drive.
 */
export function mountDrive(mount: string): string {
  if (mount === '/') return 'root';
  const base = (mount.split('/').filter(Boolean).pop() ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 9);
  return `${base === '' ? 'mnt' : base}_${mountTag(mount)}`;
}

/** `df -kP`: the real devices only (a file system that starts with `/`); the drive name is `mountDrive` of the mount point. */
export function parseDf(text: string): DiskFreeDrive[] {
  const seen = new Set<string>();
  const out: DiskFreeDrive[] = [];
  for (const line of text.split(/\r?\n/).slice(1)) {
    const m = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\S+\s+(\/.*)$/.exec(line.trim());
    if (!m || !(m[1] as string).startsWith('/')) continue;
    const drive = mountDrive(m[5] as string);
    if (seen.has(drive)) continue;
    seen.add(drive);
    out.push({ drive, freeBytes: Number(m[4]) * 1024, totalBytes: Number(m[2]) * 1024 });
  }
  return out;
}

export interface DiskFreeRun {
  (file: string, args: string[], o?: { timeoutMs?: number }): Promise<{ code: number; stdout: string; stderr: string }>;
}

export async function readDiskFree(timeoutSec: number, platform: NodeJS.Platform = process.platform, run: DiskFreeRun = runProgram): Promise<{ drives: DiskFreeDrive[] }> {
  const timeoutMs = Math.max(1, timeoutSec) * 1000;
  try {
    if (platform === 'win32') {
      // The real program of Windows PowerShell (never a bare name).
      const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
      if (!systemRoot) throw new Error('SystemRoot is not set, so Windows PowerShell cannot be found');
      const ps = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
      const ran = await run(ps, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY], { timeoutMs });
      if (ran.code !== 0) throw new Error(`the disk query failed (exit code ${ran.code}): ${ran.stderr.trim().slice(0, 200)}`);
      return { drives: parseWindowsDisks(ran.stdout) };
    }
    const ran = await run('df', ['-kP'], { timeoutMs });
    if (ran.code !== 0) throw new Error(`df failed (exit code ${ran.code}): ${ran.stderr.trim().slice(0, 200)}`);
    return { drives: parseDf(ran.stdout) };
  } catch (e) {
    throw new LinkError('failed', `the disk-free op failed: ${(e as Error).message}`.slice(0, 500));
  }
}
