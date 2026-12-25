import { CREDENTIAL_REFUSED, StorageLockedError, USER, client, principalOf, sleep, dispatcherContract, ledgerContract, resourcesContract, serverContract, sessionsContract, tokensContract, traceContract, trackerContract } from '@kimbiseo/contracts';
import type { ContractClient, RemoteTransport } from '@kimbiseo/contracts';
import { createHost, flushOutbox, helloFrom, loadConfig, openCredentialStore, probeServer, readStarting } from '@kimbiseo/host';
import type { FlushResult, MediaHost } from '@kimbiseo/host';

/**
 * What a command works against: the resident server over its local socket, or, when no server is running and
 * the database lock is free, a host started in this process (09 4.1, "no server" rule). Commands do not
 * know which one they have.
 */
export interface Backend {
  mode: 'server' | 'local';
  home: string;
  ledger: ContractClient<typeof ledgerContract>;
  sessions: ContractClient<typeof sessionsContract>;
  tokens: ContractClient<typeof tokensContract>;
  resources: ContractClient<typeof resourcesContract>;
  trace: ContractClient<typeof traceContract>;
  tracker: ContractClient<typeof trackerContract>;
  dispatcher: ContractClient<typeof dispatcherContract>;
  reloadConfig(): Promise<{ changed: boolean; active: number; inactive: number; resources: number }>;
  /** The media of the host in this process; null with a server (which has its own). */
  media: MediaHost | null;
  /** Only with a server. */
  server: ContractClient<typeof serverContract> | null;
  /** Local mode: rounds until nothing is ready or running. */
  drain(): Promise<{ stalled: string | null }>;
  flushTrace(): Promise<void>;
  /** Sends the commands that were queued while the server was down. */
  flushOutbox(): Promise<FlushResult>;
  close(): Promise<void>;
}

export type OpenResult =
  | { ok: true; backend: Backend }
  /** Another host holds the database but does not answer. */
  | { ok: false; kind: 'down'; reason: string }
  /** server.json is from a newer program or unreadable. */
  | { ok: false; kind: 'unsupported'; reason: string };

export interface OpenOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  onProgress?: (line: string) => void;
  /** A host started in this process only reads: no folders, no log file, no resource list. */
  readOnly?: boolean;
  /** Never start a host in this process (commands that only make sense with a server). */
  serverOnly?: boolean;
  /** How long to keep looking for a server that holds the database but has not announced itself yet (it is starting). Default 10 s, or KIM_STARTUP_GRACE_MS. */
  graceMs?: number;
}

function fromTransport(mode: 'server' | 'local', home: string, t: RemoteTransport | { call: RemoteTransport['call'] }, extra: Pick<Backend, 'drain' | 'close' | 'media'>): Backend {
  const ledger = client(ledgerContract, t);
  return {
    mode,
    home,
    ledger,
    sessions: client(sessionsContract, t),
    tokens: client(tokensContract, t),
    resources: client(resourcesContract, t),
    trace: client(traceContract, t),
    tracker: client(trackerContract, t),
    dispatcher: client(dispatcherContract, t),
    reloadConfig: async () => {
      if (mode !== 'server') throw new Error('config reload requires the resident server');
      return (await client(serverContract, t).reloadConfig({ commandId: `config-reload-${Date.now()}` }));
    },
    server: mode === 'server' ? client(serverContract, t) : null,
    async flushTrace() {
      await client(traceContract, t).pull({});
    },
    async flushOutbox() {
      return flushOutbox(home, async (item) => {
        // The revision is read and then used, so a write in between gives rev-mismatch: that is not a refusal, read again once.
        let reason: string | null = 'no such task';
        for (let attempt = 0; attempt < 2; attempt++) {
          const task = await ledger.get({ id: item.taskId });
          if (!task) return 'no such task';
          const r = await ledger.transition({ commandId: item.commandId, taskId: item.taskId, event: item.event, rev: task.rev, actor: item.actor, evidence: item.evidence });
          if (r.ok) return null;
          reason = r.reason;
          if (!/rev-mismatch/.test(reason)) break;
        }
        return reason;
      });
    },
    ...extra,
  };
}

