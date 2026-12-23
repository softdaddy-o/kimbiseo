// The media service (docs/architecture/media.md): every act on a store goes with its ledger step, in the order mark, act, record.
import { randomUUID } from 'node:crypto';
import { MEDIA_PENDING_MAX_MS, MediaStoreError, parseMediaPath } from '@kimbiseo/contracts';
import type { ArtifactView, ContractClient, MediaConfig, MediaMeta, MediaRefusal, MediaStore, MediaVictim, ledgerContract } from '@kimbiseo/contracts';
import { SNIFF_BYTES, checkType } from './sniff.js';

export type MediaLedger = Pick<
  ContractClient<typeof ledgerContract>,
  'get' | 'addThread' | 'artifactsGet' | 'mediaReserve' | 'mediaCommit' | 'mediaAbort' | 'mediaEvict' | 'mediaRemoved' | 'mediaDelete' | 'mediaPin' | 'mediaRows' | 'mediaStatus'
>;

export interface MediaServiceDeps {
  ledger: MediaLedger;
  store: MediaStore;
  /** Read at each use, so a reloaded `config/media.json` applies to the next call. */
  config: () => MediaConfig;
  now?: () => Date;
  /** Told about what the owner should see: a lost object, outside bytes (`media.drift`), a store that did not answer. */
  onWarning?: (w: MediaWarning) => void;
}

export type MediaWarning = { code: 'media.lost'; artifactId: string } | { code: 'media.drift'; outsideBytes: number; usedBytes: number } | { code: 'media.store'; message: string };

export interface AttachMediaReq {
  taskId: string;
  name: string;
  title?: string | undefined;
  by: string;
  capturedBy?: string | undefined;
  /** The size and sha256 the client announced. */
  bytes: number;
  hash: string;
  body: AsyncIterable<Uint8Array>;
  runId?: string | null | undefined;
  durationSec?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
}

export type AttachMediaResult =
  | { ok: true; artifactId: string; path: string; bytes: number; hash: string; mime: string; title: string }
  | (MediaRefusal & { /** The object a `store-unavailable` is about. */ object?: string });

export interface RecoverReport {
  /** Objects deleted and recorded `evicted` or `deleted`. */
  removed: number;
  aborted: number;
  lost: number;
  tempParts: number;
  /** The store did not answer; what was left is left for the next sweep. */
  stopped: string | null;
}

/** Drift of the store from the ledger above this share of the used bytes raises `media.drift`. */
const DRIFT_SHARE = 0.01;

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const unreachable = (e: unknown): boolean => !(e instanceof MediaStoreError) || e.code === 'store-unavailable';
const no = (reason: string, extra: Partial<MediaRefusal> & { object?: string } = {}): MediaRefusal & { object?: string } => ({ ok: false, reason, ...extra });

