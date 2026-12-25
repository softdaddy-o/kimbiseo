import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { FORMAT_VERSIONS, TransitionEvent, checkVersion } from '@kimbiseo/contracts';

/**
 * The local retry queue (09 4.1): commands that do not run tasks are kept here while another host holds the
 * database but does not answer, and are sent again with the same `commandId` when the server returns.
 * One file per item. Only commands that change an existing task are queued; creating a task is never queued.
 * The server records a command for the connection that sends it, so an item is sent only by the principal that queued it:
 * otherwise a session would send the owner's command under its own name (and lose it to a refusal), or the owner a session's.
 */
export const OutboxItemSchema = z
  .object({
    formatVersion: z.number().int(),
    commandId: z.string().min(1),
    kind: z.literal('transition'),
    taskId: z.string().min(1),
    event: TransitionEvent,
    /** The principal that queued it (`principalString`). Only the same principal sends it. */
    actor: z.string().min(1),
    evidence: z.record(z.string(), z.unknown()).default({}),
    queuedAt: z.string(),
  })
  .strict();
export type OutboxItem = z.infer<typeof OutboxItemSchema>;

/** Who queued the item; null for an item of version 1, which did not say it. */
export const queuedBy = (item: OutboxItem): string | null => (item.formatVersion >= 2 ? item.actor : null);

export const outboxDir = (home: string): string => join(home, 'outbox');

export function enqueue(home: string, item: Omit<OutboxItem, 'formatVersion' | 'queuedAt'>, now: Date = new Date()): string {
  const dir = outboxDir(home);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${now.toISOString().replace(/[:.]/g, '-')}-${item.commandId.replace(/[^\w-]/g, '_')}.json`);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify({ formatVersion: FORMAT_VERSIONS.outbox, ...item, queuedAt: now.toISOString() }, null, 2));
  renameSync(tmp, file);
  return file;
}

export interface OutboxEntry {
  file: string;
  /** `unreadable` items (a newer version, or broken) stay in place and are never sent. */
  status: 'ready' | 'unreadable';
  item?: OutboxItem;
  reason?: string;
}

export function listOutbox(home: string): OutboxEntry[] {
  const dir = outboxDir(home);
  if (!existsSync(dir)) return [];
  const out: OutboxEntry[] = [];
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.json')).sort()) {
    const file = join(dir, name);
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as { formatVersion?: unknown };
      const v = checkVersion(raw.formatVersion, FORMAT_VERSIONS.outbox);
      if (v.status === 'newer') {
        out.push({ file, status: 'unreadable', reason: `format version ${v.found} is newer than ${FORMAT_VERSIONS.outbox}` });
        continue;
      }
      const parsed = OutboxItemSchema.safeParse(raw);
      if (!parsed.success) out.push({ file, status: 'unreadable', reason: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
      else out.push({ file, status: 'ready', item: parsed.data });
    } catch (e) {
      out.push({ file, status: 'unreadable', reason: (e as Error).message });
    }
  }
  return out;
}

export interface FlushResult {
  sent: number;
  /** Items the system answered with a final refusal; they are dropped, and the reason is reported. */
  refused: Array<{ commandId: string; reason: string }>;
  left: number;
  warnings: string[];
}

/** Sends the readable items that `as` (a `principalString`) queued, in order; the items of others stay. `send` returns null when accepted, or the reason of a final refusal; it throws when the server is not reachable (the item stays). */
export async function flushOutbox(home: string, as: string, send: (item: OutboxItem) => Promise<string | null>): Promise<FlushResult> {
  const res: FlushResult = { sent: 0, refused: [], left: 0, warnings: [] };
  const all = listOutbox(home);
  const rest = all.length;
  /** Per task, who queued an item that stays: a later item of the same task must not overtake it. */
  const waiting = new Map<string, string>();
  for (const [i, e] of all.entries()) {
    if (e.status === 'unreadable' || !e.item) {
      // An item that cannot be read stops the flush too: later items must not overtake it.
      res.left += rest - i;
      res.warnings.push(`${e.file}: not sent (${e.reason}); the items after it wait`);
      break;
    }
    const by = queuedBy(e.item);
    const ahead = waiting.get(e.item.taskId);
    if (by !== as || ahead !== undefined) {
      res.left++;
      if (by === as) res.warnings.push(`${e.file}: not sent; an earlier command on the same task, queued by ${ahead}, goes first (kim outbox)`);
      waiting.set(e.item.taskId, ahead ?? by ?? 'an earlier version of kim');
      continue;
    }
    let refusal: string | null;
    try {
      refusal = await send(e.item);
    } catch {
      // Stop at the first item that cannot be sent: later items must not overtake it (a resume sent before its hold).
      res.left += rest - i;
      break;
    }
    if (refusal) res.refused.push({ commandId: e.item.commandId, reason: refusal });
    else res.sent++;
    try {
      unlinkSync(e.file);
    } catch (err) {
      // Another command-line process flushed the same item at the same time.
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  return res;
}
