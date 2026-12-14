import { closeSync, openSync, readSync } from 'node:fs';

// Usage of a worker's own session (dual-execution.md 13.9): read once, by the CLI, from the transcript file the worker names. The server never reads a transcript.
// Missing is "unmeasured", never zero: a file that cannot be read, or has no usage line in the window, gives `null` and the caller warns.

export interface SessionUsage {
  input: number;
  cachedInput: number;
  output: number;
}

/** `<in>,<cached>,<out>` of the worker's own report (whole numbers), or null when the text is not that. A fourth value (cost) is not kept: the cost is priced from the model. */
export function parseUsageFlag(text: string): SessionUsage | null {
  const parts = text.split(',').map((x) => x.trim());
  if (parts.length < 3 || parts.length > 4) return null;
  if (parts.length === 4 && !/^\d+(\.\d+)?$/.test(parts[3]!)) return null;
  const n = parts.slice(0, 3).map((x) => (/^\d+$/.test(x) ? Number(x) : NaN));
  if (n.some((x) => !Number.isFinite(x))) return null;
  return { input: n[0]!, cachedInput: n[1]!, output: n[2]! };
}

/** Lines of a file read in chunks: a transcript can be larger than a string can hold. */
export function* fileLines(path: string, chunkBytes = 8 * 1024 * 1024): Generator<string> {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(chunkBytes);
    let rest: Buffer = Buffer.alloc(0);
    for (;;) {
      const got = readSync(fd, buf, 0, buf.length, null);
      if (got === 0) break;
      let chunk = Buffer.concat([rest, buf.subarray(0, got)]);
      let from = 0;
      for (let i = chunk.indexOf(10, from); i >= 0; i = chunk.indexOf(10, from)) {
        yield chunk.toString('utf8', from, i);
        from = i + 1;
      }
      rest = Buffer.from(chunk.subarray(from));
      chunk = Buffer.alloc(0);
    }
    if (rest.length) yield rest.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

const linesOf = (x: string | Iterable<string>): Iterable<string> => (typeof x === 'string' ? x.split('\n') : x);

const at = (v: unknown): number => (typeof v === 'string' ? Date.parse(v) : NaN);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Claude Code transcript (one JSON object per line): an assistant message carries `message.usage`; the same message id can appear on several lines (streamed
 * parts), so each id counts once, with its last usage. Lines before `sinceMs` are not counted. `input` includes the tokens written to the cache.
 */
export function readClaudeUsage(text: string | Iterable<string>, sinceMs: number): SessionUsage | null {
  const byId = new Map<string, SessionUsage>();
  let n = 0;
  for (const line of linesOf(text)) {
    if (!line.includes('"usage"')) continue;
    let o: { timestamp?: unknown; message?: { id?: unknown; usage?: Record<string, unknown> } };
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const u = o.message?.usage;
    const t = at(o.timestamp);
    if (!u || (Number.isFinite(t) && t < sinceMs)) continue;
    const id = typeof o.message?.id === 'string' ? o.message.id : `line-${n++}`;
    byId.set(id, { input: num(u.input_tokens) + num(u.cache_creation_input_tokens), cachedInput: num(u.cache_read_input_tokens), output: num(u.output_tokens) });
  }
  if (byId.size === 0) return null;
  const sum: SessionUsage = { input: 0, cachedInput: 0, output: 0 };
  for (const v of byId.values()) {
    sum.input += v.input;
    sum.cachedInput += v.cachedInput;
    sum.output += v.output;
  }
  return sum;
}

/**
 * Codex rollout: `token_count` events carry a running total for the session. The usage of the window is the last total minus the last total before `sinceMs`.
 * `input_tokens` there includes the cached part, so it is split here.
 */
export function readCodexUsage(text: string | Iterable<string>, sinceMs: number): SessionUsage | null {
  let before: SessionUsage = { input: 0, cachedInput: 0, output: 0 };
  let last: SessionUsage | null = null;
  let inWindow = false;
  for (const line of linesOf(text)) {
    if (!line.includes('token_count')) continue;
    let o: { timestamp?: unknown; payload?: { type?: unknown; info?: { total_token_usage?: Record<string, unknown> } | null } };
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const total = o.payload?.type === 'token_count' ? o.payload.info?.total_token_usage : undefined;
    if (!total) continue;
    const cached = num(total.cached_input_tokens);
    const cur = { input: Math.max(0, num(total.input_tokens) - cached), cachedInput: cached, output: num(total.output_tokens) };
    const t = at(o.timestamp);
    if (Number.isFinite(t) && t < sinceMs) before = cur;
    else inWindow = true;
    last = cur;
  }
  if (!last || !inWindow) return null;
  const diff = { input: last.input - before.input, cachedInput: last.cachedInput - before.cachedInput, output: last.output - before.output };
  return diff.input < 0 || diff.cachedInput < 0 || diff.output < 0 ? null : diff;
}

/** `claude:<file>` or `codex:<file>`: the usage since `sinceMs`, or null with the reason. */
export function readTranscript(spec: string, sinceMs: number): { usage: SessionUsage | null; warning: string | null } {
  const m = /^(?:(claude)|codex):(.+)$/.exec(spec);
  if (!m) return { usage: null, warning: '--transcript is claude:<file> or codex:<file>' };
  const path = m[2]!;
  let usage: SessionUsage | null;
  try {
    const lines = fileLines(path);
    usage = m[1] !== undefined ? readClaudeUsage(lines, sinceMs) : readCodexUsage(lines, sinceMs);
  } catch {
    return { usage: null, warning: `cannot read the transcript ${path}; the usage stays unmeasured` };
  }
  return { usage, warning: usage ? null : `no usage found in ${m[2]} since the claim; the usage stays unmeasured` };
}
