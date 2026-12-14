// The remote runner (core section 9). The pid and bornAt liveness decision only works on the machine that owns
// the process, so every machine that runs work for the server has one runner. It asks the server for runs, starts
// them with the local `sessions` module, decides locally whether they are alive, and reports the receipt,
// the heartbeat and the result. If the link to the server drops, local runs keep going and every report is
// retried until the server has it; the server holds those runs as `unknown` meanwhile and asserts nothing.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Clock, ContractClient, Logger, RunView, runnerContract, sessionsContract } from '@kimbiseo/contracts';
import { FORMAT_VERSIONS, checkVersion, iso, newId, nullLogger, systemClock } from '@kimbiseo/contracts';

export interface RunnerOptions {
  /** Who this runner is. The server writes it into `runs.host`. */
  runnerId: string;
  machineId: string;
  /** The server side, over any transport (the `http` transport in a real placement). */
  link: ContractClient<typeof runnerContract>;
  /** The local `sessions` module of this machine. */
  sessions: ContractClient<typeof sessionsContract>;
  clock?: Clock;
  logger?: Logger;
  /** Runs this runner keeps going at once. */
  maxConcurrent?: number;
  /** A running run whose heartbeat file is older than this is reported as `unknown`, never as dead (seconds). */
  staleSec?: number;
  /**
   * File where the runner keeps the runs whose result the server has not confirmed yet. After a restart those runs
   * are taken back even if they ended while the link was down. Without it that list lives in memory only.
   */
  stateFile?: string;
  /** Time between steps of `start()`. */
  pollMs?: number;
}

export interface StepReport {
  /** The server answered every call of this step. */
  linked: boolean;
  claimed: number;
  started: number;
  receipts: number;
  heartbeats: number;
  results: number;
  cancelled: number;
  tracking: number;
}

export interface Runner {
  /** One round of work. Safe to repeat. Never throws on a link error. */
  step(): Promise<StepReport>;
  /** Runs `step` every `pollMs` until `stop`. */
  start(): void;
  stop(): Promise<void>;
  /** Run ids the runner holds until the server has their result. */
  tracking(): string[];
}

const TERMINAL: ReadonlyArray<RunView['status']> = ['ended', 'lost', 'cancelled'];

