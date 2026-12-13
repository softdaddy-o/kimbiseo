import type { Clock, CollectionSchema, ContractClient, InboxView, JudgmentEngine, JudgmentEntry, JudgmentLookup, JudgmentSiteName, ProfileBody, ProviderCatalogEntry, RunSpec, RunView, Storage, ThreadView, TraceInput, WaitView } from '@kimbiseo/contracts';
import { stepText } from '@kimbiseo/contracts';

/** The failure details that say a judgment run itself ran and failed (timeout, gone, ended badly) begin with this; taken from the writer so the check follows the wording. */
const JUDGMENT_RUN_PREFIX = stepText('judgment-not-ended', { subject: '' }).trimEnd();
import type { ledgerContract, sessionsContract, tokensContract } from '@kimbiseo/contracts';
import { iso, isHumanActor, sleep } from '@kimbiseo/contracts';
import { applySiteActions, recentCountOf, recentFor, runJudgment } from './judgment.js';
import type { JudgmentProfile, RunJudgmentDeps, SiteFacts } from './judgment.js';
import { resolvePersona } from './persona.js';
import { cancellableAfterFailedStart } from './reconcile.js';
import type { PersonaSettings } from './persona.js';

// ---- The judgment batch (roadmap CH2b-2): wake, minimum interval, daily cap, one judgment run, actions applied by code -------------

/** One row per judgment run that was started: when, at which site and how it ended. The minimum interval and the daily cap are read from it, so a restart forgets nothing. */
/** The most open milestones of one project, and of all projects, that the inbox bundle offers to J1 (the prompt must not grow with the ledger). */
export const MILESTONES_PER_PROJECT = 5;
export const MILESTONES_TOTAL = 60;

export const judgmentLogSchema: CollectionSchema = { name: 'judgment_log', kind: 'log', fields: { at: { type: 'timestamp' }, site: { type: 'string' }, outcome: { type: 'string' }, detail: { type: 'string', nullable: true } } };

/** The newest thread entry of each task that J2 has handled (`id` is the task id); the row `*since` holds the time the batch first ran, so history from before it is never interpreted. */
export const judgmentCursorSchema: CollectionSchema = { name: 'judgment_cursor', fields: { seq: { type: 'int' }, updatedAt: { type: 'timestamp' } } };

export const judgmentSchema: CollectionSchema[] = [judgmentLogSchema, judgmentCursorSchema];

/** Defaults. The documents give 10 minutes for the wait site J3 only; the user sites have no stated values, so these are the code defaults (settings `judgmentMinGapSec`, `judgmentDailyMax`). */
export const JUDGMENT_DEFAULTS = { clarifyExpireHours: 72, minGapSec: 10, dailyMax: 200, threadScanMs: 5_000, pollMs: 500, maxAttempts: 3, maxRunFailures: 6, backoffBaseSec: 60, backoffMaxSec: 1800, prepareTimeoutMs: 30_000, waitMinGapMin: 10, waitDailyMax: 48 } as const;

export interface JudgmentBatchOptions {
  /** The loaded judgment engines. Looked up at every wake, so a plugin that is switched off stops the batch and entries stay `new`. */
  engines: () => JudgmentLookup;
  /** Which engine to ask. Default: the first one the lookup lists. */
  engineId?: string;
  /** A read-only folder handed to the run as its working folder. */
  sandboxDir: string;
  persona?: PersonaSettings;
  /** Seconds between the start of one judgment run and the next. Default 10. */
  minGapSec?: number;
  /** Judgment runs in 24 hours. Default 200. When it is reached the entries stay `new` until the oldest run is a day old. */
  dailyMax?: number;
  /** How often J2 looks at the task threads. Default 5 seconds. */
  threadScanMs?: number;
  pollMs?: number;
  prepareTimeoutMs?: number;
  /** Judgment runs that may be started for one entry (one inbox entry or one thread comment) before it is given up. Default 3. */
  maxAttempts?: number;
  /** Judgment runs that were started and then failed (did not end, ended with no result) that one entry may cause before it is given up; they cost tokens, so an outage of the engine alone never counts. Default 6. */
  maxRunFailures?: number;
  /** Seconds to wait after the first attempt on an entry; doubles for each further one. Default 60. */
  backoffBaseSec?: number;
  /** The longest wait between two attempts on one entry, in seconds. Default 1800. */
  backoffMaxSec?: number;
  /** Hours after which a `clarifying` entry with no follow-up from its author is closed by code (`clarify-expired`). Default 72 (core 4.3). */
  clarifyExpireHours?: number;
  /** Minutes between the start of one wait-site (J3) run and the next (`judgmentMinGapMin`, core-schema 5.6 step 5). Default 10. */
  waitMinGapMin?: number;
  /** J3 runs in 24 hours (`judgmentDailyMax`), counted apart from the user sites so background waits never use their cap. Default 48. */
  waitDailyMax?: number;
}

interface Deps {
  ledger: ContractClient<typeof ledgerContract>;
  sessions: ContractClient<typeof sessionsContract>;
  tokens: ContractClient<typeof tokensContract>;
  storage: Storage;
  clock: Clock;
  opts: JudgmentBatchOptions;
  profile: ProfileBody | undefined;
  providers: () => ProviderCatalogEntry[];
  pickProvider: (profile: ProfileBody) => { fit: ProviderCatalogEntry[] };
  trace: (t: Omit<TraceInput, 'component' | 'actor'>) => Promise<unknown>;
  say: (line: string) => void;
}

/** Id prefix of the row in `judgment_cursor` that marks an inbox entry whose judgment was stopped (seq 1 = stopped, 0 = cleared). */
const STOP_PREFIX = 'gaveup:inbox:';
/** Id prefix of the row in `judgment_cursor` that holds, per judgment wait, the sequence of the last `wait.judgment-queued` event J3 has handled. */
const WAIT_PREFIX = 'wait:';
const TERMINAL: RunView['status'][] = ['ended', 'lost', 'cancelled'];
const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN_STATES = ['backlog', 'ready', 'running', 'waiting', 'held'] as const;

