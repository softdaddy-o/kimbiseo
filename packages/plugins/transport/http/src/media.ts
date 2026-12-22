// The media routes of the http entrance (media.md section 5): a streamed upload, a signed address and the download with ranges.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import type { HttpMedia, HttpMediaObject, Logger, Principal } from '@kimbiseo/contracts';
import { ContractError } from '@kimbiseo/contracts';

/** A signed address works this long; it dies with the process. */
const TICKET_TTL_MS = 10 * 60_000;
/** An upload that sends nothing for this long is given up. */
const UPLOAD_IDLE_MS = 60_000;
/** After a refusal this much more of the body is read, for this long, so that the answer arrives; then the connection is closed. */
const LINGER_BYTES = 1024 * 1024;
const LINGER_MS = 2_000;
/** On every response of these routes: the address is a credential, so it is neither sent on as a referrer nor kept by a cache. */
const PRIVATE = { 'referrer-policy': 'no-referrer', 'cache-control': 'private, no-store' };
/** On every response of the download: the object is shown as what it is and can run nothing. */
const SEALED = { ...PRIVATE, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" };

const STATUS: Record<string, number> = {
  'length-required': 411, 'hash-required': 400, empty: 400, 'unsafe-path': 400, 'size-mismatch': 400, 'hash-mismatch': 400, 'upload-failed': 400,
  'bad-type': 415, 'type-mismatch': 415, 'too-large': 413, 'no-such-task': 404, 'upload-in-progress': 409, 'being-removed': 409, 'store-full': 507, 'store-unavailable': 503, busy: 503,
};
const OBJECT_REFUSAL = { 'not-found': [404, 'there is no such media of this task'], gone: [410, 'the media was removed'], unavailable: [503, 'the store of this media does not answer'] } as const;

function answer(res: ServerResponse, status: number, body: unknown, headers: Record<string, string>): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

const refuse = (res: ServerResponse, status: number, name: string, message: string, headers: Record<string, string> = PRIVATE): void =>
  answer(res, status, { ok: false, error: { name, message } }, headers);

/** Answers a request whose body was not read to its end, and closes: the sender cannot make the server read on. */
function answerAndClose(req: IncomingMessage, res: ServerResponse, status: number, body: unknown): Promise<void> {
  const text = JSON.stringify(body);
  res.writeHead(status, { ...PRIVATE, connection: 'close', 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  // The whole answer goes out now; ending the response (which closes the connection) waits for a bounded part of the body.
  res.write(text);
  return new Promise((resolve) => {
    let dropped = 0;
    let timer: NodeJS.Timeout | undefined;
    const end = (): void => {
      clearTimeout(timer);
      req.off('data', count);
      if (!res.writableEnded) res.end(() => (req.complete ? undefined : req.destroy()));
      resolve();
    };
    const count = (chunk: Buffer): void => {
      dropped += chunk.length;
      if (dropped > LINGER_BYTES) end();
    };
    if (req.readableEnded || req.destroyed) return end();
    timer = setTimeout(end, LINGER_MS);
    timer.unref();
    req.on('data', count).once('end', end).once('close', end).once('error', end);
    req.resume();
  });
}

/** One range of `bytes=`: inclusive ends; 'unsatisfiable'; or null to send the whole object (no header, or a form that is not served). */
export function parseRange(header: string | undefined, bytes: number): { start: number; end: number } | 'unsatisfiable' | null {
  const m = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!m || (m[1] === '' && m[2] === '')) return null;
  if (m[1] === '') {
    const last = Number(m[2]);
    return last === 0 || bytes === 0 ? 'unsatisfiable' : { start: Math.max(0, bytes - last), end: bytes - 1 };
  }
  const start = Number(m[1]);
  const end = m[2] === '' ? bytes - 1 : Math.min(Number(m[2]), bytes - 1);
  if (m[2] !== '' && Number(m[2]) < start) return null;
  return start >= bytes ? 'unsatisfiable' : { start, end };
}

export interface MediaRoutes {
  /** `GET /media/<task>/<artifact>`: the signed address is the credential (a player cannot send a header). The caller has checked the address the request arrived on. */
  download(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void>;
  /** `POST /media-ticket`, after the token check; `body` is the request text. */
  ticket(res: ServerResponse, body: string | null): Promise<void>;
  /** `POST /media`, after the token check. `keepOpen` lifts the deadline of an ordinary call. */
  upload(req: IncomingMessage, res: ServerResponse, url: URL, principal: Principal, keepOpen: () => void): Promise<void>;
}

export function mediaRoutes(media: HttpMedia, logger?: Pick<Logger, 'warn'>): MediaRoutes {
  const signKey = randomBytes(32);
  const sign = (task: string, artifact: string, key: string, expires: number): string =>
    createHmac('sha256', signKey).update(JSON.stringify([task, artifact, key, expires])).digest('base64url');
  const failed = (res: ServerResponse, what: string, e: unknown): void => {
    // The route and not the address: its query is a credential.
    logger?.warn(`http ${what} failed`, { event: 'transport.http_call_failed', error: (e as Error).message });
    if (res.headersSent) res.destroy();
    else refuse(res, 500, 'InternalError', 'the call failed on the server');
  };

  async function download(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    try {
      const parts = url.pathname.split('/');
      let task = '';
      let artifact = '';
      try {
        task = decodeURIComponent(parts[2] ?? '');
        artifact = decodeURIComponent(parts[3] ?? '');
      } catch {
        return refuse(res, 400, 'BadRequest', 'the path is not valid percent-encoding', SEALED);
      }
      if (parts.length !== 4 || task === '' || artifact === '') return refuse(res, 404, 'NotFound', 'no such route; use /media/<task>/<artifact>', SEALED);
      const expires = Number(url.searchParams.get('e'));
      const given = Buffer.from(url.searchParams.get('s') ?? '');
      const invalid = () => refuse(res, 403, 'Forbidden', 'the media address is not valid or has expired', SEALED);
      if (!Number.isSafeInteger(expires) || expires < Date.now() || given.length === 0) return invalid();
      // The store key is taken from the artifact, never from the address, and is part of what was signed.
      const object: HttpMediaObject = await media.object(task, artifact);
      if (!object.ok && object.reason === 'not-found') return invalid();
      const want = Buffer.from(sign(task, artifact, object.key, expires));
      if (given.length !== want.length || !timingSafeEqual(given, want)) return invalid();
      if (!object.ok) return refuse(res, OBJECT_REFUSAL[object.reason][0], object.reason, OBJECT_REFUSAL[object.reason][1], SEALED);
      if (object.redirect) {
        res.writeHead(302, { ...SEALED, location: await object.redirect(Math.max(1, Math.round((expires - Date.now()) / 1000))), 'content-length': '0' });
        res.end();
        return;
      }
      const headers: Record<string, string> = { ...SEALED, 'content-type': object.mime, 'content-disposition': 'inline', ...(object.ranges ? { 'accept-ranges': 'bytes' } : {}) };
      const range = object.ranges ? parseRange(req.headers.range, object.bytes) : null;
      if (range === 'unsatisfiable') {
        res.writeHead(416, { ...headers, 'content-range': `bytes */${object.bytes}`, 'content-length': '0' });
        res.end();
        return;
      }
      const body = await object.open(range ?? undefined);
      res.writeHead(range ? 206 : 200, {
        ...headers,
        'content-length': String(range ? range.end - range.start + 1 : object.bytes),
        ...(range ? { 'content-range': `bytes ${range.start}-${range.end}/${object.bytes}` } : {}),
      });
      // A player that stops reading closes the connection; that is not a failure.
      await pipeline(body, res).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ERR_STREAM_PREMATURE_CLOSE') throw e;
      });
    } catch (e) {
      failed(res, 'GET /media', e);
    }
  }

  async function ticket(res: ServerResponse, body: string | null): Promise<void> {
    let asked: { task?: unknown; artifact?: unknown };
    try {
      asked = JSON.parse(body ?? '') as typeof asked;
    } catch {
      return refuse(res, 400, 'BadRequest', 'the body is not JSON');
    }
    const { task, artifact } = asked ?? {};
    if (typeof task !== 'string' || typeof artifact !== 'string' || task === '' || artifact === '' || task.length > 200 || artifact.length > 200) return refuse(res, 400, 'BadRequest', 'give task and artifact');
    try {
      const object = await media.object(task, artifact);
      if (!object.ok) return refuse(res, OBJECT_REFUSAL[object.reason][0], object.reason, OBJECT_REFUSAL[object.reason][1]);
      const expires = Date.now() + TICKET_TTL_MS;
      answer(res, 200, { ok: true, res: { url: `/media/${encodeURIComponent(task)}/${encodeURIComponent(artifact)}?e=${expires}&s=${sign(task, artifact, object.key, expires)}` } }, PRIVATE);
    } catch (e) {
      failed(res, 'POST /media-ticket', e);
    }
  }

  async function upload(req: IncomingMessage, res: ServerResponse, url: URL, principal: Principal, keepOpen: () => void): Promise<void> {
    const early = (status: number, name: string, message: string) => answerAndClose(req, res, status, { ok: false, error: { name, message } });
    const length = req.headers['content-length'];
    if (req.headers['transfer-encoding'] !== undefined || length === undefined || !/^\d{1,15}$/.test(length)) return early(411, 'length-required', 'send the file with Content-Length');
    const hash = String(req.headers['x-content-sha256'] ?? '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hash)) return early(400, 'hash-required', 'send the sha256 of the file in X-Content-SHA256');
    const q = url.searchParams;
    const taskId = q.get('task') ?? '';
    const name = q.get('name') ?? '';
    if (taskId === '' || name === '') return early(400, 'BadRequest', 'give task and name');
    keepOpen();
    let idle: NodeJS.Timeout | undefined;
    const wait = () => {
      clearTimeout(idle);
      idle = setTimeout(() => req.destroy(), UPLOAD_IDLE_MS);
      idle.unref();
    };
    // Giving up on the body must not destroy the request: the answer still has to reach the caller.
    async function* body(): AsyncGenerator<Uint8Array> {
      wait();
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        wait();
        yield chunk as Buffer;
      }
      // All of it is here: what the server still does with it is not the caller's silence.
      clearTimeout(idle);
    }
    try {
      const title = q.get('title');
      const by = q.get('by');
      const result = await media.upload({ taskId, name, ...(title ? { title } : {}), ...(by ? { capturedBy: by } : {}), bytes: Number(length), hash, body: body() }, principal);
      const reason = result.ok ? null : String(result.reason);
      const done = reason === null || reason === 'duplicate';
      const status = done ? 200 : (STATUS[reason] ?? 409);
      const payload = done ? { ok: true, res: result } : { ok: false, error: { name: reason, message: reason }, res: result };
      clearTimeout(idle);
      if (!req.readableEnded) return await answerAndClose(req, res, status, payload);
      answer(res, status, payload, PRIVATE);
    } catch (e) {
      if (e instanceof ContractError) return early(400, e.name, e.message);
      logger?.warn('http POST /media failed', { event: 'transport.http_call_failed', error: (e as Error).message });
      if (res.headersSent) res.destroy();
      else await early(500, 'InternalError', 'the call failed on the server');
    } finally {
      clearTimeout(idle);
    }
  }

  return { download, ticket, upload };
}
