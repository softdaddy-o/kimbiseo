import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { CredentialLookup, HttpFrames, HttpMedia, HttpPage, Principal, ListenOptions, ListeningServer, Logger, PluginContext, RemoteTransport, Transport, TransportKit, TransportPlugin } from '@kimbiseo/contracts';
import { ContractError, REPORT_ATTACH_BODY_MAX_BYTES, USER, httpTokenProblem } from '@kimbiseo/contracts';
import { checkBindAddress, parseHttpAddress } from './address.js';
import { mediaRoutes } from './media.js';

export { checkBindAddress, isPrivateBindAddress, parseHttpAddress } from './address.js';

export const manifest: TransportPlugin['manifest'] = {
  slot: 'transport',
  apiVersion: '1.0.0',
  capabilities: { crossProcess: true, events: false, zeroCopy: false },
};

// Wire format (the path is the only thing specific to HTTP; the body is the same JSON as in the other transports):
//   POST /api/<module>/v<major>/<op>        Authorization: Bearer <token>        body: the request JSON
//   200 {"ok":true,"res":...}  |  4xx/5xx {"ok":false,"error":{"name":"...","message":"..."}}
// Nothing listens until `listenHttp` (or the kit's `listen`) is called, and the host calls it only when the placement
// file asks for it.

/** The environment variable that holds the token when the settings name no other. The value is never in a file. */
export const DEFAULT_TOKEN_ENV = 'KIM_HTTP_TOKEN';
const MAX_BODY_BYTES = 1024 * 1024;
/** Only the call that carries a report has a larger body (the contract sets its limit). */
export const bodyLimit = (module: string, op: string): number => (module === 'server' && op === 'reportAttach' ? REPORT_ATTACH_BODY_MAX_BYTES : MAX_BODY_BYTES);
/** A frame address works this long: long enough to load the frame and reload it, short enough that a copied address is dead soon. */
const FRAME_TTL_MS = 10 * 60_000;
const FRAME_KEY = /^[\x21-\x7e]{1,300}$/;
/** The policy of a frame document: the report's own style, pictures and clips embedded in it and nothing else; no script, form, frame, base address or request; the frame has no origin (sandbox). In a document that says its links are made for it (`opensLinks`) a clicked link may open a new tab, which is an ordinary tab (without the second flag the site opened there would have no origin either and would not work). */
const FRAME_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; media-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox";
const FRAME_CSP_LINKS = `${FRAME_CSP} allow-popups allow-popups-to-escape-sandbox`;
/** The time a caller has to send an ordinary request. An upload of media is bounded by its own idle time and by the whole-request limit. */
const REQUEST_TIMEOUT_MS = 30_000;
/** Longer than the longest upload, and shorter than the hour after which the recovery reaps an unfinished one. */
const UPLOAD_TIMEOUT_MS = 55 * 60_000;
const HEADERS_TIMEOUT_MS = 10_000;
/** How long a stop waits for calls in flight before it closes their connections. */
const STOP_GRACE_MS = 5_000;

export interface HttpListenSettings {
  /** A literal loopback or private-network IP address. Wildcards and host names are refused. */
  bind: string;
  /** 0 lets the system pick a port (tests). */
  port: number;
  /** Name of the environment variable that holds the bearer token. Default `KIM_HTTP_TOKEN`. */
  tokenEnv?: string;
  /** The contract major of each served module: the path `/api/<module>/v<major>/` is served only when it matches, otherwise 404. */
  contractMajor(module: string): number | undefined;
  /** Pages served with GET without a token (see `ListenOptions.pages`). */
  pages?: Record<string, HttpPage>;
  /** Documents shown in frames (see `ListenOptions.frames`). */
  frames?: HttpFrames;
  /** Media of tasks (see `ListenOptions.media`). */
  media?: HttpMedia;
  /** Resolves a bearer value that is not the entrance token to a credential's principal. */
  credentials?: CredentialLookup;
  /** Receives what a failed call hides from the response. */
  logger?: Pick<Logger, 'warn'>;
  /** Host names accepted in the Host header besides the bound address (see `ListenOptions.hostNames`). */
  hostNames?: string[];
  /** Where the token variable is read from. Default `process.env`. */
  env?: NodeJS.ProcessEnv;
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function checkToken(token: string | undefined, where: string): string {
  const problem = httpTokenProblem(token, where);
  if (problem) throw new ContractError(problem);
  return token as string;
}

const gzipAsync = promisify(gzip);
/** Answers smaller than this are sent as they are (the saving would not pay for the work). */
const GZIP_MIN_BYTES = 1024;

/** The body of a response, gzip-compressed when the caller accepts it and the body is large enough. */
async function encodeBody(req: IncomingMessage, text: string): Promise<{ body: string | Buffer; headers: Record<string, string> }> {
  const accepts = /(^|[\s,])gzip\s*(;\s*q=(?!0(\.0*)?\s*(,|$))[0-9.]+)?\s*(,|$)/i.test(String(req.headers['accept-encoding'] ?? ''));
  if (!accepts || Buffer.byteLength(text) < GZIP_MIN_BYTES) return { body: text, headers: { 'content-length': String(Buffer.byteLength(text)), vary: 'accept-encoding' } };
  const body = await gzipAsync(text);
  return { body, headers: { 'content-length': String(body.length), 'content-encoding': 'gzip', vary: 'accept-encoding' } };
}

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store', ...extra });
  res.end(text);
}

