import type { Clock, CollectionSchema, ContractClient, InboxView, JudgmentEngine, JudgmentEntry, JudgmentLookup, JudgmentSiteName, ProfileBody, ProviderCatalogEntry, RunSpec, RunView, Storage, ThreadView, TraceInput, WaitView } from '@kimbiseo/contracts';
import { pagesIn } from '@kimbiseo/contracts';
import { stepText } from '@kimbiseo/contracts';

/** The failure details that say a judgment run itself ran and failed (timeout, gone, ended badly) begin with this; taken from the writer so the check follows the wording. */
const JUDGMENT_RUN_PREFIX = stepText('judgment-not-ended', { subject: '' }).trimEnd();
import type { ledgerContract, sessionsContract, tokensContract } from '@kimbiseo/contracts';
import { iso, sleep } from '@kimbiseo/contracts';
import type { Audit, AuditQuestion, AuditRound } from './audit.js';
import { recentCountOf, recentFor, runJudgment, settleSite } from './judgment.js';
import type { JudgmentProfile, RunJudgmentDeps, SettleSiteRequest, SiteFacts } from './judgment.js';
import { resolvePersona } from './persona.js';
import { cancellableAfterFailedStart } from './reconcile.js';
import type { PersonaSettings } from './persona.js';

// ---- The judgment batch (roadmap CH2b-2): wake, minimum interval, daily cap, one judgment run, actions applied by code -------------

/** One row per judgment run that was started: when, at which site and how it ended. The minimum interval and the daily cap are read from it, so a restart forgets nothing. */
/** The most open milestones of one project, and of all projects, that the inbox bundle offers to J1 (the prompt must not grow with the ledger). */
export const MILESTONES_PER_PROJECT = 5;
export const MILESTONES_TOTAL = 60;

export const judgmentLogSchema: CollectionSchema = { name: 'judgment_log', kind: 'log', fields: { at: { type: 'timestamp' }, site: { type: 'string' }, outcome: { type: 'string' }, detail: { type: 'string', nullable: true } }, indexes: [['at'], ['outcome']] };

/** How far the dispatcher has read (never what was decided; that is `judgments` of the ledger): the row `*thread` is the entry of the thread log up to which every comment of the owner is handled, `wait:<id>` the last queue event of a judgment wait, and the row of a task its last handled comment, for an earlier version after a rollback. */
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
  /** The operational audit: asked last of all, when it says that a judgment is due. */
  audit?: Audit;
  /** The profile of the audit runs. Default: `profile`. */
  auditProfile?: ProfileBody | undefined;
  providers: () => ProviderCatalogEntry[];
  pickProvider: (profile: ProfileBody) => { fit: ProviderCatalogEntry[] };
  trace: (t: Omit<TraceInput, 'component' | 'actor'>) => Promise<unknown>;
  /** True when a run of up to this many seconds, started now, would be alive in the quiet hours of this machine (placement.md 2b). */
  quiet?: (timeoutSec: number) => boolean;
  say: (line: string) => void;
}

/** Id of the row in `judgment_cursor` with the one read position in the thread log. */
const THREAD_POSITION = '*thread';
/** Id of the row whose time is where the versions that read task by task begin: they pass over every comment before it. It moves with the position, so that after a rollback they go on from there, and back only to a comment that is still to be handled. */
const EARLIER_START = '*since';
/** Id prefix of the row in `judgment_cursor` with which earlier versions marked an inbox entry whose judgment was stopped (seq 1 = stopped, 0 = cleared). Read, and cleared, but not written any more. */
const STOP_PREFIX = 'gaveup:inbox:';
/** Id prefix of the row in `judgment_cursor` that holds, per judgment wait, the sequence of the last `wait.judgment-queued` event that need not be looked at again. */
const WAIT_PREFIX = 'wait:';
const TERMINAL: RunView['status'][] = ['ended', 'lost', 'cancelled'];
const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN_STATES = ['backlog', 'ready', 'running', 'waiting', 'held'] as const;

type Candidate =
  | { site: 'inbox'; key: string; by: string; channel: string; rows: InboxView[] }
  | { site: 'thread'; key: string; taskId: string; entry: ThreadView }
  | { site: 'spec'; key: string; owner: SpecDraftView }
  | { site: 'wait'; key: string; wait: WaitView; queuedAt: string }
  | { site: 'brief'; key: string; askId: string }
  | { site: 'audit'; key: string };

