import { spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { connect, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { CallContext, ChildTarget, PluginContext, RemoteTransport, StreamIo, Transport, TransportKit, TransportPlugin } from '@kimbiseo/contracts';
import { ContractError } from '@kimbiseo/contracts';
import { dialLocal, listenLocal } from './local.js';

export { dialLocal, listenLocal };

export const manifest: TransportPlugin['manifest'] = {
  slot: 'transport',
  apiVersion: '1.0.0',
  capabilities: { crossProcess: true, events: false, zeroCopy: false },
};

// The stdio transport's JSON lines, carried over a TCP connection that only ever uses the loopback address.
//   control channel (the child's stdin and stdout):
//     child -> parent, once:   {"ready":true,"listen":{"host":"127.0.0.1","port":N}}      the child stops when its stdin closes
//   data connection (127.0.0.1:N):
//     client -> server, first: {"auth":"<token>"}   the token travels in the child's environment, not on a command line
//     server -> client:        {"ready":true}, then request and response lines as in the stdio transport

/** The only address this transport binds or connects to. There is no setting to change it. */
const LOOPBACK = '127.0.0.1';
export const TOKEN_ENV = 'KIM_SOCKET_TOKEN';
const READY_TIMEOUT_MS = 20_000;
/** A connection that has not presented the token by then is closed. */
const AUTH_TIMEOUT_MS = 3_000;

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
}

function sameToken(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Starts a child host, learns its port over stdout, and talks to it over a loopback socket. */
export async function connectSocket(target: ChildTarget): Promise<RemoteTransport> {
  const token = randomBytes(24).toString('hex');
  const child = spawn(target.file, target.args, {
    env: { ...process.env, ...(target.env ?? {}), [TOKEN_ENV]: token },
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let ended: Error | null = null;
  let socket: Socket | null = null;
  let gotPort: (port: number) => void = () => {};
  let gotReady: () => void = () => {};
  let fail: (e: Error) => void = () => {};
  const startup = new Promise<void>((_, rej) => {
    fail = rej;
  });
  startup.catch(() => {});
  const portP = new Promise<number>((res) => {
    gotPort = res;
  });
  const readyP = new Promise<void>((res) => {
    gotReady = res;
  });

  const failAll = (e: Error) => {
    ended ??= e;
    fail(e);
    for (const p of pending.values()) p.reject(e);
    pending.clear();
    socket?.destroy();
  };
  child.once('error', (e) => failAll(new ContractError(`could not start ${target.file}: ${e.message}`)));
  child.once('exit', (code, signal) => failAll(new ContractError(`child host exited (${signal ?? code})`)));
  child.stdin.on('error', () => {});

  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const msg = JSON.parse(line) as { ready?: boolean; listen?: { host?: string; port?: number } };
      if (msg.ready && msg.listen?.host === LOOPBACK && typeof msg.listen.port === 'number') gotPort(msg.listen.port);
    } catch {
      /* output that is not ours */
    }
  });

  const timer = setTimeout(() => failAll(new ContractError('child host did not report ready in time')), READY_TIMEOUT_MS);
  try {
    const port = await Promise.race([portP, startup.then(() => 0)]);
    const s = connect({ host: LOOPBACK, port });
    socket = s;
    s.on('error', (e) => failAll(new ContractError(`socket to the child host failed: ${e.message}`)));
    s.once('close', () => failAll(new ContractError('socket to the child host closed')));
    s.write(JSON.stringify({ auth: token }) + '\n');
    createInterface({ input: s }).on('line', (line) => {
      let msg: { ready?: boolean; id?: number; ok?: boolean; res?: unknown; error?: { message?: string } };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (msg.ready) return gotReady();
      if (typeof msg.id !== 'number') return;
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.res);
      else p.reject(new ContractError(msg.error?.message ?? 'remote call failed'));
    });
    await Promise.race([readyP, startup]);
  } catch (e) {
    socket?.destroy();
    child.kill();
    throw e;
  } finally {
    clearTimeout(timer);
  }

  return {
    call(module, op, req, ctx) {
      if (ended) return Promise.reject(ended);
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        (socket as Socket).write(JSON.stringify({ id, module, op, req, ...(ctx ? { ctx } : {}) }) + '\n');
      });
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise<void>((r) => child.once('exit', () => r()));
      socket?.end();
      child.stdin.end();
      const killer = setTimeout(() => child.kill(), 5000);
      await exited;
      clearTimeout(killer);
    },
  };
}

/**
 * Listens on 127.0.0.1 (the system picks the port), announces the port on `io.output`, and serves `local`
 * to every connection that presents the token. Stops when `io.input` closes.
 */
export async function serveSocket(io: StreamIo, local: Transport): Promise<void> {
  const token = process.env[TOKEN_ENV] ?? '';
  if (token === '') throw new ContractError(`the socket transport will not serve without ${TOKEN_ENV}: there is no unauthenticated mode`);
  delete process.env[TOKEN_ENV]; // programs this process starts later do not inherit it
  const inflight = new Set<Promise<void>>();
  const sockets = new Set<Socket>();
  const server = createServer((sock) => {
    sockets.add(sock);
    sock.on('error', () => {});
    sock.once('close', () => sockets.delete(sock));
    const send = (obj: unknown) => {
      if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n');
    };
    let authed = false;
    const authTimer = setTimeout(() => {
      if (!authed) sock.destroy();
    }, AUTH_TIMEOUT_MS);
    sock.once('close', () => clearTimeout(authTimer));
    createInterface({ input: sock }).on('line', (line) => {
      let msg: { auth?: string; id: number; module: string; op: string; req: unknown; ctx?: CallContext };
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!authed) {
        if (typeof msg.auth === 'string' && sameToken(msg.auth, token)) {
          authed = true;
          send({ ready: true });
        } else sock.destroy();
        return;
      }
      const job = (async () => {
        try {
          send({ id: msg.id, ok: true, res: (await local.call(msg.module, msg.op, msg.req, msg.ctx)) ?? null });
        } catch (e) {
          send({ id: msg.id, ok: false, error: { name: (e as Error).name, message: (e as Error).message } });
        }
      })();
      inflight.add(job);
      void job.finally(() => inflight.delete(job));
    });
  });
  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(0, LOOPBACK, () => res());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  io.output.write(JSON.stringify({ ready: true, listen: { host: LOOPBACK, port } }) + '\n');

  await new Promise<void>((r) => {
    io.input.on('end', () => r());
    io.input.on('close', () => r());
    io.input.resume();
  });
  await Promise.all(inflight);
  for (const s of sockets) s.destroy();
  await new Promise<void>((r) => server.close(() => r()));
}

/** A fresh pipe name or socket file path for the conformance suite (the listener removes the socket file when it closes). */
function conformanceEndpoint(): { endpoint: string; token: string } {
  const id = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\kb-conformance-${id}` : join(tmpdir(), `kb-conf-${id}.sock`);
  return { endpoint, token: randomBytes(16).toString('hex') };
}

export function create(_ctx: PluginContext): TransportKit {
  return { connect: connectSocket, serve: serveSocket, listen: listenLocal, dial: dialLocal, conformanceEndpoint };
}
