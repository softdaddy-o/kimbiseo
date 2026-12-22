// The server's part of media (docs/architecture/media.md): the calls of the socket, the http entrance's upload and download, and the sweep.
import { MediaStoreError, parseMediaPath, principalString } from '@kimbiseo/contracts';
import type { CallContext, Handlers, HttpMedia, HttpMediaObject, MediaMeta, serverContract } from '@kimbiseo/contracts';
import type { Host } from '@kimbiseo/host';
import { createMediaUploads } from '@kimbiseo/media';
import type { AttachMediaReq, AttachMediaResult } from '@kimbiseo/media';

type MediaHandlers = Pick<Handlers<typeof serverContract>, 'mediaUploadStart' | 'mediaUploadChunk' | 'mediaDelete' | 'mediaUsage'>;

const unavailable = { ok: false as const, reason: 'store-unavailable' };
/** Uploads that run at once, over the socket and over http together: each holds a reservation, a temporary file and a connection. */
export const MAX_UPLOADS = 4;
/** The same people the ledger lets delete and pin: the owner and a coordinator (and the host itself). */
const ownerCall = (ctx: CallContext): boolean => ['user', 'coordinator', 'system'].includes(ctx.principal.kind);

export interface ServerMedia {
  handlers: MediaHandlers;
  http: HttpMedia;
  /** Recovery and the age and cap rules, now and then every `everyMs`; 0: only when `sweep` is called. */
  start(everyMs: number): void;
  sweep(): Promise<void>;
  /** Stops the timer and waits for a sweep in progress. */
  stop(): Promise<void>;
}

export function createServerMedia(host: Host): ServerMedia {
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();
  const uploads = createMediaUploads();
  let uploading = 0;

  /** The one way an upload of either entrance reaches the service; a refusal for lack of a slot reads no byte. */
  async function attach(req: AttachMediaReq): Promise<AttachMediaResult> {
    if (uploading >= MAX_UPLOADS) return { ok: false, reason: 'busy' };
    uploading++;
    try {
      const opened = await host.media.open();
      if (!opened.ok) return unavailable;
      const r = await opened.service.attach(req);
      host.logger.info('media attach', { event: 'server.media.attach', taskId: req.taskId, ok: r.ok, ...(r.ok ? { artifactId: r.artifactId, bytes: r.bytes } : { reason: r.reason }), by: req.by });
      return r;
    } finally {
      uploading--;
    }
  }

  const sweep = (): Promise<void> => {
    running = running.then(async () => {
      try {
        const opened = await host.media.open();
        if (!opened.ok) return;
        const report = await opened.service.sweep();
        if (report.removed + report.aborted + report.lost + report.tempParts > 0 || report.stopped !== null) host.logger.info('media sweep', { event: 'server.media.sweep', ...report });
      } catch (e) {
        host.logger.warn('media sweep failed', { event: 'server.media.sweep_failed', error: (e as Error).message });
      }
    });
    return running;
  };

  const handlers: MediaHandlers = {
    async mediaUploadStart(req, ctx) {
      const { commandId: _commandId, ...file } = req;
      const by = principalString(ctx.principal);
      return uploads.start(by, req.bytes, (body) => attach({ ...file, by, body }));
    },
    async mediaUploadChunk(req, ctx) {
      return uploads.chunk(principalString(ctx.principal), req.uploadId, req.offset, Buffer.from(req.data, 'base64'));
    },
    async mediaDelete(req, ctx) {
      if (!ownerCall(ctx)) return { ok: false as const, reason: 'not-owner' };
      const opened = await host.media.open();
      return opened.ok ? opened.service.delete(req.artifactId, principalString(ctx.principal)) : unavailable;
    },
    async mediaUsage() {
      const opened = await host.media.open();
      return opened.ok ? { usage: await opened.service.usage(), problem: null } : { usage: null, problem: opened.problem };
    },
  };

  const http: HttpMedia = {
    upload: (req, principal) => attach({ ...req, by: principalString(principal) }),
    async object(taskId, artifactId): Promise<HttpMediaObject> {
      const row = await host.ledger.artifactsGet({ id: artifactId });
      const at = row?.kind === 'media' && row.taskId === taskId ? parseMediaPath(row.path) : null;
      if (!row || !at) return { ok: false, reason: 'not-found' };
      const meta = row.meta as MediaMeta;
      if (meta.state === 'pending') return { ok: false, reason: 'not-found' };
      if (meta.state !== 'stored') return { ok: false, reason: 'gone', key: at.key };
      const opened = await host.media.open();
      if (!opened.ok || opened.store.id !== at.store) return { ok: false, reason: 'unavailable', key: at.key };
      const { store } = opened;
      try {
        const found = await store.stat(at.key);
        if (!found) return { ok: false, reason: 'gone', key: at.key };
        const signed = store.signedUrl?.bind(store);
        return {
          ok: true, key: at.key, mime: meta.mime, bytes: found.bytes, ranges: store.capabilities.range,
          open: async (range) => (await store.open(at.key, range)).body,
          ...(signed ? { redirect: (seconds: number) => signed(at.key, seconds) } : {}),
        };
      } catch (e) {
        const gone = e instanceof MediaStoreError && e.code === 'not-found';
        if (!gone) host.logger.warn('media needs a look', { event: 'server.media.warning', code: 'media.store', message: (e as Error).message });
        return { ok: false, reason: gone ? 'gone' : 'unavailable', key: at.key };
      }
    },
  };

  return {
    handlers,
    http,
    sweep,
    start(everyMs) {
      if (everyMs <= 0) return;
      void sweep();
      timer = setInterval(() => void sweep(), everyMs);
      timer.unref();
    },
    async stop() {
      if (timer) clearInterval(timer);
      await uploads.close();
      await running;
    },
  };
}
