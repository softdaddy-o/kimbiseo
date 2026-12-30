import { attachReport, readReport } from '@kimbiseo/reports';
import { chatPagesFor } from './chat-page.js';
import { ContractError, SYSTEM_CONTEXT, StorageLockedError, isProven, principalString, contractMajors, httpTokenProblem, pidExists, percentileOf, healthContract, ledgerContract, serverContract } from '@kimbiseo/contracts';
import type { ContractDef, CredentialLookup, Handlers, HttpFrames, HttpMedia, ListeningServer, ServerInfo, Transport, TransportKit } from '@kimbiseo/contracts';
import { appVersion, createHost, openCredentialStore, loadTopologyFile, defaultHome, newServerToken, previousExitOf, readOverviewSettings, readServerInfo, removeServerInfo, removeStarting, markServed, serverEndpoint, takeExitMarker, takePendingServerEvents, writeExitMarker, writeServerInfo, writeStarting } from '@kimbiseo/host';
import type { Host, ServerInfoFile } from '@kimbiseo/host';
import { existsSync, readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { createBackupJob } from './backup-job.js';
import { createDiskAlerter } from './disk-alert.js';
import { createServerMedia } from './media.js';
import { createHealthService, loadHealthRules, mayPutExternal } from './health.js';
import { startDiskCollector } from './disk-collector.js';
import { startLocalDiskMeter } from './disk-local.js';
import { guardSource, overviewHandler, reportHandlers } from './reports.js';
import { frameDocuments } from './frame-document.js';
import { createNotifier, loadNotifySettings, makeTranslate, telegramChannel } from './notifier.js';
import type { BackupJob } from './backup-job.js';

export interface ServerOptions {
  home?: string;
  env?: NodeJS.ProcessEnv;
  onProgress?: (line: string) => void;
  /** Time between rounds when nothing is happening. Default 30 seconds (09 5.6). */
  idleTickMs?: number;
  /** Smallest gap between two rounds when something wakes the server. Default 2 seconds (09 5.6). */
  minRoundGapMs?: number;
  /** Listening endpoint; default is derived from the state folder. */
  endpoint?: string;
  /** Name of this host in kimbiseo.topology.json (its `listen.http` entry turns the http transport on). Default "main". */
  hostId?: string;
  /** Test hooks for the backup duty (core 4.20). */
  /** How long the start waits for the database lock when a `kim` command holds it. Default 60 seconds. */
  lockWaitMs?: number;
  /** Test hook: awaited before every attempt to take the database lock (a slow attempt on a loaded machine). */
  beforeLockAttempt?: () => Promise<void>;
  /** Time between media sweeps (the first runs at start). Default 24 hours; 0 turns it off. */
  mediaSweepIntervalMs?: number;
  /** Time between health evaluations. Default 1 minute (core 4.9). */
  healthIntervalMs?: number;
  /** Time between the disk measurements of the linked machines (the stopgap collector). Default 15 minutes; 0 turns it off. */
  diskCollectIntervalMs?: number;
  backup?: { firstDelayMs?: number; everyMs?: number; restoreTestEveryMs?: number };
  /** Window of round measurements and the length over which a round counts as slow (passed to the dispatcher). Test hooks. */
  roundWindowMs?: number;
  slowRoundMs?: number;
  /** Length of the window of `server.load.window` (default 5 minutes) and the time between load samples (default 5 seconds). */
  loadWindowMs?: number;
  loadSampleMs?: number;
  /** A load sample this late (the event loop was blocked) writes `server.loop.blocked` at once. Default 2 seconds. */
  loopBlockedMs?: number;
  /** @internal Test hook: called after every round has finished. A throw from it is ignored. */
  onRoundDone?: () => void;
}

export interface RunningServer {
  info: ServerInfoFile;
  host: Host;
  /** The backup duty, for tests that need to wait for a restore test. */
  backupJob: BackupJob;
  /** One health evaluation now; level changes are logged as `health.level_changed`. */
  evaluateHealth(): Promise<void>;
  /** Runs one round now (waits for a round in progress first). */
  roundNow(): Promise<void>;
  /** The round times of the last hour that the health signal reads: this process's rounds, and the windows read back from the trace log at start. */
  recentRounds(): Array<{ atMs: number; ms: number }>;
  stop(): Promise<void>;
  whenStopped: Promise<void>;
}

const DURATIONS_KEPT = 200;
const WRITE_OPS = new Set(Object.keys(ledgerContract.commands));
/** Tracker commands that change what a round has to do (a hand-over makes a ready task). `sync` and the trace acknowledgement do not. */
const TRACKER_WAKE_OPS = new Set(['assign', 'release', 'relink', 'policyAnswer']);

/** What the http entrance of this host will do, read and checked from the placement file before the server starts doing anything. */
interface HttpPlan {
  endpoint: string;
  token: string;
  /** Host names the Host header may use besides the bound address (topology `listen.httpHostNames`). */
  hostNames: string[];
}

/**
 * Reads this host's `listen.http` from the placement file and checks it, with the token in the environment. Returns undefined when the file
 * or the entry is absent (nothing will listen). Throws, before any round has run or any socket is open, when the entry is not allowed.
 */
function planHttpEntrance(host: Host, opts: ServerOptions, secret: (name: string) => string | undefined): HttpPlan | undefined {
  const file = join(host.configDir, 'kimbiseo.topology.json');
  if (!existsSync(file)) return undefined;
  const listen = loadTopologyFile(file, TOPOLOGY_BUILTIN_MODULES).hosts[opts.hostId ?? 'main']?.listen;
  if (!listen?.http) return undefined;
  const name = listen.httpTokenEnv ?? 'KIM_HTTP_TOKEN';
  const token = secret(name);
  const problem = httpTokenProblem(token, `the secret ${name} (state/secrets.env or the environment)`);
  if (problem) throw new ContractError(problem);
  return { endpoint: `http://${listen.http}`, token: token as string, hostNames: listen.httpHostNames ?? [] };
}

/** The html of an attached report for a frame of the report page: the key is `report:<task>/<artifact>`; any other key, a report that is not html or one that cannot be opened is no document. */
function reportFrames(host: Host): HttpFrames {
  return {
    read: frameDocuments(async (key) => {
      const m = /^report:([^/]+)\/([^/]+)$/.exec(key);
      if (!m) return null;
      const r = await readReport({ home: host.home, ledger: host.ledger }, { taskId: m[1]!, artifactId: m[2]! });
      return r.ok && r.format === 'html' ? r.text : null;
    }),
  };
}

/** Binds the http entrance with the transport loaded earlier. The path major of a module is the major of the contract that is mounted for it. */
async function openHttpEntrance(host: Host, plan: HttpPlan, kit: TransportKit, served: Transport, mounted: () => readonly ContractDef[], credentials: CredentialLookup, media: HttpMedia): Promise<ListeningServer> {
  if (!kit.listen) throw new ContractError('the http transport cannot listen');
  const server = await kit.listen({ endpoint: plan.endpoint, token: plan.token, contractMajor: (module) => contractMajors(mounted())(module), pages: chatPagesFor(() => readWebStrings(join(host.configDir, 'web-strings.json'))), credentials, hostNames: plan.hostNames, frames: reportFrames(host), media }, served);
  host.logger.info('http transport listening', { event: 'server.http_listening', endpoint: server.endpoint });
  return server;
}

/** Modules the server hosts itself, so a placement file need not give them an implementation entry. */
const TOPOLOGY_BUILTIN_MODULES = ['ledger', 'dispatcher', 'sessions', 'resources', 'tokens', 'tracker', 'notify', 'trace', 'health', 'hookd', 'server'];

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] as number;
}

