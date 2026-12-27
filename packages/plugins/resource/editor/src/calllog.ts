import { open } from 'node:fs/promises';
import { readWithin, shareNext } from '@kimbiseo/contracts';

// The last tool call an editor received, derived from the editor's own log (docs/architecture/editor-call-log.md). The engine writes one line per call; this file
// only reads it. Nothing is stored beyond an in-memory read position, and the value is re-derived from the file.

/** `[2026.12.19-07.53.02:058][806]LogModelContextProtocol: Running tool: 'list_toolsets'` (UTC). */
const TIME = /^\[(\d{4})\.(\d{2})\.(\d{2})-(\d{2})\.(\d{2})\.(\d{2}):(\d{3})\]/;
const CALL = /LogModelContextProtocol: (?:Running tool|Running ToolsetRegistry tool): '/;
/** Lines the server writes at start at the same verbosity as the call lines: if one is in the file, a missing call line means no call. */
const CANARY = /LogModelContextProtocol: (?:Tool search (?:enabled|disabled)|Starting MCP server)/;
/** `Log file open, 12/19/26 16:50:21` (the machine's local time) is the first line of an editor log. */
const OPEN = /Log file open, (\d{2})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})/;

/** True when the parts name a real calendar time (no rollover: month 13 or day 31 of a short month are not a time). */
function validParts(y: number, mo: number, d: number, h: number, mi: number, sec: number, ms: number): boolean {
  if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59 || sec > 59 || ms > 999) return false;
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, sec, ms));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

export function parseLogTime(line: string): number | null {
  const m = TIME.exec(line);
  if (!m) return null;
  const [y, mo, d, h, mi, sec, ms] = [+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, +m[6]!, +m[7]!] as [number, number, number, number, number, number, number];
  return validParts(y, mo, d, h, mi, sec, ms) ? Date.UTC(y, mo - 1, d, h, mi, sec, ms) : null;
}

/** The local time of the log's first line as epoch ms (the editor process was born at about this time), or null. */
export function parseLogOpen(line: string): number | null {
  const m = OPEN.exec(line);
  if (!m) return null;
  const [mo, d, yy, h, mi, sec] = [+m[1]!, +m[2]!, +m[3]!, +m[4]!, +m[5]!, +m[6]!] as [number, number, number, number, number, number];
  if (!validParts(2000 + yy, mo, d, h, mi, sec, 0)) return null;
  const t = new Date(2000 + yy, mo - 1, d, h, mi, sec);
  return t.getFullYear() === 2000 + yy && t.getMonth() === mo - 1 && t.getDate() === d && t.getHours() === h ? t.getTime() : null;
}

export interface LogState {
  /** Bytes consumed (complete lines only). */
  offset: number;
  /** An incomplete last line, kept for the next read. */
  rest: string;
  openAtMs: number | null;
  canary: boolean;
  lastCallAtMs: number | null;
  /** A line that is a call line but whose time cannot be read: the log cannot be trusted to show the last call. */
  badCall: boolean;
  /** The first complete line of the file has been looked at (it is the open line; a read that stopped inside it leaves this false until the line is complete). */
  firstDone: boolean;
}

export const emptyLogState = (): LogState => ({ offset: 0, rest: '', openAtMs: null, canary: false, lastCallAtMs: null, badCall: false, firstDone: false });

/** Folds new text into the state. Pure. */
export function foldLog(state: LogState, text: string, bytes: number): LogState {
  const lines = (state.rest + text).split(/\r?\n/);
  const rest = lines.pop() ?? '';
  let { openAtMs, canary, lastCallAtMs, badCall, firstDone } = state;
  for (const raw of lines) {
    const line = raw.replace(/^\uFEFF/, '');
    if (!firstDone) {
      firstDone = true;
      openAtMs = parseLogOpen(line);
    }
    if (!canary && CANARY.test(line)) canary = true;
    if (CALL.test(line)) {
      const t = parseLogTime(line);
      if (t === null) badCall = true;
      else if (lastCallAtMs === null || t > lastCallAtMs) lastCallAtMs = t;
    }
  }
  return { offset: state.offset + bytes, rest, openAtMs, canary, lastCallAtMs, badCall, firstDone };
}

/**
 * Reads the bytes of a file from an offset. `size` is the whole file size now. `identity` names the file itself (its index and creation time, plus its first line), so a file
 * that was replaced is told from one that only grew, whatever its size.
 */
export interface LogChunk {
  size: number;
  text: string;
  bytes: number;
  identity: string;
}
export type LogSource = (path: string, from: number) => Promise<LogChunk>;

export const fileLogSource: LogSource = async (path, from) => {
  const h = await open(path, 'r');
  try {
    const st = await h.stat();
    const size = st.size;
    // The first line is part of the identity: a new editor start writes another open line (with its time to the second).
    const headBuf = Buffer.alloc(Math.min(256, size));
    const { bytesRead: headRead } = await h.read(headBuf, 0, headBuf.length, 0);
    const first = headBuf.subarray(0, headRead).toString('utf8').split(/\r?\n/)[0] ?? '';
    const identity = `${st.ino}:${Math.round(st.birthtimeMs)}|${first}`;
    if (size < from) return { size, text: '', bytes: 0, identity };
    const length = Math.min(size - from, 64 * 1024 * 1024);
    const buf = Buffer.alloc(length);
    const { bytesRead } = await h.read(buf, 0, length, from);
    return { size, text: buf.subarray(0, bytesRead).toString('utf8'), bytes: bytesRead, identity };
  } finally {
    await h.close();
  }
};

export type LogRead = { ok: true; openAtMs: number | null; canary: boolean; lastCallAtMs: number | null; badCall: boolean } | { ok: false; reason: 'missing' | 'unreadable' };

/**
 * Keeps the read position per file in memory; a file that became smaller (a new editor start) is read again from the start. One read per file at a time, and a file that does not
 * answer in time (a share that hangs) counts as unreadable.
 */
export function createLogReader(source: LogSource = fileLogSource, timeoutMs = 5_000) {
  const states = new Map<string, LogState & { identity: string }>();
  const byPath = new Map<string, () => Promise<LogRead>>();
  return async function readInTime(path: string): Promise<LogRead> {
    let one = byPath.get(path);
    if (!one) byPath.set(path, (one = shareNext(readWithin(() => read(path), timeoutMs))));
    return one().catch((): LogRead => ({ ok: false, reason: 'unreadable' }));
  };
  async function read(path: string): Promise<LogRead> {
    try {
      let st = states.get(path) ?? { ...emptyLogState(), identity: '' };
      let r = await source(path, st.offset);
      // A file that became smaller, or is another file now (even a larger one, or one of the same size), is a new editor start: nothing of the old state is kept.
      if (r.size < st.offset || (st.offset > 0 && r.identity !== st.identity)) {
        st = { ...emptyLogState(), identity: '' };
        r = await source(path, 0);
      }
      st = { ...foldLog(st, r.text, r.bytes), identity: r.identity };
      states.set(path, st);
      return { ok: true, openAtMs: st.openAtMs, canary: st.canary, lastCallAtMs: st.lastCallAtMs, badCall: st.badCall };
    } catch (e) {
      return { ok: false, reason: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
    }
  }
}
