import { dirname, join, resolve } from 'node:path';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { ContractClient, Logger, MachineLink, MountableTransport, Storage, Transport, TransportKit } from '@kimbiseo/contracts';
import {
  client,
  dispatcherContract,
  ledgerContract,
  monotonicClock,
  newId,
  sessionsContract,
  resourcesContract,
  tokensContract,
  traceContract,
  trackerContract,
} from '@kimbiseo/contracts';
import { everyMs } from '@kimbiseo/packs';
import type { PackLayer } from '@kimbiseo/packs';
import { loadRegistry } from '@kimbiseo/registry';
import { createExternalStore } from '@kimbiseo/health';
import type { ExternalStore } from '@kimbiseo/health';
import { createNotifier } from '@kimbiseo/notify';
import type { Notifier, OpenChannel } from '@kimbiseo/notify';
import { backupFromStorage, resolveStorage } from './backup.js';
import type { BackupOptions, BackupResult } from './backup.js';
import { loadConfig } from './config.js';
import { BACKGROUND_PROBE_MS, createProbeCache, requireValidMachines } from './machine-links.js';
import type { ProbeReport } from './machine-links.js';
import { makeLogger } from './logger.js';
import { readSecrets, secretsAsEnv } from './secrets-file.js';
import type { SecretReader } from './secrets-file.js';
import type { Config } from './config.js';
import { createLedger } from '@kimbiseo/ledger';
import { createResources } from '@kimbiseo/resources';
import { createTokens, defaultPrices, overlayPrices } from '@kimbiseo/tokens';
import { createSessions } from '@kimbiseo/sessions';
import { createTrace } from '@kimbiseo/trace';
import { createTracker } from '@kimbiseo/tracker';
import { createOutbox, traceOutboxSchema } from '@kimbiseo/contracts';
import type { TraceInput } from '@kimbiseo/contracts';
import type { OutboxSource } from '@kimbiseo/trace';
import { createDispatcher } from '@kimbiseo/dispatcher';
import type { AuditSnapshot } from '@kimbiseo/dispatcher';
import type { DrainResult, Profile } from '@kimbiseo/dispatcher';
import { openCredentialStore, workerCredentialsOf } from './credentials.js';

/** Id the shipped plugin list gives to the same-process transport. */
const SAME_PROCESS_TRANSPORT = 'inproc';

/** The phrases (a JSON array of strings, `submit-exclude.json` in the settings folder) that keep a change list out of the hand-in requests; none when the file is absent, `unreadable` (no request is shown) when it exists but is not valid. */
function readExcludePhrases(file: string, log: Logger): string[] | 'unreadable' {
  try {
    if (!existsSync(file)) return [];
    const v = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as unknown;
    if (!Array.isArray(v)) throw new Error('not a JSON array of strings');
    return v.filter((x): x is string => typeof x === 'string' && x.trim() !== '');
  } catch (e) {
    log.warn('the hand-in exclude phrases could not be read; no hand-in request is shown until it is fixed', { event: 'ledger.submit_exclude_unreadable', error: (e as Error).message });
    return 'unreadable';
  }
}

/**
 * The mode of the change-authorship rollout from `change-authorship.json` (`{"mode": "warn" | "on" | "off"}`): `warn` when the file is missing or cannot be read (a new rule never refuses by accident).
 * The switch to `on` is a change of this file, made after `kim change authorship` says the conditions hold (vcs-conflicts.md 14).
 */
function readAuthorshipMode(file: string, log: Logger): 'off' | 'warn' | 'on' {
  try {
    if (!existsSync(file)) return 'warn';
    const v = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as { mode?: unknown };
    if (v.mode === 'off' || v.mode === 'warn' || v.mode === 'on') return v.mode;
    throw new Error('mode must be "off", "warn" or "on"');
  } catch (e) {
    log.warn('the change-authorship mode could not be read; warn is used', { event: 'ledger.change_authorship_unreadable', error: (e as Error).message });
    return 'warn';
  }
}

