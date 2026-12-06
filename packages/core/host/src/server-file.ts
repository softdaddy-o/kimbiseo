import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { FORMAT_VERSIONS, checkVersion } from '@kimbiseo/contracts';

/** `server.json`: where a running server listens and the token a client must present. Written by the server, 0600. */
export const ServerInfoFileSchema = z
  .object({
    formatVersion: z.number().int(),
    pid: z.number().int(),
    endpoint: z.string().min(1),
    token: z.string().min(16),
    version: z.string(),
    startedAt: z.string(),
    home: z.string(),
  })
  .strict();
export type ServerInfoFile = z.infer<typeof ServerInfoFileSchema>;

export const SERVER_FILE = 'server.json';
export const serverFilePath = (home: string): string => join(home, SERVER_FILE);

/**
 * The local entrance of the server for one state folder: a named pipe on Windows, a socket file elsewhere.
 * The name is derived from the folder, so two state folders never share an entrance.
 */
export function serverEndpoint(home: string, platform: NodeJS.Platform = process.platform): string {
  const h = createHash('sha256').update(resolve(home).toLowerCase()).digest('hex').slice(0, 12);
  if (platform === 'win32') return '\\\\.\\pipe\\kimbiseo-' + h;
  const inHome = join(resolve(home), 'kimbiseo.sock');
  // A Unix socket path is limited to about 100 bytes.
  return inHome.length <= 90 ? inHome : join(tmpdir(), `kimbiseo-${h}.sock`);
}

export function newServerToken(): string {
  return randomBytes(24).toString('hex');
}

/** Makes a file readable by the current user only (0600, or a reset ACL on Windows). Best effort on Windows. */
export function restrictToCurrentUser(file: string): void {
  if (process.platform !== 'win32') {
    chmodSync(file, 0o600);
    return;
  }
  try {
    const user = process.env.USERDOMAIN ? `${process.env.USERDOMAIN}\${userInfo().username}` : userInfo().username;
    execFileSync('icacls', [file, '/inheritance:r', '/grant:r', `${user}:F`], { stdio: 'ignore', windowsHide: true });
  } catch {
    // The home folder is already per-user on Windows; the token still protects the entrance.
  }
}

export function writeServerInfo(home: string, info: Omit<ServerInfoFile, 'formatVersion'>): void {
  mkdirSync(home, { recursive: true });
  const file = serverFilePath(home);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ formatVersion: FORMAT_VERSIONS.serverInfo, ...info }, null, 2));
  restrictToCurrentUser(tmp);
  renameSync(tmp, file);
}

export function removeServerInfo(home: string, onlyPid?: number): void {
  const file = serverFilePath(home);
  if (!existsSync(file)) return;
  if (onlyPid !== undefined) {
    const r = readServerInfo(home);
    if (r.status !== 'ok' || r.info.pid !== onlyPid) return;
  }
  try {
    unlinkSync(file);
  } catch {
    // Already gone.
  }
}

export type ServerInfoRead =
  | { status: 'none' }
  | { status: 'ok'; info: ServerInfoFile }
  /** Written by a newer program: not ours to take over or delete. */
  | { status: 'newer'; found: number }
  | { status: 'invalid'; reason: string };

export function readServerInfo(home: string): ServerInfoRead {
  const file = serverFilePath(home);
  if (!existsSync(file)) return { status: 'none' };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (e) {
    return { status: 'invalid', reason: (e as Error).message };
  }
  const v = checkVersion((raw as { formatVersion?: unknown } | null)?.formatVersion, FORMAT_VERSIONS.serverInfo);
  if (v.status === 'newer') return { status: 'newer', found: v.found as number };
  const parsed = ServerInfoFileSchema.safeParse(raw);
  if (!parsed.success) return { status: 'invalid', reason: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
  return { status: 'ok', info: parsed.data };
}
