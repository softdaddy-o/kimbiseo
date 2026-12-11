import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { CallContext, ChildTarget, PluginContext, RemoteTransport, StreamIo, Transport, TransportKit, TransportPlugin } from '@kimbiseo/contracts';
import { ContractError } from '@kimbiseo/contracts';

export const manifest: TransportPlugin['manifest'] = {
  slot: 'transport',
  apiVersion: '1.0.0',
  capabilities: { crossProcess: true, events: false, zeroCopy: false },
};

// Wire format: one JSON object per line.
//   server -> client, once at start:  {"ready":true}
//   client -> server:                 {"id":1,"module":"m","op":"o","req":{...}}
//   server -> client:                 {"id":1,"ok":true,"res":...}  or  {"id":1,"ok":false,"error":{"name":"..","message":".."}}

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
}

const READY_TIMEOUT_MS = 20_000;

/** Starts a child host and talks to it over stdin and stdout. */
export async function connectStdio(target: ChildTarget): Promise<RemoteTransport> {
  const child = spawn(target.file, target.args, {
    env: { ...process.env, ...(target.env ?? {}) },
    stdio: ['pipe', 'pipe', 'inherit'],
    windowsHide: true,
  });
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let ended: Error | null = null;
  let ready: () => void = () => {};
  let notReady: (e: Error) => void = () => {};
  const readyP = new Promise<void>((res, rej) => {
    ready = res;
    notReady = rej;
  });

  const failAll = (e: Error) => {
    ended ??= e;
    notReady(e);
    for (const p of pending.values()) p.reject(e);
    pending.clear();
  };
  child.once('error', (e) => failAll(new ContractError(`could not start ${target.file}: ${e.message}`)));
  child.once('exit', (code, signal) => failAll(new ContractError(`child host exited (${signal ?? code})`)));
  child.stdin.on('error', () => {});

  const rl = createInterface({ input: child.stdout });
  rl.on('line', (line) => {
    let msg: { ready?: boolean; id?: number; ok?: boolean; res?: unknown; error?: { name?: string; message?: string } };
    try {
      msg = JSON.parse(line);
    } catch {
      return; // not ours (stray output)
    }
    if (msg.ready) return ready();
    if (typeof msg.id !== 'number') return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.res);
    else p.reject(new ContractError(msg.error?.message ?? 'remote call failed'));
  });

  const timer = setTimeout(() => notReady(new ContractError('child host did not report ready in time')), READY_TIMEOUT_MS);
  try {
    await readyP;
  } catch (e) {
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
        child.stdin.write(JSON.stringify({ id, module, op, req, ...(ctx ? { ctx } : {}) }) + '\n');
      });
    },
    async close() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise<void>((r) => child.once('exit', () => r()));
      child.stdin.end();
      const killer = setTimeout(() => child.kill(), 5000);
      await exited;
      clearTimeout(killer);
    },
  };
}

/** Serves `local` to the other end until its input closes. */
export async function serveStdio(io: StreamIo, local: Transport): Promise<void> {
  const send = (obj: unknown) => io.output.write(JSON.stringify(obj) + '\n');
  send({ ready: true });
  const rl = createInterface({ input: io.input });
  const inflight = new Set<Promise<void>>();
  rl.on('line', (line) => {
    let msg: { id: number; module: string; op: string; req: unknown; ctx?: CallContext };
    try {
      msg = JSON.parse(line);
    } catch {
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
  await new Promise<void>((r) => rl.once('close', () => r()));
  await Promise.all(inflight);
}

export function create(_ctx: PluginContext): TransportKit {
  return { connect: connectStdio, serve: serveStdio };
}