/** What J5 is given to read for one question (`ledger.briefReading`). */
type BriefReadingView = NonNullable<Awaited<ReturnType<ContractClient<typeof ledgerContract>['briefReading']>>>;

/** What the ledger gave a run to read about a task, as one snapshot (`ledger.claimJudgment`). */
type Claim = Extract<Awaited<ReturnType<ContractClient<typeof ledgerContract>['claimJudgment']>>, { ok: true }>;

/** One owner whose specification a J4 run may draft or split (`ledger.specDrafts`). */
type SpecDraftView = Awaited<ReturnType<ContractClient<typeof ledgerContract>['specDrafts']>>[number];

/**
 * The sites whose run gets an empty tool list, whatever the profile gives: what they need is in the prompt, and a replay of recorded inputs gave the same answers without the tools as often as with them (#2168).
 * The answers at the other sites differed a little more often, so those keep the tools of the profile.
 * What an empty list means is up to the provider: Claude gives no tool; Codex cannot start without its shell and stays in its read-only sandbox, where it can still read files.
 */
const SITES_WITHOUT_TOOLS: readonly string[] = ['inbox', 'spec'];

export interface JudgmentBatch {
  /** One look at the ledger. Starts at most one judgment run, in the background; never throws. */
  tick(): Promise<void>;
  /** Resolves when no judgment run is in flight (tests and `drain`). */
  idle(): Promise<void>;
  /** The read position in the thread log. */
  position(): Promise<number>;
  /** The newest run that the program refused to start inside the limits of a judgment; null when a run ended with a result since. */
  refused(): Promise<{ at: string; detail: string } | null>;
}

