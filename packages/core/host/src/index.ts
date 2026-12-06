import { dirname, join, resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import type { ContractClient, Logger, Storage } from '@kimbiseo/contracts';
import {
  client,
  dispatcherContract,
  ledgerContract,
  monotonicClock,
  newId,
  sessionsContract,
  tokensContract,
  traceContract,
} from '@kimbiseo/contracts';
import { loadRegistry } from '@kimbiseo/registry';
import { resolveStorage } from './backup.js';
import { loadConfig } from './config.js';
import type { Config } from './config.js';
import { createLedger } from '@kimbiseo/ledger';
import { createTokens } from '@kimbiseo/tokens';
import { createSessions } from '@kimbiseo/sessions';
import { createTrace } from '@kimbiseo/trace';
import type { OutboxSource } from '@kimbiseo/trace';
import { createDispatcher } from '@kimbiseo/dispatcher';
import type { DrainResult, Profile } from '@kimbiseo/dispatcher';

/** Id the shipped plugin list gives to the same-process transport. */
const SAME_PROCESS_TRANSPORT = 'inproc';

export * from './config.js';
export * from './backup.js';
export * from './topology.js';

function makeLogger(file: string): { logger: Logger; flush: () => void } {
  mkdirSync(dirname(file), { recursive: true });
  const dest = pino.destination({ dest: file, sync: true, mkdir: true });
  const p = pino({ level: 'info' }, dest);
  const wrap = (level: 'debug' | 'info' | 'warn' | 'error') => (msg: string, fields?: Record<string, unknown>) => p[level](fields ?? {}, msg);
  return { logger: { debug: wrap('debug'), info: wrap('info'), warn: wrap('warn'), error: wrap('error') }, flush: () => dest.flushSync() };
}

export interface HostOptions {
  home?: string;
  onProgress?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
}

export interface Host {
  home: string;
  config: Config;
  ledger: ContractClient<typeof ledgerContract>;
  sessions: ContractClient<typeof sessionsContract>;
  tokens: ContractClient<typeof tokensContract>;
  trace: ContractClient<typeof traceContract>;
  dispatcher: ContractClient<typeof dispatcherContract>;
  /** Runs rounds until no task is ready or running. Re-attaches to unfinished runs first. */
  drain(): Promise<DrainResult>;
  /** Pulls every module's trace outbox into the trace log. */
  flushTrace(): Promise<void>;
  close(): Promise<void>;
}

/** Opens the database (exclusive), loads plugins, and mounts the modules in one process. */
export async function createHost(opts: HostOptions = {}): Promise<Host> {
  const env = opts.env ?? process.env;
  // A configuration problem anywhere refuses the start and says which file, which field and why.
  const loaded = loadConfig({ ...(opts.home ? { home: opts.home } : {}), env });
  const { home, config, plugins: pluginsFile } = loaded;
  const { id: storageId, dataDir } = resolveStorage(loaded);
  const runDir = resolve(config.runDir ?? join(home, 'runs'));
  const workDir = resolve(config.workDir ?? join(home, 'work'));
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const { logger } = makeLogger(join(home, 'logs', 'kim.log'));
  const clock = monotonicClock();

  const registry = await loadRegistry({
    explicit: pluginsFile.plugins,
    pluginDirs: pluginsFile.pluginDirs,
    dropInDir: join(home, 'plugins'),
    clock,
    logger,
    optionDefaults: { [storageId]: { dataDir, strictIndexes: config.strictIndexes } },
    resolveFrom: dirname(fileURLToPath(import.meta.url)),
  });
  const { storage } = await registry.openStorage(storageId);
  const inproc = (await registry.openTransport(SAME_PROCESS_TRANSPORT)).kit;

  try {
    const scoped = (name: string): Storage => storage.namespace(name);
    const ids = newId;

    const ledger = await createLedger({
      storage: scoped('ledger'),
      clock,
      ids,
      retry: { baseMs: config.retry.baseSec * 1000, capMs: config.retry.capSec * 1000, maxAttempts: config.retry.maxAttempts },
    });
    const tokens = await createTokens({ storage: scoped('tokens'), clock, ids });
    const sessions = await createSessions({
      storage: scoped('sessions'),
      providers: registry.providers,
      runRoot: runDir,
      clock,
      ids,
      logger,
      receiptTimeoutMs: config.receiptTimeoutSec * 1000,
    });

    const transport = (inproc.local as NonNullable<typeof inproc.local>)({ validateResponses: env.KIM_VALIDATE_RESPONSES === '1' });
    transport.mount(ledgerContract, ledger.handlers);
    transport.mount(tokensContract, tokens.handlers);
    transport.mount(sessionsContract, sessions.handlers);

    const ledgerC = client(ledgerContract, transport);
    const tokensC = client(tokensContract, transport);
    const sessionsC = client(sessionsContract, transport);

    const holder: { pull: () => Promise<number> } = { pull: async () => 0 };
    const dispatcher = await createDispatcher({
      storage: scoped('dispatcher'),
      ledger: ledgerC,
      sessions: sessionsC,
      tokens: tokensC,
      providers: () => registry.providers.list(),
      profiles: loaded.profiles as Record<string, Profile>,
      workDir,
      clock,
      logger,
      pollIntervalMs: config.pollIntervalMs,
      afterTick: async () => void (await holder.pull()),
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
    });
    transport.mount(dispatcherContract, dispatcher.handlers);
    const dispatcherC = client(dispatcherContract, transport);

    const sources: Record<string, OutboxSource> = {
      ledger: ledgerC as unknown as OutboxSource,
      tokens: tokensC as unknown as OutboxSource,
      sessions: sessionsC as unknown as OutboxSource,
      dispatcher: dispatcherC as unknown as OutboxSource,
    };
    const trace = await createTrace({ storage: scoped('trace'), sources, clock });
    holder.pull = trace.pull;
    transport.mount(traceContract, trace.handlers);

    return {
      home,
      config,
      ledger: ledgerC,
      sessions: sessionsC,
      tokens: tokensC,
      trace: client(traceContract, transport),
      dispatcher: dispatcherC,
      drain: () => dispatcher.drain(),
      flushTrace: async () => void (await trace.pull()),
      close: () => storage.close(),
    };
  } catch (e) {
    await storage.close();
    throw e;
  }
}
