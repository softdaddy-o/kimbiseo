import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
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
import { loadPluginsFile, loadRegistry } from '@kimbiseo/registry';
import { createLedger } from '@kimbiseo/ledger';
import { createTokens } from '@kimbiseo/tokens';
import { createSessions } from '@kimbiseo/sessions';
import { createTrace } from '@kimbiseo/trace';
import type { OutboxSource } from '@kimbiseo/trace';
import { createDispatcher } from '@kimbiseo/dispatcher';
import type { DrainResult, Profile } from '@kimbiseo/dispatcher';

export const ConfigSchema = z.object({
  dataDir: z.string().optional(),
  runDir: z.string().optional(),
  workDir: z.string().optional(),
  storagePlugin: z.string().optional(),
  retry: z
    .object({ baseSec: z.number().min(0).default(300), capSec: z.number().min(0).default(3600), maxAttempts: z.number().int().min(1).default(3) })
    .default({ baseSec: 300, capSec: 3600, maxAttempts: 3 }),
  receiptTimeoutSec: z.number().min(1).default(30),
  pollIntervalMs: z.number().int().min(10).default(500),
  strictIndexes: z.boolean().default(false),
});
export type Config = z.infer<typeof ConfigSchema>;

/** Plugin ids the shipped plugin list gives to the default storage and the same-process transport. */
const DEFAULT_STORAGE_ID = 'main-db';
const DEFAULT_SAME_PROCESS_TRANSPORT = 'inproc';

export function defaultHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.KIMBISEO_HOME ?? join(homedir(), '.kimbiseo'));
}

function readJsonFile<T>(path: string, schema: z.ZodType<T>): T | null {
  if (!existsSync(path)) return null;
  const parsed = schema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!parsed.success) throw new Error(`invalid config file ${path}: ${parsed.error.message}`);
  return parsed.data;
}

const ProfilesFileSchema = z.object({
  profiles: z.record(
    z.string(),
    z.object({
      model: z.string(),
      timeoutSec: z.number().int().min(1),
      prefer: z.array(z.string()),
      requires: z.object({ structuredOutput: z.array(z.string()).optional() }).optional(),
      estimateTokens: z.number().int().optional(),
    }),
  ),
});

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
  const home = resolve(opts.home ?? defaultHome(env));
  const configDir = join(home, 'config');
  const config = readJsonFile(join(configDir, 'kimbiseo.json'), ConfigSchema) ?? ConfigSchema.parse({});
  const dataDir = resolve(config.dataDir ?? join(home, 'data', 'db'));
  const runDir = resolve(config.runDir ?? join(home, 'runs'));
  const workDir = resolve(config.workDir ?? join(home, 'work'));
  mkdirSync(runDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });

  const { logger } = makeLogger(join(home, 'logs', 'kim.log'));
  const clock = monotonicClock();

  const pluginsFile = loadPluginsFile(join(configDir, 'plugins.json'));
  const profilesFile = readJsonFile(join(configDir, 'profiles.json'), ProfilesFileSchema) ?? ProfilesFileSchema.parse(JSON.parse(readFileSync(new URL('../profiles.default.json', import.meta.url), 'utf8')));

  const storageId = config.storagePlugin ?? DEFAULT_STORAGE_ID;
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
  const inproc = (await registry.openTransport(DEFAULT_SAME_PROCESS_TRANSPORT)).kit;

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
      profiles: profilesFile.profiles as Record<string, Profile>,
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