export function createMediaService(deps: MediaServiceDeps) {
  const { ledger, store } = deps;
  const now = deps.now ?? (() => new Date());
  const warn = deps.onWarning ?? (() => {});
  const cid = (step: string): string => `media-${step}:${randomUUID()}`;
  /** Pending rows of uploads this process is running: never reaped. */
  const running = new Set<string>();

  /** One at a time: a reading of the store and the ledger step that uses it are not interleaved with another removal or commit. */
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn);
    tail = run.catch(() => {});
    return run;
  }

  /** `usage()` for the ledger, without the objects of pending uploads (they are counted by their reservation). Throws when the store does not answer. */
  async function storeUsage(): Promise<{ bytes: number; at: string }> {
    let bytes = (await store.usage()).bytes;
    // An empty store has nothing to take off (and may have no folder yet to look into).
    for (const r of bytes === 0 ? [] : await ledger.mediaRows({ store: store.id, states: ['pending'] })) {
      bytes -= (await store.stat(parseMediaPath(r.path)!.key))?.bytes ?? 0;
    }
    return { bytes: Math.max(0, bytes), at: now().toISOString() };
  }

  /** Deletes each victim and records it at once. Stops at the first delete that fails and answers its object: that victim and the rest stay `evicting`. */
  async function removeAll(victims: readonly MediaVictim[]): Promise<{ removed: number; failed: { key: string; message: string } | null }> {
    let removed = 0;
    for (const v of victims) {
      try {
        if (!(await store.delete(v.key))) throw new MediaStoreError('store-unavailable', 'the store did not delete the object');
      } catch (e) {
        warn({ code: 'media.store', message: `${v.key}: ${message(e)}` });
        return { removed, failed: { key: v.key, message: message(e) } };
      }
      await ledger.mediaRemoved({ commandId: cid('removed'), artifactId: v.artifactId, lost: false });
      removed++;
    }
    return { removed, failed: null };
  }

  /** The object of a pending row first, then the row. When the delete fails the row stays for the reaper. */
  async function cancel(artifactId: string, key: string, reason: string): Promise<boolean> {
    try {
      await store.delete(key);
    } catch (e) {
      warn({ code: 'media.store', message: `${key}: ${message(e)}` });
      return false;
    }
    return (await ledger.mediaAbort({ commandId: cid('abort'), artifactId, reason })).ok;
  }

  async function attach(req: AttachMediaReq): Promise<AttachMediaResult> {
    const config = deps.config();
    if (!Number.isSafeInteger(req.bytes) || req.bytes < 0) return no('length-required');
    if (req.bytes === 0) return no('empty');
    if (!/^[0-9a-f]{64}$/.test(req.hash)) return no('hash-required');
    const max = store.capabilities.maxObjectBytes;
    // Before any byte is read.
    if (req.bytes > config.maxFileBytes || (max !== null && req.bytes > max)) return no('too-large');

    const source = req.body[Symbol.asyncIterator]();
    const head: Uint8Array[] = [];
    let headBytes = 0;
    const close = async (): Promise<void> => void (await source.return?.());
    try {
      while (headBytes < SNIFF_BYTES) {
        const next = await source.next();
        if (next.done) break;
        head.push(next.value);
        headBytes += next.value.length;
      }
    } catch {
      return no('upload-failed');
    }
    const type = checkType(req.name, Buffer.concat(head).subarray(0, SNIFF_BYTES));
    if (!type.ok) {
      await close();
      return no(type.reason);
    }

    const reserved = await serial(async () => {
      let usage;
      try {
        usage = await storeUsage();
      } catch (e) {
        warn({ code: 'media.store', message: message(e) });
        return no('store-unavailable');
      }
      const r = await ledger.mediaReserve({
        commandId: cid('reserve'), by: req.by, taskId: req.taskId, runId: req.runId ?? null, store: store.id, name: req.name, title: req.title ?? '', capturedBy: req.capturedBy ?? 'person',
        mime: type.mime, bytes: req.bytes, hash: req.hash,
        ...(req.durationSec !== undefined ? { durationSec: req.durationSec } : {}), ...(req.width !== undefined ? { width: req.width } : {}), ...(req.height !== undefined ? { height: req.height } : {}),
        limits: { capBytes: config.capBytes, maxFileBytes: config.maxFileBytes, headroomBytes: config.headroomBytes, evict: config.evict },
        storeUsage: usage,
      });
      if (!r.ok) return r;
      running.add(r.artifactId);
      // Every victim is gone before the upload starts, so the store never holds more than the cap by the new object.
      const gone = await removeAll(r.victims).catch((e: unknown) => {
        running.delete(r.artifactId);
        throw e;
      });
      if (gone.failed) {
        running.delete(r.artifactId);
        await ledger.mediaAbort({ commandId: cid('abort'), artifactId: r.artifactId, reason: 'victim-delete-failed' });
        return no('store-unavailable', { object: gone.failed.key });
      }
      return r;
    });
    if (!reserved.ok) {
      await close();
      return reserved;
    }

    const { artifactId, key } = reserved;
    try {
      async function* whole(): AsyncGenerator<Uint8Array> {
        let sent = 0;
        const bounded = (chunk: Uint8Array): Uint8Array => {
          sent += chunk.length;
          if (sent > req.bytes) throw new MediaStoreError('too-large', 'the body is longer than announced');
          return chunk;
        };
        for (const c of head) yield bounded(c);
        for (;;) {
          const next = await source.next();
          if (next.done) return;
          yield bounded(next.value);
        }
      }
      let seen: { bytes: number; hash: string };
      try {
        seen = await store.put(key, whole(), { bytes: req.bytes, mime: type.mime });
      } catch (e) {
        await close().catch(() => {});
        await serial(() => cancel(artifactId, key, 'upload-failed'));
        return no(e instanceof MediaStoreError && e.code !== 'not-found' && e.code !== 'bad-range' ? e.code : 'upload-failed');
      }
      return await serial(async (): Promise<AttachMediaResult> => {
        const mismatch = seen.bytes !== req.bytes ? 'size-mismatch' : seen.hash !== req.hash ? 'hash-mismatch' : null;
        const done = mismatch ? no(mismatch) : await ledger.mediaCommit({ commandId: cid('commit'), artifactId, bytes: seen.bytes, hash: seen.hash });
        if (!done.ok) {
          await cancel(artifactId, key, done.reason);
          return done;
        }
        const row = await ledger.artifactsGet({ id: artifactId });
        const title = (row!.meta as MediaMeta).title;
        // The line a task thread shows; the artifact is the record, so a thread that cannot take it does not undo the attach.
        await ledger.addThread({ commandId: cid('thread'), taskId: req.taskId, by: req.by, kind: 'system', text: `Attached media "${title}" (${seen.bytes} bytes)`, ref: { artifactId } }).catch(() => {});
        return { ok: true, artifactId, path: row!.path, bytes: seen.bytes, hash: seen.hash, mime: type.mime, title };
      });
    } finally {
      running.delete(artifactId);
    }
  }

  /** `media.delete`: mark, delete the object, record. A delete that fails leaves the row `evicting` for recovery. */
  async function remove(artifactId: string, by: string): Promise<{ ok: true; artifactId: string } | (MediaRefusal & { object?: string })> {
    return serial(async () => {
      const row = await ledger.artifactsGet({ id: artifactId });
      if (row?.kind === 'media' && parseMediaPath(row.path)?.store !== store.id) return no('other-store', { artifactId });
      const marked = await ledger.mediaDelete({ commandId: cid('delete'), by, artifactId });
      if (!marked.ok) return marked;
      const gone = await removeAll([{ artifactId, key: marked.key, bytes: 0 }]);
      return gone.failed ? no('store-unavailable', { artifactId, object: gone.failed.key }) : { ok: true as const, artifactId };
    });
  }

  /** Crash recovery, at server start and in the daily sweep. */
  async function recoverNow(): Promise<RecoverReport> {
    const report: RecoverReport = { removed: 0, aborted: 0, lost: 0, tempParts: 0, stopped: null };
    const victim = (r: ArtifactView): MediaVictim => ({ artifactId: r.id, key: parseMediaPath(r.path)!.key, bytes: (r.meta as MediaMeta).bytes });
    try {
      report.tempParts = await store.sweepTemp(MEDIA_PENDING_MAX_MS / 1000);
      const rows = await ledger.mediaRows({ store: store.id, states: ['pending', 'stored', 'evicting'] });
      const of = (state: MediaMeta['state']): ArtifactView[] => rows.filter((r) => (r.meta as MediaMeta).state === state);
      for (const r of of('evicting')) {
        const gone = await removeAll([victim(r)]);
        report.removed += gone.removed;
        if (gone.failed) return { ...report, stopped: gone.failed.message };
      }
      for (const r of of('pending')) {
        if (running.has(r.id) || now().getTime() - Date.parse(r.registeredAt) < MEDIA_PENDING_MAX_MS) continue;
        if (await cancel(r.id, victim(r).key, 'stale')) report.aborted++;
      }
      for (const r of of('stored')) {
        try {
          if (await store.stat(victim(r).key)) continue;
        } catch (e) {
          if (unreachable(e)) throw e;
          // One object that cannot be judged (a link where the object was) stays as it is.
          warn({ code: 'media.store', message: `${victim(r).key}: ${message(e)}` });
          continue;
        }
        if ((await ledger.mediaRemoved({ commandId: cid('lost'), artifactId: r.id, lost: true })).ok) {
          report.lost++;
          warn({ code: 'media.lost', artifactId: r.id });
        }
      }
    } catch (e) {
      warn({ code: 'media.store', message: message(e) });
      report.stopped = message(e);
    }
    return report;
  }

  /** The used bytes, the cap and the largest holders; a store that does not answer leaves the ledger's sum. */
  async function usageNow(o: { quiet?: boolean } = {}) {
    let read: { bytes: number; at: string } | null = null;
    try {
      read = await storeUsage();
    } catch (e) {
      if (!o.quiet) warn({ code: 'media.store', message: message(e) });
    }
    const status = await ledger.mediaStatus({ store: store.id, capBytes: deps.config().capBytes, storeUsage: read });
    if (!o.quiet && status.outsideBytes > status.usedBytes * DRIFT_SHARE) warn({ code: 'media.drift', outsideBytes: status.outsideBytes, usedBytes: status.usedBytes });
    return { ...status, storeReachable: read !== null };
  }

  return {
    attach,
    delete: remove,
    pin: (artifactId: string, by: string, pinned: boolean) => serial(() => ledger.mediaPin({ commandId: cid('pin'), by, artifactId, pinned })),
    /** `quiet`: for a reader that asks often and shows the figures itself (health). */
    usage: (o?: { quiet?: boolean }) => serial(() => usageNow(o)),
    recover: () => serial(recoverNow),
    /** The daily sweep: recovery first, then the age and cap rules. */
    sweep: () =>
      serial(async (): Promise<RecoverReport> => {
        const report = await recoverNow();
        if (report.stopped !== null) return report;
        const config = deps.config();
        try {
          const usage = await storeUsage();
          const r = await ledger.mediaEvict({
            commandId: cid('evict'), store: store.id, storeUsage: usage,
            limits: { capBytes: config.capBytes, headroomBytes: config.headroomBytes, evict: config.evict, ...(config.maxAgeDays !== undefined ? { maxAgeDays: config.maxAgeDays } : {}) },
          });
          if (r.ok) {
            const gone = await removeAll(r.victims);
            report.removed += gone.removed;
            report.stopped = gone.failed?.message ?? null;
          }
        } catch (e) {
          warn({ code: 'media.store', message: message(e) });
          report.stopped = message(e);
        }
        return report;
      }),
  };
}
export type MediaService = ReturnType<typeof createMediaService>;
