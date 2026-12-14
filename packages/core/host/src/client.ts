import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { monotonicClock, nullLogger } from '@kimbiseo/contracts';
import type { Hello, RemoteTransport } from '@kimbiseo/contracts';
import { loadRegistry } from '@kimbiseo/registry';
import { loadConfig } from './config.js';
import { readServerInfo } from './server-file.js';
import type { ServerInfoFile } from './server-file.js';

export type ServerProbe =
  /** A server answered and accepted the token. */
  | { state: 'up'; remote: RemoteTransport; info: ServerInfoFile }
  /** No server.json: nobody announced a server. */
  | { state: 'none' }
  /** server.json names a server that does not answer (it may have crashed, or it is starting). */
  | { state: 'unreachable'; reason: string; info: ServerInfoFile }
  /** server.json was written by a newer program or is unreadable: not ours to use or replace. */
  | { state: 'unsupported'; reason: string };

export interface ProbeOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** The session this caller declares; default `KIM_SESSION_ID`. A credential (`KIM_TOKEN`) wins over it (caller-identity.md). */
  session?: string;
}

/**
 * Finds the server of a state folder and connects to it. Opens no database. The transport plugin that
 * speaks to the server is loaded through the registry like every other plugin.
 */
export async function probeServer(opts: ProbeOptions = {}): Promise<ServerProbe> {
  const env = opts.env ?? process.env;
  const loaded = loadConfig({ ...(opts.home ? { home: opts.home } : {}), env });
  const found = readServerInfo(loaded.home);
  if (found.status === 'none') return { state: 'none' };
  if (found.status === 'newer') return { state: 'unsupported', reason: `server.json is format version ${found.found}; this program reads version 1` };
  if (found.status === 'invalid') return { state: 'unsupported', reason: `server.json cannot be read: ${found.reason}` };
  const registry = await loadRegistry({
    explicit: loaded.plugins.plugins,
    pluginDirs: loaded.plugins.pluginDirs,
    dropInDir: join(loaded.home, 'plugins'),
    clock: monotonicClock(),
    logger: nullLogger,
    optionDefaults: {},
    resolveFrom: dirname(fileURLToPath(import.meta.url)),
  });
  const kit = (await registry.openTransport('socket')).kit;
  if (!kit.dial) return { state: 'unreachable', reason: 'the socket transport cannot dial', info: found.info };
  try {
    const hello = helloFrom(env, opts.session);
    const remote = await kit.dial({ endpoint: found.info.endpoint, token: found.info.token, hello }, { timeoutMs: opts.timeoutMs ?? 3000 });
    return { state: 'up', remote, info: found.info };
  } catch (e) {
    return { state: 'unreachable', reason: (e as Error).message, info: found.info };
  }
}

/** What this process presents as its caller: the credential in `KIM_TOKEN`, and the declared session (an option or `KIM_SESSION_ID`). */
export function helloFrom(env: NodeJS.ProcessEnv, session?: string): Hello {
  const credential = env.KIM_TOKEN ?? '';
  const declared = session ?? env.KIM_SESSION_ID ?? '';
  return { ...(credential !== '' ? { credential } : {}), ...(declared !== '' ? { session: declared } : {}) };
}