/**
 * Starts the resident server. The order is the contract (09 4.1): the database lock (createHost), migration
 * (inside createHost), re-attachment of unfinished runs (the first round), and only then the listening socket.
 */
export async function startServer(opts: ServerOptions = {}): Promise<RunningServer> {
  const idleMs = opts.idleTickMs ?? 30_000;
  const minGap = opts.minRoundGapMs ?? 2_000;
  let accepting = true;
  // True until the socket is open. The round before that only re-attaches to runs an earlier server left; it starts nothing, because a start can
  // take minutes (a run on a linked machine: ssh probe, workspace and spawn took 228 s on 2026-12-12) and nobody can ask the server anything meanwhile.
  let preListen = true;
  // A `kim` command that arrives first holds the database lock for a moment. Wait for it instead of exiting: a service wrapper
  // must not be left without a server because of a short-lived command.
  const lockDeadline = Date.now() + (opts.lockWaitMs ?? 60_000);
  let host: Host;
  const stateHome = opts.home ?? defaultHome(opts.env ?? process.env);
  // First of all: from here on this home is a served one. A mark that cannot be written stops the start with nothing changed.
  markServed(stateHome);
  // The marker is renewed by a timer of its own, so a slow lock attempt does not let it grow old. A write that fails is only a missed renewal:
  // the marker is a hint to clients, and the start never fails because of it.
  // It is written from the very start: the first database open (migration, plugin load) can take long too.
  let waiting = true;
  const renew = (): void => {
    if (!waiting) return;
    try {
      writeStarting(stateHome, process.pid);
    } catch (e) {
      opts.onProgress?.(`could not renew the starting marker: ${(e as Error).message}`);
    }
  };
  // The marker stays through the whole start (lock wait, and the round before the socket opens), so a client such as `kim service upgrade`
  // can tell a server that is still starting from one that is gone.
  let renewTimer: NodeJS.Timeout | undefined = setInterval(renew, 250);
  renewTimer.unref();
  renew();
  const endStarting = (): void => {
    waiting = false;
    clearInterval(renewTimer);
    renewTimer = undefined;
    removeStarting(stateHome, process.pid);
  };
  try {
    for (;;) {
      try {
        await opts.beforeLockAttempt?.();
        host = await createHost({
          ...(opts.home ? { home: opts.home } : {}),
          ...(opts.env ? { env: opts.env } : {}),
          ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
          acceptNew: () => accepting && !preListen,
          onResourceChecked: () => wake(),
          ...(opts.roundWindowMs !== undefined ? { roundWindowMs: opts.roundWindowMs } : {}),
          ...(opts.slowRoundMs !== undefined ? { slowRoundMs: opts.slowRoundMs } : {}),
        });
        break;
      } catch (e) {
        if (!(e instanceof StorageLockedError)) throw e;
        // Another server that is running is not waited for (exit code 3: the wrapper does not start this one again).
        const other = readServerInfo(opts.home ?? defaultHome(opts.env ?? process.env));
        if (other.status === 'ok' && pidExists(other.info.pid)) throw e;
        // A `kim` command holds it: past the wait this is an ordinary failure (exit code 1), and the wrapper starts the server again.
        if (Date.now() >= lockDeadline) {
          throw new Error(`the database lock was still held after ${Math.round((opts.lockWaitMs ?? 60_000) / 1000)} seconds: ${e.message}`);
        }
        // Tell clients that a server is waiting, so none of them takes the lock when it is freed (renewed by the timer above).
        if (!waiting) {
          waiting = true;
          renew();
        }
        await new Promise((r) => setTimeout(r, 250));
      }
    }
  } catch (e) {
    // Refused or timed out: the marker is not left behind.
    endStarting();
    throw e;
  }
  // The lock is ours; from here the marker says "starting" until the socket is open (or the start fails).
  waiting = true;
  renew();
  const home = host.home;
  const startedAt = new Date().toISOString();
  const backupJob = createBackupJob({ host, startedAtMs: Date.now(), ...(opts.backup ?? {}) });
  const durations: number[] = [];
  const roundLog: Array<{ atMs: number; ms: number }> = [];
  const stats = { rounds: 0, roundErrors: 0, lastRoundAt: null as string | null, lastRoundMs: null as number | null, lastRoundError: null as string | null };
  // The round times of the last hour come back from the trace log, so a restart does not erase what the health signal measures.
  // A window is stored as its count, its p95 and its time, so each of its rounds is read back as one round of the window's p95 (an upper bound).
  try {
    // A crashed process may have left its last window in the outbox: pull it into the log before reading.
    await host.flushTrace();
    const rows = await host.trace.query({ name: 'dispatcher.rounds.window', since: new Date(Date.now() - 3_600_000).toISOString(), limit: 200 });
    for (const r of rows) {
      const w = r.inputs as { n?: unknown; p95Ms?: unknown };
      if (typeof w.n !== 'number' || typeof w.p95Ms !== 'number') continue;
      for (let i = 0; i < Math.min(w.n, 200); i++) roundLog.push({ atMs: Date.parse(r.at), ms: w.p95Ms });
    }
  } catch (e) {
    host.logger.warn('reading the round windows of the last hour failed', { error: (e as Error).message });
  }

  // How the previous server ended, and what the service supervisor left while no server was running.
  {
    const pending = takePendingServerEvents(home);
    const exit = previousExitOf({ pending: pending.events, exitMarker: takeExitMarker(home), staleServerFile: readServerInfo(home).status === 'ok', nowMs: Date.now() });
    await host.recordServerEvent({ kind: 'action', name: 'server.started', reason: exit.previousExit, inputs: { previousExit: exit.previousExit, downMs: exit.downMs, pid: process.pid }, outcome: 'started' });
    for (const e of pending.events) await host.recordServerEvent({ kind: 'failure', name: e.name, reason: 'supervisor', inputs: { ...e.inputs, observedAt: e.at }, outcome: 'recorded' });
    if (pending.dropped > 0) host.logger.warn('lines of the supervisor event file were not valid and were dropped', { dropped: pending.dropped });
  }

  // ---- load window: what this machine and this process were doing, one event per window ---------------------------------------
  const loadWindowMs = opts.loadWindowMs ?? 300_000;
  const loadSampleMs = opts.loadSampleMs ?? 5_000;
  const loopBlockedMs = opts.loopBlockedMs ?? 2_000;
  const cpuTotals = (): { idle: number; total: number } => {
    let idle = 0;
    let total = 0;
    for (const c of cpus()) {
      idle += c.times.idle;
      total += c.times.user + c.times.nice + c.times.sys + c.times.idle + c.times.irq;
    }
    return { idle, total };
  };
  let load = { start: Date.now(), startMono: performance.now(), cpu: [] as number[], lag: [] as number[], proc: [] as number[] };
  let prevTotals = cpuTotals();
  let prevProc = process.cpuUsage();
  let prevAt = performance.now();
  let expectedAt = prevAt + loadSampleMs;
  const sampleLoad = (): void => {
    const at = performance.now();
    const lag = Math.max(0, at - expectedAt);
    load.lag.push(lag);
    // A block shows only after it ended, so this names it at once; the window event comes up to 5 minutes later. `inRound` and `roundMs` are read
    // at the late sample, not at the block (callbacks due after the block may run first). They are declared below: the interval that calls this
    // is started after them, keep it so.
    if (lag >= loopBlockedMs) {
      const roundMs = inRound ? Date.now() - lastStart : null;
      host.logger.warn('the event loop was blocked', { event: 'server.loop.blocked', lagMs: Math.round(lag), inRound: inRound !== null, roundMs });
      void host
        .recordServerEvent({ kind: 'failure', name: 'server.loop.blocked', reason: 'loop-lag', inputs: { lagMs: Math.round(lag), blockedLoopMs: loopBlockedMs, inRound: inRound !== null, roundMs }, outcome: 'recorded' })
        .catch((e: unknown) => host.logger.warn('server.loop.blocked was not recorded', { error: (e as Error).message }));
    }
    const totals = cpuTotals();
    const dTotal = totals.total - prevTotals.total;
    if (dTotal > 0) load.cpu.push(Math.max(0, Math.min(100, (1 - (totals.idle - prevTotals.idle) / dTotal) * 100)));
    const proc = process.cpuUsage();
    const elapsedMs = at - prevAt;
    if (elapsedMs > 0) load.proc.push(Math.max(0, (((proc.user - prevProc.user) + (proc.system - prevProc.system)) / 1000 / elapsedMs / Math.max(1, cpus().length)) * 100));
    prevTotals = totals;
    prevProc = proc;
    prevAt = at;
    expectedAt = at + loadSampleMs;
    if (at - load.startMono >= loadWindowMs) void flushLoadWindow();
  };
  async function flushLoadWindow(): Promise<void> {
    const w = load;
    load = { start: Date.now(), startMono: performance.now(), cpu: [], lag: [], proc: [] };
    if (w.lag.length === 0) return;
    let headless: number | null = null;
    try {
      headless = (await host.dispatcher.status({})).activeRuns;
    } catch {
      headless = null;
    }
    const round = (n: number): number => Math.round(n * 10) / 10;
    await host.recordServerEvent({
      kind: 'action',
      name: 'server.load.window',
      reason: 'window',
      inputs: {
        windowStart: new Date(w.start).toISOString(),
        windowMs: Math.round(performance.now() - w.startMono),
        samples: w.lag.length,
        cpuPct: w.cpu.length ? { p95: round(percentileOf(w.cpu, 95) as number), max: round(Math.max(...w.cpu)) } : null,
        procCpuPct: w.proc.length ? round(w.proc.reduce((a, b) => a + b, 0) / w.proc.length) : null,
        rssMb: Math.round(process.memoryUsage().rss / 1_048_576),
        loopLagMs: { p95: round(percentileOf(w.lag, 95) as number), max: round(Math.max(...w.lag)) },
        diskQueue: null,
        headlessRuns: headless,
        tokenRatePct: null,
      },
      outcome: 'recorded',
    });
  }
  const loadTimer = setInterval(sampleLoad, loadSampleMs);
  loadTimer.unref();

  let stopping = false;
  let timer: NodeJS.Timeout | undefined;
  /** Between the end of a round and the timer of the next one. */
  let planning = false;
  let inRound: Promise<void> | null = null;
  let rerun = false;
  let lastStart = 0;
  let listener: ListeningServer | undefined;
  let httpListener: ListeningServer | undefined;
  let resolveStopped: () => void = () => {};
  const whenStopped = new Promise<void>((r) => {
    resolveStopped = r;
  });

  const runRound = (): Promise<void> => {
    if (inRound) {
      rerun = true;
      return inRound;
    }
    inRound = (async () => {
      lastStart = Date.now();
      let tickMs = 0;
      try {
        // The round time of the health signal is the time of the host round only (the same as the windows read back at start), not the backup job.
        const t0 = performance.now();
        try {
          await host.tick();
        } finally {
          tickMs = performance.now() - t0;
        }
        stats.lastRoundError = null;
        await backupJob.tick();
      } catch (e) {
        stats.roundErrors++;
        stats.lastRoundError = (e as Error).message;
        host.logger.warn('round failed', { error: (e as Error).message });
      } finally {
        const ms = Date.now() - lastStart;
        durations.push(ms);
        roundLog.push({ atMs: Date.now(), ms: Math.round(tickMs) });
        while (roundLog.length > 0 && Date.now() - (roundLog[0] as { atMs: number }).atMs > 3_600_000) roundLog.shift();
        if (durations.length > DURATIONS_KEPT) durations.shift();
        stats.rounds++;
        stats.lastRoundAt = new Date().toISOString();
        stats.lastRoundMs = ms;
        try {
          opts.onRoundDone?.();
        } catch {
          /* a test hook must not break the round loop */
        }
      }
    })().finally(() => {
      inRound = null;
    });
    return inRound;
  };

  const schedule = (delay: number): void => {
    if (stopping) return;
    clearTimeout(timer);
    timer = setTimeout(() => void loop(), Math.max(0, delay));
  };

  async function loop(): Promise<void> {
    if (stopping) return;
    await runRound();
    if (stopping) return;
    let busy = false;
    planning = true;
    try {
      const s = await host.dispatcher.status({});
      busy = s.activeRuns + s.running > 0 || (accepting && s.ready > 0);
    } catch {
      busy = false;
    }
    planning = false;
    const next = rerun ? minGap : busy ? Math.max(minGap, host.config.pollIntervalMs) : idleMs;
    rerun = false;
    schedule(next);
  }

  const wake = (): void => {
    if (stopping || preListen) return;
    // Also while the loop is still reading how busy the server is: it sets the next timer after that and would replace this one.
    if (inRound || planning) {
      rerun = true;
      return;
    }
    schedule(minGap - (Date.now() - lastStart));
  };

  let protection: { ok: boolean; reason?: string } | null = null;
  const healthRules = loadHealthRules(host.configDir, (m) => host.logger.warn(m, { event: 'server.config.invalid' }));
  const health = createHealthService(
    { host, configDir: host.configDir, rounds: () => roundLog, external: host.healthExternal, webStrings: () => readWebStrings(join(host.configDir, 'web-strings.json')), backupDisabled: () => (host.config.backup?.everyMinutes ?? 60) === 0, backupTarget: () => host.config.backup?.target ?? join(host.home, 'backups'), endpointProtection: () => protection },
    healthRules,
  );
  const credentials = openCredentialStore(home);
  // The server's secrets: the host read state/secrets.env first, then the environment (caller-identity.md).
  const secrets = host.secrets;
  const inproc = await host.openTransport('inproc');
  const own = (inproc.local as NonNullable<typeof inproc.local>)();
  const media = createServerMedia(host);
  const handlers: Handlers<typeof serverContract> = {
    ...media.handlers,
    async wake() {
      wake();
      return { ok: true as const };
    },
    async reloadConfig() {
      const r = await host.reloadConfig();
      return { ok: true as const, ...r };
    },
    async drain() {
      accepting = false;
      return { ok: true as const };
    },
    async stop() {
      setImmediate(() => void stop());
      return { ok: true as const };
    },
    async info(): Promise<ServerInfo> {
      return {
        pid: process.pid,
        version: appVersion(),
        startedAt,
        home,
        rounds: stats.rounds,
        roundErrors: stats.roundErrors,
        lastRoundAt: stats.lastRoundAt,
        lastRoundMs: stats.lastRoundMs,
        roundP95Ms: percentile(durations, 95),
        lastRoundError: stats.lastRoundError,
        draining: !accepting,
      };
    },
    ...reportHandlers(() => guardSource({ ledger: host.ledger, sessions: host.sessions, resources: host.resources, dispatcher: host.dispatcher, health: { report: () => health.report() } } as never, (what, cause) => host.logger.warn('report read failed', { event: 'server.report_read_failed', source: what, error: (cause as Error).message }))),
    ...overviewHandler(
      () => guardSource({ ledger: host.ledger, resources: host.resources } as never, (what, cause) => host.logger.warn('overview read failed', { event: 'server.overview_read_failed', source: what, error: (cause as Error).message })) as never,
      () => readOverviewSettings(host.configDir, (error) => host.logger.warn('overview.json could not be read; the company view shows nothing', { event: 'server.overview_settings_unreadable', error })),
    ),
    async reportAttach(req, ctx) {
      const by = principalString(ctx.principal);
      const r = await attachReport({ home, ledger: host.ledger, by }, req);
      host.logger.info('report attach', { event: 'server.report.attach', taskId: req.taskId, ok: r.ok, ...(r.ok ? { artifactId: r.artifactId, duplicate: r.duplicate, bytes: r.bytes } : { reason: r.reason }), by });
      return r;
    },
    async reportDocument(req) {
      return readReport({ home, ledger: host.ledger }, req);
    },
    async issueCredential(req, ctx) {
      const r = credentials.issue(ctx.principal, principalString(ctx.principal), { kind: req.kind, ...(req.subject !== undefined ? { subject: req.subject } : {}), ttlMin: req.ttlMin });
      if ('refusal' in r) {
        host.logger.warn('credential refused', { event: 'server.credential.refused', kind: req.kind, by: principalString(ctx.principal), refusal: r.refusal });
        return { ok: false as const, refusal: r.refusal };
      }
      const principal = principalString({ kind: r.row.kind, id: r.row.subject, credentialId: r.row.id });
      host.logger.info('credential issued', { event: 'server.credential.issued', id: r.row.id, principal, by: r.row.issuedBy });
      return { ok: true as const, id: r.row.id, token: r.token, principal, expiresAt: r.row.expiresAt };
    },
    async revokeCredential(req, ctx) {
      const r = credentials.revoke(ctx.principal, principalString(ctx.principal), req.id);
      if ('refusal' in r) return { ok: false as const, refusal: r.refusal };
      host.logger.info('credential revoked', { event: 'server.credential.revoked', id: req.id, by: principalString(ctx.principal) });
      return { ok: true as const };
    },
    async whoami(_req, ctx) {
      return { principal: principalString(ctx.principal), kind: ctx.principal.kind, proven: isProven(ctx.principal) };
    },
    async credentials(_req, ctx) {
      const me = principalString(ctx.principal);
      const all = ctx.principal.kind === 'user' || ctx.principal.kind === 'system';
      return credentials
        .list()
        .filter((r) => all || r.issuedBy === me)
        .map(({ tokenHash: _h, ...rest }) => rest);
    },
  };
  own.mount(serverContract, handlers);
  const healthHandlers: Handlers<typeof healthContract> = {
    report: () => health.report(),
    signal: ({ id }) => health.signal(id),
    observe: (req, ctx) => {
      if (!mayPutExternal(ctx.principal)) throw new ContractError('a run of a model reads the health report; it does not put measurements');
      return host.healthExternal.put({ ...req, at: req.at ?? new Date().toISOString() });
    },
    external: ({ prefix }) => host.healthExternal.list(prefix),
  };
  own.mount(healthContract, healthHandlers);

  // A local session's claim lives as long as the session calls the server (dual-execution.md, NOD 4): any call by its principal renews the lease, at most once
  // per 30 seconds per principal. The renewal never fails the call (fail open).
  const lastTouch = new Map<string, number>();
  const renewClaims = (ctx: { principal: Parameters<typeof principalString>[0] } | undefined): void => {
    if (!ctx) return;
    const kind = ctx.principal.kind;
    if (kind !== 'session' && kind !== 'declared') return;
    const who = principalString(ctx.principal);
    const now = Date.now();
    if (now - (lastTouch.get(who) ?? 0) < 30_000) return;
    lastTouch.set(who, now);
    if (lastTouch.size > 1000) for (const [k, t] of lastTouch) if (now - t >= 30_000) lastTouch.delete(k);
    void host.transport.call('sessions', 'touch', { claimedBy: who }, SYSTEM_CONTEXT).catch(() => {});
  };

  /** What the socket serves: the server's own module, and every module of the host, waking a round after a write. */
  const served: Transport = {
    async call(module, op, req, ctx) {
      if (module === 'server' || module === 'health') return own.call(module, op, req, ctx);
      renewClaims(ctx);
      const res = await host.transport.call(module, op, req, ctx);
      if ((module === 'ledger' && WRITE_OPS.has(op)) || (module === 'tracker' && TRACKER_WAKE_OPS.has(op))) wake();
      return res;
    },
  };

  /** A start that fails gives back what it holds: the load timer and the database lock. */
  const failStart = async (e: unknown): Promise<never> => {
    endStarting();
    clearInterval(loadTimer);
    await httpListener?.close();
    await listener?.close();
    await host.close();
    throw e;
  };
  // The http transport listens only when the placement file asks for it on this host. The entry is checked here, before the first
  // round and before any socket is open, so a wildcard address or a missing token stops the start with nothing yet changed.
  let httpPlan: HttpPlan | undefined;
  let httpKit: TransportKit | undefined;
  try {
    httpPlan = planHttpEntrance(host, opts, secrets.get);
    // The plugin is loaded here too, so a missing http plugin stops the start before the first round.
    if (httpPlan) httpKit = await host.openTransport('http');
  } catch (e) {
    return failStart(e);
  }
  const token = newServerToken();
  const endpoint = opts.endpoint ?? serverEndpoint(home);
  let kit: TransportKit;
  try {
    kit = await host.openTransport('socket');
  } catch (e) {
    return failStart(e);
  }
  if (!kit.listen) return failStart(new ContractError('the socket transport cannot listen'));

  // Re-attach to runs left by an earlier server before anyone can talk to us (no new run is started in this round: see preListen).
  await runRound();
  try {
    listener = await kit.listen({ endpoint, token, credentials: (t) => credentials.lookup(t), explainRefusal: (t) => credentials.explain(t) }, served);
    if (httpPlan && httpKit) httpListener = await openHttpEntrance(host, httpPlan, httpKit, served, () => [...host.transport.mounted(), ...own.mounted()], (t) => credentials.lookup(t), media.http);
  } catch (e) {
    return failStart(e);
  }
  preListen = false;
  // We hold the database lock, so a server.json that is still here belongs to a server that is gone.
  const info: ServerInfoFile = { formatVersion: 1, pid: process.pid, endpoint, token, version: appVersion(), startedAt, home };
  protection = writeServerInfo(home, { pid: info.pid, endpoint, token, version: info.version, startedAt, home });
  if (!protection.ok) host.logger.warn('server.json could not be restricted to the current user; the token in it is readable by others', { event: 'server.file_protection_failed', reason: protection.reason });
  endStarting();
  schedule(minGap);
  // Not awaited: a slow or missing store must not hold the start.
  media.start(opts.mediaSweepIntervalMs ?? 24 * 60 * 60_000);
  const diskAlerter = createDiskAlerter({ ledger: host.ledger, stateFile: join(host.home, 'disk-alert-state.json'), settingsFile: join(host.configDir, 'notify.json'), logger: host.logger, t: makeTranslate(host.messages) });
  let evaluating = false;
  const evaluateHealth = async (): Promise<void> => {
    // One evaluation at a time: an overlapping tick would race on the stored state.
    if (evaluating) return;
    evaluating = true;
    try {
      const { report, changes } = await health.evaluateOnce();
      for (const c of changes) {
        const log = c.to === 'red' ? host.logger.error : c.to === 'yellow' ? host.logger.warn : host.logger.info;
        log.call(host.logger, 'health level changed', { event: 'health.level_changed', signal: c.id, from: c.from, to: c.to, reasons: c.reasons });
      }
      await diskAlerter.step(report, changes);
    } catch (e) {
      host.logger.warn('health evaluation failed', { event: 'health.evaluate_failed', error: (e as Error).message });
    } finally {
      evaluating = false;
    }
  };
  const healthTimer = setInterval(() => void evaluateHealth(), opts.healthIntervalMs ?? 60_000);
  healthTimer.unref();
  // STOPGAP (see disk-collector.ts): measures the disks of linked machines until the resident runner sends them.
  const diskCollector = startDiskCollector({ host, rules: () => healthRules, intervalMs: opts.diskCollectIntervalMs ?? 15 * 60_000 });
  // The disk of this machine is measured by the server itself (disk-local.ts), no stopgap.
  const localDisk = startLocalDiskMeter({ host, rules: () => healthRules, intervalMs: opts.diskCollectIntervalMs === undefined ? 5 * 60_000 : opts.diskCollectIntervalMs === 0 ? 0 : Math.min(opts.diskCollectIntervalMs, 5 * 60_000) });

  // M18: push a message to the user when a question opens or a task finishes. Off unless notify.json enables it and the channel secrets are in the environment.
  let notifyTimer: NodeJS.Timeout | undefined;
  let notifyRun: Promise<unknown> = Promise.resolve();
  // The M18 stop-gap and the 6.3 notify module never run at once (docs/architecture/notify-migration.md step 1): a channel with events wins.
  // A configured channel with events turns the stop-gap off even while it cannot open, so the two never tell the same event.
  const moduleTells = host.notify.tells;
  const notifySettings = moduleTells ? undefined : loadNotifySettings(join(host.configDir, 'notify.json'));
  if (moduleTells && existsSync(join(host.configDir, 'notify.json'))) host.logger.warn('the Telegram stop-gap of notify.json is off: a channel in channels/ sends the notifications (the diskAlert setting of the file still applies)', { event: 'server.notify.stopgap_off' });
  if (notifySettings) {
    const token = secrets.get(notifySettings.channel.tokenEnv);
    const chatId = secrets.get(notifySettings.channel.chatIdEnv);
    if (!token || !chatId) host.logger.warn('notifications are enabled but the channel secrets are not in the secrets file or the environment', { event: 'notify.no_secrets' });
    else {
      const notifier = createNotifier({ ledger: host.ledger, channel: telegramChannel({ token, chatId, apiBase: notifySettings.channel.apiBase }), stateFile: join(host.home, 'notify-state.json'), settings: notifySettings, t: makeTranslate(readWebStrings(join(host.configDir, 'web-strings.json'))), logger: host.logger });
      let busy = false;
      notifyTimer = setInterval(() => {
        if (busy) return;
        busy = true;
        notifyRun = notifier.poll().catch((e) => host.logger.warn('notification poll failed', { event: 'notify.poll_failed', error: (e as Error).message.slice(0, 200) })).finally(() => { busy = false; });
      }, 15_000);
      notifyTimer.unref();
    }
  }

  async function stop(): Promise<void> {
    if (stopping) return whenStopped;
    stopping = true;
    clearTimeout(timer);
    clearInterval(healthTimer);
    clearInterval(loadTimer);
    if (notifyTimer) clearInterval(notifyTimer);
    try {
      await notifyRun;
      await diskCollector.stop();
      await localDisk.stop();
      await inRound;
      await backupJob.idle();
      await httpListener?.close();
      await listener?.close();
      await media.stop();
      // A clean stop keeps what the open windows hold.
      try {
        await flushLoadWindow();
        await host.flushRounds();
      } catch (e) {
        host.logger.warn('writing the open windows at stop failed', { error: (e as Error).message });
      }
      writeExitMarker(home, process.pid, Date.now());
    } finally {
      removeServerInfo(home, process.pid);
      await host.close();
      resolveStopped();
    }
  }

  return {
    info,
    host,
    backupJob,
    evaluateHealth,
    roundNow: () => runRound(),
    recentRounds: () => roundLog.map((r) => ({ ...r })),
    stop,
    whenStopped,
  };
}

/** The page text of the reader's language: a JSON object {english text: translation} in the config folder. A missing or broken file means English (the page never fails over it). */
function readWebStrings(file: string): Record<string, string> {
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}