export function createJudgmentBatch(d: Deps): JudgmentBatch {
  const { ledger, sessions, storage, clock, opts } = d;
  const minGapMs = (opts.minGapSec ?? JUDGMENT_DEFAULTS.minGapSec) * 1000;
  const dailyMax = opts.dailyMax ?? JUDGMENT_DEFAULTS.dailyMax;
  const scanMs = opts.threadScanMs ?? JUDGMENT_DEFAULTS.threadScanMs;
  const pollMs = opts.pollMs ?? JUDGMENT_DEFAULTS.pollMs;

  const limits = { attempts: opts.maxAttempts ?? JUDGMENT_DEFAULTS.maxAttempts, runFailures: opts.maxRunFailures ?? JUDGMENT_DEFAULTS.maxRunFailures };

  let inflight: Promise<void> | null = null;
  let loaded = false;
  /** Start times (ms) of the judgment runs of the last 48 hours, from the log. */
  let starts: number[] = [];
  /** Start times (ms) per wake key, from the last 48 hours of the log: every try on one entry, for the backoff. */
  const runs = new Map<string, number[]>();
  /** When a judgment run (for any entry) last ended with a result: the proof that the provider works. A run that fails counts against its entry only if this is newer than the entry's previous try. */
  let lastRunOkMs = 0;
  /** The newest run that the program refused to start inside the limits of a judgment (outcome `refused` of the log), until a run ends with a result. */
  let refused: { at: string; detail: string } | null | undefined; // undefined: not read from the log yet
  /** When a capped entry (see `isCapped`) was last asked: one probe per backoffMaxSec in all. */
  let lastProbeMs = 0;
  /** Per wake key: the tries in which a provider run was really started (they cost tokens; an engine that fails before that costs nothing). */
  const heavy = new Map<string, number[]>();
  /** Inbox entries an earlier version stopped. They stay `new` and visible, out of the candidates, until their author writes again. */
  const stopped = new Set<string>();
  /** The thread entry up to which every comment of the owner is handled (`judgment_cursor` row `*thread`). */
  let position: number | null = null;
  let lastScanMs = 0;
  let lastDeferred = '';
  let counter = 0;
  /** Per judgment wait: the sequence of the last queue event J3 handled (`judgment_cursor` rows `wait:<waitId>`). */
  const waitHandled = new Map<string, number>();
  /** Start times (ms) of the J3 runs, for their own minimum interval. */
  let waitStarts: number[] = [];
  const waitGapMs = (opts.waitMinGapMin ?? JUDGMENT_DEFAULTS.waitMinGapMin) * 60_000;
  const waitDailyMax = opts.waitDailyMax ?? JUDGMENT_DEFAULTS.waitDailyMax;

  /** The time in the row `*since`. */
  let earlierStart = '';
  async function load(): Promise<void> {
    if (loaded) return;
    const cur = await storage.transaction((tx) => tx.find('judgment_cursor', {}));
    position = (cur.find((r) => r.id === THREAD_POSITION)?.seq as number | undefined) ?? null;
    earlierStart = (cur.find((r) => r.id === EARLIER_START)?.updatedAt as string | undefined) ?? '';
    // The first time the batch starts at the newest entry: what was written before is not judged. Asked before anything is counted, so a ledger that does not answer leaves nothing half loaded.
    if (position === null) await setPosition((await ledger.ownerComments({ afterSeq: 0, limit: 1 })).lastSeq, iso(clock.now()));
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
      } else if (r.outcome === 'heavy' && key) heavy.set(key, [...(heavy.get(key) ?? []), t]);
      else if (r.outcome === 'probe') lastProbeMs = Math.max(lastProbeMs, t);
      else if (r.outcome === 'runok') lastRunOkMs = Math.max(lastRunOkMs, t);
      else if (r.outcome === 'unlaunched' && key) unlaunched(key);
      else if (r.outcome === 'untried' && key) untried(key, r.site as string);
      else if (r.outcome === 'reset' && key) {
        runs.delete(key);
        heavy.delete(key);
      }
    }
    for (const r of cur) {
      if ((r.id as string).startsWith(STOP_PREFIX)) {
        if (r.seq === 1) stopped.add((r.id as string).slice(STOP_PREFIX.length));
      } else if ((r.id as string).startsWith(WAIT_PREFIX)) waitHandled.set((r.id as string).slice(WAIT_PREFIX.length), r.seq as number);
    }
    loaded = true;
  }

  /** The quiet hours of the machine refused the launch of a run (placement.md 2b): what was counted for it before the launch is taken back, here and, through its log row, after a restart. */
  function unlaunched(key: string): void {
    heavy.set(key, (heavy.get(key) ?? []).slice(0, -1));
  }
  /** The same for a whole try in which no run was launched. */
  function untried(key: string, site: string): void {
    starts.pop();
    if (site === 'wait') waitStarts.pop();
    runs.set(key, (runs.get(key) ?? []).slice(0, -1));
  }

  const putCursors = (rows: Array<{ id: string; seq: number; updatedAt: string }>): Promise<void> =>
    storage.transaction(async (tx) => {
      for (const { id, ...patch } of rows) if (!(await tx.update('judgment_cursor', id, patch))) await tx.insert('judgment_cursor', { id, ...patch });
    });
  /** `at`: the time up to which the comments before the position were written. */
  async function setPosition(seq: number, at: string): Promise<void> {
    await putCursors([{ id: THREAD_POSITION, seq, updatedAt: iso(clock.now()) }, { id: EARLIER_START, seq: 0, updatedAt: at }]);
    position = seq;
    earlierStart = at;
  }

  // ---- what wakes a run ----------------------------------------------------------------------------------------------------

  /** What stops an entry from being asked now: the ledger says it is settled (handled, or all its attempts used), or it waits out a backoff. A failure of the engine or the run (an outage) only waits; it uses no attempt. */
  async function standing(key: string, nowMs: number): Promise<'ready' | 'backoff' | 'settled'> {
    if ((await ledger.judgmentMarks({ keys: [key] }))[0]!.state !== 'open') return 'settled';
    return due(key, nowMs) ? 'ready' : 'backoff';
  }
  function due(key: string, nowMs: number): boolean {
    const tries = runs.get(key) ?? [];
    if (tries.length === 0) return true;
    const wait = Math.min((opts.backoffMaxSec ?? JUDGMENT_DEFAULTS.backoffMaxSec) * 1000, (opts.backoffBaseSec ?? JUDGMENT_DEFAULTS.backoffBaseSec) * 1000 * 2 ** (tries.length - 1));
    if (nowMs - Math.max(...tries) < wait) return false;
    // An entry that keeps failing with no proof against it (no run has ended with a result since its last try) is a probe: only one such entry is asked per `backoffMaxSec` in all, however many there are, so a long outage or poison entries never use more than 48 runs a day. When a probe ends with a result, the proof is newer than the others' last tries and they go back to the normal backoff.
    return !(isCapped(key, nowMs) && nowMs - lastProbeMs < wait);
  }
  function isCapped(key: string, nowMs: number): boolean {
    const tries = runs.get(key) ?? [];
    const many = (heavy.get(key)?.length ?? 0) > limits.attempts + limits.runFailures;
    return many && !(Math.min(lastRunOkMs, nowMs) > Math.max(0, ...tries));
  }
  /** The author of a given-up inbox entry wrote again: it may be asked again, from the start. */
  async function reopenInbox(inboxId: string): Promise<void> {
    const key = `inbox:${inboxId}`;
    const at = iso(clock.now());
    await ledger.reopenJudgment({ commandId: `reopen:${key}:${at}`, key });
    await storage.transaction(async (tx) => {
      if (stopped.has(inboxId)) await tx.update('judgment_cursor', `${STOP_PREFIX}${inboxId}`, { seq: 0, updatedAt: at });
      await tx.append('judgment_log', { at, site: 'inbox', outcome: 'reset', detail: key });
    });
    stopped.delete(inboxId);
    runs.delete(key);
    heavy.delete(key);
  }

  /** The oldest `new` entry that may be asked now. An entry that used all its attempts stays `new` (so `ledger.inbox_age` keeps counting it) with its mark `given-up`, and is not asked again until its author writes again. */
  async function inboxCandidate(nowMs: number): Promise<Candidate | null> {
    // Given-up entries stay in the answer, so the window is the largest one: they never crowd out the others.
    const rows = await ledger.inbox({ statuses: ['new', 'clarifying'], limit: 1000 });
    const marks = await ledger.judgmentMarks({ keys: rows.map((r) => `inbox:${r.id}`) });
    const out = new Set(rows.filter((r, i) => stopped.has(r.id) || marks[i]!.state !== 'open').map((r) => r.id));
    // New input from the same author wakes a given-up entry again.
    for (const r of rows) {
      if (!out.has(r.id) || !rows.some((o) => o.status === 'new' && !out.has(o.id) && o.by === r.by && o.channel === r.channel && o.at > r.at)) continue;
      await reopenInbox(r.id);
      out.delete(r.id);
    }
    const live = rows.filter((r) => !out.has(r.id));
    let probe: Candidate | null = null;
    for (const first of live.filter((r) => r.status === 'new')) {
      const key = `inbox:${first.id}`;
      if (!due(key, nowMs)) continue;
      const mine = live.filter((r) => r.by === first.by && r.channel === first.channel);
      const cand: Candidate = { site: 'inbox', key, by: first.by, channel: first.channel, rows: mine };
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

  const readByWait = (e: Pick<ThreadView, 'ref'>): boolean => (e.ref as { readBy?: unknown } | null)?.readBy === 'wait';
  async function threadCandidate(nowMs: number): Promise<Candidate | null> {
    if (nowMs - lastScanMs < scanMs) return null;
    lastScanMs = nowMs;
    let best: Extract<Candidate, { site: 'thread' }> | null = null;
    // The oldest comment of a task that is still to be handled holds back the later ones of that task, and of no other.
    const pending = new Set<string>();
    // The position moves up to the first comment that is still to be handled; the owner writes a few comments a day, so little is read twice.
    let first: { seq: number; at: string } | null = null;
    let after = position!;
    for (;;) {
      const page = await ledger.ownerComments({ afterSeq: after, limit: 200 });
      for (const e of page.rows) {
        after = e.seq;
        // An answer in own words that a judgment wait holds is read by the wait site (J3) and by it alone.
        if (e.settled || readByWait(e)) continue;
        first ??= { seq: e.seq - 1, at: e.at };
        if (pending.has(e.taskId)) continue;
        pending.add(e.taskId);
        const cand = { site: 'thread' as const, key: `thread:${e.seq}`, taskId: e.taskId, entry: e };
        if (due(cand.key, nowMs) && betterThan(cand, best, nowMs)) best = cand;
      }
      if (page.rows.length < 200) {
        // The earlier versions read what was written at that very time too, hence one millisecond after an entry that is handled.
        // The newest entry can carry an older time than one before it (an import brings the times of its source), so the later of the two counts.
        const upTo = first ?? { seq: page.lastSeq, at: iso(new Date(Math.max(Date.parse(page.lastAt) + 1, Date.parse(earlierStart) || 0))) };
        if (upTo.seq > position!) await setPosition(upTo.seq, upTo.at);
        return best;
      }
    }
  }

  async function setWaitHandled(waitId: string, seq: number): Promise<void> {
    waitHandled.set(waitId, seq);
    await putCursors([{ id: `${WAIT_PREFIX}${waitId}`, seq, updatedAt: iso(clock.now()) }]);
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
      const st = await standing(key, nowMs);
      if (st === 'backoff') continue;
      if (st === 'settled') {
        await setWaitHandled(waitId, q.seq);
        continue;
      }
      const cand: Candidate = { site: 'wait', key, wait: w, queuedAt: q.at };
      if (!isCapped(key, nowMs)) return cand;
      if (!probe || lastTryOf(key) < lastTryOf(probe.key)) probe = cand;
    }
    return probe;
  }

  /** J4 (SP1b): the first owner whose specification is a draft that nobody has asked about yet. It has the lowest priority: it runs only when no entry waits at J1 or J2. */
  async function specCandidate(nowMs: number): Promise<Candidate | null> {
    for (const owner of await ledger.specDrafts({ limit: 200 })) {
      const key = `spec:${owner.ownerKind}:${owner.ownerId}:${owner.specRev}:${owner.ownerWords ? `words:${owner.ownerWords.askId}` : owner.splitRequested ? 'split' : 'draft'}`;
      const st = await standing(key, nowMs);
      // A draft is never given up for good: when the attempts are used, and after a long outage, it is tried again once a day when it has the owner's words to read, else once in two days.
      const again = (st === 'settled' || isCapped(key, nowMs)) && nowMs - lastTryOf(key) >= (owner.ownerWords !== null ? 1 : 2) * DAY_MS;
      if (!again && (st !== 'ready' || isCapped(key, nowMs))) continue;
      return { site: 'spec', key, owner };
    }
    return null;
  }

  /** J5 (question-brief.md): the oldest open question that nobody has read for, or that something changed about since. A question that used its attempts stays with the coordinator until something new is said. */
  async function briefCandidate(nowMs: number): Promise<Candidate | null> {
    for (const q of await ledger.briefsDue({ limit: 200 })) {
      if ((await standing(q.key, nowMs)) !== 'ready' || isCapped(q.key, nowMs)) continue;
      return { site: 'brief', key: q.key, askId: q.askId };
    }
    return null;
  }

  /** The operational audit (audit-persona.md): its key names the span or the request, so its tries are counted like those of an entry. */
  async function auditCandidate(nowMs: number): Promise<Candidate | null> {
    const key = (await d.audit?.due((k) => runs.get(k)?.length ?? 0)) ?? null;
    return key !== null && due(key, nowMs) ? { site: 'audit', key } : null;
  }

  /** The text of the result a review question waits on; null when it has none or cannot be read. */
  async function resultTextOf(ask: BriefReadingView['ask']): Promise<string | null> {
    const runId = /^result-review:(.+)$/.exec(ask.subject)?.[1];
    if (runId === undefined) return null;
    const r = (await sessions.get({ runId }).catch(() => null))?.result as { text?: unknown } | null | undefined;
    return typeof r?.text === 'string' ? r.text.slice(0, 8000) : null;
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
    if (c.site === 'audit') return [];
    if (c.site === 'brief') return [{ id: `ask:${c.askId}`, by: 'code', text: 'question', at: iso(clock.now()), taskId: null }];
    if (c.site === 'spec') return [{ id: `${c.owner.ownerKind}:${c.owner.ownerId}`, by: 'code', text: c.owner.title, at: iso(clock.now()), taskId: null }];
    if (c.site === 'wait') return [{ id: `wait:${c.wait.id}`, by: 'code', text: String((c.wait.on as { question?: unknown }).question ?? c.wait.label), at: c.queuedAt, taskId: c.wait.taskId }];
    return [{ id: `thread:${c.entry.seq}`, by: c.entry.by, text: c.entry.text, at: c.entry.at, taskId: c.taskId }];
  }

  async function bundleOf(c: Exclude<Candidate, { site: 'audit' }>, claim: Claim | null): Promise<{ context: Record<string, unknown>; facts: SiteFacts }> {
    if (c.site === 'brief') {
      const r = await ledger.briefReading({ askId: c.askId });
      if (!r) throw new Error('the question is not open any more');
      const { ask } = r;
      const result = await resultTextOf(ask);
      const pages = [...new Map([...r.pages, ...pagesIn(result ?? '')].map((p) => [p.url, p])).values()].slice(0, 30);
      return {
        context: {
          question: { askId: ask.id, kind: ask.kind, decision: ask.decision, text: ask.question, options: ask.options, recommend: ask.recommend, items: ask.items?.filter((x) => x.path !== 'budget') ?? null, // turns and minutes are never put to the owner
             openedAt: ask.createdAt, title: r.title, about: r.about, result },
          shown: ask.brief?.state === 'ready',
          searched: r.searched,
          source: r.source,
          tasks: r.tasks,
          comments: r.comments,
          olderCommentsNotShown: r.cut,
          lastThread: r.lastThread,
          pages,
          now: iso(clock.now()),
        },
        facts: { projects: [], openTaskIds: [], entryIds: [], briefFor: { askId: ask.id, ask, searched: r.searched, source: r.source, pages: pages.map((p) => p.url), words: r.words } },
      };
    }
    if (c.site === 'spec') {
      const o = c.owner;
      return {
        context: { specOwners: [{ ownerKind: o.ownerKind, ownerId: o.ownerId, title: o.title, specRev: o.specRev, spec: o.spec ?? {}, missing: o.missing, risk: o.risk, questionsUsed: o.questionsUsed, splitRequested: o.splitRequested, ownerWords: o.ownerWords?.text ?? null }] },
        facts: { projects: [], openTaskIds: [], entryIds: [], specOwners: [{ ownerKind: o.ownerKind, ownerId: o.ownerId, specRev: o.specRev, splitRequested: o.splitRequested, ownerWords: o.ownerWords !== null }] },
      };
    }
    if (c.site === 'wait') {
      const w = claim!.wait!;
      const task = claim!.task;
      const { ownerWords } = claim!;
      return {
        context: {
          wait: { id: w.id, question: (w.on as { question?: unknown }).question ?? null, label: w.label, createdAt: w.createdAt, until: w.until, escalateAfter: w.escalateAfter, extendCount: w.extendCount, ownerWords, now: iso(clock.now()) },
          task: { id: task.id, state: task.state, rev: task.rev, title: task.title, nextStep: task.nextStep, blockedBy: task.blockedBy },
          lastThread: claim!.thread.map((e) => ({ by: e.by, kind: e.kind, text: e.text, at: e.at })),
        },
        facts: { projects: [], openTaskIds: [task.id], entryIds: [`wait:${w.id}`], openWaitIds: [w.id], ownerWords },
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
    const { task, asks, thread } = claim!;
    return {
      context: {
        task: { id: task.id, state: task.state, rev: task.rev, title: task.title, nextStep: task.nextStep },
        openQuestions: asks.map((a) => ({ id: a.id, question: a.question, options: a.options, recommend: a.recommend })),
        lastThread: thread.filter((e) => e.seq < c.entry.seq && !readByWait(e)).slice(-10).map((e) => ({ by: e.by, kind: e.kind, text: e.text })),
      },
      facts: { projects: [], openTaskIds: [task.id], entryIds: [`thread:${c.entry.seq}`], openAskIds: asks.map((a) => a.id) },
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

  function executor(profile: ProfileBody, batchKey: string, first: { budget: Budget | null; ranOk: boolean; refused: string | null; tokens: AuditRound['tokens']; started: () => Promise<void>; quiet: () => Promise<void> }): RunJudgmentDeps['execute'] {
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
      if (!started.ok && started.reason === 'machine-quiet') await first.quiet();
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
      if (run.usage) first.tokens = { input: (first.tokens?.input ?? 0) + run.usage.input, cachedInput: (first.tokens?.cachedInput ?? 0) + run.usage.cachedInput, output: (first.tokens?.output ?? 0) + run.usage.output };
      const result = run.result as { text?: string; summary?: string; reason?: string; detail?: string } | null;
      if (result?.reason === 'confinement') first.refused = result.detail ?? '';
      if (run.status !== 'ended' || !result || run.outcome !== 'result') return { ok: false, reason: stepText('judgment-not-ended', { subject: run.status, reason: result?.reason || undefined }) };
      first.ranOk = true;
      return { ok: true, output: result.text && result.text.trim() !== '' ? result.text : (result.summary ?? '') };
    };
  }

  /** The snapshot a run is given to read, null at a site that reads no task. False when there is nothing to judge any more: no run is started, and the next scan passes over the entry or chooses it again. */
  async function claimOf(c: Candidate): Promise<Claim | null | false> {
    if (c.site !== 'thread' && c.site !== 'wait') return null;
    const r = await ledger.claimJudgment({ key: c.key, threadLimit: c.site === 'wait' ? 10 : 11, ...(c.site === 'wait' ? { taskId: c.wait.taskId, waitId: c.wait.id } : { taskId: c.taskId }) });
    return r.ok ? r : false;
  }

  async function runOne(c: Candidate, engine: JudgmentEngine, profile: ProfileBody, budget: Budget | null): Promise<void> {
    const claim = await claimOf(c).catch(() => false as const);
    if (claim === false) {
      if (budget?.reservationId) await d.tokens.release({ commandId: `release:claim:${c.key}:${iso(clock.now())}`, reservationId: budget.reservationId }).catch(() => {});
      return;
    }
    /** The runs of this try that were launched, and whether the quiet hours refused one. */
    let launched = 0;
    let quiet = false;
    const first = {
      budget,
      ranOk: false,
      refused: null as string | null,
      tokens: null as AuditRound['tokens'],
      started: async () => {
        await storage.transaction((tx) => tx.append('judgment_log', { at: iso(clock.now()), site: c.site, outcome: 'heavy', detail: c.key }));
        heavy.set(c.key, [...(heavy.get(c.key) ?? []), clock.now().getTime()]);
        launched++;
      },
      quiet: async () => {
        await storage.transaction((tx) => tx.append('judgment_log', { at: iso(clock.now()), site: c.site, outcome: 'unlaunched', detail: c.key }));
        unlaunched(c.key);
        launched--;
        quiet = true;
      },
    };
    const nowIso = iso(clock.now());
    const batchKey = `${c.key}:${nowIso}`;
    // The facts of the audit are read before the try is counted: a read that fails is no run.
    let asked: AuditQuestion | null = null;
    if (c.site === 'audit') {
      try {
        asked = await d.audit!.question(c.key);
      } catch (e) {
        await d.trace({ kind: 'failure', name: 'dispatcher.judgment.failed', reason: 'error', inputs: { site: c.site, key: c.key, detail: (e as Error).message }, outcome: 'unchanged', correlationId: `wake:${c.key}` } as never).catch(() => {});
        if (budget?.reservationId) await d.tokens.release({ commandId: `release:judgment:${batchKey}`, reservationId: budget.reservationId }).catch(() => {});
        return;
      }
    }
    await storage.transaction((tx) => tx.append('judgment_log', { at: nowIso, site: c.site, outcome: 'started', detail: c.key }));
    starts.push(clock.now().getTime());
    if (c.site === 'wait') waitStarts.push(clock.now().getTime());
    // The proof must be newer than the previous try on this entry, or, for a first try, than the arrival of the entry.
    const arrived = Date.parse(c.site === 'thread' ? c.entry.at : c.site === 'wait' ? c.queuedAt : c.site === 'spec' || c.site === 'brief' || c.site === 'audit' ? iso(clock.now()) : (c.rows.find((r) => `inbox:${r.id}` === c.key)?.at ?? ''));
    if (isCapped(c.key, clock.now().getTime())) {
      lastProbeMs = clock.now().getTime();
      await storage.transaction((tx) => tx.append('judgment_log', { at: iso(clock.now()), site: c.site, outcome: 'probe', detail: c.key }));
    }
    const previousTry = Math.max(Number.isFinite(arrived) ? arrived : 0, ...(runs.get(c.key) ?? []));
    runs.set(c.key, [...(runs.get(c.key) ?? []), clock.now().getTime()]);
    const settle = (end: SettleSiteRequest['end'], tries: number) =>
      c.site === 'audit' ? null : settleSite(ledger, { commandId: `judgment:${batchKey}`, key: c.key, site: c.site, read: claim?.read ?? null, tries, limits, end });
    try {
      const { context, facts } = c.site === 'audit' ? { context: asked!.context, facts: { projects: [], openTaskIds: [], entryIds: [], audit: asked!.scope } } : await bundleOf(c, claim);
      const noTools = SITES_WITHOUT_TOOLS.includes(c.site);
      const judgmentProfile: JudgmentProfile = {
        model: profile.model,
        ...(profile.effort ? { effort: profile.effort } : {}),
        timeoutSec: profile.timeoutSec,
        guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [], ...(profile.guards ?? {}), ...(noTools ? { allowTools: [] } : {}) },
        ...(profile.startBudget ? { startBudget: profile.startBudget } : {}),
        ...(noTools ? { context: { ...profile.context, tools: [] } } : profile.context ? { context: profile.context } : {}),
      };
      let n = 0;
      const out = await runJudgment(
        { engine, execute: executor(profile, batchKey, first), profile: judgmentProfile, newRunId: () => `judgment-${batchKey}-${++n}`, sandboxDir: opts.sandboxDir, ...(opts.prepareTimeoutMs ? { prepareTimeoutMs: opts.prepareTimeoutMs } : {}) },
        { site: c.site as JudgmentSiteName, persona: resolvePersona(c.site, opts.persona), bundle: { entries: entriesOf(c), context }, resultSchema: {} },
        facts,
      );
      if (first.ranOk) {
        lastRunOkMs = clock.now().getTime();
        refused = null;
        await storage.transaction((tx) => tx.append('judgment_log', { at: iso(clock.now()), site: c.site, outcome: 'runok', detail: c.key }));
      }
      if (first.refused !== null) {
        refused = { at: iso(clock.now()), detail: first.refused };
        await storage.transaction((tx) => tx.append('judgment_log', { at: refused!.at, site: c.site, outcome: 'refused', detail: refused!.detail }));
      }
      if (!out.ok && quiet && launched === 0) {
        // Nobody was asked: the entry stays as it is, as when the round itself finds the quiet hours.
        await storage.transaction((tx) => tx.append('judgment_log', { at: iso(clock.now()), site: c.site, outcome: 'untried', detail: c.key }));
        untried(c.key, c.site);
        return;
      }
      if (!out.ok && asked) {
        asked.failed(`${out.reason}: ${out.detail}`);
        await d.trace({ kind: 'failure', name: 'dispatcher.judgment.failed', reason: out.reason, inputs: { site: c.site, key: c.key, detail: out.detail.slice(0, 500) }, outcome: 'unchanged', correlationId: `wake:${c.key}` } as never);
        return;
      }
      if (!out.ok) {
        // The code default of the site: nothing changes. The entry stays `new` and `ledger.inbox_age` grows.
        d.say(`judgment for ${c.key} failed (${out.reason}); the entry stays as it is`);
        // A try counts only when the answer could not be used. A run that failed counts only when the provider has worked since the previous try on the entry (another entry's run ended with a result). Without that proof it is an outage: the entry only waits.
        // A program that refused the limits read nothing, so the entry has no part in it.
        const works = first.refused === null && out.reason === 'run-failed' && out.detail.startsWith(JUDGMENT_RUN_PREFIX) && Math.min(lastRunOkMs, clock.now().getTime()) > previousTry;
        await settle({ kind: 'failed', reason: out.reason, detail: out.detail, charge: out.reason === 'invalid-reply' ? 'attempts' : works ? 'runFailures' : null }, out.tries);
        return;
      }
      if (asked) return await asked.answer(out.result.summary, out.result.actions, first.tokens);
      await settle({ kind: 'reply', summary: out.result.summary, actions: out.result.actions as Array<Record<string, unknown> & { op: string }> }, out.tries);
    } catch (e) {
      await d.trace({ kind: 'failure', name: 'dispatcher.judgment.failed', reason: 'error', inputs: { site: c.site, key: c.key, detail: (e as Error).message }, outcome: 'unchanged', correlationId: `wake:${c.key}` } as never).catch(() => {});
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
      await settleSite(ledger, { commandId: `clarify-expired:${r.id}`, key: `inbox:${r.id}`, site: 'inbox', limits, end: { kind: 'reply', summary: 'clarify-expired', actions: [{ op: 'drop', inboxId: r.id, reason: 'clarify-expired', reply: 'I did not hear back, so I closed this one. Send it again if you still want it.' }] } });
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
        const later = (await briefCandidate(nowMs)) ?? (await specCandidate(nowMs)) ?? (await auditCandidate(nowMs));
        if (later && !(await gate(nowMs, later.site))) c = later;
      }
      // J5 before J4: a question that is open now waits for it.
      if (!c) c = (await briefCandidate(nowMs)) ?? (await specCandidate(nowMs)) ?? (await auditCandidate(nowMs));
      if (!c) return;
      const profile = (c.site === 'audit' ? d.auditProfile : undefined) ?? d.profile;
      // The entry stays as it is and no attempt is used. The launch of each run is checked again by the sessions module.
      const why = d.quiet?.(profile.timeoutSec) ? 'machine-quiet' : await gate(nowMs, c.site);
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
    // The refusal lasts until a run ends with a result, however old it is, so it is read apart from the counts of `load`; a run that ended while the log was read is newer than what it said.
    refused: async () => {
      if (refused !== undefined) return refused;
      const [end] = await storage.transaction((tx) => tx.find('judgment_log', { where: { outcome: { in: ['refused', 'runok'] } }, orderBy: [{ field: 'seq', dir: 'desc' }], limit: 1 }));
      if (refused === undefined) refused = end?.outcome === 'refused' ? { at: end.at as string, detail: (end.detail as string | null) ?? '' } : null;
      return refused;
    },
    idle: async () => {
      while (inflight) await inflight;
    },
    position: async () => {
      if (!loaded) await load();
      return position!;
    },
  };
}
