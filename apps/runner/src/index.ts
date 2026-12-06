// The remote runner (core section 9). The pid and bornAt liveness decision only works on the machine that owns
// the process, so every machine that runs work for the server has one runner. It asks the server for runs, starts
// them with the local `sessions` module, decides locally whether they are alive, and reports the receipt,
// the heartbeat and the result. If the link to the server drops, local runs keep going and every report is
// retried until the server has it; the server holds those runs as `unknown` meanwhile and asserts nothing.
import type { Clock, ContractClient, Logger, RunView, runnerContract, sessionsContract } from '@kimbiseo/contracts';
import { iso, nullLogger, systemClock } from '@kimbiseo/contracts';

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

  async function step(): Promise<StepReport> {
    const report: StepReport = { linked: true, claimed: 0, started: 0, receipts: 0, heartbeats: 0, results: 0, cancelled: 0, tracking: 0 };
    const down = (what: string, e: unknown) => {
      report.linked = false;
      logger.warn('runner link call failed', { what, message: (e as Error).message });
    };

    // After a restart the local module still knows the runs that were started before: take them back.
    if (!adopted) {
      for (const r of await sessions.active({})) tracked.set(r.id, { receipt: false });
      adopted = true;
    }

    if (!greeted) {
      try {
        await link.hello({ commandId: `hello:${runnerId}:${++calls}`, runnerId, machineId });
        greeted = true;
      } catch (e) {
        down('hello', e);
      }
    }

    // Ask for work only while there is room, but always ask when there are cancellations to hear.
    let cancel: string[] = [];
    try {
      const room = Math.max(0, maxConcurrent - tracked.size);
      const answer = await link.claim({ commandId: `claim:${runnerId}:${++calls}`, runnerId, max: room });
      cancel = answer.cancel;
      for (const a of room > 0 ? answer.assignments.slice(0, room) : []) {
        report.claimed++;
        try {
          const { run } = await sessions.reserveRun({ ...a, commandId: `runner-reserve:${a.runKey}` });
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
        if (!seen.receipt && view.status !== 'reserved' && view.status !== 'launching') {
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