type Candidate =
  | { site: 'inbox'; key: string; by: string; channel: string; rows: InboxView[] }
  | { site: 'thread'; key: string; taskId: string; entry: ThreadView }
  | { site: 'spec'; key: string; owner: SpecDraftView }
  | { site: 'wait'; key: string; wait: WaitView; queuedSeq: number; queuedAt: string };

/** One owner whose specification a J4 run may draft or split (`ledger.specDrafts`). */
type SpecDraftView = Awaited<ReturnType<ContractClient<typeof ledgerContract>['specDrafts']>>[number];

export interface JudgmentBatch {
  /** One look at the ledger. Starts at most one judgment run, in the background; never throws. */
  tick(): Promise<void>;
  /** Resolves when no judgment run is in flight (tests and `drain`). */
  idle(): Promise<void>;
}

export function createJudgmentBatch(d: Deps): JudgmentBatch {
  const { ledger, sessions, storage, clock, opts } = d;
  const minGapMs = (opts.minGapSec ?? JUDGMENT_DEFAULTS.minGapSec) * 1000;
  const dailyMax = opts.dailyMax ?? JUDGMENT_DEFAULTS.dailyMax;
  const scanMs = opts.threadScanMs ?? JUDGMENT_DEFAULTS.threadScanMs;
  const pollMs = opts.pollMs ?? JUDGMENT_DEFAULTS.pollMs;

  let inflight: Promise<void> | null = null;
  let loaded = false;
  /** Start times (ms) of the judgment runs of the last 48 hours, from the log. */
  let starts: number[] = [];
  /** Start times (ms) per wake key, from the last 48 hours of the log: every try on one entry, for the backoff. */
  const runs = new Map<string, number[]>();
  /** Per wake key: the tries that ended with a content failure (a reply that could not be used). Only these count against `maxAttempts`. */
  const content = new Map<string, number[]>();
  /** Per wake key: the tries whose run was started and then failed. They use tokens, so they have their own, larger limit. */
  const runFails = new Map<string, number[]>();
  /** When a judgment run (for any entry) last ended with a result: the proof that the provider works. A run that fails counts against its entry only if this is newer than the entry's previous try. */
  let lastRunOkMs = 0;
  /** When a capped entry (see `isCapped`) was last asked: one probe per backoffMaxSec in all. */
  let lastProbeMs = 0;
  /** Per wake key: the tries in which a provider run was really started (they cost tokens; an engine that fails before that costs nothing). */
  const heavy = new Map<string, number[]>();
  /** Inbox entries whose judgment was stopped (all attempts used). They stay `new` and visible; the marker keeps them out of the candidates. */
  const stopped = new Set<string>();
  let since: number | null = null;
  let lastScanMs = 0;
  let lastDeferred = '';
  let counter = 0;
  const cursors = new Map<string, number>();
  /** Per judgment wait: the sequence of the last queue event J3 handled (`judgment_cursor` rows `wait:<waitId>`). */
  const waitHandled = new Map<string, number>();
  /** Start times (ms) of the J3 runs, for their own minimum interval. */
  let waitStarts: number[] = [];
  const waitGapMs = (opts.waitMinGapMin ?? JUDGMENT_DEFAULTS.waitMinGapMin) * 60_000;
  const waitDailyMax = opts.waitDailyMax ?? JUDGMENT_DEFAULTS.waitDailyMax;

  async function load(): Promise<void> {
    if (loaded) return;
    // Only the last 48 hours matter (the daily cap and the attempts on an entry); older rows are never read.
    const from = iso(new Date(clock.now().getTime() - 2 * DAY_MS));
    const rows = await storage.transaction((tx) => tx.find('judgment_log', { where: { at: { gte: from } }, orderBy: [{ field: 'seq' }], limit: 100_000 }));
    for (const r of rows) {
      const t = Date.parse(r.at as string);
      if (!Number.isFinite(t)) continue;
      const key = typeof r.detail === 'string' ? r.detail : null;
      if (r.outcome === 'started') {
        starts.push(t);
        if (r.site === 'wait') waitStarts.push(t);
        if (key) runs.set(key, [...(runs.get(key) ?? []), t]);
      } else if (r.outcome === 'attempt' && key) content.set(key, [...(content.get(key) ?? []), t]);
      else if (r.outcome === 'heavy' && key) heavy.set(key, [...(heavy.get(key) ?? []), t]);
      else if (r.outcome === 'probe') lastProbeMs = Math.max(lastProbeMs, t);
      else if (r.outcome === 'runok') lastRunOkMs = Math.max(lastRunOkMs, t);
      else if (r.outcome === 'runfail' && key) runFails.set(key, [...(runFails.get(key) ?? []), t]);
      else if (r.outcome === 'reset' && key) {
        runs.delete(key);
        content.delete(key);
        runFails.delete(key);
        heavy.delete(key);
      }
    }
    const cur = await storage.transaction((tx) => tx.find('judgment_cursor', {}));
    for (const r of cur) {
      if (r.id === '*since') since = Date.parse(r.updatedAt as string);
      else if ((r.id as string).startsWith(STOP_PREFIX)) {
        if (r.seq === 1) stopped.add((r.id as string).slice(STOP_PREFIX.length));
      } else if ((r.id as string).startsWith(WAIT_PREFIX)) waitHandled.set((r.id as string).slice(WAIT_PREFIX.length), r.seq as number);
      else cursors.set(r.id as string, r.seq as number);
    }
    if (since === null) {
      since = clock.now().getTime();
      await storage.transaction((tx) => tx.insert('judgment_cursor', { id: '*since', seq: 0, updatedAt: iso(clock.now()) }));
    }
    loaded = true;
  }

  async function setCursor(taskId: string, seq: number): Promise<void> {
    cursors.set(taskId, seq);
    await storage.transaction(async (tx) => {
      const patch = { seq, updatedAt: iso(clock.now()) };
      if (!(await tx.update('judgment_cursor', taskId, patch))) await tx.insert('judgment_cursor', { id: taskId, ...patch });
    });
  }

  // ---- what wakes a run ----------------------------------------------------------------------------------------------------

  /** What stops an entry from being asked now: it waits out a backoff, or it has used all its attempts. A failure of the engine or the run (an outage) only waits; it uses no attempt. */
  function standing(key: string, nowMs: number): 'ready' | 'backoff' | 'given-up' {
    if ((content.get(key)?.length ?? 0) >= (opts.maxAttempts ?? JUDGMENT_DEFAULTS.maxAttempts)) return 'given-up';
    if ((runFails.get(key)?.length ?? 0) >= (opts.maxRunFailures ?? JUDGMENT_DEFAULTS.maxRunFailures)) return 'given-up';
    const tries = runs.get(key) ?? [];
    if (tries.length === 0) return 'ready';
    const wait = Math.min((opts.backoffMaxSec ?? JUDGMENT_DEFAULTS.backoffMaxSec) * 1000, (opts.backoffBaseSec ?? JUDGMENT_DEFAULTS.backoffBaseSec) * 1000 * 2 ** (tries.length - 1));
    if (nowMs - Math.max(...tries) < wait) return 'backoff';
    // An entry that keeps failing with no proof against it (no run has ended with a result since its last try) is a probe: only one such entry is asked per `backoffMaxSec` in all, however many there are, so a long outage or poison entries never use more than 48 runs a day. When a probe ends with a result, the proof is newer than the others' last tries and they go back to the normal backoff.
    if (isCapped(key, nowMs) && nowMs - lastProbeMs < wait) return 'backoff';
    return 'ready';
  }
  function isCapped(key: string, nowMs: number): boolean {
    const tries = runs.get(key) ?? [];
    const many = (heavy.get(key)?.length ?? 0) > (opts.maxAttempts ?? JUDGMENT_DEFAULTS.maxAttempts) + (opts.maxRunFailures ?? JUDGMENT_DEFAULTS.maxRunFailures);
    return many && !(Math.min(lastRunOkMs, nowMs) > Math.max(0, ...tries));
  }
  const givenUp = new Set<string>();
  async function giveUpTrace(c: Candidate): Promise<void> {
    if (givenUp.has(c.key)) return;
    givenUp.add(c.key);
    await d.trace({ kind: 'failure', name: 'dispatcher.judgment.failed', reason: 'attempts-used', inputs: { site: c.site, key: c.key, attempts: content.get(c.key)?.length ?? 0, runFailures: runFails.get(c.key)?.length ?? 0 }, outcome: 'given-up', correlationId: `wake:${c.key}` } as never);
  }

  async function setStop(inboxId: string, on: boolean): Promise<void> {
    const id = `${STOP_PREFIX}${inboxId}`;
    if (on) stopped.add(inboxId);
    else stopped.delete(inboxId);
    await storage.transaction(async (tx) => {
      const patch = { seq: on ? 1 : 0, updatedAt: iso(clock.now()) };
      if (!(await tx.update('judgment_cursor', id, patch))) await tx.insert('judgment_cursor', { id, ...patch });
      if (!on) await tx.append('judgment_log', { at: iso(clock.now()), site: 'inbox', outcome: 'reset', detail: `inbox:${inboxId}` });
    });
    if (!on) {
      runs.delete(`inbox:${inboxId}`);
      content.delete(`inbox:${inboxId}`);
      runFails.delete(`inbox:${inboxId}`);
      heavy.delete(`inbox:${inboxId}`);
    }
  }

  /** The oldest `new` entry that may be asked now. An entry that used all its attempts stays `new` (so `ledger.inbox_age` keeps counting it) with a stop marker, and is not asked again until its author writes again. */
  async function inboxCandidate(nowMs: number): Promise<Candidate | null> {
    // Stopped entries stay in the answer, so the window grows with them and they never crowd out the others.
    const rows = await ledger.inbox({ statuses: ['new', 'clarifying'], limit: Math.min(1000, 200 + stopped.size) });
    // New input from the same author wakes a stopped entry again.
    for (const r of rows) {
      if (!stopped.has(r.id)) continue;
      if (rows.some((o) => o.status === 'new' && !stopped.has(o.id) && o.by === r.by && o.channel === r.channel && o.at > r.at)) await setStop(r.id, false);
    }
    const live = rows.filter((r) => !stopped.has(r.id));
    let probe: Candidate | null = null;
    for (const first of live.filter((r) => r.status === 'new')) {
      const key = `inbox:${first.id}`;
      const st = standing(key, nowMs);
      if (st === 'backoff') continue;
      const mine = live.filter((r) => r.by === first.by && r.channel === first.channel);
      const cand: Candidate = { site: 'inbox', key, by: first.by, channel: first.channel, rows: mine };
      if (st === 'given-up') {
        await setStop(first.id, true);
        await giveUpTrace(cand);
        continue;
      }
      if (!isCapped(key, nowMs)) return cand;
      if (!probe || lastTryOf(key) < lastTryOf(probe.key)) probe = cand; // a capped entry is a probe: the one tried longest ago
    }
    return probe;
  }
  const lastTryOf = (key: string): number => Math.max(0, ...(runs.get(key) ?? []));
  const betterThan = (a: Candidate, b: Candidate | null, nowMs: number): boolean => {
    if (!b) return true;
    const ca = isCapped(a.key, nowMs);
    const cb = isCapped(b.key, nowMs);
    if (ca !== cb) return !ca;
    return ca ? lastTryOf(a.key) < lastTryOf(b.key) : false;
  };

  async function threadCandidate(nowMs: number): Promise<Candidate | null> {
    if (nowMs - lastScanMs < scanMs) return null;
    lastScanMs = nowMs;
    const sinceIso = iso(new Date(since ?? 0));
    let best: { taskId: string; entry: ThreadView } | null = null;
    for (const task of await ledger.find({ states: [...OPEN_STATES], limit: 200 })) {
      let after = cursors.get(task.id) ?? 0;
      // Only what is after the cursor is read, page by page. What cannot wake J2 (notes, system entries, comments from before the batch) moves the cursor on.
      scan: for (;;) {
        const rows = await ledger.thread({ taskId: task.id, afterSeq: after, limit: 50 });
        for (const e of rows) {
          if (!isHumanActor(e.by) || e.kind !== 'comment' || e.at < sinceIso) {
            after = e.seq;
            continue;
          }
          const key = `thread:${e.seq}`;
          const st = standing(key, nowMs);
          if (st === 'given-up') {
            after = e.seq;
            await giveUpTrace({ site: 'thread', key, taskId: task.id, entry: e });
            continue;
          }
          if (st === 'ready') {
            const cand: Candidate = { site: 'thread', key, taskId: task.id, entry: e };
            const cur: Candidate | null = best ? { site: 'thread', key: `thread:${best.entry.seq}`, taskId: best.taskId, entry: best.entry } : null;
            const capped = isCapped(key, nowMs);
            if (!cur || betterThan(cand, cur, nowMs) || (capped === isCapped(cur.key, nowMs) && !capped && e.at < best!.entry.at)) best = { taskId: task.id, entry: e };
          }
          break scan; // the oldest comment still to be handled is enough; a task in backoff waits
        }
        if (rows.length < 50) break;
      }
      if (after !== (cursors.get(task.id) ?? 0)) await setCursor(task.id, after);
    }
    return best ? { site: 'thread', key: `thread:${best.entry.seq}`, taskId: best.taskId, entry: best.entry } : null;
  }

  async function setWaitHandled(waitId: string, seq: number): Promise<void> {
    waitHandled.set(waitId, seq);
    const id = `${WAIT_PREFIX}${waitId}`;
    await storage.transaction(async (tx) => {
      const patch = { seq, updatedAt: iso(clock.now()) };
      if (!(await tx.update('judgment_cursor', id, patch))) await tx.insert('judgment_cursor', { id, ...patch });
    });
  }

  /** The newest `wait.judgment-queued` event of each wait (read from the ledger events, the source; rebuilt from them after a restart). */
  const queued = new Map<string, { seq: number; at: string; taskId: string }>();
  let queueSeq = 0;
  async function readQueued(): Promise<void> {
    for (;;) {
      const page = await ledger.events({ afterSeq: queueSeq, limit: 1000 });
      for (const e of page) {
        queueSeq = e.seq;
        const id = (e.payload as { waitId?: unknown } | null)?.waitId;
        if (e.type === 'wait.judgment-queued' && typeof id === 'string') queued.set(id, { seq: e.seq, at: e.at, taskId: e.taskId });
      }
      if (page.length < 1000) return;
    }
  }

  /**
   * J3 (core-extensions 4.17, core-schema 5.2): the oldest judgment wait that the ledger queued at its `until` and J3 has not handled since.
   * Only an open wait of kind `judgment` on a `waiting` task is asked; anything else is marked handled. An entry that used its attempts is
   * passed over: the wait stays open, the ledger queues it again at its next `until`, and at `escalateAfter` code asks the user (V13e).
   */
  async function waitCandidate(nowMs: number): Promise<Candidate | null> {
    await readQueued();
    const pending = [...queued.entries()].filter(([id, q]) => q.seq > (waitHandled.get(id) ?? 0)).sort((a, b) => a[1].seq - b[1].seq);
    let probe: Candidate | null = null;
    for (const [waitId, q] of pending) {
      const key = `wait:${waitId}:${q.seq}`;
      // The wake key names the task (`task:<id>`), so the wait is read with its task, not from a capped list of all open waits.
      const w = (await ledger.waits({ taskId: q.taskId, open: true, limit: 5 })).find((x) => x.id === waitId);
      const task = w ? await ledger.get({ id: w.taskId }) : null;
      if (!w || w.kind !== 'judgment' || !task || task.state !== 'waiting') {
        await setWaitHandled(waitId, q.seq);
        queued.delete(waitId);
        continue;
      }
      const st = standing(key, nowMs);
      if (st === 'backoff') continue;
      const cand: Candidate = { site: 'wait', key, wait: w, queuedSeq: q.seq, queuedAt: q.at };
      if (st === 'given-up') {
        await setWaitHandled(waitId, q.seq);
        await giveUpTrace(cand);
        continue;
      }
      if (!isCapped(key, nowMs)) return cand;
      if (!probe || lastTryOf(key) < lastTryOf(probe.key)) probe = cand;
    }
    return probe;
  }

  /** J4 (SP1b): the first owner whose specification is a draft that nobody has asked about yet. It has the lowest priority: it runs only when no entry waits at J1 or J2. */
  async function specCandidate(nowMs: number): Promise<Candidate | null> {
    for (const owner of await ledger.specDrafts({ limit: 20 })) {
      const key = `spec:${owner.ownerKind}:${owner.ownerId}:${owner.specRev}:${owner.splitRequested ? 'split' : 'draft'}`;
      if (standing(key, nowMs) !== 'ready' || isCapped(key, nowMs)) continue;
      return { site: 'spec', key, owner };
    }
    return null;
  }

  // ---- the run -------------------------------------------------------------------------------------------------------------

  async function gate(nowMs: number, site: Candidate['site']): Promise<string | null> {
    // J3 has its own daily cap and longer interval (`judgmentDailyMax`, `judgmentMinGapMin`); the user sites count only their own runs.
    if (site === 'wait') {
      if (waitStarts.filter((t) => nowMs - t < DAY_MS).length >= waitDailyMax) return 'wait-daily-cap';
      if (waitStarts.length > 0 && nowMs - Math.max(...waitStarts) < waitGapMs) return 'wait-min-gap';
    } else {
      const waitSet = new Set(waitStarts);
      const day = starts.filter((t) => nowMs - t < DAY_MS && !waitSet.has(t));
      if (day.length >= dailyMax) return 'daily-cap';
    }
    const last = starts.length > 0 ? Math.max(...starts) : null;
    if (last !== null && nowMs - last < minGapMs) return 'min-gap';
    return null;
  }

  function entriesOf(c: Candidate): JudgmentEntry[] {
    if (c.site === 'inbox') return c.rows.map((r) => ({ id: r.id, by: r.by, text: r.text, at: r.at, taskId: null, status: r.status }));
    if (c.site === 'spec') return [{ id: `${c.owner.ownerKind}:${c.owner.ownerId}`, by: 'code', text: c.owner.title, at: iso(clock.now()), taskId: null }];
    if (c.site === 'wait') return [{ id: `wait:${c.wait.id}`, by: 'code', text: String((c.wait.on as { question?: unknown }).question ?? c.wait.label), at: c.queuedAt, taskId: c.wait.taskId }];
    return [{ id: `thread:${c.entry.seq}`, by: c.entry.by, text: c.entry.text, at: c.entry.at, taskId: c.taskId }];
  }

  async function bundleOf(c: Candidate): Promise<{ context: Record<string, unknown>; facts: SiteFacts }> {
    if (c.site === 'spec') {
      const o = c.owner;
      return {
        context: { specOwners: [{ ownerKind: o.ownerKind, ownerId: o.ownerId, title: o.title, specRev: o.specRev, spec: o.spec ?? {}, missing: o.missing, risk: o.risk, questionsUsed: o.questionsUsed, splitRequested: o.splitRequested }] },
        facts: { projects: [], openTaskIds: [], entryIds: [], specOwners: [{ ownerKind: o.ownerKind, ownerId: o.ownerId, specRev: o.specRev, splitRequested: o.splitRequested }] },
      };
    }
    if (c.site === 'wait') {
      const w = c.wait;
      const task = await ledger.get({ id: w.taskId });
      const thread = [...(await ledger.thread({ taskId: w.taskId, limit: 10, order: 'desc' }))].reverse();
      return {
        context: {
          wait: { id: w.id, question: (w.on as { question?: unknown }).question ?? null, label: w.label, createdAt: w.createdAt, until: w.until, escalateAfter: w.escalateAfter, extendCount: w.extendCount, now: iso(clock.now()) },
          task: task ? { id: task.id, state: task.state, title: task.title, nextStep: task.nextStep, blockedBy: task.blockedBy } : null,
          lastThread: thread.map((e) => ({ by: e.by, kind: e.kind, text: e.text, at: e.at })),
        },
        facts: { projects: [], openTaskIds: task ? [task.id] : [], entryIds: [`wait:${w.id}`], openWaitIds: [w.id] },
      };
    }
    if (c.site === 'inbox') {
      const projects = (await ledger.projects({})).map((p) => p.id);
      // The open milestones the model may name in `create` (a task of a milestone is light): the same ids are the facts the answer is checked against.
      const milestones: Array<{ id: string; title: string; project: string }> = [];
      // The list is capped so a ledger with many milestones does not grow the prompt: per project the active ones first, then the next open ones in
      // order, at most MILESTONES_PER_PROJECT, and at most MILESTONES_TOTAL in all. The total is filled round-robin (one from each project in turn),
      // so the projects that come later in the list are not dropped by the earlier ones.
      const ranked: Array<Array<{ id: string; title: string; project: string }>> = [];
      for (const p of projects) {
        const open = (await ledger.milestones({ projectId: p })).filter((m) => m.status !== 'done' && m.status !== 'dropped');
        const first = [...open.filter((m) => m.status === 'active'), ...open.filter((m) => m.status !== 'active')].slice(0, MILESTONES_PER_PROJECT);
        ranked.push(first.map((m) => {
          const title = (m.goal as { title?: unknown } | null)?.title;
          return { id: m.id, title: typeof title === 'string' ? title : m.id, project: p };
        }));
      }
      for (let round = 0; round < MILESTONES_PER_PROJECT && milestones.length < MILESTONES_TOTAL; round++) {
        for (const list of ranked) {
          const m = list[round];
          if (m && milestones.length < MILESTONES_TOTAL) milestones.push(m);
        }
      }
      const open = await ledger.find({ states: [...OPEN_STATES], limit: 50 });
      const recent = await recentFor(ledger, c.by, c.channel, recentCountOf(opts.persona));
      const asks = await ledger.asks({ status: 'open', limit: 50 });
      return {
        context: {
          projects,
          milestones,
          openTasks: open.map((t) => ({ id: t.id, title: t.title, state: t.state, project: t.project })),
          openQuestions: asks.map((a) => ({ id: a.id, taskId: a.taskId, question: a.question })),
          recent,
        },
        facts: { projects, openTaskIds: open.map((t) => t.id), entryIds: c.rows.map((r) => r.id), milestones: milestones.map((m) => m.id) },
      };
    }
    const task = await ledger.get({ id: c.taskId });
    const asks = await ledger.asks({ taskId: c.taskId, status: 'open', limit: 50 });
    const thread = [...(await ledger.thread({ taskId: c.taskId, limit: 11, order: 'desc' }))].reverse();
    return {
      context: {
        task: task ? { id: task.id, state: task.state, rev: task.rev, title: task.title, nextStep: task.nextStep } : null,
        openQuestions: asks.map((a) => ({ id: a.id, question: a.question, options: a.options, recommend: a.recommend })),
        lastThread: thread.filter((e) => e.seq < c.entry.seq).slice(-10).map((e) => ({ by: e.by, kind: e.kind, text: e.text })),
      },
      facts: { projects: [], openTaskIds: task ? [task.id] : [], entryIds: [`thread:${c.entry.seq}`], openAskIds: asks.map((a) => a.id) },
    };
  }

  /** Runs one prepared judgment run through `sessions` and returns what the provider answered. */
  /** Asks tokens for the budget of one judgment run, the same gate as a work run (one source for the cost decision). */
  async function reserveBudget(profile: ProfileBody, runKey: string): Promise<{ provider: ProviderCatalogEntry; reservationId: string | null; account: string | null } | { denied: string } | null> {
    let denied: string | null = null;
    for (const provider of d.pickProvider(profile).fit) {
      const r = await d.tokens.reserve({ commandId: `reserve:${runKey}:${provider.id}`, runKey: `${runKey}:${provider.id}`, taskId: null, provider: provider.id, tier: 'small', estimate: profile.estimateTokens ?? 2000, model: profile.models?.[provider.id] ?? profile.model });
      if (r.allow) return { provider, reservationId: r.reservationId, account: r.account };
      denied = r.reasonCode; // the next provider may still have room
    }
    return denied === null ? null : { denied };
  }

  type Budget = { provider: ProviderCatalogEntry; reservationId: string | null; account: string | null };

  function executor(profile: ProfileBody, batchKey: string, first: { budget: Budget | null; ranOk: boolean; started: () => Promise<void> }): RunJudgmentDeps['execute'] {
    return async (spec: RunSpec) => {
      const runKey = `judgment:${batchKey}:${++counter}:${spec.runId}`;
      let budget = first.budget;
      first.budget = null;
      if (!budget) {
        const r = await reserveBudget(profile, runKey);
        if (!r) return { ok: false, reason: stepText('judgment-no-provider') };
        if ('denied' in r) return { ok: false, reason: stepText('judgment-budget-denied', { reason: String(r.denied) }) };
        budget = r;
      }
      const provider = budget.provider;
      const model = profile.models?.[provider.id] ?? spec.model;
      const reserved = await sessions.reserveRun({
        commandId: `run:${runKey}`,
        runKey,
        taskId: null,
        taskRev: 0,
        provider: provider.id,
        model,
        profile: 'judgment',
        account: budget.account,
        reservationId: budget.reservationId,
        attempt: 1,
        kind: 'judgment',
        workspace: null,
        spec: { ...spec, model, runId: 'assigned-by-sessions' },
      });
      await first.started();
      const started = await sessions.start({ commandId: `start:${runKey}`, runId: reserved.run.id });
      let run = started.run;
      if (!started.ok && run.status !== 'ended') {
        if (budget.reservationId) await d.tokens.release({ commandId: `release:${run.id}`, reservationId: budget.reservationId });
        if (cancellableAfterFailedStart(run.status)) await sessions.cancel({ commandId: `cancel:${run.id}`, runId: run.id, reason: 'start-failed' });
        return { ok: false, reason: stepText('judgment-start-failed', { reason: started.reason ?? 'unknown' }) };
      }
      const limit = clock.now().getTime() + (spec.timeoutSec + 60) * 1000;
      while (!TERMINAL.includes(run.status)) {
        if (clock.now().getTime() > limit) {
          await sessions.cancel({ commandId: `cancel:${run.id}`, runId: run.id, reason: 'judgment-timeout' });
          if (budget.reservationId) await d.tokens.release({ commandId: `release:${run.id}`, reservationId: budget.reservationId });
          return { ok: false, reason: stepText('judgment-timeout') };
        }
        await sleep(pollMs);
        const r = await sessions.refresh({ runId: run.id });
        if (!r.run) return { ok: false, reason: stepText('judgment-gone') };
        run = r.run;
      }
      // Usage is recorded for every judgment run that ended, as for a work run; a run that did not end gives its reservation back.
      if (run.status === 'ended') {
        await d.tokens.record({ commandId: `usage:${run.id}`, runId: run.id, taskId: null, reservationId: run.reservationId, provider: run.provider, model: run.model, account: run.account ?? 'default', usage: run.usage ? { input: run.usage.input, cachedInput: run.usage.cachedInput, output: run.usage.output, ...(run.usage.costUsd !== undefined ? { costUsd: run.usage.costUsd } : {}) } : null });
      } else if (run.reservationId) {
        await d.tokens.release({ commandId: `release:${run.id}`, reservationId: run.reservationId });
      }
      const result = run.result as { text?: string; summary?: string; reason?: string; detail?: string } | null;
      if (run.status !== 'ended' || !result || run.outcome !== 'result') return { ok: false, reason: stepText('judgment-not-ended', { subject: run.status, reason: result?.reason || undefined }) };
      first.ranOk = true;
      return { ok: true, output: result.text && result.text.trim() !== '' ? result.text : (result.summary ?? '') };
    };
  }

  async function runOne(c: Candidate, engine: JudgmentEngine, profile: ProfileBody, budget: Budget | null): Promise<void> {
    const first = {
      budget,
      ranOk: false,
      started: async () => {
        await storage.transaction((tx) => tx.append('judgment_log', { at: iso(clock.now()), site: c.site, outcome: 'heavy', detail: c.key }));
        heavy.set(c.key, [...(heavy.get(c.key) ?? []), clock.now().getTime()]);
      },
    };
    const nowIso = iso(clock.now());
    const batchKey = `${c.key}:${nowIso}`;
    await storage.transaction((tx) => tx.append('judgment_log', { at: nowIso, site: c.site, outcome: 'started', detail: c.key }));
    starts.push(clock.now().getTime());
    if (c.site === 'wait') waitStarts.push(clock.now().getTime());
    // The proof must be newer than the previous try on this entry, or, for a first try, than the arrival of the entry.
    const arrived = Date.parse(c.site === 'thread' ? c.entry.at : c.site === 'wait' ? c.queuedAt : c.site === 'spec' ? iso(clock.now()) : (c.rows.find((r) => `inbox:${r.id}` === c.key)?.at ?? ''));
    if (isCapped(c.key, clock.now().getTime())) {
      lastProbeMs = clock.now().getTime();
      await storage.transaction((tx) => tx.append('judgment_log', { at: iso(clock.now()), site: c.site, outcome: 'probe', detail: c.key }));
    }
    const previousTry = Math.max(Number.isFinite(arrived) ? arrived : 0, ...(runs.get(c.key) ?? []));
    runs.set(c.key, [...(runs.get(c.key) ?? []), clock.now().getTime()]);
    /** A try counts against the attempts only when the answer could not be used (a content failure). An outage of the engine or the run only makes the entry wait (backoff). */
    const countAttempt = async (kind: 'attempt' | 'runfail' = 'attempt'): Promise<void> => {
      await storage.transaction((tx) => tx.append('judgment_log', { at: iso(clock.now()), site: c.site, outcome: kind, detail: c.key }));
      const into = kind === 'attempt' ? content : runFails;
      into.set(c.key, [...(into.get(c.key) ?? []), clock.now().getTime()]);
      if (c.site === 'inbox' && standing(c.key, clock.now().getTime()) === 'given-up') {
        await setStop(c.key.slice('inbox:'.length), true);
        await giveUpTrace(c);
      }
    };
    const outcome = (kind: 'decision' | 'action' | 'failure', name: string, reason: string, inputs: Record<string, unknown>, out: string) =>
      d.trace({ kind, name, reason, inputs: { site: c.site, key: c.key, ...inputs }, outcome: out, correlationId: `wake:${c.key}` } as never);
    try {
      const { context, facts } = await bundleOf(c);
      const judgmentProfile: JudgmentProfile = {
        model: profile.model,
        ...(profile.effort ? { effort: profile.effort } : {}),
        timeoutSec: profile.timeoutSec,
        guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [], ...(profile.guards ?? {}) },
        ...(profile.startBudget ? { startBudget: profile.startBudget } : {}),
      };
      let n = 0;
      const out = await runJudgment(
        { engine, execute: executor(profile, batchKey, first), profile: judgmentProfile, newRunId: () => `judgment-${batchKey}-${++n}`, sandboxDir: opts.sandboxDir, ...(opts.prepareTimeoutMs ? { prepareTimeoutMs: opts.prepareTimeoutMs } : {}) },
        { site: c.site as JudgmentSiteName, persona: resolvePersona(c.site, opts.persona), bundle: { entries: entriesOf(c), context }, resultSchema: {} },
        facts,
      );
      if (first.ranOk) {
        lastRunOkMs = clock.now().getTime();
        await storage.transaction((tx) => tx.append('judgment_log', { at: iso(clock.now()), site: c.site, outcome: 'runok', detail: c.key }));
      }
      if (!out.ok) {
        // The code default of the site: nothing changes. The entry stays `new` and `ledger.inbox_age` grows.
        await outcome('failure', 'dispatcher.judgment.failed', out.reason, { detail: out.detail, tries: out.tries }, 'unchanged');
        d.say(`judgment for ${c.key} failed (${out.reason}); the entry stays as it is`);
        if (out.reason === 'invalid-reply') await countAttempt();
        // A run that failed counts against its entry only when the provider has worked since the previous try on it (another entry's run ended with a result). Without that proof it is an outage: the entry only waits.
        else if (out.reason === 'run-failed' && out.detail.startsWith(JUDGMENT_RUN_PREFIX) && Math.min(lastRunOkMs, clock.now().getTime()) > previousTry) await countAttempt('runfail');
        return;
      }
      const results = await applySiteActions(ledger, { commandId: `judgment:${batchKey}`, site: c.site, runId: null, actions: out.result.actions as Array<Record<string, unknown> & { op: string }> });
      const rejected = results.filter((r) => !r.ok).length;
      const refused = results.length > 0 && rejected === results.length;
      // A reply of which every action was refused is a content failure: the entry (or the comment) is asked again after the wait and the cursor stays. An empty reply is a decision of J2 (nothing to do), but for J1 it leaves the entry `new`, so it counts there.
      if (refused || (results.length === 0 && c.site !== 'thread')) await countAttempt();
      if (c.site === 'thread' && !refused) await setCursor(c.taskId, c.entry.seq);
      // J3: one decision per queueing. An empty or refused reply is a content failure and the wait is asked again after the backoff.
      if (c.site === 'wait' && !refused && results.length > 0) await setWaitHandled(c.wait.id, c.queuedSeq);
      await outcome('action', 'dispatcher.judgment.applied', out.result.summary.slice(0, 200), { actions: results.length, rejected, tries: out.tries }, rejected === 0 ? 'applied' : 'partial');
    } catch (e) {
      await outcome('failure', 'dispatcher.judgment.failed', 'error', { detail: (e as Error).message }, 'unchanged').catch(() => {});
    } finally {
      if (first.budget?.reservationId) await d.tokens.release({ commandId: `release:judgment:${batchKey}`, reservationId: first.budget.reservationId }).catch(() => {});
    }
  }

  /** Closes, by code and with no judgment run, a `clarifying` entry that got no follow-up from its author within `clarifyExpireHours`. */
  let lastExpiryMs = 0;
  /** When each entry was asked its question: read from the ledger events `inbox.clarifying` (the source), cached here, rebuilt from the events after a restart. */
  const clarifiedAt = new Map<string, number>();
  let eventSeq = 0;
  async function readClarified(): Promise<void> {
    for (;;) {
      const page = await ledger.events({ afterSeq: eventSeq, limit: 1000 });
      for (const e of page) {
        eventSeq = e.seq;
        const id = (e.payload as { inboxId?: unknown } | null)?.inboxId;
        if (e.type === 'inbox.clarifying' && typeof id === 'string') clarifiedAt.set(id, Date.parse(e.at));
      }
      if (page.length < 1000) return;
    }
  }
  async function expireClarifying(nowMs: number): Promise<void> {
    if (nowMs - lastExpiryMs < scanMs) return;
    lastExpiryMs = nowMs;
    const limitMs = (opts.clarifyExpireHours ?? JUDGMENT_DEFAULTS.clarifyExpireHours) * 60 * 60 * 1000;
    const rows = await ledger.inbox({ statuses: ['new', 'clarifying'], limit: 1000 });
    const open = rows.filter((r) => r.status === 'clarifying');
    if (open.some((r) => !clarifiedAt.has(r.id))) await readClarified();
    for (const r of open) {
      // The age counts from the question, not from the time the entry was written (a late judgment must not shorten the time to answer).
      const asked = clarifiedAt.get(r.id) ?? Date.parse(r.at);
      if (nowMs - asked < limitMs) continue;
      // A later entry of the same author is the follow-up that J1 reads together with this one: not expired.
      if (rows.some((o) => o.status === 'new' && o.by === r.by && o.channel === r.channel && o.at > r.at)) continue;
      const res = await applySiteActions(ledger, { commandId: `clarify-expired:${r.id}`, site: 'inbox', runId: null, actions: [{ op: 'drop', inboxId: r.id, reason: 'clarify-expired', reply: 'I did not hear back, so I closed this one. Send it again if you still want it.' }] });
      if (res[0]?.ok) await d.trace({ kind: 'action', name: 'dispatcher.judgment.applied', reason: 'clarify-expired', inputs: { site: 'inbox', key: `inbox:${r.id}` }, outcome: 'applied', correlationId: `wake:inbox:${r.id}` } as never);
    }
  }

  async function tick(): Promise<void> {
    try {
      await expireClarifying(clock.now().getTime()).catch((e) => d.say(`clarify expiry: ${(e as Error).message}`));
      if (inflight || !d.profile) return;
      await load();
      // A judgment run this process does not know (the server restarted while it ran) is cancelled: its entries are still `new` and are asked again.
      for (const r of await sessions.active({})) {
        if (r.kind === 'judgment') await sessions.cancel({ commandId: `cancel:${r.id}`, runId: r.id, reason: 'orphan-judgment-run' });
      }
      const nowMs = clock.now().getTime();
      // An entry that is not a probe goes first; among probes the one tried longest ago, so a poison entry cannot starve the others.
      const inbox = await inboxCandidate(nowMs);
      let c: Candidate | null = inbox;
      if (!inbox || isCapped(inbox.key, nowMs)) {
        const thread = await threadCandidate(nowMs);
        if (thread && betterThan(thread, inbox, nowMs)) c = thread;
      }
      // J3 comes after the user sites; J4 has the lowest priority: it is asked only when no entry waits at J1, J2 or J3.
      if (!c) c = await waitCandidate(nowMs);
      // A J3 entry held back by its own interval or cap does not hold back J4.
      if (c?.site === 'wait' && (await gate(nowMs, 'wait'))) {
        const spec = await specCandidate(nowMs);
        if (spec && !(await gate(nowMs, 'spec'))) c = spec;
      }
      if (!c) c = await specCandidate(nowMs);
      if (!c) return;
      const why = await gate(nowMs, c.site);
      if (why) {
        // Said once per reason and wake, so a waiting entry does not write an event every round.
        const mark = `${why}:${c.key}`;
        if (mark !== lastDeferred) {
          lastDeferred = mark;
          await d.trace({ kind: 'decision', name: 'dispatcher.judgment.deferred', reason: why, inputs: { site: c.site, key: c.key, minGapSec: minGapMs / 1000, dailyMax }, outcome: 'deferred' } as never);
        }
        return;
      }
      const lookup = opts.engines();
      const id = opts.engineId ?? lookup.list()[0]?.id;
      const engine = id ? lookup.get(id) : undefined;
      if (!engine) {
        if (lastDeferred !== `no-engine:${c.key}`) {
          lastDeferred = `no-engine:${c.key}`;
          await d.trace({ kind: 'decision', name: 'dispatcher.judgment.deferred', reason: 'no-judgment-plugin', inputs: { site: c.site, key: c.key }, outcome: 'deferred' } as never);
        }
        return;
      }
      const profile = d.profile;
      let budget: Budget | null = null;
      if (engine.capabilities.llm) {
        const r = await reserveBudget(profile, `judgment:${c.key}:${nowMs}`);
        if (r && 'denied' in r) {
          // The same gate as work: when the account has no room the entry waits and no attempt is used.
          const mark = `budget:${r.denied}:${c.key}`;
          if (mark !== lastDeferred) {
            lastDeferred = mark;
            await d.trace({ kind: 'decision', name: 'dispatcher.judgment.deferred', reason: `budget-${r.denied}`, inputs: { site: c.site, key: c.key }, outcome: 'deferred' } as never);
          }
          return;
        }
        budget = r;
      }
      lastDeferred = '';
      inflight = runOne(c, engine, profile, budget).finally(() => {
        inflight = null;
      });
    } catch (e) {
      d.say(`judgment batch: ${(e as Error).message}`);
    }
  }

  return {
    tick,
    idle: async () => {
      while (inflight) await inflight;
    },
  };
}
