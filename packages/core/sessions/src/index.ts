import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADOPT_UNVERSIONED, SCHEMA_VERSIONS, FORMAT_VERSIONS, checkVersion, ensureSchema, sessionsContract as sessionsContractDef } from '@kimbiseo/contracts';
import type {
  Clock,
  CollectionSchema,
  Handlers,
  IdFactory,
  Logger,
  ParsedRun,
  Provider,
  ProviderLookup,
  Rec,
  Storage,
  Tx,
  TraceInput,
} from '@kimbiseo/contracts';
import {
  ACTIVE_RUN_STATUSES,
  createOutbox,
  findNodeProcessesByCommandLine,
  iso,
  killTree,
  newId,
  nullLogger,
  pidExists,
  processStartTime,
  START_TOLERANCE_MS,
  processState,
  sleep,
  systemClock,
  traceOutboxSchema,
} from '@kimbiseo/contracts';
import type { RunView, sessionsContract } from '@kimbiseo/contracts';
import { ExecutableNotFound, resolveExecutable } from './exe.js';

export { resolveExecutable, ExecutableNotFound } from './exe.js';

export const sessionsSchema: CollectionSchema[] = [
  {
    name: 'runs',
    fields: {
      taskId: { type: 'string', nullable: true },
      taskRev: { type: 'int' },
      runKey: { type: 'string' },
      kind: { type: 'string', enum: ['work', 'judgment'] },
      status: { type: 'string', enum: ['reserved', 'launching', 'running', 'ended', 'lost', 'cancelled'] },
      provider: { type: 'string' },
      model: { type: 'string' },
      profile: { type: 'string' },
      account: { type: 'string', nullable: true },
      reservationId: { type: 'string', nullable: true },
      runDir: { type: 'string' },
      spec: { type: 'json' },
      pid: { type: 'int', nullable: true },
      childPid: { type: 'int', nullable: true },
      bornAt: { type: 'timestamp', nullable: true },
      childBornAt: { type: 'timestamp', nullable: true },
      attempt: { type: 'int' },
      outcome: { type: 'string', nullable: true, enum: ['result', 'next', 'wait', 'ask', 'fail', 'invalid', 'policy'] },
      result: { type: 'json', nullable: true },
      usage: { type: 'json', nullable: true },
      modelsUsed: { type: 'json' },
      sessionId: { type: 'string', nullable: true },
      reservedAt: { type: 'timestamp' },
      startedAt: { type: 'timestamp', nullable: true },
      heartbeatAt: { type: 'timestamp', nullable: true },
      endedAt: { type: 'timestamp', nullable: true },
    },
    unique: [['runKey']],
    indexes: [['status'], ['taskId']],
  },
  { name: 'commands', fields: { result: { type: 'json' }, at: { type: 'timestamp' } } },
  traceOutboxSchema,
];

export interface SessionsOptions {
  storage: Storage;
  providers: ProviderLookup;
  /** Folder that holds one sub-folder per run. */
  runRoot: string;
  clock?: Clock;
  ids?: IdFactory;
  logger?: Logger;
  /** How long `start` waits for the wrapper's receipt. */
  receiptTimeoutMs?: number;
  /** Override the wrapper script (defaults to the one next to this file). */
  wrapperPath?: string;
}

interface RunRow extends Rec {
  id: string;
  status: RunView['status'];
}

const toView = (r: Rec): RunView => {
  const { spec: _spec, ...rest } = r;
  return rest as unknown as RunView;
};

/**
 * Reads a run file. A missing `formatVersion` is an older file and is read as it is. A file of a newer version
 * (written by a newer wrapper or server) is not interpreted: it reads as absent here, and `refreshRow` leaves such a
 * run as it is (unknown) instead of judging it lost, so it is never started again on a guess.
 */
/** True when the file exists and is a run file of a version this program cannot interpret (newer, or not a version at all). */
function isUnreadableVersion(path: string): boolean {
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
    if (!doc || typeof doc !== 'object') return false;
    const status = checkVersion(doc.formatVersion, FORMAT_VERSIONS.runFile).status;
    return status === 'newer' || status === 'invalid';
  } catch {
    return false;
  }
}

function readJson<T>(path: string): T | null {
  try {
    const doc = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> | null;
    const status = doc && typeof doc === 'object' ? checkVersion(doc.formatVersion, FORMAT_VERSIONS.runFile).status : 'current';
    if (status === 'newer' || status === 'invalid') return null;
    return doc as T;
  } catch {
    return null;
  }
}

