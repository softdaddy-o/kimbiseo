// The media transitions (docs/architecture/media.md section 4). The ledger is the single point of serialization: each command is one
// transaction, so two uploads are never admitted on the same free bytes. The store is never touched here.
import { MEDIA_PROTECT_RECENT_MS, MEDIA_TYPES, MEDIA_USAGE_FRESH_MS, mediaKey, mediaPath, parseMediaPath, principalString, safeMediaName } from '@kimbiseo/contracts';
import type { CallContext, MediaMeta, MediaRefusal, MediaVictim, Outbox, Rec, Storage, TraceName, Tx } from '@kimbiseo/contracts';
import { isOwnerActor } from './model.js';

export interface MediaRow {
  id: string;
  taskId: string;
  runId: string | null;
  path: string;
  hash: string;
  meta: MediaMeta;
  registeredAt: string;
}

/** Rows whose bytes count as used: an object counts until the store confirmed its delete. */
const HELD: ReadonlySet<string> = new Set(['pending', 'stored', 'evicting']);
const HOLDERS_SHOWN = 5;

const storeOf = (r: MediaRow): string | undefined => parseMediaPath(r.path)?.store;
const keyOf = (r: MediaRow): string => parseMediaPath(r.path)?.key ?? '';

export async function mediaRowsOf(tx: Tx, where: Record<string, unknown> = {}): Promise<MediaRow[]> {
  const rows = (await tx.find('artifacts', { where: { ...where, kind: 'media' }, orderBy: [{ field: 'registeredAt' }], limit: 1_000_000 })) as unknown as MediaRow[];
  return rows.sort((a, b) => (a.registeredAt < b.registeredAt ? -1 : a.registeredAt > b.registeredAt ? 1 : a.id < b.id ? -1 : 1));
}

/**
 * The used bytes of one store. `outside` is what `usage()` reports beyond the objects the ledger knows as committed (a pending upload has
 * no committed object yet), so bytes written from outside count on top of the reservations. A reading older than an hour is not used.
 */
export function usedBytes(rows: readonly MediaRow[], usage: { bytes: number; at: string } | null, now: number): { ledger: number; outside: number; used: number } {
  let ledger = 0;
  let committed = 0;
  for (const r of rows) {
    if (!HELD.has(r.meta.state)) continue;
    ledger += r.meta.bytes;
    if (r.meta.state !== 'pending') committed += r.meta.bytes;
  }
  const fresh = usage !== null && now - Date.parse(usage.at) <= MEDIA_USAGE_FRESH_MS;
  const outside = fresh ? Math.max(0, usage.bytes - committed) : 0;
  return { ledger, outside, used: ledger + outside };
}

/** Every string inside a stored value. */
function strings(v: unknown, out: string[]): string[] {
  if (typeof v === 'string') out.push(v);
  else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x, out);
  return out;
}

/** The `stored` rows that eviction may take, oldest first: not pinned, the task is done, not named by an open decision or question, not attached in the last 24 hours. */
export async function evictable(tx: Tx, rows: readonly MediaRow[], now: number): Promise<MediaRow[]> {
  const open = await tx.find('asks', { where: { status: 'open' }, limit: 1_000_000 });
  const decisions = (await tx.find('artifacts', { where: { kind: 'decision' }, limit: 1_000_000 })).filter((d) => (d.meta as Rec).state === 'open');
  const named = strings([...open.map((a) => [a.targets, a.question, a.options, a.items, a.subject, a.conclusion]), ...decisions.map((d) => d.meta)], []);
  const tokens = new Set(named.flatMap((s) => s.split(/[^A-Za-z0-9_-]+/)));
  const done = new Map<string, boolean>();
  const out: MediaRow[] = [];
  for (const r of rows) {
    if (r.meta.state !== 'stored' || r.meta.pinned) continue;
    if (now - Date.parse(r.registeredAt) < MEDIA_PROTECT_RECENT_MS) continue;
    if (tokens.has(r.id) || named.some((s) => s.includes(r.path))) continue;
    let isDone = done.get(r.taskId);
    if (isDone === undefined) done.set(r.taskId, (isDone = (await tx.get('tasks', r.taskId))?.state === 'done'));
    if (isDone) out.push(r);
  }
  return out;
}

const holdersOf = (rows: readonly MediaRow[]) =>
  rows
    .filter((r) => HELD.has(r.meta.state))
    .sort((a, b) => b.meta.bytes - a.meta.bytes)
    .slice(0, HOLDERS_SHOWN)
    .map((r) => ({ artifactId: r.id, taskId: r.taskId, title: r.meta.title, bytes: r.meta.bytes }));