/** `owner-questions.json` of the config folder, `{"briefs": "on" | "off"}`: missing or unreadable means `off`, every question goes to the owner (fail open; question-brief.md). */
function readQuestionBriefs(file: string, log: Logger): 'off' | 'on' {
  try {
    if (!existsSync(file)) return 'off';
    const v = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as { briefs?: unknown };
    if (v.briefs === 'off' || v.briefs === 'on') return v.briefs;
    throw new Error('briefs must be "off" or "on"');
  } catch (e) {
    log.warn('the setting of the question briefs could not be read; off is used', { event: 'ledger.question_briefs_unreadable', error: (e as Error).message });
    return 'off';
  }
}

import { createMediaHost } from './media-host.js';
import type { MediaHost } from './media-host.js';
export * from './config.js';
export * from './backup.js';
export * from './backup-retention.js';
export * from './config-backup.js';
export * from './plugins.js';
export { makeLogger } from './logger.js';
export * from './topology.js';
export * from './server-file.js';
export * from './credentials.js';
export * from './secrets-file.js';
export * from './installation.js';
export * from './media-store.js';
export * from './media-host.js';
export { BACKGROUND_PROBE_MS, PROBE_MAX_AGE_MS, checkMachines, createProbeCache, requireValidMachines } from './machine-links.js';
export type { ProbeReport } from './machine-links.js';
export * from './server-events.js';
export { appVersion } from './app-version.js';

export interface HostOptions {
  home?: string;
  onProgress?: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  /** A host that only reads (`kim export`): it makes no run, work or judgment folder, writes no log file and does not load the resource list. */
  readOnly?: boolean;
  /** Asked before a new run is started; false while the server drains for an upgrade. */
  acceptNew?: () => boolean;
  /** Length of a window of round measurements, and the length over which a round counts as slow (core 4.4). Test hooks; the defaults are 5 minutes and 5 seconds. */
  roundWindowMs?: number;
  slowRoundMs?: number;
}

export interface Host {
  home: string;
  /** The settings folder this host read. */
  configDir: string;
  config: Config;
  reloadConfig(): Promise<{ changed: boolean; active: number; inactive: number; resources: number }>;
  /** The pack layer this start applied (and the packs it had to leave out). */
  packs: PackLayer;
  messages: Record<string, string>;
  ledger: ContractClient<typeof ledgerContract>;
  sessions: ContractClient<typeof sessionsContract>;
  tokens: ContractClient<typeof tokensContract>;
  /** Leases of machines and editors: the grant entrance reaches it. */
  resources: ContractClient<typeof resourcesContract>;
  trace: ContractClient<typeof traceContract>;
  /** The tracker module: chat assignment (`kim take`), release, links and the input of `tracker.sync_lag`. */
  tracker: ContractClient<typeof trackerContract>;
  dispatcher: ContractClient<typeof dispatcherContract>;
  /** Reaches every module of this host (what the server serves on its local socket). */
  transport: Transport & Pick<MountableTransport, 'mounted'>;
  /** Loads a transport plugin by id (the server needs the one that listens). */
  openTransport(id: string): Promise<TransportKit>;
  /** One dispatcher round, then the trace pull. */
  tick(): Promise<{ applied: number; started: number; stalled: string | null }>;
  logger: Logger;
  /** The secrets this host reads: state/secrets.env first, then the environment. The server's tokens and the secrets plugin use it. */
  secrets: SecretReader;
  /** Runs rounds until no task is ready or running. Re-attaches to unfinished runs first. */
  drain(): Promise<DrainResult>;
  /** Pulls every module's trace outbox into the trace log. */
  flushTrace(): Promise<void>;
  /** Writes the open window of round measurements, then pulls the trace outboxes (a clean stop calls this). */
  flushRounds(): Promise<void>;
  /** Writes an event of the `server` component (it reaches the trace log at the next pull). Never throws. */
  recordServerEvent(event: Pick<TraceInput, 'kind' | 'name' | 'reason' | 'inputs' | 'outcome' | 'durationMs'>): Promise<void>;
  /**
   * The notifier (roadmap M6 6.3): the channels of `channels/*.json` that opened, the per-task channel choice, and `tells`: an enabled
   * channel file names events, so the module (not the M18 stop-gap) tells the user, even while that channel cannot open.
   */
  notify: { channels: () => OpenChannel[]; tells: boolean; setTaskChannel: Notifier['setTaskChannel'] };
  /** The latest external health values (`health.external`, core-extensions 4.15.15): the one thing the health module stores. */
  healthExternal: ExternalStore;
  /** Pictures and clips of tasks: the settings in use and the service over their store. */
  media: MediaHost;
  /** The links of the linked machines of `machines.json` by machine id, with the id of the plugin that opened each (empty for a host that only reads). */
  machineLinks: ReadonlyMap<string, { plugin: string; link: MachineLink }>;
  /** Writes a backup through this host's own open database (the database lock is ours, so `kim backup` cannot be used while a server runs). */
  backup(opts?: BackupOptions): Promise<BackupResult>;
  close(): Promise<void>;
}