function firstLine(text: string, max: number): string {
  const line = text.trim().split(/\r?\n/)[0] ?? '';
  return line.length > max ? line.slice(0, max - 1) + '…' : line;
}

interface ExitFile {
  code: number | null;
  signal: string | null;
  endedAt: string;
  timedOut: boolean;
  error?: string;
}

export async function createSessions(opts: SessionsOptions): Promise<{ handlers: Handlers<typeof sessionsContract> }> {
  const { storage, providers, runRoot } = opts;
  const clock = opts.clock ?? systemClock;
  const ids = opts.ids ?? newId;
  const logger = opts.logger ?? nullLogger;
  const receiptTimeoutMs = opts.receiptTimeoutMs ?? 30_000;
  const wrapperPath = opts.wrapperPath ?? fileURLToPath(new URL('./wrapper.js', import.meta.url));
  await storage.define(sessionsSchema);
  await ensureSchema({ storage: storage, namespace: 'sessions', migrations: [ADOPT_UNVERSIONED], current: SCHEMA_VERSIONS.sessions!, appVersion: sessionsContractDef.version, now: () => clock.now() });
  const outbox = createOutbox(storage, clock);

  const getRow = (id: string): Promise<RunRow | null> =>
    storage.transaction((tx) => tx.get('runs', id)) as Promise<RunRow | null>;

  /** Updates a run only while it is still in `expect` status, and records a trace event with the update. */
  async function advance(runId: string, expect: RunView['status'][], patch: Rec, trace?: TraceInput): Promise<RunRow | null> {
    return storage.transaction(async (tx: Tx) => {
      const row = (await tx.get('runs', runId)) as RunRow | null;
      if (!row || !expect.includes(row.status)) return null;
      await tx.update('runs', runId, patch, { status: row.status });
      if (trace) await outbox.record(tx, trace);
      return { ...row, ...patch } as RunRow;
    });
  }

  const traceFor = (row: Rec, t: Omit<TraceInput, 'component' | 'actor' | 'taskId' | 'runId'> & { actor?: string }): TraceInput => ({
    component: 'sessions',
    actor: t.actor ?? 'sessions',
    taskId: (row.taskId as string | null) ?? null,
    runId: row.id as string,
    ...t,
  });

  interface Receipt {
    wrapperPid: number;
    childPid: number | null;
    /** The wrapper's own estimate of its start time. */
    wrapperBornAt?: string | null;
    childBornAt?: string | null;
    startedAt?: string;
  }

  function readReceipt(runDir: string): Receipt | null {
    return readJson(join(runDir, 'receipt.json'));
  }

  const validIso = (v: string | null | undefined): string | null => (v && Number.isFinite(Date.parse(v)) ? iso(new Date(Date.parse(v))) : null);

  /**
   * Checks a claimed start time (from the receipt) against the OS reading of that pid.
   * 'match' and 'unverified' keep the claim; 'mismatch' means the pid now belongs to another process.
   */
  async function checkIdentity(pid: number, claimed: string | null): Promise<{ result: 'match' | 'mismatch' | 'unverified'; bornAt: string | null }> {
    const os = await processStartTime(pid);
    if (claimed === null) return { result: 'unverified', bornAt: os !== null ? iso(new Date(os)) : null };
    if (os === null) return { result: 'unverified', bornAt: claimed };
    return Math.abs(os - Date.parse(claimed)) <= START_TOLERANCE_MS ? { result: 'match', bornAt: claimed } : { result: 'mismatch', bornAt: claimed };
  }

  /**
   * Records the receipt on the run. The identity in the receipt (pid and the start time the wrapper reported)
   * is kept and only cross-checked with the OS: a pid that now has a different start time is not adopted, and a
   * start time is never replaced by whatever the pid looks like now or made up. With no evidence it stays null.
   * Returns null when the pid belongs to another process.
   */
  async function adoptReceipt(row: RunRow, receipt: Receipt, how: string, opts: { force?: boolean; trustOs?: boolean } = {}): Promise<RunRow | null> {
    const wrapper = await checkIdentity(receipt.wrapperPid, opts.trustOs ? null : validIso(receipt.wrapperBornAt));
    if (wrapper.result === 'mismatch' && !opts.force) return null;
    const child = receipt.childPid ? await checkIdentity(receipt.childPid, validIso(receipt.childBornAt)) : { result: 'unverified' as const, bornAt: null };
    const hb = heartbeatAt(row.runDir as string);
    return advance(
      row.id,
      ['launching', 'reserved'],
      { status: 'running', pid: receipt.wrapperPid, childPid: receipt.childPid, bornAt: wrapper.bornAt, childBornAt: child.bornAt, heartbeatAt: hb },
      traceFor(row, {
        kind: 'action',
        name: how === 'receipt' ? 'sessions.run.started' : 'sessions.run.adopted',
        reason: how,
        inputs: { wrapperPid: receipt.wrapperPid, childPid: receipt.childPid, provider: row.provider, model: row.model, bornAtKnown: wrapper.bornAt !== null, identity: wrapper.result },
        outcome: 'running',
      }),
    );
  }

  /**
   * Adopts a receipt whose start time disagrees with the OS only when the pid's command line names this run
   * (the wrapper's own estimate can be off on a loaded machine). Otherwise the pid belongs to another process.
   */
  async function adoptOrLost(row: RunRow, receipt: Receipt): Promise<{ row: RunRow | null; lost: boolean }> {
    const adopted = await adoptReceipt(row, receipt, 'receipt');
    if (adopted) return { row: adopted, lost: false };
    const found = await findNodeProcessesByCommandLine(row.id as string);
    if (found?.some((p) => p.pid === receipt.wrapperPid)) {
      const byCommandLine = await adoptReceipt(row, receipt, 'command-line', { trustOs: true });
      if (byCommandLine) return { row: byCommandLine, lost: false };
      return { row: (await getRow(row.id)) as RunRow, lost: false };
    }
    const lost = await markLost(row, 'receipt-pid-reused');
    return { row: lost ?? ((await getRow(row.id)) as RunRow), lost: true };
  }

  function heartbeatAt(runDir: string): string | null {
    try {
      return iso(statSync(join(runDir, 'heartbeat')).mtime);
    } catch {
      return null;
    }
  }

  /** The run finished (exit file present): parse, classify, write result.json and end the run. */
  async function finalize(row: RunRow, exit: ExitFile): Promise<RunRow | null> {
    const runDir = row.runDir as string;
    const provider = providers.get(row.provider as string) as Provider | undefined;
    let stdout = '';
    let stderr = '';
    try {
      stdout = readFileSync(join(runDir, 'stdout.jsonl'), 'utf8');
    } catch {
      // empty output
    }
    try {
      stderr = readFileSync(join(runDir, 'stderr.log'), 'utf8').slice(-4000);
    } catch {
      // no stderr
    }
    let parsed: ParsedRun | null = null;
    let parseError: string | null = null;
    try {
      if (!provider) throw new Error(`provider ${String(row.provider)} is not loaded`);
      parsed = provider.parse(stdout, stderr, exit.code ?? -1);
    } catch (e) {
      parseError = (e as Error).message;
    }

    let outcome: RunView['outcome'];
    let result: Rec;
    if (exit.timedOut) {
      outcome = 'fail';
      result = { reason: 'timeout', retryable: true, detail: `timed out after ${(row.spec as { timeoutSec: number }).timeoutSec}s` };
    } else if (exit.error) {
      outcome = 'fail';
      result = { reason: 'tool', retryable: false, detail: exit.error };
    } else if (parseError || !parsed) {
      outcome = 'invalid';
      result = { reason: 'other', retryable: true, detail: parseError ?? 'no parsed output' };
    } else if (parsed.error || exit.code !== 0) {
      const cls = provider!.classifyError(parsed, exit.code ?? -1);
      outcome = 'fail';
      const reason = cls.class === 'none' ? 'crash' : cls.class;
      result = {
        reason,
        retryable: reason !== 'auth' && reason !== 'tool',
        detail: parsed.error?.message ?? (stderr.trim().split(/\r?\n/).pop() || `exit code ${exit.code}`),
      };
    } else if (!parsed.text.trim()) {
      outcome = 'invalid';
      result = { reason: 'other', retryable: true, detail: 'provider returned no result text' };
    } else {
      outcome = 'result';
      result = { summary: firstLine(parsed.text, 300), text: parsed.text.slice(0, 20_000), artifact: join(runDir, 'result.json'), ack: 'auto' };
    }

    const usage = parsed?.usage ?? null;
    const doc = { formatVersion: FORMAT_VERSIONS.runFile, outcome, result, usage, sessionId: parsed?.sessionId ?? null, modelsUsed: parsed?.modelsUsed ?? [], exit };
    const tmp = join(runDir, 'result.json.tmp');
    writeFileSync(tmp, JSON.stringify(doc, null, 2));
    renameSync(tmp, join(runDir, 'result.json'));

    return advance(
      row.id,
      ['launching', 'running'],
      {
        status: 'ended',
        outcome,
        result,
        usage,
        modelsUsed: parsed?.modelsUsed ?? [],
        sessionId: parsed?.sessionId ?? null,
        endedAt: exit.endedAt,
        heartbeatAt: heartbeatAt(runDir),
      },
      traceFor(row, {
        kind: outcome === 'result' ? 'action' : 'failure',
        name: 'sessions.run.ended',
        reason: outcome === 'result' ? 'exit-file' : ((result.reason as string | undefined) ?? 'invalid'),
        inputs: { exitCode: exit.code, timedOut: exit.timedOut, usage, models: parsed?.modelsUsed ?? [] },
        outcome: outcome ?? null,
      }),
    );
  }

  async function markLost(row: RunRow, reason: string): Promise<RunRow | null> {
    return advance(
      row.id,
      ['reserved', 'launching', 'running'],
      { status: 'lost', outcome: null, endedAt: iso(clock.now()) },
      traceFor(row, { kind: 'failure', name: 'sessions.run.lost', reason, inputs: { pid: row.pid ?? null, childPid: row.childPid ?? null }, outcome: 'lost' }),
    );
  }

  const verifiedAt = new Map<string, number>();
  const IDENTITY_RECHECK_MS = 30_000;

  async function refreshRow(row: RunRow): Promise<RunRow> {
    if (!ACTIVE_RUN_STATUSES.includes(row.status)) return row;
    const runDir = row.runDir as string;

    if (row.status === 'reserved') return row;

    // A file written by a newer program cannot be read: the run's outcome is unknown, so it is neither finished nor lost nor retried.
    if (isUnreadableVersion(join(runDir, 'exit.json')) || isUnreadableVersion(join(runDir, 'receipt.json'))) {
      logger.warn('run file has a newer or invalid version; the run is left as it is', { event: 'sessions.run.unknown', runId: row.id });
      return row;
    }

    // 1. A finished run always wins: its exit file is the source of truth.
    const exit = readJson<ExitFile>(join(runDir, 'exit.json'));
    if (exit) {
      let cur = row;
      if (row.status === 'launching') {
        // The run finished before anybody recorded its receipt: record it first, so the run keeps the
        // pid and start times that the ledger's start transition needs.
        const receipt = readReceipt(runDir);
        // The run is over, so the pid is only a record: keep the receipt's identity even if it no longer matches.
        if (receipt) cur = (await adoptReceipt(row, receipt, 'receipt', { force: true })) ?? ((await getRow(row.id)) as RunRow);
      }
      return (await finalize(cur, exit)) ?? ((await getRow(row.id)) as RunRow);
    }

    // 2. Receipt: the wrapper is up.
    if (row.status === 'launching') {
      const receipt = readReceipt(runDir);
      if (receipt) {
        // A pid that does not match the receipt (and is not this run's wrapper by command line) is another process.
        return (await adoptOrLost(row, receipt)).row as RunRow;
      }
      const age = clock.now().getTime() - Date.parse(row.startedAt as string);
      if (age < receiptTimeoutMs) return row;
      // Past the receipt deadline: look for our wrapper by its command line before declaring it lost.
      const found = await findNodeProcessesByCommandLine(row.id as string);
      if (found === null) return row; // no evidence either way
      const mine = found[0];
      if (mine) return (await adoptReceipt(row, { wrapperPid: mine.pid, childPid: null, wrapperBornAt: mine.startedAt === null ? null : new Date(mine.startedAt).toISOString() }, 'command-line')) ?? ((await getRow(row.id)) as RunRow);
      return (await markLost(row, 'no-receipt')) ?? ((await getRow(row.id)) as RunRow);
    }

    // 3. Running: is the wrapper still the same live process?
    const pid = row.pid as number;
    const born = row.bornAt ? Date.parse(row.bornAt as string) : null;
    // Reading a start time starts a hidden PowerShell on Windows, so a verified identity is trusted for a while.
    const nowMs = Date.now();
    const trusted = born !== null && pidExists(pid) && nowMs - (verifiedAt.get(row.id) ?? 0) < IDENTITY_RECHECK_MS;
    const state = trusted ? 'alive' : await processState(pid, born);
    if (state === 'alive') {
      if (!trusted) verifiedAt.set(row.id, nowMs);
      const hb = heartbeatAt(runDir);
      if (hb && hb !== row.heartbeatAt) {
        await storage.transaction((tx) => tx.update('runs', row.id, { heartbeatAt: hb }, { status: 'running' }));
      }
      return row;
    }
    if (state === 'unknown') return row;

    // The wrapper is gone. The exit file may have been written an instant ago.
    const late = readJson<ExitFile>(join(runDir, 'exit.json'));
    if (late) return (await finalize(row, late)) ?? ((await getRow(row.id)) as RunRow);

    // The wrapper is gone. A surviving child of this run is judged by its recorded identity (pid + start time).
    const childPid = row.childPid as number | null;
    if (childPid) {
      const childBorn = row.childBornAt ? Date.parse(row.childBornAt as string) : null;
      const childState = await processState(childPid, childBorn);
      if (childState === 'unknown') return row; // cannot tell whether it is ours: wait, do not guess
      if (childState === 'alive') {
        const ageMs = clock.now().getTime() - Date.parse(row.startedAt as string);
        const timeoutMs = ((row.spec as { timeoutSec: number }).timeoutSec + 60) * 1000;
        if (ageMs < timeoutMs) return row; // child still working, wrapper gone: wait, do not guess
        killTree(childPid); // overdue orphan of our own run, identity verified, ended by pid only
      }
    }
    return (await markLost(row, 'wrapper-gone')) ?? ((await getRow(row.id)) as RunRow);
  }

  const handlers: Handlers<typeof sessionsContract> = {
    async reserveRun(req) {
      return storage.transaction(async (tx) => {
        const prev = await tx.get('commands', req.commandId);
        if (prev) return prev.result as never;
        const existing = await tx.find('runs', { where: { runKey: req.runKey }, limit: 1 });
        const at = iso(clock.now());
        let row: Rec;
        let created = false;
        if (existing[0]) row = existing[0];
        else {
          const id = ids();
          row = {
            id,
            taskId: req.taskId,
            taskRev: req.taskRev,
            runKey: req.runKey,
            kind: 'work',
            status: 'reserved',
            provider: req.provider,
            model: req.model,
            profile: req.profile,
            account: req.account,
            reservationId: req.reservationId,
            runDir: join(runRoot, id),
            spec: { ...req.spec, runId: id },
            pid: null,
            childPid: null,
            bornAt: null,
            childBornAt: null,
            attempt: req.attempt,
            outcome: null,
            result: null,
            usage: null,
            modelsUsed: [],
            sessionId: null,
            reservedAt: at,
            startedAt: null,
            heartbeatAt: null,
            endedAt: null,
          };
          await tx.insert('runs', row);
          created = true;
          await outbox.record(tx, traceFor(row, { kind: 'action', name: 'sessions.run.reserved', commandId: req.commandId, reason: 'reserved', inputs: { runKey: req.runKey, attempt: req.attempt, provider: req.provider, model: req.model }, outcome: 'reserved' }));
        }
        const result = { run: toView(row), created };
        await tx.insert('commands', { id: req.commandId, result, at });
        return result as never;
      });
    },

    async start({ commandId, runId }) {
      const row = await getRow(runId);
      if (!row) throw new Error(`no such run: ${runId}`);
      if (row.status !== 'reserved') return { ok: row.status === 'launching' || row.status === 'running', reason: `status-${row.status}`, run: toView(row) };
      const provider = providers.get(row.provider as string);
      if (!provider) {
        const lost = await markLost(row, 'provider-not-loaded');
        return { ok: false, reason: 'provider-not-loaded', run: toView((lost ?? row) as Rec) };
      }
      const spec = row.spec as Parameters<Provider['command']>[0];
      const runDir = row.runDir as string;
      let file: string;
      const cmd = provider.command(spec);
      try {
        file = resolveExecutable(cmd.file);
      } catch (e) {
        const lost = await markLost(row, e instanceof ExecutableNotFound ? 'executable-not-found' : 'resolve-failed');
        return { ok: false, reason: (e as Error).message, run: toView((lost ?? row) as Rec) };
      }
      mkdirSync(runDir, { recursive: true });
      mkdirSync(spec.cwd, { recursive: true });
      writeFileSync(
        join(runDir, 'spec.json'),
        JSON.stringify({ formatVersion: FORMAT_VERSIONS.runFile, file, args: cmd.args, env: cmd.env, cwd: spec.cwd, ...(cmd.stdin !== undefined ? { stdin: cmd.stdin } : {}), timeoutSec: spec.timeoutSec }),
      );

      const startedAt = iso(clock.now());
      const launching = await advance(runId, ['reserved'], { status: 'launching', startedAt });
      if (!launching) return { ok: false, reason: 'raced', run: toView(((await getRow(runId)) ?? row) as Rec) };

      let wrapperExited = false;
      const wrapper = spawn(process.execPath, [wrapperPath, '--run-id', runId, '--run-dir', runDir], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        cwd: runDir,
      });
      wrapper.once('exit', () => (wrapperExited = true));
      wrapper.once('error', () => (wrapperExited = true));
      wrapper.unref();

      const deadline = Date.now() + receiptTimeoutMs;
      let receipt = readReceipt(runDir);
      while (!receipt && Date.now() < deadline) {
        if (wrapperExited && existsSync(join(runDir, 'exit.json'))) break;
        await sleep(50);
        receipt = readReceipt(runDir);
      }
      if (receipt) {
        const { row: cur, lost } = await adoptOrLost(launching, receipt);
        if (lost) return { ok: false, reason: 'receipt-pid-reused', run: toView(cur as Rec) };
        logger.info('run started', { runId, pid: receipt.wrapperPid });
        // Another refresh may have moved the run on already; report what it is now.
        return { ok: cur?.status === 'running' || cur?.status === 'ended', reason: null, run: toView(cur as Rec) };
      }
      // No receipt: it may have failed instantly (exit file) or be lost; refresh decides from the evidence.
      const after = await refreshRow((await getRow(runId)) as RunRow);
      const exited = existsSync(join(runDir, 'exit.json'));
      return { ok: exited || after.status === 'running', reason: after.status === 'launching' ? 'no-receipt-yet' : null, run: toView(after) };
    },

    async refresh({ runId }) {
      const row = await getRow(runId);
      if (!row) return { run: null };
      return { run: toView(await refreshRow(row)) };
    },

    async cancel({ runId, reason }) {
      const row = await getRow(runId);
      if (!row) return { run: null };
      if (!ACTIVE_RUN_STATUSES.includes(row.status)) return { run: toView(row) };
      const runDir = row.runDir as string;
      // The marker makes a wrapper that is still starting (or whose pid we cannot verify) stop on its own.
      try {
        if (existsSync(runDir)) writeFileSync(join(runDir, 'cancel'), reason);
      } catch {
        // best effort: the pid checks below still apply
      }
      const pid = row.pid as number | null;
      if (pid) {
        // Only kill what is positively the recorded process (pid and start time agree).
        const born = row.bornAt ? Date.parse(row.bornAt as string) : null;
        const wrapperState = await processState(pid, born);
        if (wrapperState === 'alive') killTree(pid);
        else if (wrapperState === 'dead') {
          const childPid = row.childPid as number | null;
          const childBorn = row.childBornAt ? Date.parse(row.childBornAt as string) : null;
          if (childPid && (await processState(childPid, childBorn)) === 'alive') killTree(childPid);
        }
      } else {
        // No receipt yet: find the wrapper by its run id on the command line and end that tree by pid.
        const found = await findNodeProcessesByCommandLine(runId);
        for (const p of found ?? []) killTree(p.pid);
      }
      const cur = await advance(
        runId,
        ACTIVE_RUN_STATUSES,
        { status: 'cancelled', endedAt: iso(clock.now()) },
        traceFor(row, { kind: 'action', name: 'sessions.run.cancelled', reason, outcome: 'cancelled' }),
      );
      return { run: toView((cur ?? (await getRow(runId)) ?? row) as Rec) };
    },

    async get({ runId }) {
      const row = await getRow(runId);
      return row ? toView(row) : null;
    },

    async active() {
      const rows = await storage.transaction((tx) => tx.find('runs', { where: { status: { in: ACTIVE_RUN_STATUSES } }, orderBy: [{ field: 'reservedAt' }] }));
      return rows.map(toView);
    },

    async byTask({ taskId }) {
      const rows = await storage.transaction((tx) => tx.find('runs', { where: { taskId }, orderBy: [{ field: 'reservedAt' }] }));
      return rows.map(toView);
    },

    async traceOutbox({ afterSeq, limit }) {
      return (await outbox.read(afterSeq, limit)) as never;
    },
    async traceAck({ uptoSeq }) {
      return { removed: await outbox.ack(uptoSeq) };
    },
  };

  return { handlers };
}