export async function openBackend(o: OpenOptions = {}): Promise<OpenResult> {
  const env = o.env ?? process.env;
  const grace = o.graceMs ?? (env.KIM_STARTUP_GRACE_MS ? Number(env.KIM_STARTUP_GRACE_MS) : 10_000);
  const deadline = Date.now() + grace;
  for (;;) {
    const r = await openOnce(o, env);
    // The server takes the database lock first and writes server.json after its first round, so for a moment the lock is held
    // and nobody answers. That is not "down": look again for a short while before saying so.
    if (r.ok || r.kind !== 'down' || !('starting' in r && r.starting) || Date.now() >= deadline) return r.ok ? r : { ok: false, kind: r.kind, reason: r.reason };
    await sleep(300);
  }
}

type OpenAttempt = OpenResult | { ok: false; kind: 'down'; reason: string; starting: boolean };

async function openOnce(o: OpenOptions, env: NodeJS.ProcessEnv): Promise<OpenAttempt> {
  const home = loadConfig({ ...(o.home ? { home: o.home } : {}), env }).home;
  const probe = await probeServer({ home, env });
  if (probe.state === 'up') {
    const remote = probe.remote;
    return {
      ok: true,
      backend: fromTransport('server', home, remote, {
        media: null,
        drain: async () => {
          await client(serverContract, remote).wake({});
          return { stalled: null };
        },
        close: () => remote.close(),
      }),
    };
  }
  // The server answered and refused the credential: say why, not "server down" and not the database lock.
  if (probe.state === 'unreachable' && probe.reason.includes(CREDENTIAL_REFUSED)) return { ok: false, kind: 'down', reason: probe.reason.slice(probe.reason.indexOf(CREDENTIAL_REFUSED)), starting: false };
  if (probe.state === 'unsupported') return { ok: false, kind: 'unsupported', reason: probe.reason };
  if (o.serverOnly) return { ok: false, kind: 'down', reason: probe.state === 'unreachable' ? probe.reason : 'no server is running', starting: false };
  // A server that waits for the database lock leaves a marker. Taking the lock the moment it is freed would leave that server without a
  // database, so wait for it (the caller's grace time bounds this; a stale marker or a dead process is ignored).
  const waiting = readStarting(home);
  if (waiting && waiting.pid !== process.pid) return { ok: false, kind: 'down', reason: `server down: a server (pid ${waiting.pid}) is starting and waits for the database`, starting: true };
  // This process may become the host, but the command is still a call of its caller: the same rule names it as on the server's socket, and the host's own right to write under any name is not lent to it.
  const hello = helloFrom(env);
  const store = openCredentialStore(home);
  // A home that never gave a credential to a person or a session has no way to prove an owner, and nobody to tell from the owner: a caller without a name is the owner there. (Worker credentials are issued by the host itself and say nothing about it.)
  const nameless = hello.credential === undefined && hello.session === undefined;
  const principal = nameless && !store.list().some((c) => c.kind !== 'worker') ? USER : await principalOf(hello, (token) => store.lookup(token));
  if (!principal) return { ok: false, kind: 'down', reason: CREDENTIAL_REFUSED + (await store.explain(hello.credential ?? '')), starting: false };
  // No server answered. If the database lock is free we are the host; if not, someone else holds it.
  try {
    const host = await createHost({ home, env, ...(o.onProgress ? { onProgress: o.onProgress } : {}), ...(o.readOnly ? { readOnly: true } : {}) });
    return {
      ok: true,
      backend: fromTransport('local', home, { call: (module, op, req) => host.transport.call(module, op, req, { principal }) }, {
        media: host.media,
        drain: () => host.drain(),
        close: () => host.close(),
      }),
    };
  } catch (e) {
    if (e instanceof StorageLockedError) {
      const why = probe.state === 'unreachable' ? probe.reason : 'a process holds the database but announces no server';
      return { ok: false, kind: 'down', reason: `server down: ${why} (${e.message})`, starting: true };
    }
    throw e;
  }
}