/** Opens the database (exclusive), loads plugins, and mounts the modules in one process. */
export async function createHost(opts: HostOptions = {}): Promise<Host> {
  const env = opts.env ?? process.env;
  const background = env.KIM_BACKGROUND !== 'off';
  // A configuration problem anywhere refuses the start and says which file, which field and why.
  const loaded = loadConfig({ ...(opts.home ? { home: opts.home } : {}), env });
  const { home, config, plugins: pluginsFile } = loaded;
  let currentLoaded = loaded;
  let reloadTail: Promise<unknown> = Promise.resolve();
  const { id: storageId, dataDir } = resolveStorage(loaded);
  const runDir = resolve(config.runDir ?? join(home, 'runs'));
  const workDir = resolve(config.workDir ?? join(home, 'work'));
  // The working folder of judgment runs: empty, read-only by the profile's guards.
  const judgmentDir = join(home, 'judgment');
  if (!opts.readOnly) {
    mkdirSync(runDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    mkdirSync(judgmentDir, { recursive: true });
  }

  const quiet = () => undefined;
  const { logger } = opts.readOnly ? { logger: { debug: quiet, info: quiet, warn: quiet, error: quiet } as ReturnType<typeof makeLogger>['logger'] } : makeLogger(join(home, 'logs', 'kim.log'));
  const clock = monotonicClock();
  for (const f of loaded.packLayer.failures) {
    logger.warn('pack left out', { pack: f.packId, problems: f.problems.map((x) => `${x.field}: ${x.reason}`) });
    opts.onProgress?.(`warning: pack ${f.packId} was left out: ${f.problems.map((x) => x.reason).join('; ')}`);
  }
  for (const w of loaded.packLayer.warnings) logger.warn(w);
  // Configuration warnings (an unknown gatedBy resource, persona additions over the 4K budget): the server still starts, the user is told.
  // The secrets: state/secrets.env first, then the environment (caller-identity.md). Never copied into process.env.
  const secrets = readSecrets(home, env);
  if (secrets.problem) logger.warn('the secrets file could not be read; the environment is used', { event: 'server.secrets.unreadable', reason: secrets.problem });
  else if (secrets.names.length > 0) logger.info('secrets read from the secrets file', { event: 'server.secrets.read', names: secrets.names });
  for (const w of loaded.warnings) {
    logger.warn('a setting may not work as meant', { event: 'server.config.warning', file: w.file, field: w.field, reason: w.reason });
    opts.onProgress?.(`warning: ${w.field}: ${w.reason}`);
  }
  for (const sh of loaded.shadowed) logger.warn('a setting was overridden by a later layer', { event: 'server.config.shadowed', ...sh });
  for (const bad of loaded.packLayer.invalid) {
    logger.warn('a pack setting was refused', { event: 'server.config.invalid', pack: bad.packId, what: bad.what, reason: bad.reason });
    opts.onProgress?.(`warning: pack ${bad.packId}: ${bad.what} was not loaded: ${bad.reason}`);
  }

  const registry = await loadRegistry({
    explicit: pluginsFile.plugins,
    pluginDirs: [...pluginsFile.pluginDirs, ...loaded.packLayer.pluginDirs],
    dropInDir: join(home, 'plugins'),
    clock,
    logger,
    optionDefaults: { [storageId]: { dataDir, strictIndexes: config.strictIndexes }, 'workspace-none': { dir: workDir }, 'secrets-env': { env: secretsAsEnv(secrets) } },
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
      submitExclude: readExcludePhrases(join(loaded.configDir, 'submit-exclude.json'), logger),
      questionBriefs: readQuestionBriefs(join(loaded.configDir, 'owner-questions.json'), logger),
      changeAuthorship: readAuthorshipMode(join(loaded.configDir, 'change-authorship.json'), logger),
      logger,
      retry: { baseMs: config.retry.baseSec * 1000, capMs: config.retry.capSec * 1000, maxAttempts: config.retry.maxAttempts },
      // M6 6.2: with the wait site J3 in place, a task that used its retries goes to a judgment wait (V11) instead of being refused and held.
      exhaustion: 'judgment',
    });
    const tokens = await createTokens({ storage: scoped('tokens'), clock, ids, accounts: loaded.accounts, usage: registry.usage, prices: loaded.prices ? overlayPrices(defaultPrices(), loaded.prices) : defaultPrices() });
    // R8 default for machine resources (occupancy-v2.md 4): `KIM_GRANT_START_WITHIN_MIN` is the minutes a grant on a resource with a dotted id may stay unused; absent or not a whole number: no default.
    const startWithinDefaultMin = /^[1-9][0-9]*$/.test(env.KIM_GRANT_START_WITHIN_MIN ?? '') ? Number(env.KIM_GRANT_START_WITHIN_MIN) : undefined;
    const resources = await createResources({ storage: scoped('resources'), plugins: registry.resources, clock, ids, logger, authorityId: config.machineId ?? hostname().toLowerCase(), ...(startWithinDefaultMin !== undefined ? { startWithinDefaultMin } : {}) });
    const credentialStore = opts.readOnly ? null : openCredentialStore(home);
    // The local machine is reached through `link-local`, whose work folder is the runs folder. Without that plugin no run can start here.
    const localLink = await registry.links.open('link-local', { workRoot: runDir });
    // A host that can start runs must have it: without a link every local start would fail later as a lost run, so it is refused at boot.
    if (!localLink && !opts.readOnly) {
      throw new Error('the machine-link plugin "link-local" is not loaded, so this host could not start any run; enable it in plugins.json (it is on by default) and check the plugin load warnings');
    }
    // The linked machines of machines.json. A link or a workspace that cannot work on another machine is refused here, before anything runs.
    const localMachineId = config.machineId ?? hostname().toLowerCase();
    const links = new Map<string, MachineLink>();
    if (!opts.readOnly) {
      requireValidMachines(join(loaded.configDir, 'machines.json'), loaded.machines, localMachineId, registry);
      for (const [id, m] of Object.entries(loaded.machines.machines)) {
        if (!m.link) continue;
        const link = await registry.links.open(m.link.plugin, m.link.options);
        if (!link) throw new Error(`machine ${id}: the link plugin "${m.link.plugin}" could not be opened`);
        links.set(id, link);
      }
    }
    // The probe of a linked machine is a trace event of the server (`link.probe`); the sink is set once the server outbox exists, and an early probe is dropped.
    let recordProbe: (r: ProbeReport) => void = () => {};
    const probeCache = links.size > 0 ? createProbeCache(links, clock, undefined, undefined, (r) => recordProbe(r)) : null;
    const sessions = await createSessions({
      storage: scoped('sessions'),
      providers: registry.providers,
      runRoot: runDir,
      clock,
      ids,
      logger,
      receiptTimeoutMs: config.receiptTimeoutSec * 1000,
      workspaces: registry.workspaces,
      ...(localLink ? { link: localLink } : {}),
      ...(links.size > 0 ? { links: { get: (m: string) => links.get(m) } } : {}),
      machineExecutable: (machine, provider) => loaded.machines.machines[machine]?.providers?.[provider]?.executable,
      // Each run gets its own worker credential (caller-identity.md, ID1d). A host that only reads starts no run and keeps none.
      ...(credentialStore ? { workerCredentials: workerCredentialsOf(credentialStore) } : {}),
    });

    const healthExternal = await createExternalStore({ storage: scoped('health'), clock });
    const machineLinks = new Map<string, { plugin: string; link: MachineLink }>();
    for (const [id, link] of links) machineLinks.set(id, { plugin: (loaded.machines.machines[id] as { link: { plugin: string } }).link.plugin, link });

    const transport = (inproc.local as NonNullable<typeof inproc.local>)({ validateResponses: env.KIM_VALIDATE_RESPONSES === '1' });
    transport.mount(ledgerContract, ledger.handlers);
    transport.mount(tokensContract, tokens.handlers);
    transport.mount(resourcesContract, resources.handlers);
    transport.mount(sessionsContract, sessions.handlers);

    const ledgerC = client(ledgerContract, transport);
    // The tracker module reads and writes the ledger only through its contract (core 4.10). Plugins are looked up at every round, so one that is turned off stops synchronizing and its links lag.
    const tracker = await createTracker({ storage: scoped('tracker'), ledger: ledgerC, plugins: registry.trackers, clock, logger });
    transport.mount(trackerContract, tracker.handlers);
    const trackerC = client(trackerContract, transport);
    const tokensC = client(tokensContract, transport);
    const resourcesC = client(resourcesContract, transport);
    // The resource files are the list of what can be granted. Loading the list is idempotent and is applied at every start (the command id is not kept).
    if (!opts.readOnly) await resourcesC.syncDefs({ commandId: 'host-sync', defs: loaded.resources });
    const sessionsC = client(sessionsContract, transport);
    // A worker credential whose run is not live is revoked at every start, so a crash never leaves a live token (fail-open: a failure is logged and the start goes on).
    if (credentialStore) {
      try {
        const live = new Set((await sessionsC.active({})).map((r) => r.id));
        const swept = credentialStore.sweepWorkers(live);
        if (swept.revoked > 0 || swept.dropped > 0) logger.info('worker credentials swept at start', { event: 'server.credentials.swept', ...swept });
      } catch (e) {
        logger.warn('the sweep of worker credentials failed', { event: 'server.credentials.sweep-failed', error: (e as Error).message });
      }
    }

    const holder: { pull: () => Promise<number> } = { pull: async () => 0 };
    // Channels (core-extensions 4.15.7): one per `channels/<id>.json`, opened by its plugin with the secret resolver. A channel that cannot
    // open is left out with a warning; the server still starts (fail-open: notification is not on the work path).
    const openChannels: OpenChannel[] = [];
    if (!opts.readOnly) {
      for (const c of loaded.channels) {
        if (!c.doc.enabled) continue;
        const kit = registry.channels.get(c.doc.plugin);
        if (!kit) {
          logger.warn('a channel names a plugin that is not loaded', { event: 'server.config.invalid', channel: c.id, plugin: c.doc.plugin });
          opts.onProgress?.(`warning: channel ${c.id}: plugin ${c.doc.plugin} is not loaded`);
          continue;
        }
        try {
          openChannels.push({ id: c.id, file: c.doc, channel: await kit.open({ id: c.id, options: c.doc.options, secrets: registry.secrets }) });
        } catch (e) {
          logger.warn('a channel could not open', { event: 'server.config.invalid', channel: c.id, reason: (e as Error).message });
          opts.onProgress?.(`warning: channel ${c.id} could not open: ${(e as Error).message}`);
        }
      }
    }
    const notifier = await createNotifier({ ledger: ledgerC, storage: scoped('notify'), clock, logger, channels: () => openChannels });
    for (const c of openChannels) {
      c.channel.onInbound?.(async (m) => {
        try {
          await notifier.inbound(c.id, m);
        } catch (e) {
          logger.warn('an entry from a channel could not be taken', { event: 'notify.inbound.failed', channel: c.id, error: (e as Error).message });
        }
      });
    }
    // The notifier runs beside the rounds, never inside one: a slow channel cannot hold task starts. One tick at a time; the cursor moves
    // even with no channel open, so a channel that opens later does not tell old events.
    let notifyRun: Promise<unknown> | null = null;
    const kickNotify = () => {
      if (!notifyRun) notifyRun = notifier.tick().finally(() => (notifyRun = null));
    };
    const dispatcher = await createDispatcher({
      storage: scoped('dispatcher'),
      ledger: ledgerC,
      sessions: sessionsC,
      tokens: tokensC,
      tracker: trackerC,
      resources: resourcesC,
      providers: () => registry.providers.list(),
      profiles: loaded.profiles as Record<string, Profile>,
      workDir,
      placement: { machineId: localMachineId, machines: loaded.machines, ...(probeCache ? { linked: probeCache } : {}) },
      workspaces: registry.workspaces,
      clock,
      logger,
      // Occupancy v2 rollback (docs/architecture/occupancy-v2.md 7.2): `KIM_OCCUPANCY_V2=off` restores the single-resource workspace lease and the warn-only check without a code change.
      ...(env.KIM_OCCUPANCY_V2 === 'off' ? { occupancyBundleLeases: false, atomicWorkspaceBundle: false, startResourceCheck: 'warn' as const } : {}),
      ...(opts.acceptNew ? { acceptNew: opts.acceptNew } : {}),
      // Background schedules are the work a server makes by itself: the pack schedules and the audit. `KIM_BACKGROUND=off` leaves every one of them out (the test homes set it), so a test server makes no work of its own and nothing changes what a report shows between two calls. A new background schedule is registered here, behind the same switch.
      schedules: () => (background ? loaded.packLayer.schedules : []).map((sc) => ({ key: sc.key, ...(sc.cron !== undefined ? { cron: sc.cron } : { everyMs: everyMs(sc.every as string) }), missedPolicy: sc.missedPolicy, template: sc.template })),
      ...(background ? { audit: {
        load: async (): Promise<AuditSnapshot> => {
          const safeFind = async (namespace: string, collection: string) => {
            try { return await scoped(namespace).transaction((tx) => tx.find(collection, { limit: 1000000 })); } catch { return []; }
          };
          const safeLedgerFind = (collection: string, where?: Record<string, unknown>) => safeFind('ledger', collection);
          const [tasks, projects, milestones, sessions, leases, evidence, results, events] = await Promise.all([
            safeLedgerFind('tasks'),
            safeLedgerFind('projects'),
            safeLedgerFind('milestones'),
            safeFind('sessions', 'runs'),
            safeFind('resources', 'leases'),
            safeLedgerFind('artifacts'),
            safeLedgerFind('artifacts'),
            safeLedgerFind('events'),
          ]);
          const latest = new Map<string, { id: string; firstSeenAt: string; state: 'open' | 'acknowledged' | 'resolved'; lastSeenAt?: string }>();
          for (const row of evidence.filter((r) => r.kind === 'evidence' && typeof r.path === 'string' && r.path.startsWith('audit:') && r.meta && typeof r.meta === 'object' && typeof (r.meta as Record<string, unknown>).id === 'string')) {
            const finding = row.meta as { id: string; firstSeenAt: string; state: 'open' | 'acknowledged' | 'resolved'; lastSeenAt?: string };
            const prior = latest.get(finding.id);
            if (!prior || String(finding.lastSeenAt ?? '') >= String(prior.lastSeenAt ?? '')) latest.set(finding.id, finding);
          }
          const findings = [...latest.values()];
          const resultRows = results.filter((row) => row.kind === 'result');
          const instructionViolations = events.filter((row) => typeof row.type === 'string' && row.type.includes('policy')).map((row) => ({ id: String(row.seq ?? row.type), taskId: typeof row.taskId === 'string' ? row.taskId : null, subjectId: String(row.type), severity: 'critical' as const, evidence: row.payload as Record<string, unknown>, owner: 'coordinator' as const }));
          return { tasks, projects, milestones, sessions, leases, findings, resultArtifacts: resultRows, instructionViolations };
        },
        addThread: (req) => ledgerC.addThread({ ...req, ref: (req.ref && typeof req.ref === 'object' ? req.ref : null) as Record<string, unknown> | null }),
        persist: async (finding) => {
          let targetTaskId = finding.taskId ?? (await scoped('ledger').transaction((tx) => tx.find('tasks', { limit: 1000000 }))).find((row) => row.kind === 'audit' || (row.body && typeof row.body === 'object' && (row.body as Record<string, unknown>).kind === 'audit'))?.id as string | undefined;
          if (!targetTaskId) {
            const made = await ledgerC.create({ commandId: 'audit-task', title: 'Operational audit findings', body: { kind: 'audit', system: true }, lane: 'normal', actor: 'dispatcher', ack: 'auto', project: null, origin: 'local', state: 'ready' });
            if (made.ok) targetTaskId = made.id;
          }
          if (!targetTaskId) return;
          await ledgerC.registerArtifact({ commandId: `audit-finding:${finding.id}:${finding.lastSeenAt}`, taskId: targetTaskId, kind: 'evidence', path: finding.id, hash: finding.id, meta: finding as unknown as Record<string, unknown> });
        },
        options: {},
      } } : {}),
      pollIntervalMs: config.pollIntervalMs,
      judgment: {
        engines: () => registry.judgment,
        sandboxDir: judgmentDir,
        ...(config.judgment?.engine ? { engineId: config.judgment.engine } : {}),
        ...(config.judgment?.minGapSec !== undefined ? { minGapSec: config.judgment.minGapSec } : {}),
        ...(config.judgment?.dailyMax !== undefined ? { dailyMax: config.judgment.dailyMax } : {}),
        ...(config.judgment?.maxAttempts !== undefined ? { maxAttempts: config.judgment.maxAttempts } : {}),
        ...(config.judgment?.maxRunFailures !== undefined ? { maxRunFailures: config.judgment.maxRunFailures } : {}),
        ...(config.judgment?.backoffBaseSec !== undefined ? { backoffBaseSec: config.judgment.backoffBaseSec } : {}),
        ...(config.judgment?.backoffMaxSec !== undefined ? { backoffMaxSec: config.judgment.backoffMaxSec } : {}),
        ...(config.judgment?.clarifyExpireHours !== undefined ? { clarifyExpireHours: config.judgment.clarifyExpireHours } : {}),
        ...(config.judgment?.waitMinGapMin !== undefined ? { waitMinGapMin: config.judgment.waitMinGapMin } : {}),
        ...(config.judgment?.waitDailyMax !== undefined ? { waitDailyMax: config.judgment.waitDailyMax } : {}),
        // Layers 1 (`persona.json`) and 3 (packs) of the built-in persona, resolved by the config loader.
        persona: {
          ...(loaded.persona.name ? { name: loaded.persona.name } : {}),
          ...(loaded.persona.tone ? { tone: loaded.persona.tone } : {}),
          appended: loaded.persona.appended,
          sitePrompts: loaded.persona.sitePrompts,
          ...((loaded.persona.recentCount ?? config.judgment?.recentCount) !== undefined ? { recentCount: (loaded.persona.recentCount ?? config.judgment?.recentCount) as number } : {}),
        },
      },
      afterTick: async () => {
        // One round of lease cleanup (grants, expiry, reclaim). A failure here must not stop the dispatcher round.
        try {
          await resourcesC.sweep({});
        } catch (e) {
          logger.warn('resources sweep failed', { error: (e as Error).message });
        }
        await holder.pull();
        if (!opts.readOnly) kickNotify();
      },
      ...(opts.roundWindowMs !== undefined ? { roundWindowMs: opts.roundWindowMs } : {}),
      ...(opts.slowRoundMs !== undefined ? { slowRoundMs: opts.slowRoundMs } : {}),
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
    });
    transport.mount(dispatcherContract, dispatcher.handlers);
    const dispatcherC = client(dispatcherContract, transport);

    // The server's own events: it is not a contract module, so its outbox is read directly.
    await scoped('server').define([traceOutboxSchema]);
    const serverOutbox = createOutbox(scoped('server'), clock);
    const serverSource: OutboxSource = {
      traceOutbox: async (req) => (await serverOutbox.read(req.afterSeq, req.limit)) as Array<Record<string, unknown> & { outboxSeq: number }>,
      traceAck: async (req) => serverOutbox.ack(req.uptoSeq),
    };
    const sources: Record<string, OutboxSource> = {
      server: serverSource,
      ledger: ledgerC as unknown as OutboxSource,
      tokens: tokensC as unknown as OutboxSource,
      resources: resourcesC as unknown as OutboxSource,
      sessions: sessionsC as unknown as OutboxSource,
      dispatcher: dispatcherC as unknown as OutboxSource,
      tracker: trackerC as unknown as OutboxSource,
    };
    const trace = await createTrace({ storage: scoped('trace'), sources, clock });
    holder.pull = trace.pull;
    // Every linked machine is probed every five minutes (and before a placement when the last answer is older than ten): one trace event each.
    recordProbe = (r) => void serverOutbox.recordAlone({ component: 'server', actor: 'server', kind: r.ok ? 'action' : 'failure', name: 'link.probe', reason: r.ok ? 'ready' : 'not-ready', inputs: { machine: r.machine, reachable: r.reachable, latencyMs: r.latencyMs, errorKind: r.errorKind, excerpt: r.excerpt }, outcome: r.ok ? 'ready' : 'not-ready' });
    // The same timer asks again for a workspace finalize of an ended run that its machine could not take (kept on disk, so a restart does not lose it).
    const probeTimer = probeCache
      ? setInterval(() => {
          void probeCache.refreshAll().catch(() => {});
          void sessions.retryPendingFinalize().catch(() => {});
        }, BACKGROUND_PROBE_MS)
      : null;
    probeTimer?.unref();
    transport.mount(traceContract, trace.handlers);

    const media = createMediaHost({
      home,
      configDir: loaded.configDir,
      initial: loaded.media,
      stores: registry.mediaStores,
      ledger: ledgerC,
      onRejected: (file, problem) => {
        logger.warn('a changed setting was refused; the settings in use stay', { event: 'server.config.rejected', file, problem });
        void serverOutbox.recordAlone({ component: 'server', actor: 'server', kind: 'failure', name: 'server.config.rejected', inputs: { file, problem }, outcome: 'previous settings kept' });
      },
      onWarning: (w) => logger.warn('media needs a look', { event: 'server.media.warning', ...w }),
    });

    return {
      home,
      secrets,
      configDir: loaded.configDir,
      get config() { return currentLoaded.config; },
      packs: loaded.packLayer,
      messages: loaded.messages,
      ledger: ledgerC,
      sessions: sessionsC,
      tokens: tokensC,
      resources: resourcesC,
      reloadConfig: async () => {
        const run = reloadTail.then(async () => {
          const next = loadConfig({ home, configDir: loaded.configDir, env });
          const changed = JSON.stringify(currentLoaded.resources) !== JSON.stringify(next.resources);
          const result = await resourcesC.syncDefs({ commandId: `config-reload-${Date.now()}-${Math.random().toString(36).slice(2)}`, defs: next.resources });
          currentLoaded = next;
          media.refresh();
          return { changed, active: result.active, inactive: result.inactive, resources: next.resources.length };
        });
        reloadTail = run.then(() => undefined, () => undefined);
        return run;
      },
      trace: client(traceContract, transport),
      tracker: trackerC,
      dispatcher: dispatcherC,
      transport,
      openTransport: async (id) => (await registry.openTransport(id)).kit,
      tick: () => dispatcher.tick(),
      logger,
      drain: () => dispatcher.drain(),
      flushTrace: async () => void (await trace.pull()),
      flushRounds: async () => {
        await dispatcher.flushRoundWindow();
        await trace.pull();
      },
      healthExternal,
      media,
      machineLinks,
      recordServerEvent: (e) => serverOutbox.recordAlone({ component: 'server', actor: 'server', ...e }),
      backup: (o = {}) => backupFromStorage(loaded, storageId, storage, { logger, ...o }),
      notify: {
        channels: () => [...openChannels],
        tells: loaded.channels.some((c) => c.doc.enabled && c.doc.events.length > 0),
        setTaskChannel: (taskId, channelId) => notifier.setTaskChannel(taskId, channelId),
      },
      close: async () => {
        if (probeTimer) clearInterval(probeTimer);
        await notifyRun;
        for (const c of openChannels) await c.channel.close?.().catch(() => {});
        await storage.close();
      },
    };
  } catch (e) {
    await storage.close();
    throw e;
  }
}
export * from './client.js';
export * from './outbox.js';
export * from './config-migrate.js';
export * from './service.js';