export function createRunner(opts: RunnerOptions): Runner {
  const { link, sessions, runnerId, machineId } = opts;
  const clock = opts.clock ?? systemClock;
  const logger = opts.logger ?? nullLogger;
  const maxConcurrent = opts.maxConcurrent ?? 4;
  const staleMs = (opts.staleSec ?? 90) * 1000;
  const pollMs = opts.pollMs ?? 5000;

  /** Runs this runner is responsible for, with what the server already knows about each. */
  const tracked = new Map<string, { receipt: boolean }>();
  let adopted = false;
  let greeted = false;
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<unknown> = Promise.resolve();
  let stopped = true;
  let calls = 0;
  // Different for every start, so a command id never repeats after a restart (a server may answer a repeated id from its cache).
  const boot = newId();
  let persisted = '';
  let stateLocked = false;

  function loadState(): string[] {
    if (!opts.stateFile || !existsSync(opts.stateFile)) return [];
    try {
      const doc = JSON.parse(readFileSync(opts.stateFile, 'utf8')) as { formatVersion?: unknown; runs?: unknown };
      const v = checkVersion(doc.formatVersion, FORMAT_VERSIONS.runnerState).status;
      if (v === 'newer' || v === 'invalid') {
        // A newer program wrote this. Do not read it and do not overwrite it.
        stateLocked = true;
        logger.warn('runner state file has an unknown version; it is left alone', { file: opts.stateFile });
        return [];
      }
      return Array.isArray(doc.runs) ? doc.runs.filter((x): x is string => typeof x === 'string') : [];
    } catch (e) {
      logger.warn('runner state file could not be read', { file: opts.stateFile, message: (e as Error).message });
      return [];
    }
  }

  function saveState(): void {
    if (!opts.stateFile || stateLocked) return;
    const text = JSON.stringify({ formatVersion: FORMAT_VERSIONS.runnerState, runs: [...tracked.keys()].sort() }, null, 2) + '\n';
    if (text === persisted) return;
    try {
      mkdirSync(dirname(opts.stateFile), { recursive: true });
      const tmp = `${opts.stateFile}.tmp`;
      writeFileSync(tmp, text);
      renameSync(tmp, opts.stateFile);
      persisted = text;
    } catch (e) {
      logger.error('runner state file could not be written', { file: opts.stateFile, message: (e as Error).message });
    }
  }

  async function step(): Promise<StepReport> {
    const report: StepReport = { linked: true, claimed: 0, started: 0, receipts: 0, heartbeats: 0, results: 0, cancelled: 0, tracking: 0 };
    const down = (what: string, e: unknown) => {
      report.linked = false;
      logger.warn('runner link call failed', { what, message: (e as Error).message });
    };

    // After a restart the local module still knows the runs that were started before: take them back.
    if (!adopted) {
      for (const r of await sessions.active({})) tracked.set(r.id, { receipt: false });
      // Runs that ended while nobody could be told are not active any more, but the server still waits for them.
      for (const id of loadState()) if (!tracked.has(id)) tracked.set(id, { receipt: false });
      adopted = true;
    }

    if (!greeted) {
      try {
        await link.hello({ commandId: `hello:${runnerId}:${boot}:${++calls}`, runnerId, machineId });
        greeted = true;
      } catch (e) {
        down('hello', e);
      }
    }

    // Ask for work only while there is room, but always ask when there are cancellations to hear.
    let cancel: string[] = [];
    try {
      const room = Math.max(0, maxConcurrent - tracked.size);
      const answer = await link.claim({ commandId: `claim:${runnerId}:${boot}:${++calls}`, runnerId, max: room });
      cancel = answer.cancel;
      for (const a of room > 0 ? answer.assignments.slice(0, room) : []) {
        report.claimed++;
        try {
          const { run, refused } = await sessions.reserveRun({ ...a, commandId: `runner-reserve:${a.runKey}` });
          if (refused) {
            logger.warn('assignment refused', { runKey: a.runKey, reason: refused });
            continue;
          }
          const started = await sessions.start({ commandId: `runner-start:${run.id}`, runId: run.id });
          tracked.set(run.id, { receipt: false });
          if (started.ok) report.started++;
          else {
            logger.warn('run did not start', { runId: run.id, reason: started.reason });
            await sessions.cancel({ commandId: `runner-cancel:${run.id}`, runId: run.id, reason: started.reason ?? 'start failed' });
          }
        } catch (e) {
          logger.error('assignment failed', { runKey: a.runKey, message: (e as Error).message });
        }
      }
    } catch (e) {
      down('claim', e);
    }

    saveState(); // new assignments are on disk before anything else can go wrong

    for (const runId of cancel) {
      if (!tracked.has(runId)) continue;
      try {
        await sessions.cancel({ commandId: `runner-cancel:${runId}`, runId, reason: 'cancelled by the server' });
        report.cancelled++;
      } catch (e) {
        logger.error('cancel failed', { runId, message: (e as Error).message });
      }
    }

    for (const [runId, seen] of [...tracked]) {
      let view: RunView | null;
      try {
        view = (await sessions.refresh({ runId })).run;
      } catch (e) {
        logger.error('refresh failed', { runId, message: (e as Error).message });
        continue;
      }
      if (!view) {
        tracked.delete(runId);
        continue;
      }
      try {
        if (!seen.receipt && view.status !== 'reserved' && view.status !== 'launching' && view.status !== 'unknown') {
          await link.receipt({ commandId: `receipt:${runId}`, runnerId, run: view });
          seen.receipt = true;
          report.receipts++;
        }
        if (view.status === 'running') {
          const fresh = view.heartbeatAt !== null && clock.now().getTime() - Date.parse(view.heartbeatAt) <= staleMs;
          await link.heartbeat({ runnerId, runId, liveness: fresh ? 'alive' : 'unknown', at: iso(clock.now()) });
          report.heartbeats++;
        } else if (TERMINAL.includes(view.status)) {
          await link.result({ commandId: `result:${runId}`, runnerId, run: view });
          tracked.delete(runId);
          report.results++;
        }
      } catch (e) {
        down(`report ${runId}`, e);
      }
    }
    saveState();
    report.tracking = tracked.size;
    return report;
  }

  const serial = (): Promise<StepReport> => {
    const next = running.then(step, step);
    running = next.catch(() => undefined);
    return next;
  };

  const loop = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      serial()
        .catch((e: unknown) => logger.error('runner step failed', { message: (e as Error).message }))
        .finally(loop);
    }, pollMs);
  };

  return {
    step: serial,
    start() {
      if (!stopped) return;
      stopped = false;
      loop();
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      await running;
    },
    tracking: () => [...tracked.keys()],
  };
}
