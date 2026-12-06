import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { monotonicClock, nullLogger } from '@kimbiseo/contracts';
import type { RemoteTransport } from '@kimbiseo/contracts';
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
    const remote = await kit.dial({ endpoint: found.info.endpoint, token: found.info.token }, { timeoutMs: opts.timeoutMs ?? 3000 });
    return { state: 'up', remote, info: found.info };
  } catch (e) {
    return { state: 'unreachable', reason: (e as Error).message, info: found.info };
  }
}