const refuse = (res: ServerResponse, status: number, name: string, message: string, extra?: Record<string, string>) => send(res, status, { ok: false, error: { name, message } }, extra);

/** The body as text, or null when it is larger than the limit. */
async function readBody(req: IncomingMessage, limit = MAX_BODY_BYTES): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Past the limit the rest is read and dropped (not kept), so the sender can finish and receive the 413.
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size <= limit) chunks.push(chunk as Buffer);
  }
  return size > limit ? null : Buffer.concat(chunks).toString('utf8');
}

const ROUTE = /^\/api\/([^/]+)\/v(\d+)\/([^/]+)$/;

interface Started {
  server: Server;
  port: number;
  inflight: Set<Promise<void>>;
}

async function startServer(rawBind: string, port: number, token: string, contractMajor: (module: string) => number | undefined, transport: Transport, logger?: Pick<Logger, 'warn'>, pages: Record<string, HttpPage> = {}, credentials?: CredentialLookup, hostNames: string[] = [], frames?: HttpFrames, media?: HttpMedia): Promise<Started> {
  const bind = checkBindAddress(rawBind);
  // The Host header may name the bound address or one of the configured names; anything else is a DNS-rebinding page.
  const DNS_NAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;
  for (const n of hostNames) if (!DNS_NAME.test(n.toLowerCase())) throw new ContractError(`"${n}" is not a DNS host name`);
  const names = new Set([bind, ...hostNames.map((n) => n.toLowerCase())]);
  const inflight = new Set<Promise<void>>();
  // A frame address is signed with a key that exists only in this process: it names one document and an end time, and nothing else gives access without the token.
  const frameKey = randomBytes(32);
  const frameSig = (key: string, expires: number): string => createHmac('sha256', frameKey).update(`${expires}|${key}`).digest('base64url');
  const routes = media ? mediaRoutes(media, logger) : undefined;
  /** The request came to the bound address and names it (or one of the configured names): anything else is a DNS-rebinding page. */
  const onBoundAddress = (req: IncomingMessage): boolean => {
    const hostHeader = (req.headers.host ?? '').toLowerCase();
    const hostName = hostHeader.startsWith('[') ? hostHeader.slice(1, hostHeader.indexOf(']')) : (hostHeader.split(':')[0] ?? '');
    return names.has(hostName) && (req.socket.localAddress === undefined || req.socket.localAddress.toLowerCase() === bind);
  };
  const handle = async (req: IncomingMessage, res: ServerResponse, keepOpen: () => void): Promise<void> => {
    // A fixed page is the one thing served without the token (it holds no data; the page asks for the token and calls the API with it). The same address checks apply.
    // A path that does not parse is no page: it falls through to the token check below (401 without the token), never to an error.
    let pagePath: string | undefined;
    if (req.method === 'GET') {
      try {
        pagePath = new URL(req.url ?? '/', 'http://x').pathname;
      } catch {
        pagePath = undefined;
      }
    }
    const page = pagePath !== undefined && Object.hasOwn(pages, pagePath) ? pages[pagePath] : undefined;
    // The document of a frame: the signed address is the credential (the frame cannot send a header), so it is checked here, with the same address checks as a page.
    if (pagePath === '/frame' && frames) {
      if (!onBoundAddress(req)) return refuse(res, 403, 'Forbidden', 'the request did not arrive on the bound address');
      const q = new URL(req.url ?? '/', 'http://x').searchParams;
      const key = q.get('k') ?? '';
      const expires = Number(q.get('e'));
      const sig = Buffer.from(q.get('s') ?? '');
      const want = Buffer.from(FRAME_KEY.test(key) && Number.isSafeInteger(expires) ? frameSig(key, expires) : '');
      if (want.length === 0 || sig.length !== want.length || !timingSafeEqual(sig, want) || expires < Date.now()) return refuse(res, 403, 'Forbidden', 'the frame address is not valid or has expired');
      const found = await frames.read(key).catch(() => null);
      if (found === null) return refuse(res, 404, 'NotFound', 'there is no such document');
      const { html, opensLinks } = typeof found === 'string' ? { html: found, opensLinks: false } : found;
      const packed = await encodeBody(req, html);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', ...packed.headers, 'cache-control': 'no-store', 'content-security-policy': opensLinks ? FRAME_CSP_LINKS : FRAME_CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
      res.end(packed.body);
      return;
    }
    if (page) {
      if (!onBoundAddress(req)) return refuse(res, 403, 'Forbidden', 'the request did not arrive on the bound address');
      const nonce = randomBytes(16).toString('base64');
      const text = page.body({ nonce, contractMajor });
      const packed = await encodeBody(req, text);
      res.writeHead(200, {
        'content-type': page.contentType,
        ...packed.headers,
        // The task page asks for signed media addresses, so it is kept by no cache.
        'cache-control': 'private, no-store',
        // No external request of any kind: scripts and styles only with this response's nonce, calls only to this origin, images only from this origin or embedded (data:).
        'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src data: 'self'; media-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      res.end(packed.body);
      return;
    }
    if (routes && pagePath?.startsWith('/media/')) {
      if (!onBoundAddress(req)) return refuse(res, 403, 'Forbidden', 'the request did not arrive on the bound address');
      return routes.download(req, res, new URL(req.url ?? '/', 'http://x'));
    }
    // Authentication comes first: a caller without the token learns nothing about routes or modules.
    const header = req.headers.authorization ?? '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : '';
    // The entrance token is the owner's (the web sign-in); any other bearer value must be a live credential of the host (caller-identity.md).
    let principal: Principal | null = given !== '' && sameToken(given, token) ? USER : null;
    if (principal === null && given !== '' && credentials) principal = await credentials(given).catch(() => null);
    if (principal === null) return refuse(res, 401, 'Unauthorized', 'a bearer token is required', { 'www-authenticate': 'Bearer' });
    // The socket is bound to one address, so a connection to any other address never arrives. A request that reached
    // us on another local address, or that names another host (a DNS-rebinding page), is refused as well.
    const arrivedOn = req.socket.localAddress?.toLowerCase();
    if (arrivedOn !== undefined && arrivedOn !== bind) return refuse(res, 403, 'Forbidden', 'the request did not arrive on the bound address');
    const host = (req.headers.host ?? '').toLowerCase();
    const named = host.startsWith('[') ? host.slice(1, host.indexOf(']')) : (host.split(':')[0] ?? '');
    if (!names.has(named)) return refuse(res, 403, 'Forbidden', 'the Host header does not name the bound address');
    // A browser names the page that made the call in `Origin`; a call from another origin (a page of another site) is refused even with a token in hand. A client that is not a browser sends no Origin.
    const origin = req.headers.origin;
    if (origin !== undefined && !sameOrigin(origin, host)) return refuse(res, 403, 'Forbidden', 'the Origin header names another origin than this server');
    let pathname: string;
    try {
      pathname = new URL(req.url ?? '/', 'http://x').pathname;
    } catch {
      return refuse(res, 400, 'BadRequest', 'the request path is not valid');
    }
    if (routes && (pathname === '/media' || pathname === '/media-ticket')) {
      if (req.method !== 'POST') return refuse(res, 405, 'MethodNotAllowed', 'use POST', { allow: 'POST' });
      if (pathname === '/media-ticket') return routes.ticket(res, await readBody(req));
      return routes.upload(req, res, new URL(req.url ?? '/', 'http://x'), principal, keepOpen);
    }
    // The address of a frame document, for a caller that holds the token (the page asks, then puts the address in a frame).
    if (pathname === '/frame-ticket' && frames) {
      if (req.method !== 'POST') return refuse(res, 405, 'MethodNotAllowed', 'use POST', { allow: 'POST' });
      const asked = await readBody(req);
      let key: unknown;
      try {
        key = (JSON.parse(asked ?? '') as { key?: unknown }).key;
      } catch {
        return refuse(res, 400, 'BadRequest', 'the body is not JSON');
      }
      if (typeof key !== 'string' || !FRAME_KEY.test(key)) return refuse(res, 400, 'BadRequest', 'key is a short printable text');
      const expires = Date.now() + FRAME_TTL_MS;
      return send(res, 200, { ok: true, res: { url: `/frame?k=${encodeURIComponent(key)}&e=${expires}&s=${frameSig(key, expires)}` } }, { 'cache-control': 'no-store' });
    }
    const route = ROUTE.exec(pathname);
    let module: string;
    let op: string;
    try {
      module = decodeURIComponent(route?.[1] ?? '');
      op = decodeURIComponent(route?.[3] ?? '');
    } catch {
      return refuse(res, 400, 'BadRequest', 'the path is not valid percent-encoding');
    }
    if (!route || contractMajor(module) !== Number(route[2])) return refuse(res, 404, 'NotFound', 'no such route; use /api/<module>/v<major>/<op> with the major of the module contract');
    if (req.method !== 'POST') return refuse(res, 405, 'MethodNotAllowed', 'use POST', { allow: 'POST' });
    const limit = bodyLimit(module, op);
    const text = await readBody(req, limit);
    if (text === null) return refuse(res, 413, 'PayloadTooLarge', `the body is larger than ${limit} bytes`, { connection: 'close' });
    let body: unknown;
    try {
      body = text === '' ? {} : JSON.parse(text);
    } catch {
      return refuse(res, 400, 'BadRequest', 'the body is not JSON');
    }
    try {
      const out = (await transport.call(module, op, body, { principal })) ?? null;
      const answer = JSON.stringify({ ok: true, res: out });
      // The same answer as the caller already holds (its `if-none-match` names the hash of the body): say so and send nothing. The query still ran, so the answer is never older than the request.
      const etag = `"${createHash('sha1').update(answer).digest('base64url')}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { etag, 'cache-control': 'no-store', vary: 'accept-encoding' });
        res.end();
        return;
      }
      const packed = await encodeBody(req, answer);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', etag, ...packed.headers });
      res.end(packed.body);
    } catch (e) {
      const err = e as Error;
      if (err instanceof ContractError) return refuse(res, 400, err.name, err.message);
      // A failure inside a module can carry paths or query text; the caller gets a fixed message and the log gets the cause.
      logger?.warn(`http call ${module}.${op} failed`, { event: 'transport.http_call_failed', error: err.message });
      refuse(res, 500, 'InternalError', 'the call failed on the server');
    }
  };
  const server = createServer((req, res) => {
    const deadline = setTimeout(() => {
      if (!req.complete) req.destroy();
    }, REQUEST_TIMEOUT_MS);
    deadline.unref();
    res.once('close', () => {
      if (req.complete) clearTimeout(deadline);
    });
    const job = handle(req, res, () => clearTimeout(deadline)).catch(() => {
      if (!res.headersSent) refuse(res, 500, 'InternalError', 'the request failed');
      else res.destroy();
    });
    inflight.add(job);
    void job.finally(() => inflight.delete(job));
  });
  server.requestTimeout = UPLOAD_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  await new Promise<void>((resolve, reject) => {
    server.once('error', (e: NodeJS.ErrnoException) =>
      reject(new ContractError(e.code === 'EADDRINUSE' ? `another process is already listening on ${bind}:${port}` : `cannot listen on ${bind}:${port}: ${e.message}`)),
    );
    server.listen({ host: bind, port, exclusive: true }, () => resolve());
  });
  return { server, port: (server.address() as AddressInfo).port, inflight };
}

async function stop(s: Started): Promise<void> {
  const closed = new Promise<void>((resolve) => s.server.close(() => resolve()));
  s.server.closeIdleConnections();
  // A call that never ends must not hold the stop: after the grace time its connection is closed.
  await Promise.race([Promise.allSettled(s.inflight), new Promise<void>((r) => setTimeout(r, STOP_GRACE_MS).unref())]);
  s.server.closeAllConnections();
  await closed;
}

const endpointOf = (bind: string, port: number) => `http://${bind.includes(':') ? `[${bind}]` : bind}:${port}`;

/**
 * Whether a browser's `Origin` is this server's own: the scheme is the one this server speaks (plain http), and the host and port are those of the `Host` header
 * (default ports left out on both sides, IPv6 in brackets). `Origin: null`, a list of values or anything that is not an http origin is not the same origin.
 */
export function sameOrigin(origin: string | string[], host: string): boolean {
  if (Array.isArray(origin)) return false;
  try {
    const o = new URL(origin);
    if (o.protocol !== 'http:' || o.username !== '' || o.password !== '' || o.pathname !== '/' || o.search !== '' || o.hash !== '') return false;
    return o.host === new URL('http://' + host).host;
  } catch {
    return false;
  }
}

/**
 * Starts the HTTP entrance. The token is read from the environment variable named in the settings, never from the
 * settings themselves. Refuses, before anything listens, a wildcard or public bind address and a missing or short token.
 */
export async function listenHttp(settings: HttpListenSettings, transport: Transport): Promise<ListeningServer> {
  const bind = checkBindAddress(settings.bind);
  const name = settings.tokenEnv ?? DEFAULT_TOKEN_ENV;
  const token = checkToken((settings.env ?? process.env)[name], `the environment variable ${name}`);
  const started = await startServer(bind, settings.port, token, settings.contractMajor, transport, settings.logger, settings.pages, settings.credentials, settings.hostNames, settings.frames, settings.media);
  return { endpoint: endpointOf(bind, started.port), close: () => stop(started) };
}

/** Calls an http entrance. `endpoint` is the base URL (`http://127.0.0.1:8787`); the token goes in the Authorization header only. */
export async function dialHttp(o: ListenOptions, opts: { timeoutMs?: number } = {}): Promise<RemoteTransport> {
  let base: URL;
  try {
    base = new URL(o.endpoint);
  } catch {
    throw new ContractError(`"${o.endpoint}" is not an http endpoint`);
  }
  if (base.protocol !== 'http:') throw new ContractError(`the http transport dials http: endpoints only, not ${base.protocol}`);
  if (o.token === '') throw new ContractError('the http transport will not call without a token');
  const majorOf = o.contractMajor;
  if (!majorOf) throw new ContractError('the http transport needs contractMajor to put the contract major in the path');
  let closed = false;
  return {
    async call(module, op, req) {
      if (closed) throw new ContractError('connection closed');
      const major = majorOf(module);
      if (major === undefined) throw new ContractError(`no contract is known for module ${module}`);
      let res: Response;
      try {
        res = await fetch(new URL(`/api/${encodeURIComponent(module)}/v${major}/${encodeURIComponent(op)}`, base), {
          method: 'POST',
          headers: { authorization: `Bearer ${o.token}`, 'content-type': 'application/json' },
          body: JSON.stringify(req ?? {}),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
        });
      } catch (e) {
        throw new ContractError(`cannot reach the server at ${o.endpoint}: ${(e as Error).message}`);
      }
      let msg: { ok?: boolean; res?: unknown; error?: { message?: string } } = {};
      try {
        msg = (await res.json()) as typeof msg;
      } catch {
        /* a body that is not JSON is reported through the status below */
      }
      if (res.ok && msg.ok) return msg.res;
      throw new ContractError(msg.error?.message ?? `the server answered ${res.status}`);
    },
    async close() {
      closed = true;
    },
  };
}

/** The kit form: `endpoint` is `http://<ip>:<port>` and `token` is the caller's value (read from its environment). */
function listenWith(logger: Logger | undefined) {
  return async (o: ListenOptions, transport: Transport): Promise<ListeningServer> => {
  if (!o.contractMajor) throw new ContractError('the http transport needs contractMajor to check the contract major in the path');
  let u: URL;
  try {
    u = new URL(o.endpoint);
  } catch {
    throw new ContractError(`"${o.endpoint}" is not an http endpoint`);
  }
  if (u.protocol !== 'http:' || u.port === '') throw new ContractError('the http transport listens on an endpoint like http://127.0.0.1:8787');
  const { bind, port } = parseHttpAddress(`${u.hostname}:${u.port}`);
  const started = await startServer(bind, port, checkToken(o.token, 'the token'), o.contractMajor, transport, logger, o.pages, o.credentials, o.hostNames, o.frames, o.media);
  return { endpoint: endpointOf(bind, started.port), close: () => stop(started) };
  };
}

export function create(ctx: PluginContext): TransportKit {
  return { listen: listenWith(ctx.logger), dial: dialHttp, conformanceEndpoint: () => ({ endpoint: 'http://127.0.0.1:0', token: 'conformance-token-0123456789' }) };
}
