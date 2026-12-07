import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { FORMAT_VERSIONS, checkVersion, pidExists, runProgramSync } from '@kimbiseo/contracts';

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

export interface Protection {
  ok: boolean;
  /** What went wrong, for a log line and the health signal. */
  reason?: string;
}

/** Windows tools by full path: a `whoami` of another toolset (Git for Windows) may come first on PATH. */
const sys32 = (name: string): string => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name);

/** The SID of the current user, from \`whoami /user\` (a name can be written in several forms; the SID is exact). */
function currentSid(): string | null {
  const r = runProgramSync(sys32('whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
  const m = /"[^"]*","(S-[0-9-]+)"/.exec(r.stdout);
  return r.code === 0 && m ? (m[1] as string) : null;
}

/** The accounts that have an entry in the ACL of a file, from \`icacls <file>\` (everything after the file name, one entry per \`:(\`). */
export function aclEntries(file: string): string[] | null {
  const r = runProgramSync(sys32('icacls.exe'), [file]);
  if (r.code !== 0) return null;
  const out: string[] = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /(?:^|\s)(\S[^:]*?):\(/.exec(line.replace(file, ''));
    if (m) out.push((m[1] as string).trim());
  }
  return out;
}

/**
 * Makes a file readable by the current user only: 0600 on Unix; on Windows the inherited ACL is removed and only the
 * current user (by SID) is granted. The result is read back, and a failure is returned, never swallowed.
 */
export function restrictToCurrentUser(file: string): Protection {
  if (process.platform !== 'win32') {
    chmodSync(file, 0o600);
    return { ok: true };
  }
  const sid = currentSid();
  if (!sid) return { ok: false, reason: 'cannot read the SID of the current user (whoami /user failed)' };
  const fail = (x: { code: number | null; stdout: string; stderr: string }): Protection => ({ ok: false, reason: 'icacls failed (exit ' + x.code + '): ' + (x.stderr || x.stdout).trim().split(/\r?\n/)[0] });
  const icacls = sys32('icacls.exe');
  const cut = runProgramSync(icacls, [file, '/inheritance:r']);
  if (cut.code !== 0) return fail(cut);
  // Entries that are not inherited stay after the inheritance is cut: a file made by an elevated process (a CI runner, an administrator's
  // shell) carries the default entries of its token (SYSTEM, Administrators, the user) as its own. Remove every entry, then grant the user.
  for (const name of aclEntries(file) ?? []) {
    const rm = runProgramSync(icacls, [file, '/remove', name]);
    if (rm.code !== 0) return fail(rm);
  }
  const r = runProgramSync(icacls, [file, '/grant:r', '*' + sid + ':(F)']);
  if (r.code !== 0) return fail(r);
  const entries = aclEntries(file);
  if (!entries) return { ok: false, reason: 'the ACL could not be read back' };
  if (entries.length !== 1) return { ok: false, reason: 'the ACL still has ' + entries.length + ' entries: ' + entries.join(', ') };
  return { ok: true };
}

/** Writes server.json (0600 from the first byte on Unix) and restricts it. Returns how the restriction went. */
export function writeServerInfo(home: string, info: Omit<ServerInfoFile, 'formatVersion'>): Protection {
  mkdirSync(home, { recursive: true });
  const file = serverFilePath(home);
  const tmp = file + '.' + process.pid + '.tmp';
  // The token goes in only after the file is restricted, so it is never in a file that others can read (not even for a moment on Windows).
  writeFileSync(tmp, '', { mode: 0o600 });
  const protection = restrictToCurrentUser(tmp);
  writeFileSync(tmp, JSON.stringify({ formatVersion: FORMAT_VERSIONS.serverInfo, ...info }, null, 2));
  renameSync(tmp, file);
  return protection;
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

// ---- the "starting" marker -------------------------------------------------------------------------------------
// A server that waits for the database lock (a short-lived `kim` command holds it) leaves this marker and renews it on every
// wait step. A client that sees a fresh marker of a live process does not take the lock the moment it is freed, which would
// leave the waiting server without a database; it waits for the server instead (bounded by its own grace time). A stale marker
// or a dead pid is ignored, so a crashed server never blocks anyone (fail-open).

export const STARTING_FILE = 'server.starting';
/**
 * The server renews the marker every 250 ms from its own timer. A marker older than this is stale; the limit is far above the renewal
 * period, because a lock attempt can take seconds on a loaded machine (a process check starts a program). A dead pid is ignored at once.
 */
export const STARTING_MAX_AGE_MS = 10_000;
export const startingFilePath = (home: string): string => join(home, STARTING_FILE);

export function writeStarting(home: string, pid: number, nowMs: number = Date.now()): void {
  mkdirSync(home, { recursive: true });
  const file = startingFilePath(home);
  const tmp = file + '.' + pid + '.tmp';
  try {
    writeFileSync(tmp, JSON.stringify({ pid, at: nowMs }));
    renameSync(tmp, file);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // No temporary file was left.
    }
    throw e;
  }
}

export function removeStarting(home: string, onlyPid?: number): void {
  const file = startingFilePath(home);
  if (!existsSync(file)) return;
  if (onlyPid !== undefined && readStarting(home, { maxAgeMs: Infinity, aliveOnly: false })?.pid !== onlyPid) return;
  try {
    unlinkSync(file);
  } catch {
    // Already gone.
  }
}

/** The server that is waiting to start, or null when there is none, the marker is stale, unreadable, or its process is gone. */
export function readStarting(home: string, o: { nowMs?: number; maxAgeMs?: number; aliveOnly?: boolean } = {}): { pid: number; at: number } | null {
  try {
    const raw = JSON.parse(readFileSync(startingFilePath(home), 'utf8')) as { pid?: unknown; at?: unknown };
    if (typeof raw.pid !== 'number' || typeof raw.at !== 'number') return null;
    const age = (o.nowMs ?? Date.now()) - raw.at;
    const limit = o.maxAgeMs ?? STARTING_MAX_AGE_MS;
    // Too old, or from the future (a clock that went back): either way nobody is known to be waiting.
    if (age > limit || age < -limit) return null;
    if ((o.aliveOnly ?? true) && !pidExists(raw.pid)) return null;
    return { pid: raw.pid, at: raw.at };
  } catch {
    return null;
  }
}
