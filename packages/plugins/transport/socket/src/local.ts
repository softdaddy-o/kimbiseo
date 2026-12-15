import { timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { createInterface } from 'node:readline';
import type { CallContext, ListenOptions, ListeningServer, RemoteTransport, Transport } from '@kimbiseo/contracts';
import { CREDENTIAL_REFUSED, ContractError, principalOf } from '@kimbiseo/contracts';

// The resident entrance (M4): a Windows named pipe or a Unix socket carrying the same JSON lines as the loopback
// entrance. A Unix socket file is made readable by the current user only (0600). A named pipe is protected by the
// token, which lives in a user-only file; a connection that does not present the token within AUTH_TIMEOUT_MS is
// closed.

const AUTH_TIMEOUT_MS = 3_000;
const PRE_AUTH_MAX_BYTES = 4_096;

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const isPipe = (endpoint: string) => endpoint.startsWith('\\\\.\\pipe\\');

/** Starts listening on `endpoint` and serves `local` to every connection that presents `token`. */
export async function listenLocal(o: ListenOptions, local: Transport): Promise<ListeningServer> {
  if (o.token === '') throw new ContractError('the local socket will not listen without a token: there is no unauthenticated mode');
  const sockets = new Set<Socket>();
  const inflight = new Set<Promise<void>>();
  const server = createServer((sock) => {
    sockets.add(sock);
    sock.on('error', () => {});
    sock.once('close', () => sockets.delete(sock));
    const send = (obj: unknown) => {
      if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n');
    };
    let authed = false;
    // The caller of this connection, computed once from its first line (caller-identity.md); every call on it carries it.
    let ctx: CallContext | null = null;
    let authing = false;
    const authTimer = setTimeout(() => {
      if (!authed) sock.destroy();
    }, AUTH_TIMEOUT_MS);
    sock.once('close', () => clearTimeout(authTimer));
    // Before the token is accepted a connection may send only a short line; a long one would sit in memory until the timeout.
    let received = 0;
    sock.on('data', (chunk) => {
      received += chunk.length;
      if (!authed && received > PRE_AUTH_MAX_BYTES) sock.destroy();
    });
    createInterface({ input: sock }).on('error', () => {}).on('line', (line) => {
      let msg: { auth?: string; credential?: string; session?: string; id: number; module: string; op: string; req: unknown };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!authed) {
        if (authing) return;
        if (typeof msg.auth !== 'string' || !sameToken(msg.auth, o.token)) {
          sock.destroy();
          return;
        }
        authing = true;
        const hello = { ...(typeof msg.credential === 'string' ? { credential: msg.credential } : {}), ...(typeof msg.session === 'string' ? { session: msg.session } : {}) };
        void principalOf(hello, o.credentials).then(
          (principal) => {
            if (!principal) {
              const token = hello.credential;
              if (token === undefined || !o.explainRefusal) return void sock.destroy();
              // The client learns the cause (expired, revoked, unknown) before the connection closes.
              return void o.explainRefusal(token).then(
                (why) => (why ? sock.end(JSON.stringify({ refused: why }) + '\n') : sock.destroy()),
                () => sock.destroy(),
              );
            }
            ctx = { principal };
            authed = true;
            send({ ready: true });
          },
          () => sock.destroy(),
        );
        return;
      }
      const job = (async () => {
        try {
          send({ id: msg.id, ok: true, res: (await local.call(msg.module, msg.op, msg.req, ctx as CallContext)) ?? null });
        } catch (e) {
          send({ id: msg.id, ok: false, error: { name: (e as Error).name, message: (e as Error).message } });
        }
      })();
      inflight.add(job);
      void job.finally(() => inflight.delete(job));
    });
  });
  const pipe = isPipe(o.endpoint);
  if (!pipe && existsSync(o.endpoint)) {
    // A socket file left by a process that is gone. A live listener answers, and then we must not take its place.
    const alive = await new Promise<boolean>((res) => {
      const probe = connect(o.endpoint);
      probe.once('connect', () => {
        probe.destroy();
        res(true);
      });
      probe.once('error', () => res(false));
    });
    if (alive) throw new ContractError(`another process is already listening on ${o.endpoint}`);
    unlinkSync(o.endpoint);
  }
  await new Promise<void>((res, rej) => {
    server.once('error', (e: NodeJS.ErrnoException) =>
      rej(new ContractError(e.code === 'EADDRINUSE' ? `another process is already listening on ${o.endpoint}` : `cannot listen on ${o.endpoint}: ${e.message}`)),
    );
    server.listen(o.endpoint, () => res());
  });
  if (!pipe) chmodSync(o.endpoint, 0o600);
  return {
    endpoint: o.endpoint,
    async close() {
      for (const s of sockets) s.end();
      await Promise.all(inflight);
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => server.close(() => r()));
      if (!pipe && existsSync(o.endpoint)) unlinkSync(o.endpoint);
    },
  };
}

/** Connects to a resident entrance. Rejects when nothing listens or the token is refused. */
export async function dialLocal(o: ListenOptions, opts: { timeoutMs?: number } = {}): Promise<RemoteTransport> {
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let ended: Error | null = null;
  const s = connect(o.endpoint);
  const failAll = (e: Error) => {
    ended ??= e;
    for (const p of pending.values()) p.reject(e);
    pending.clear();
    s.destroy();
  };
  const ready = new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new ContractError('the server did not answer in time')), opts.timeoutMs ?? 5000);
    s.once('error', (e) => {
      clearTimeout(t);
      rej(new ContractError(`cannot reach the server at ${o.endpoint}: ${e.message}`));
    });
    s.once('close', () => {
      clearTimeout(t);
      rej(new ContractError('the server closed the connection (token refused?)'));
    });
    s.once('connect', () => s.write(JSON.stringify({ auth: o.token, ...(o.hello?.credential ? { credential: o.hello.credential } : {}), ...(o.hello?.session ? { session: o.hello.session } : {}) }) + '\n'));
    createInterface({ input: s }).on('error', () => {}).on('line', (line) => {
      let msg: { ready?: boolean; refused?: string; id?: number; ok?: boolean; res?: unknown; error?: { message?: string } };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof msg.refused === 'string') {
        clearTimeout(t);
        return rej(new ContractError(CREDENTIAL_REFUSED + msg.refused));
      }
      if (msg.ready) {
        clearTimeout(t);
        return res();
      }
      if (typeof msg.id !== 'number') return;
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.res);
      else p.reject(new ContractError(msg.error?.message ?? 'remote call failed'));
    });
  });
  try {
    await ready;
  } catch (e) {
    s.destroy();
    throw e;
  }
  s.removeAllListeners('error');
  s.removeAllListeners('close');
  s.on('error', (e) => failAll(new ContractError(`socket to the server failed: ${e.message}`)));
  s.once('close', () => failAll(new ContractError('the server closed the connection')));
  return {
    call(module, op, req) {
      if (ended) return Promise.reject(ended);
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        s.write(JSON.stringify({ id, module, op, req }) + '\n');
      });
    },
    async close() {
      ended ??= new ContractError('connection closed');
      if (!s.destroyed) s.end();
    },
  };
}