export interface MediaDeps {
  storage: Storage;
  outbox: Outbox;
  now: () => Date;
  ids: () => string;
  eventVersion: number;
  /** The ledger's one order: judge the caller (`guard`), then look up the command id. */
  judgedThenReplayed(tx: Tx, commandId: string, guard: () => unknown): Promise<unknown | undefined>;
  remember(tx: Tx, commandId: string, result: unknown, at: string): Promise<void>;
}

type Refusal = MediaRefusal;
const no = (reason: string, extra: Partial<Refusal> = {}): Refusal => ({ ok: false, reason, ...extra });

/** Commands of the server itself: the steps that go with an act on the store. */
const hostOnly = (ctx: CallContext | undefined): Refusal | null => (ctx && ctx.principal.kind !== 'system' ? no('server-only') : null);
const ownerOrHost = (ctx: CallContext | undefined): Refusal | null => (ctx && ctx.principal.kind !== 'system' && !isOwnerActor(principalString(ctx.principal)) ? no('not-owner') : null);

export function mediaHandlers(d: MediaDeps) {
  const stamp = (): string => d.now().toISOString();

  /** Judge the caller, then the remembered command id, then act: a refusal is never remembered. */
  async function command<T extends { ok: boolean }>(guard: () => Refusal | null, commandId: string, act: (tx: Tx, at: string) => Promise<T>): Promise<T | Refusal> {
    return d.storage.transaction(async (tx) => {
      const prev = await d.judgedThenReplayed(tx, commandId, guard);
      if (prev !== undefined) return prev as T;
      const at = stamp();
      const result = await act(tx, at);
      if (result.ok) await d.remember(tx, commandId, result, at);
      return result;
    });
  }

  const trace = (tx: Tx, name: TraceName, r: { id?: string; taskId: string; bytes: number }, commandId: string, outcome: string, reason: string | null = null, kind: 'action' | 'decision' | 'failure' = 'action'): Promise<void> =>
    d.outbox.record(tx, { component: 'ledger', kind, name, actor: 'ledger', taskId: r.taskId, commandId, reason, inputs: { artifactId: r.id ?? null, bytes: r.bytes }, outcome });

  const rowOf = async (tx: Tx, id: string): Promise<MediaRow | null> => {
    const row = await tx.get('artifacts', id);
    return row && row.kind === 'media' ? (row as unknown as MediaRow) : null;
  };
  const write = async (tx: Tx, r: MediaRow, meta: MediaMeta, hash?: string): Promise<void> => {
    r.meta = meta;
    await tx.update('artifacts', r.id, { meta, ...(hash !== undefined ? { hash } : {}) });
  };
  const markEvicting = async (tx: Tx, r: MediaRow, commandId: string, reason: string): Promise<MediaVictim> => {
    await write(tx, r, { ...r.meta, state: 'evicting', removal: 'evict' });
    await trace(tx, 'media.evict', { id: r.id, taskId: r.taskId, bytes: r.meta.bytes }, commandId, 'evicting', reason);
    return { artifactId: r.id, key: keyOf(r), bytes: r.meta.bytes };
  };

  return {
    async mediaReserve(req: {
      commandId: string; by: string; taskId: string; runId: string | null; store: string; name: string; title: string; capturedBy: string; mime: MediaMeta['mime']; bytes: number; hash: string;
      durationSec?: number | undefined; width?: number | undefined; height?: number | undefined;
      limits: { capBytes: number; maxFileBytes: number; headroomBytes: number; evict: 'oldest-first' | 'off' };
      storeUsage: { bytes: number; at: string } | null;
    }, ctx?: CallContext) {
      return command(() => hostOnly(ctx), req.commandId, async (tx, at) => {
        const what = { taskId: req.taskId, bytes: req.bytes };
        const refuse = async (reason: string, extra: Partial<Refusal> = {}): Promise<Refusal> => {
          await trace(tx, 'media.reserve', what, req.commandId, 'refused', reason, 'decision');
          return no(reason, extra);
        };
        if (!(await tx.get('tasks', req.taskId))) return refuse('no-such-task');
        if (!(req.mime in MEDIA_TYPES)) return refuse('bad-type');
        if (req.bytes > req.limits.maxFileBytes) return refuse('too-large');
        const rows = (await mediaRowsOf(tx)).filter((r) => storeOf(r) === req.store);
        const twin = rows.filter((r) => r.taskId === req.taskId && r.meta.announcedHash === req.hash);
        const stored = twin.find((r) => r.meta.state === 'stored');
        if (stored) return refuse('duplicate', { artifactId: stored.id });
        const pending = twin.find((r) => r.meta.state === 'pending');
        if (pending) return refuse('upload-in-progress', { artifactId: pending.id });
        const key = mediaKey(req.taskId, req.hash, req.name);
        // An object still being removed under the same key: its retried delete would take the new object.
        const leaving = rows.find((r) => r.meta.state === 'evicting' && (keyOf(r) === key || twin.includes(r)));
        if (leaving) return refuse('being-removed', { artifactId: leaving.id });

        const now = d.now().getTime();
        const { used, outside } = usedBytes(rows, req.storeUsage, now);
        const victims: MediaRow[] = [];
        let freed = 0;
        if (used + req.bytes > req.limits.capBytes) {
          if (req.limits.evict !== 'off') {
            for (const r of await evictable(tx, rows, now)) {
              if (used - freed + req.bytes <= req.limits.capBytes - req.limits.headroomBytes) break;
              victims.push(r);
              freed += r.meta.bytes;
            }
          }
          // Nothing is written when even the victims do not make room: no deletion that does not let the upload in.
          if (used - freed + req.bytes > req.limits.capBytes) return refuse('store-full', { holders: holdersOf(rows), outsideBytes: outside });
        }
        const out: MediaVictim[] = [];
        for (const r of victims) out.push(await markEvicting(tx, r, req.commandId, 'cap'));
        const id = d.ids();
        const meta: MediaMeta = {
          title: req.title.trim() || safeMediaName(req.name), name: safeMediaName(req.name), mime: req.mime, bytes: req.bytes, by: req.by, capturedBy: req.capturedBy,
          ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}), ...(req.width !== undefined ? { width: req.width } : {}), ...(req.height !== undefined ? { height: req.height } : {}),
          state: 'pending', pinned: false, announcedHash: req.hash,
        };
        await tx.insert('artifacts', { id, taskId: req.taskId, projectId: null, runId: req.runId, kind: 'media', path: mediaPath(req.store, key), hash: '', meta, registeredAt: at });
        await trace(tx, 'media.reserve', { id, ...what }, req.commandId, 'pending');
        return { ok: true as const, artifactId: id, key, victims: out };
      });
    },

    async mediaCommit(req: { commandId: string; artifactId: string; bytes: number; hash: string }, ctx?: CallContext) {
      return command(() => hostOnly(ctx), req.commandId, async (tx, at) => {
        const r = await rowOf(tx, req.artifactId);
        if (!r) return no('not-found');
        if (r.meta.state !== 'pending') return no('not-pending', { artifactId: r.id });
        if (req.bytes !== r.meta.bytes) return no('size-mismatch', { artifactId: r.id });
        if (req.hash !== r.meta.announcedHash) return no('hash-mismatch', { artifactId: r.id });
        await write(tx, r, { ...r.meta, state: 'stored' }, req.hash);
        await tx.append('events', { v: d.eventVersion, type: 'artifact.registered', taskId: r.taskId, actor: 'ledger', payload: { artifactId: r.id, kind: 'media' }, at });
        await trace(tx, 'media.commit', { id: r.id, taskId: r.taskId, bytes: r.meta.bytes }, req.commandId, 'stored');
        return { ok: true as const, artifactId: r.id };
      });
    },

    async mediaAbort(req: { commandId: string; artifactId: string; reason: string }, ctx?: CallContext) {
      return command(() => hostOnly(ctx), req.commandId, async (tx) => {
        const r = await rowOf(tx, req.artifactId);
        if (!r) return no('not-found');
        if (r.meta.state !== 'pending') return no('not-pending', { artifactId: r.id });
        await write(tx, r, { ...r.meta, state: 'aborted' });
        await trace(tx, 'media.abort', { id: r.id, taskId: r.taskId, bytes: r.meta.bytes }, req.commandId, 'removed', req.reason);
        return { ok: true as const, artifactId: r.id };
      });
    },

    async mediaEvict(req: { commandId: string; store: string; limits: { capBytes: number; headroomBytes: number; evict: 'oldest-first' | 'off'; maxAgeDays?: number | undefined }; storeUsage: { bytes: number; at: string } | null }, ctx?: CallContext) {
      return command(() => hostOnly(ctx), req.commandId, async (tx) => {
        const now = d.now().getTime();
        const rows = (await mediaRowsOf(tx)).filter((r) => storeOf(r) === req.store);
        const { used, outside } = usedBytes(rows, req.storeUsage, now);
        const free = await evictable(tx, rows, now);
        const { capBytes, headroomBytes, maxAgeDays, evict } = req.limits;
        const old = maxAgeDays === undefined ? [] : free.filter((r) => now - Date.parse(r.registeredAt) > maxAgeDays * 86_400_000);
        let left = used;
        const victims: MediaVictim[] = [];
        for (const r of old) {
          left -= r.meta.bytes;
          victims.push(await markEvicting(tx, r, req.commandId, 'age'));
        }
        // Outside bytes that fill the cap cannot be fixed by evicting registered media, so it is not tried.
        if (evict !== 'off' && left > capBytes && outside < capBytes) {
          for (const r of free) {
            if (left <= capBytes - headroomBytes) break;
            if (old.includes(r)) continue;
            left -= r.meta.bytes;
            victims.push(await markEvicting(tx, r, req.commandId, 'cap'));
          }
        }
        return { ok: true as const, victims };
      });
    },

    async mediaRemoved(req: { commandId: string; artifactId: string; lost: boolean }, ctx?: CallContext) {
      return command(() => hostOnly(ctx), req.commandId, async (tx, at) => {
        const r = await rowOf(tx, req.artifactId);
        if (!r) return no('not-found');
        const what = { id: r.id, taskId: r.taskId, bytes: r.meta.bytes };
        const { removal, ...meta } = r.meta;
        if (req.lost) {
          if (r.meta.state !== 'stored') return no('not-stored', { artifactId: r.id });
          await write(tx, r, { ...meta, state: 'evicted', evictedAt: at, lost: true });
          await trace(tx, 'media.evicted', what, req.commandId, 'evicted', 'lost', 'failure');
        } else {
          if (r.meta.state !== 'evicting') return no('not-evicting', { artifactId: r.id });
          const state = removal === 'delete' ? 'deleted' : 'evicted';
          await write(tx, r, { ...meta, state, ...(state === 'evicted' ? { evictedAt: at } : {}) });
          await trace(tx, 'media.evicted', what, req.commandId, state);
        }
        return { ok: true as const, artifactId: r.id };
      });
    },

    async mediaDelete(req: { commandId: string; by: string; artifactId: string }, ctx?: CallContext) {
      return command(() => ownerOrHost(ctx), req.commandId, async (tx) => {
        const r = await rowOf(tx, req.artifactId);
        if (!r) return no('not-found');
        if (r.meta.state !== 'stored') return no(r.meta.state === 'evicting' ? 'being-removed' : 'not-stored', { artifactId: r.id });
        await write(tx, r, { ...r.meta, state: 'evicting', removal: 'delete' });
        await d.outbox.record(tx, { component: 'ledger', kind: 'action', name: 'media.delete', actor: req.by, taskId: r.taskId, commandId: req.commandId, inputs: { artifactId: r.id, bytes: r.meta.bytes }, outcome: 'evicting' });
        return { ok: true as const, artifactId: r.id, store: storeOf(r) ?? '', key: keyOf(r) };
      });
    },

    async mediaPin(req: { commandId: string; by: string; artifactId: string; pinned: boolean }, ctx?: CallContext) {
      return command(() => ownerOrHost(ctx), req.commandId, async (tx) => {
        const r = await rowOf(tx, req.artifactId);
        if (!r) return no('not-found');
        if (r.meta.state !== 'stored') return no(r.meta.state === 'evicting' ? 'being-removed' : 'not-stored', { artifactId: r.id });
        await write(tx, r, { ...r.meta, pinned: req.pinned });
        await d.outbox.record(tx, { component: 'ledger', kind: 'action', name: 'media.pin', actor: req.by, taskId: r.taskId, commandId: req.commandId, inputs: { artifactId: r.id }, outcome: req.pinned ? 'pinned' : 'unpinned' });
        return { ok: true as const, artifactId: r.id };
      });
    },

    async mediaRows(req: { store?: string | undefined; taskId?: string | undefined; states?: MediaMeta['state'][] | undefined }) {
      const rows = await d.storage.transaction((tx) => mediaRowsOf(tx, req.taskId !== undefined ? { taskId: req.taskId } : {}));
      return rows
        .filter((r) => (req.store === undefined || storeOf(r) === req.store) && (req.states ? req.states.includes(r.meta.state) : r.meta.state !== 'aborted'))
        .map((r) => ({ ...r, projectId: null, kind: 'media' as const }));
    },

    async mediaStatus(req: { store: string; capBytes: number; storeUsage: { bytes: number; at: string } | null }) {
      return d.storage.transaction(async (tx) => {
        const now = d.now().getTime();
        const rows = (await mediaRowsOf(tx)).filter((r) => storeOf(r) === req.store);
        const { used, ledger, outside } = usedBytes(rows, req.storeUsage, now);
        const free = await evictable(tx, rows, now);
        return { usedBytes: used, ledgerBytes: ledger, outsideBytes: outside, capBytes: req.capBytes, freeBytes: Math.max(0, req.capBytes - used), evictableBytes: free.reduce((n, r) => n + r.meta.bytes, 0), largest: holdersOf(rows) };
      });
    },
  };
}
