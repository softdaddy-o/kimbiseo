import type { Clock, ContractClient, DbMigration, Handlers, LinkState, Logger, PolicyGate, Rec, Ref, RemoteView, Storage, TaskView, TraceInput, TrackerLookup, TrackerPlugin } from '@kimbiseo/contracts';
import { ADOPT_UNVERSIONED, RemoteViewSchema, SCHEMA_VERSIONS, createOutbox, ensureSchema, requireTaskIdColumns, TASK_ID_COLUMNS, iso, nullLogger, readySentence, redact, systemClock, trackerContract } from '@kimbiseo/contracts';
import type { ledgerContract } from '@kimbiseo/contracts';
import { ACTIVE_LINK_STATES, DEFAULT_TIMINGS, backoffMs, hashValue, nextLinkState, overwriteGate, parseAnswerCommand, pulls, pushes, trackerSchema } from './model.js';
import type { LinkEvent, TrackerTimings } from './model.js';

export * from './model.js';

export const TRACKER_SCHEMA_VERSION = SCHEMA_VERSIONS.tracker!;
/** 1 -> 2: task ids are integers (docs/architecture/task-ids.md); only `kim migrate task-ids` converts an existing database. */
const TRACKER_MIGRATIONS: ReadonlyArray<DbMigration> = [
  ADOPT_UNVERSIONED,
  {
    from: 1,
    to: 2,
    name: 'task ids are integers',
    check: requireTaskIdColumns(TASK_ID_COLUMNS.tracker!),
    run: async () => {},
  },
];

/** Where an assignment can be stopped by a test, to look like a process that died right after that step. */
export type AssignStep = 'intent' | 'mark' | 'create';

export interface TrackerOptions {
  /** A storage handle already scoped to this module (`storage.namespace('tracker')`). */
  storage: Storage;
  ledger: ContractClient<typeof ledgerContract>;
  /** The loaded tracker plugins. Looked up at every round, so a plugin that is turned off simply stops being synchronized. */
  plugins: TrackerLookup;
  /** Called just before an external write (`tracker.write`). Without it writes go out unchanged. */
  policy?: PolicyGate;
  clock?: Clock;
  logger?: Logger;
  timings?: Partial<TrackerTimings>;
  /** Test seam: runs after a step of a chat assignment. A throw looks like a process that stopped there. Never set in production. */
  unsafeTestAfterAssignStep?: (step: AssignStep, commandId: string) => Promise<void> | void;
}

export interface SyncReportT {
  pulled: number;
  pushed: number;
  applied: number;
  failures: number;
  conflicts: number;
  recovered: number;
}

const actorOf = (tracker: string): string => `tracker:${tracker}`;
const linkId = (tracker: string, externalId: string): string => `${tracker}:${externalId}`;

type LinkRow = {
  id: string;
  taskId: string;
  tracker: string;
  externalId: string;
  externalUrl: string | null;
  linkedAt: string;
  remoteVersion: string | null;
  fieldHashes: Record<string, string | null>;
  syncState: LinkState;
  lastPullAt: string | null;
  lastPushAt: string | null;
  conflictCount: number;
  error: string | null;
  overwrites: Record<string, string[]>;
  attempts: number;
  failingSince: string | null;
  nextAttemptAt: string | null;
  mark: string | null;
  dirty: boolean;
  threadSeq: number;
  commentPairs: Record<string, string | null>;
};

type AssignRow = { id: string; commandId: string; tracker: string; externalId: string; via: string; state: 'assigning' | 'done' | 'cancelled'; at: string; taskId: string | null; reason: string | null };

const asLink = (r: Rec): LinkRow => r as unknown as LinkRow;
const asAssign = (r: Rec): AssignRow => r as unknown as AssignRow;

class PluginTimeout extends Error {
  override name = 'PluginTimeout';
}

async function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PluginTimeout(`the plugin did not answer in ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([p, limit]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const errText = (e: unknown): string => String(redact((e as Error)?.message ?? e)).slice(0, 500);

export async function createTracker(opts: TrackerOptions): Promise<{
  handlers: Handlers<typeof trackerContract>;
  sync(): Promise<SyncReportT>;
}> {
  const { storage, ledger } = opts;
  const clock = opts.clock ?? systemClock;
  const logger = opts.logger ?? nullLogger;
  const T: TrackerTimings = { ...DEFAULT_TIMINGS, ...opts.timings };
  await storage.define(trackerSchema);
  await ensureSchema({ storage, namespace: 'tracker', migrations: TRACKER_MIGRATIONS, current: TRACKER_SCHEMA_VERSION, appVersion: trackerContract.version, now: () => clock.now() });
  const outbox = createOutbox(storage, clock);
  const trace = (t: Omit<TraceInput, 'component'>) => outbox.recordAlone({ component: 'tracker', ...t });
  const nowIso = (): string => iso(clock.now());
  const nowMs = (): number => clock.now().getTime();

  // ---- small storage helpers --------------------------------------------------------------------

  const getLink = async (id: string): Promise<LinkRow | null> => {
    const r = await storage.transaction((tx) => tx.get('links', id));
    return r ? asLink(r) : null;
  };
  const allLinks = async (): Promise<LinkRow[]> => (await storage.transaction((tx) => tx.find('links', {}))).map(asLink);
  const patchLink = async (id: string, patch: Rec): Promise<void> => {
    await storage.transaction((tx) => tx.update('links', id, patch));
  };
  const getAssign = async (id: string): Promise<AssignRow | null> => {
    const r = await storage.transaction((tx) => tx.get('assignments', id));
    return r ? asAssign(r) : null;
  };

  function pluginFor(tracker: string): TrackerPlugin | undefined {
    return opts.plugins.get(tracker);
  }
  function capsOf(tracker: string): { mark: boolean; conditionalMark: boolean; versioned: boolean } {
    return opts.plugins.list().find((p) => p.id === tracker)?.capabilities ?? { mark: false, conditionalMark: false, versioned: false };
  }

  async function readView(plugin: TrackerPlugin, externalId: string): Promise<RemoteView | null> {
    const issues = await within(plugin.fetch([externalId]), T.pluginTimeoutMs);
    const issue = issues.find((i) => i.id === externalId);
    if (!issue) return null;
    return RemoteViewSchema.parse(plugin.mapRemote(issue));
  }

  // ---- link state ----------------------------------------------------------------------------------

  /** Applies a table event to a link. Returns the new state, or null when the table has no row for it. */
  async function moveLink(link: LinkRow, event: LinkEvent, extra: Rec = {}): Promise<LinkState | null> {
    const to = nextLinkState(link.syncState, event);
    if (!to) return null;
    await patchLink(link.id, { syncState: to, ...extra });
    link.syncState = to;
    return to;
  }

  /** A plugin failure: back off, and call the link `lagging` once it has been failing long enough. Never throws. */
  const PLUGIN_MISSING = 'plugin-missing';

  async function failed(link: LinkRow, where: string, e: unknown, report: SyncReportT): Promise<void> {
    report.failures += 1;
    const attempts = link.attempts + 1;
    const since = link.failingSince ?? nowIso();
    const next = iso(new Date(nowMs() + backoffMs(attempts, T)));
    const error = `${where}: ${errText(e)}`;
    await patchLink(link.id, { attempts, failingSince: since, nextAttemptAt: next, error });
    link.attempts = attempts;
    link.failingSince = since;
    link.nextAttemptAt = next;
    link.error = error;
    await trace({ kind: 'failure', name: 'tracker.sync.failed', actor: actorOf(link.tracker), taskId: link.taskId, reason: 'plugin-error', inputs: { link: link.id, where, attempts }, outcome: 'retry-later', error: { class: 'plugin', message: errText(e) } });
    logger.warn('tracker sync failed', { link: link.id, where, error: errText(e) });
    if (nowMs() - Date.parse(since) >= T.lagAfterMs && link.syncState === 'ok') await moveLink(link, 'sync-lagging');
  }

  async function succeeded(link: LinkRow, report: SyncReportT): Promise<void> {
    if (link.attempts === 0 && link.syncState !== 'lagging' && !link.error) return;
    const wasLagging = link.syncState === 'lagging';
    await patchLink(link.id, { attempts: 0, failingSince: null, nextAttemptAt: null, error: null });
    link.attempts = 0;
    link.failingSince = null;
    link.nextAttemptAt = null;
    link.error = null;
    if (wasLagging) {
      await moveLink(link, 'sync-recovered');
      report.recovered += 1;
      await trace({ kind: 'action', name: 'tracker.sync.recovered', actor: actorOf(link.tracker), taskId: link.taskId, reason: 'sync-recovered', inputs: { link: link.id }, outcome: 'ok' });
    }
  }

  const due = (link: LinkRow): boolean => !link.nextAttemptAt || Date.parse(link.nextAttemptAt) <= nowMs();

  // ---- policy gate for external writes ----------------------------------------------------------------

  type Gate = { send: true; payload: Record<string, unknown> } | { send: false; advance: boolean };

  /** How many times in a row the policy may fail to judge the same write (timeout, plugin error) before the write is denied. */
  const POLICY_RETRY_MAX = 3;
  const RETRY_PREFIX = 'policyRetry:';
  /** Starts the reason of an allowed hold whose re-check was asked again by another policy. */
  const RECHECK_MARK = 'recheck: ';

  /**
   * The policy could not judge (a plugin error or timeout, shown by `fallback`): hold the write and judge again at the next round, without a
   * user question. After POLICY_RETRY_MAX failures in a row the write is denied. Nothing unchecked is sent.
   * The state is one slot per write field of the link, `policyRetry:<field>` = {h: content hash, n: count, since}. A different content
   * overwrites the same slot and counts again from one, so an old content cannot leave a key behind.
   */
  async function unjudged(link: LinkRow, field: string, key: string, payloadHash: string, reason: string): Promise<Gate> {
    const slot = `${RETRY_PREFIX}${field}`;
    const prev = readRetry(link, field);
    const n = (prev && prev.h === payloadHash ? prev.n : 0) + 1;
    if (n < POLICY_RETRY_MAX) {
      const since = prev && prev.h === payloadHash ? prev.since : nowIso();
      link.fieldHashes = { ...link.fieldHashes, [slot]: JSON.stringify({ h: payloadHash, n, since }) };
      await patchLink(link.id, { fieldHashes: link.fieldHashes });
      await trace({ kind: 'decision', name: 'tracker.write.held', actor: actorOf(link.tracker), taskId: link.taskId, reason: 'policy-unavailable', inputs: { link: link.id, field, key, payloadHash, attempt: n }, outcome: 'held' });
      return { send: false, advance: false };
    }
    await judged(link, field);
    const row = { id: key, key, taskId: link.taskId, action: 'tracker.write', field, payloadHash, state: 'denied', at: nowIso(), reason: `policy-unavailable after ${n} tries: ${reason}` };
    await storage.transaction(async (tx) => {
      if (await tx.get('policyHolds', key)) await tx.update('policyHolds', key, row);
      else await tx.insert('policyHolds', row);
    });
    await trace({ kind: 'decision', name: 'tracker.write.denied', actor: actorOf(link.tracker), taskId: link.taskId, reason: 'policy-deny', inputs: { link: link.id, field, key, payloadHash }, outcome: 'skipped' });
    return { send: false, advance: true };
  }

  /** The retry slot of a write field, or null (an old-format key or a damaged value counts as no slot). */
  function readRetry(link: Pick<LinkRow, 'fieldHashes'>, field: string): { h: string; n: number; since: string } | null {
    const raw = link.fieldHashes[`${RETRY_PREFIX}${field}`];
    if (typeof raw !== 'string') return null;
    try {
      const v = JSON.parse(raw) as { h?: unknown; n?: unknown; since?: unknown };
      return typeof v.h === 'string' && typeof v.n === 'number' && typeof v.since === 'string' ? { h: v.h, n: v.n, since: v.since } : null;
    } catch {
      return null;
    }
  }

  /** A judgment was reached for this field: its retry slot is cleared (and any key of the older per-content format with it). */
  async function judged(link: LinkRow, field: string): Promise<void> {
    const keep = Object.entries(link.fieldHashes).filter(([k]) => !(k === `${RETRY_PREFIX}${field}` || (k.startsWith(RETRY_PREFIX) && k.includes(`:${field}:`))));
    if (keep.length === Object.keys(link.fieldHashes).length) return;
    link.fieldHashes = Object.fromEntries(keep);
    await patchLink(link.id, { fieldHashes: link.fieldHashes });
  }

  async function gateWrite(link: LinkRow, field: string, payload: Record<string, unknown>): Promise<Gate> {
    if (!opts.policy) return { send: true, payload };
    const payloadHash = hashValue(payload);
    const key = `${link.taskId}:${field}:${payloadHash}`;
    const hold = await storage.transaction((tx) => tx.get('policyHolds', key));
    if (hold) {
      if (hold.state === 'allowed') {
        // The user's answer settles the ask, not the rest of the policy: the rules are applied again just before sending, so a mask or rewrite still happens.
        const again = await opts.policy.decide({ kind: 'tracker.write', payload: { tracker: link.tracker, externalId: link.externalId, field, ...payload } }, { taskId: link.taskId, actor: actorOf(link.tracker), answer: 'allow' });
        if (again.verdict === 'deny') {
          await storage.transaction((tx) => tx.update('policyHolds', key, { state: 'denied', reason: again.reason, at: nowIso() }));
          return { send: false, advance: true };
        }
        if (again.verdict === 'ask' && again.fallback) return unjudged(link, field, key, payloadHash, again.reason);
        await judged(link, field);
        if (again.verdict !== 'allow') {
          // Send only when the re-check says allow itself. Anything else (ask again, a plugin failure that fell back to ask) keeps the hold and tries next round.
          // The hold stays `allowed` (the user's answer stands); the reason marks that another policy still asks, which `status` shows.
          await storage.transaction((tx) => tx.update('policyHolds', key, { reason: `${RECHECK_MARK}${again.reason}` }));
          await trace({ kind: 'decision', name: 'tracker.write.held', actor: actorOf(link.tracker), taskId: link.taskId, reason: 'policy-recheck', inputs: { link: link.id, field, key, verdict: again.verdict, fallback: again.fallback }, outcome: 'held' });
          return { send: false, advance: false };
        }
        if (String(hold.reason ?? '').startsWith(RECHECK_MARK)) await storage.transaction((tx) => tx.update('policyHolds', key, { reason: 'allowed' }));
        const out = again.payload && typeof again.payload === 'object' ? (again.payload as Record<string, unknown>) : payload;
        return { send: true, payload: { ...payload, ...stripKnown(out) } };
      }
      return { send: false, advance: hold.state === 'denied' };
    }
    const d = await opts.policy.decide({ kind: 'tracker.write', payload: { tracker: link.tracker, externalId: link.externalId, field, ...payload } }, { taskId: link.taskId, actor: actorOf(link.tracker) });
    if (d.verdict === 'ask' && d.fallback) return unjudged(link, field, key, payloadHash, d.reason);
    await judged(link, field);
    if (d.verdict === 'allow') {
      const out = (d.payload && typeof d.payload === 'object' ? d.payload : payload) as Record<string, unknown>;
      return { send: true, payload: { ...payload, ...stripKnown(out) } };
    }
    await storage.transaction((tx) => tx.insert('policyHolds', { id: key, key, taskId: link.taskId, action: 'tracker.write', field, payloadHash, state: d.verdict === 'deny' ? 'denied' : 'pending', at: nowIso(), reason: d.reason }));
    // The record the alert and the notification are built from (the policy engine leaves its own `policy.verdict` event; the content itself is never recorded).
    const denied = d.verdict === 'deny';
    await trace({ kind: 'decision', name: denied ? 'tracker.write.denied' : 'tracker.write.held', actor: actorOf(link.tracker), taskId: link.taskId, reason: denied ? 'policy-deny' : 'policy-ask', inputs: { link: link.id, field, key, payloadHash }, outcome: denied ? 'skipped' : 'held' });
    return { send: false, advance: denied };
  }
  /** The fields the engine put in the policy payload for the plugin's information only. */
  const stripKnown = ({ tracker: _t, externalId: _e, field: _f, ...rest }: Record<string, unknown>): Record<string, unknown> => rest;

  // ---- pull ----------------------------------------------------------------------------------------------

  async function applyRemote(link: LinkRow, view: RemoteView, report: SyncReportT): Promise<void> {
    const actor = actorOf(link.tracker);
    let task = (await ledger.get({ id: link.taskId })) as TaskView | null;
    if (!task) return;

    // The link mark: the chat assignment wrote it, and removing it sends the work back. A closed issue is closed first (external closure
    // always wins, and the other ledger may drop its mark exactly because a person finished the issue).
    if (link.mark && capsOf(link.tracker).mark && view.linkMark === null && !(view.closed && pulls('closure'))) {
      if (await moveLink(link, 'mark-removed', { error: null })) {
        if (task.state !== 'done' && task.state !== 'held') {
          await ledger.transition({ commandId: `unlink:${link.id}:${task.rev}`, taskId: task.id, event: 'hold', rev: task.rev, actor, evidence: { reason: 'unlinked' } });
        }
        await trace({ kind: 'decision', name: 'tracker.link.unlinked', actor, taskId: task.id, reason: 'mark-removed', inputs: { link: link.id }, outcome: 'unlinked' });
        report.applied += 1;
      }
      return;
    }

    // Request closure and reopening (external authority).
    // The commandIds below carry the previous pull time as well: a version that comes back to an earlier value (closed, reopened, closed again)
    // must not replay the first command, because the ledger remembers every commandId for good.
    if (!pulls('closure')) {
      // the closure row says the engine does not copy it
    } else if (view.closed && task.state !== 'done') {
      const r = await ledger.transition({ commandId: `close:${link.id}:${view.version}:${link.lastPullAt ?? ''}`, taskId: task.id, event: 'close', rev: task.rev, actor, evidence: { reason: `external-${view.closed}`, version: view.version } });
      if (r.ok) {
        link.fieldHashes = { ...link.fieldHashes, closure: hashValue(view.closed) };
        await patchLink(link.id, { fieldHashes: link.fieldHashes });
        report.applied += 1;
      }
    } else if (!view.closed && task.state === 'done' && (view.reopened || link.fieldHashes.closure)) {
      const r = await ledger.transition({ commandId: `reopen:${link.id}:${view.version}:${link.lastPullAt ?? ''}`, taskId: task.id, event: 'reopen', rev: task.rev, actor, evidence: { version: view.version } });
      if (r.ok) {
        link.fieldHashes = { ...link.fieldHashes, closure: null };
        await patchLink(link.id, { fieldHashes: link.fieldHashes });
        report.applied += 1;
      }
    }
    task = (await ledger.get({ id: link.taskId })) as TaskView;

    // Content (external authority): the local copy follows. Only the fields that differ are written.
    const wanted = { title: view.title, body: { prompt: view.body, source: { tracker: link.tracker, externalId: link.externalId } }, priority: view.priority };
    const fields: Record<string, unknown> = {};
    if (pulls('body') && hashValue(task.body) !== hashValue(wanted.body)) fields.body = wanted.body;
    // Priority (V24) and title (V36) are three-way: the owner may set them locally, so the external value is written only when it moved since the last pull.
    // With no stored value (a link made before the three-way rule) the local copy follows as before, unless the owner already set the field (a row of its
    // rule), which then wins. The stored value of each field is its hash after the pull.
    let rows: Array<{ rule: string }> | null = null;
    const ownerRule = async (rule: string): Promise<boolean> => (rows ??= await ledger.transitions({ taskId: task.id })).some((t) => t.rule === rule);
    const hashes: Record<string, string> = {};
    for (const [field, rule] of [['title', 'V36'], ['priority', 'V24']] as const) {
      if (!pulls(field)) continue;
      const hash = hashValue(wanted[field]);
      hashes[field] = hash;
      const hasBaseline = typeof link.fieldHashes[field] === 'string';
      const ownerSet = !hasBaseline && task[field] !== wanted[field] && (await ownerRule(rule));
      const moved = hasBaseline ? link.fieldHashes[field] !== hash : !ownerSet;
      if (moved && task[field] !== wanted[field]) fields[field] = wanted[field];
    }
    let synced = true;
    if (Object.keys(fields).length > 0) {
      const r = await ledger.syncUpdate({ commandId: `sync:${link.id}:${view.version}:${link.lastPullAt ?? ''}`, taskId: task.id, actor, fields, version: view.version });
      if (r.ok) report.applied += 1;
      else synced = false;
    }
    const stale = Object.keys(hashes).filter((f) => link.fieldHashes[f] !== hashes[f]);
    if (synced && stale.length > 0) {
      link.fieldHashes = { ...link.fieldHashes, ...Object.fromEntries(stale.map((f) => [f, hashes[f]])) };
      await patchLink(link.id, { fieldHashes: link.fieldHashes });
    }

    // Comments (the side that wrote them): external ones are copied; an explicit `/answer` answers the open question.
    for (const c of pulls('comments') ? view.comments : []) {
      if (c.id in link.commentPairs) continue;
      const ref = { tracker: link.tracker, externalCommentId: c.id };
      const added = await ledger.addThread({ commandId: `cmt:${link.id}:${c.id}`, taskId: task.id, by: actor, kind: 'comment', text: c.text.length ? c.text : '(empty)', ref });
      const choice = pulls('answer') ? parseAnswerCommand(c.text) : null;
      if (choice) {
        const fresh = (await ledger.get({ id: task.id })) as TaskView;
        const asks = await ledger.asks({ taskId: task.id, status: 'open' });
        const open = asks[0];
        if (open && (open.options.length === 0 || open.options.includes(choice))) {
          const r = await ledger.transition({ commandId: `ans:${link.id}:${c.id}`, taskId: task.id, event: 'answer', rev: fresh.rev, actor: 'user', evidence: { askId: open.id, answer: { option: choice }, via: c.id } });
          if (r.ok) report.applied += 1;
        }
      }
      link.commentPairs = { ...link.commentPairs, [c.id]: added.ok ? String(added.seq) : null };
      await patchLink(link.id, { commentPairs: link.commentPairs });
      report.applied += 1;
    }

    // The external state value: ours to write. A change somebody else made is overwritten by the next push, at most
    // `overwriteMax` times per window; after that the link stops (`conflict`) and a person decides.
    const fresh = (await ledger.get({ id: task.id })) as TaskView;
    const desired = await projectState(link, fresh, capsOf(link.tracker));
    const lastHash = link.fieldHashes.state;
    if (pushes('state') && view.state !== null && desired.mapped !== null && lastHash !== undefined && lastHash !== null && hashValue(view.state) !== lastHash) {
      if (view.state === desired.mapped) {
        link.fieldHashes = { ...link.fieldHashes, state: hashValue(view.state) };
        await patchLink(link.id, { fieldHashes: link.fieldHashes });
      } else {
        await trace({ kind: 'failure', name: 'tracker.sync.conflict', actor, taskId: task.id, reason: 'external-state-changed', inputs: { link: link.id, field: 'state', external: view.state, wanted: desired.mapped }, outcome: 'overwrite' });
        report.conflicts += 1;
        const gate = overwriteGate(link.overwrites.state ?? [], nowMs(), T);
        if (gate.allowed) {
          link.overwrites = { ...link.overwrites, state: gate.history };
          link.fieldHashes = { ...link.fieldHashes, state: null };
          await patchLink(link.id, { overwrites: link.overwrites, fieldHashes: link.fieldHashes, dirty: true, conflictCount: link.conflictCount + 1 });
          link.dirty = true;
          link.conflictCount += 1;
        } else {
          link.overwrites = { ...link.overwrites, state: gate.history };
          await moveLink(link, 'overwrite-cap', { overwrites: link.overwrites, conflictCount: link.conflictCount + 1, error: 'the external state keeps changing; overwriting stopped' });
          await trace({ kind: 'failure', name: 'tracker.sync.conflict', actor, taskId: task.id, reason: 'overwrite-cap', inputs: { link: link.id, field: 'state', cap: T.overwriteMax }, outcome: 'conflict' });
        }
      }
    }
  }

  async function pullLink(link: LinkRow, plugin: TrackerPlugin, report: SyncReportT): Promise<void> {
    const view = await readView(plugin, link.externalId);
    if (!view) throw new Error(`the issue ${link.externalId} was not found`);
    await applyRemote(link, view, report);
    await patchLink(link.id, { lastPullAt: nowIso(), remoteVersion: view.version, externalUrl: view.url });
    link.lastPullAt = nowIso();
    link.remoteVersion = view.version;
    report.pulled += 1;
    await trace({ kind: 'action', name: 'tracker.sync.pulled', actor: actorOf(link.tracker), taskId: link.taskId, reason: 'pull', inputs: { link: link.id, version: view.version }, outcome: 'ok' });
  }

  // ---- push ----------------------------------------------------------------------------------------------

  /** The current-state projection of a task for an external tracker: the mapped state value and the summary comment. */
  async function projectState(link: Pick<LinkRow, 'tracker'>, task: TaskView, _caps: unknown): Promise<{ mapped: string | null; summary: string }> {
    const plugin = pluginFor(link.tracker);
    const asks = await ledger.asks({ taskId: task.id, status: 'open', audience: 'owner' }); // not one that a coordinator still reads for (question-brief.md)
    const waits = task.state === 'waiting' ? await ledger.waits({ taskId: task.id, open: true }) : [];
    const ask = asks[0];
    const wait = waits[0];
    const ctx: { waitLabel?: string; askId?: string } = {};
    if (wait) ctx.waitLabel = wait.label;
    if (ask) ctx.askId = ask.id;
    const mapped = plugin ? plugin.mapState(task.state, ctx) : null;
    const parts = [`state: ${task.state}`];
    if (wait) parts.push(`waiting for: ${wait.label}`);
    if (ask) parts.push(`question ${ask.id}: ${readySentence(ask.brief)?.what ?? ask.question}${ask.options.length ? ` (answer with /answer <${ask.options.join('|')}>)` : ''}`);
    return { mapped, summary: parts.join('; ') };
  }

  async function pushLink(link: LinkRow, plugin: TrackerPlugin, report: SyncReportT): Promise<void> {
    const task = (await ledger.get({ id: link.taskId })) as TaskView | null;
    if (!task) return;
    const ref: Ref = { tracker: link.tracker, externalId: link.externalId };

    // State and summary. A write the policy holds keeps the link dirty, so the next round asks again.
    let held = false;
    const want = await projectState(link, task, null);
    const stateHash = want.mapped === null ? null : hashValue(want.mapped);
    const summaryHash = hashValue(want.summary);
    const changed = (stateHash !== null && stateHash !== link.fieldHashes.state) || summaryHash !== link.fieldHashes.summary;
    // Nothing to write any more (the content went back to what Jira already has): a retry waiting for the old content has no meaning.
    if (!changed) await judged(link, 'state');
    if (link.dirty && changed && pushes('state')) {
      const gate = await gateWrite(link, 'state', { mapped: want.mapped, summary: want.summary });
      if (gate.send) {
        const p = gate.payload as { mapped: string | null; summary: string };
        const out = await within(plugin.pushStatus(ref, { mapped: p.mapped, summary: p.summary, ...(link.remoteVersion && capsOf(link.tracker).versioned ? { expectVersion: link.remoteVersion } : {}) }), T.pluginTimeoutMs);
        if (out.skipped) {
          // Nothing was written (the plugin is read-only): not a push, so no hash, no count, no event; the next round tries again.
          held = true;
        } else {
        link.fieldHashes = { ...link.fieldHashes, state: stateHash ?? link.fieldHashes.state ?? null, summary: summaryHash };
        link.remoteVersion = out.version;
        await patchLink(link.id, { fieldHashes: link.fieldHashes, remoteVersion: out.version, lastPushAt: nowIso() });
        report.pushed += 1;
        await trace({ kind: 'action', name: 'tracker.sync.pushed', actor: actorOf(link.tracker), taskId: link.taskId, reason: 'state', inputs: { link: link.id, mapped: want.mapped }, outcome: 'ok' });
        }
      } else if (!gate.advance) {
        held = true;
      } else {
        // A denied write is skipped for this content only; the hash moves so it is not judged again.
        link.fieldHashes = { ...link.fieldHashes, state: stateHash ?? link.fieldHashes.state ?? null, summary: summaryHash };
        await patchLink(link.id, { fieldHashes: link.fieldHashes });
      }
    }

    // Comments written on our side.
    const thread = await ledger.thread({ taskId: link.taskId, afterSeq: link.threadSeq, limit: 200 });
    for (const row of thread) {
      if (pushes('comments') && row.kind === 'comment' && !row.ref) {
        const gate = await gateWrite(link, `comment:${row.seq}`, { text: row.text });
        if (!gate.send) {
          if (!gate.advance) {
            held = true;
            break;
          }
        } else {
          const out = await within(plugin.pushComment(ref, { localRef: String(row.seq), text: String((gate.payload as { text: string }).text) }), T.pluginTimeoutMs);
          if (out.skipped) {
            held = true;
            break;
          }
          link.commentPairs = { ...link.commentPairs, [out.externalCommentId]: String(row.seq) };
          report.pushed += 1;
        }
      }
      link.threadSeq = row.seq;
      await patchLink(link.id, { threadSeq: row.seq, commentPairs: link.commentPairs });
    }
    link.dirty = held || thread.length === 200; // a full page: the rest goes in the next round
    await patchLink(link.id, { dirty: link.dirty });
  }

  // ---- one round -----------------------------------------------------------------------------------------

  /** Reads the ledger's events after the tracker's cursor and marks the links whose task changed (events written by the tracker itself are skipped). */
  async function collectEvents(tracker: string): Promise<void> {
    const cursorRow = await storage.transaction((tx) => tx.get('cursors', tracker));
    let after = cursorRow ? Number(cursorRow.afterSeq) : 0;
    const start = after;
    const dirtyTasks = new Set<string>();
    for (;;) {
      const rows = await ledger.events({ afterSeq: after, limit: 500 });
      if (rows.length === 0) break;
      // An import (`import:<source>`) writes history, not work on the task: it does not make a link dirty (no outward sync).
      for (const e of rows) if (e.actor !== actorOf(tracker) && !e.actor.startsWith('import:')) dirtyTasks.add(e.taskId);
      after = rows[rows.length - 1]!.seq;
      if (rows.length < 500) break;
    }
    for (const taskId of dirtyTasks) {
      const links = await storage.transaction((tx) => tx.find('links', { where: { taskId, tracker } }));
      for (const l of links) await patchLink(String(l.id), { dirty: true });
    }
    if (after !== start) {
      await storage.transaction(async (tx) => {
        if (cursorRow) await tx.update('cursors', tracker, { afterSeq: after });
        else await tx.insert('cursors', { id: tracker, afterSeq: after });
      });
    }
  }

  async function sync(): Promise<SyncReportT> {
    const report: SyncReportT = { pulled: 0, pushed: 0, applied: 0, failures: 0, conflicts: 0, recovered: 0 };
    // An interrupted chat assignment is not continued here: the coordinator's S5 row sends the same `assign` again (core 4.14), so one path recovers it.
    const trackers = new Set((await allLinks()).map((l) => l.tracker));
    for (const tracker of trackers) {
      try {
        await collectEvents(tracker);
      } catch (e) {
        logger.warn('reading ledger events failed', { tracker, error: errText(e) });
      }
    }
    for (const link of await allLinks()) {
      if (!ACTIVE_LINK_STATES.includes(link.syncState) || !due(link)) continue;
      const plugin = pluginFor(link.tracker);
      if (!plugin) {
        // A plugin that is turned off cannot synchronize: it counts as a failure, so the link turns lagging after the lag time and status says why.
        await failed(link, 'sync', new Error(PLUGIN_MISSING), report);
        continue;
      }
      try {
        // A link that is retrying pulls again first: the failure may be a stale external version.
        if (!link.lastPullAt || link.attempts > 0 || nowMs() - Date.parse(link.lastPullAt) >= T.pullIntervalMs) await pullLink(link, plugin, report);
        if (ACTIVE_LINK_STATES.includes(link.syncState)) await pushLink(link, plugin, report);
        if (ACTIVE_LINK_STATES.includes(link.syncState)) await succeeded(link, report);
      } catch (e) {
        await failed(link, 'sync', e, report);
      }
    }
    for (const link of await allLinks()) {
      if (link.syncState === 'unlinked' && link.mark !== null && due(link)) await unmarkPending(link);
    }
    return report;
  }

  /**
   * R5: a link that was released while its plugin was not loaded still carries `mark`. When the plugin is back, the mark is removed from the
   * external issue (only when it is still ours), then cleared on the row. A failure backs off and tries again; it never makes lag.
   */
  async function unmarkPending(link: LinkRow): Promise<void> {
    const plugin = pluginFor(link.tracker);
    if (!plugin) return;
    try {
      if (plugin.mark) {
        const view = await readView(plugin, link.externalId);
        if (view && view.linkMark === link.mark) await within(plugin.mark(link.externalId, null) as Promise<unknown>, T.pluginTimeoutMs);
      }
      await patchLink(link.id, { mark: null, attempts: 0, nextAttemptAt: null, error: null });
      await trace({ kind: 'action', name: 'tracker.link.unlinked', actor: actorOf(link.tracker), taskId: link.taskId, reason: 'release-unmark', inputs: { link: link.id }, outcome: 'mark-removed' });
    } catch (e) {
      const attempts = link.attempts + 1;
      await patchLink(link.id, { attempts, nextAttemptAt: iso(new Date(nowMs() + backoffMs(attempts, T))), error: `unmark: ${errText(e)}` });
      logger.warn('removing the link mark of a released link failed', { link: link.id, error: errText(e) });
    }
  }

  // ---- chat assignment (saga S5) --------------------------------------------------------------------------

  const hook = async (step: AssignStep, commandId: string): Promise<void> => {
    await opts.unsafeTestAfterAssignStep?.(step, commandId);
  };

  type AssignResult = { ok: true; taskId: string; linkId: string } | { ok: false; reason: string };

  /** The conditions of a chat assignment, checked on the external issue and the local link table. Null when the issue can be handed over. */
  async function blocker(view: RemoteView, tracker: string, commandId: string): Promise<string | null> {
    if (view.closed) return 'the issue is closed';
    if (view.assignBlock) return view.assignBlock;
    if (view.linkMark && view.linkMark !== commandId) return 'the issue already carries a link mark';
    const existing = await getLink(linkId(tracker, view.id));
    if (existing) return 'the issue is already linked';
    return otherTrackerHolding(tracker, view.id, view.site);
  }

  /**
   * One external issue is worked through one tracker only (core 4.10): the same external id held by an active link of a
   * different tracker plugin refuses the new link. An `unlinked` link has let go of the issue, so it does not hold it.
   */
  async function otherTrackerHolding(tracker: string, externalId: string, site: string | null): Promise<string | null> {
    const same = (await allLinks()).filter((l) => l.externalId === externalId && l.tracker !== tracker && l.syncState !== 'unlinked');
    for (const l of same) {
      // Two sites may use the same id for different issues. Only when both sides name their site and the names differ are they different issues;
      // when a site is unknown, or the other side cannot be read now, the issue is treated as the same one (the safe side).
      if (site !== null) {
        const plugin = pluginFor(l.tracker);
        const other = plugin ? await readView(plugin, l.externalId).catch(() => null) : null;
        if (other?.site && other.site !== site) continue;
      }
      return `the issue is already linked through the tracker ${l.tracker}`;
    }
    return null;
  }

  /** The result of a row that has already ended. */
  function settledResult(row: AssignRow): AssignResult {
    if (row.state === 'done') return { ok: true, taskId: row.taskId as string, linkId: linkId(row.tracker, row.externalId) };
    return { ok: false, reason: row.reason ?? 'cancelled' };
  }

  async function cancelAssign(a: AssignRow, reason: string, plugin: TrackerPlugin | undefined, marked: boolean): Promise<AssignResult> {
    if (marked && plugin?.mark) {
      try {
        await within(plugin.mark(a.externalId, null) as Promise<unknown>, T.pluginTimeoutMs);
      } catch (e) {
        logger.warn('could not remove a link mark while cancelling an assignment', { commandId: a.commandId, error: errText(e) });
        return { ok: false, reason: `${reason} (the mark could not be removed yet; the next round retries)` };
      }
    }
    // Compare-and-set: only an `assigning` row can become `cancelled`. A row that already ended keeps its end (A7).
    const ended = await storage.transaction(async (tx) => {
      const cur = (await tx.get('assignments', a.id)) as AssignRow | null;
      if (cur && cur.state !== 'assigning') return cur;
      await tx.update('assignments', a.id, { state: 'cancelled', reason });
      return null;
    });
    if (ended) return settledResult(ended);
    await trace({ kind: 'decision', name: 'tracker.assign.cancelled', actor: actorOf(a.tracker), commandId: a.commandId, reason: 'assign-cancelled', inputs: { externalId: a.externalId, why: reason }, outcome: 'cancelled' });
    return { ok: false, reason };
  }

  /** Runs steps ② to ④ of S5 for an intent row. Idempotent: every step can be repeated after any stop. */
  async function continueAssign(a: AssignRow): Promise<AssignResult> {
    const plugin = pluginFor(a.tracker);
    if (!plugin) return { ok: false, reason: `no tracker plugin ${a.tracker} is loaded` };
    const caps = capsOf(a.tracker);
    let view: RemoteView | null;
    try {
      view = await readView(plugin, a.externalId);
    } catch (e) {
      return { ok: false, reason: `the tracker did not answer: ${errText(e)}` };
    }
    // Step ③ may already have happened before the stop: then the task exists, and the assignment is finished, never cancelled
    // (cancelling would remove the mark and leave a task nobody links). A closed issue is closed through the link at the next pull.
    const made = await findAssignedTask(a);
    if (made) {
      if (!view) return { ok: false, reason: 'the issue was not found; the task exists, the next round retries' };
      return finishAssign(a, plugin, view, made);
    }
    if (!view) return cancelAssign(a, 'the issue was not found', plugin, false);
    const why = await blocker(view, a.tracker, a.commandId);
    if (why) return cancelAssign(a, why, plugin, view.linkMark === a.commandId);

    // ② the link mark
    if (plugin.mark && view.linkMark !== a.commandId) {
      let res: void | { refused: string };
      try {
        res = await within(plugin.mark(a.externalId, a.commandId) as Promise<void | { refused: string }>, T.pluginTimeoutMs);
      } catch (e) {
        return cancelAssign(a, `writing the link mark failed: ${errText(e)}`, plugin, true);
      }
      if (res && typeof res === 'object' && 'refused' in res) return cancelAssign(a, res.refused, plugin, false);
      await hook('mark', a.commandId);
      if (!caps.conditionalMark) {
        // A mark that cannot be written conditionally is checked again after it is written.
        const again = await readView(plugin, a.externalId);
        const broken = !again ? 'the issue disappeared' : await blocker(again, a.tracker, a.commandId);
        // Only a mark that is still ours is removed: when another command overwrote it, that mark belongs to the winner.
        if (broken) return cancelAssign(a, broken, plugin, again?.linkMark === a.commandId);
      }
    }

    // ③ the task
    const created = await ledger.create({
      commandId: `assign:${a.tracker}:${a.externalId}`,
      title: view.title.length ? view.title : a.externalId,
      body: { prompt: view.body, source: { tracker: a.tracker, externalId: a.externalId } },
      lane: 'normal',
      actor: actorOf(a.tracker),
      ack: 'user',
      priority: view.priority,
      project: null,
      origin: actorOf(a.tracker),
      state: 'ready',
      via: a.via,
    });
    if (!created.ok) return cancelAssign(a, `the ledger refused the task: ${created.reason}`, plugin, true);
    await hook('create', a.commandId);
    return finishAssign(a, plugin, view, created.id);
  }

  /** The task that step ③ made for this assignment, found by its source. Null when step ③ did not happen. */
  async function findAssignedTask(a: AssignRow): Promise<string | null> {
    const all = (await ledger.find({ limit: 1000 })) as TaskView[];
    for (const t of all) {
      const src = (t.body as { source?: { tracker?: string; externalId?: string } } | null)?.source;
      if (src && src.tracker === a.tracker && src.externalId === a.externalId) return t.id;
    }
    return null;
  }

  /** Step ④: the link, and the intent row done. */
  async function finishAssign(a: AssignRow, plugin: TrackerPlugin, view: RemoteView, taskId: string): Promise<AssignResult> {
    const created = { id: taskId };
    const id = linkId(a.tracker, a.externalId);
    const ended = await storage.transaction(async (tx) => {
      // Compare-and-set: only an `assigning` row becomes `done`; a row that already ended keeps its end and no link is written for it.
      const cur = (await tx.get('assignments', a.id)) as AssignRow | null;
      if (cur && cur.state !== 'assigning') return cur;
      if (!(await tx.get('links', id))) {
        await tx.insert('links', {
          id,
          taskId: created.id,
          tracker: a.tracker,
          externalId: a.externalId,
          externalUrl: view.url,
          linkedAt: nowIso(),
          remoteVersion: view.version,
          // The task was just made with the external priority, so that value is the baseline of the three-way priority pull.
          fieldHashes: { title: hashValue(view.title), priority: hashValue(view.priority) },
          syncState: 'ok',
          lastPullAt: null,
          lastPushAt: null,
          conflictCount: 0,
          error: null,
          overwrites: {},
          attempts: 0,
          failingSince: null,
          nextAttemptAt: null,
          mark: plugin.mark ? a.commandId : null,
          dirty: true,
          threadSeq: 0,
          // The comments the plugin shows (the recent ones) come over at the first pull, paired by their external ids.
          commentPairs: {},
        });
      }
      await tx.update('assignments', a.id, { state: 'done', taskId: created.id });
      return null;
    });
    if (ended) return settledResult(ended);
    await trace({ kind: 'action', name: 'tracker.assign.done', actor: actorOf(a.tracker), taskId: created.id, commandId: a.commandId, reason: 'assigned', inputs: { externalId: a.externalId }, outcome: 'linked' });
    return { ok: true, taskId: created.id, linkId: id };
  }

  /**
   * The commandIds whose assignment is being worked on in this process. A second `assign` for the same commandId (the coordinator's
   * resend while the first call is still inside a slow plugin call) answers "in progress" and acts on nothing, so one commandId has
   * one writer at a time. The host holding the database is one process, so this set is the lease.
   */
  const inFlight = new Set<string>();

  async function assign(req: { commandId: string; tracker: string; externalId: string; via: string }): Promise<AssignResult> {
    if (inFlight.has(req.commandId)) return { ok: false, reason: 'this assignment is in progress' };
    inFlight.add(req.commandId);
    try {
      return await assignOnce(req);
    } finally {
      inFlight.delete(req.commandId);
    }
  }

  async function assignOnce(req: { commandId: string; tracker: string; externalId: string; via: string }): Promise<AssignResult> {
    const prev = await getAssign(req.commandId);
    if (prev) {
      if (prev.state === 'done') return { ok: true, taskId: prev.taskId as string, linkId: linkId(prev.tracker, prev.externalId) };
      if (prev.state === 'cancelled') return { ok: false, reason: prev.reason ?? 'cancelled' };
      return continueAssign(prev);
    }
    const plugin = pluginFor(req.tracker);
    if (!plugin) return { ok: false, reason: `no tracker plugin ${req.tracker} is loaded` };
    // ① the conditions, read before anything is written
    let view: RemoteView | null;
    try {
      view = await readView(plugin, req.externalId);
    } catch (e) {
      return { ok: false, reason: `the tracker did not answer: ${errText(e)}` };
    }
    if (!view) return { ok: false, reason: 'the issue was not found' };
    const why = await blocker(view, req.tracker, req.commandId);
    if (why) return { ok: false, reason: why };
    // ①' the intent row, so a stop after the mark leaves a trace to continue from
    const row: AssignRow = { id: req.commandId, commandId: req.commandId, tracker: req.tracker, externalId: req.externalId, via: req.via, state: 'assigning', at: nowIso(), taskId: null, reason: null };
    await storage.transaction((tx) => tx.insert('assignments', row as unknown as Rec));
    await trace({ kind: 'action', name: 'tracker.assign.started', actor: actorOf(req.tracker), commandId: req.commandId, reason: 'assign-intent', inputs: { externalId: req.externalId, via: req.via }, outcome: 'intent' });
    await hook('intent', req.commandId);
    return continueAssign(row);
  }

  // ---- release and relink ------------------------------------------------------------------------------------

  async function release(req: { tracker: string; externalId: string }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const link = await getLink(linkId(req.tracker, req.externalId));
    if (!link) return { ok: false, reason: 'no such link' };
    if (link.syncState === 'unlinked') return { ok: true };
    const plugin = pluginFor(link.tracker);
    if (plugin?.mark && link.mark) {
      try {
        await within(plugin.mark(link.externalId, null) as Promise<unknown>, T.pluginTimeoutMs);
      } catch (e) {
        return { ok: false, reason: `removing the link mark failed: ${errText(e)}` };
      }
    }
    // The lag of a link that was let go is over: its retry state is cleared. The mark stays on the row only when it could not be removed
    // (the plugin is not loaded, R5); `sync` removes it when the plugin is back.
    const markGone = plugin !== undefined;
    await moveLink(link, 'release', { error: null, attempts: 0, failingSince: null, nextAttemptAt: null, ...(markGone ? { mark: null } : {}) });
    const task = (await ledger.get({ id: link.taskId })) as TaskView | null;
    if (task && task.state !== 'done' && task.state !== 'held') {
      await ledger.transition({ commandId: `unlink:${link.id}:${task.rev}`, taskId: task.id, event: 'hold', rev: task.rev, actor: actorOf(link.tracker), evidence: { reason: 'unlinked' } });
    }
    await trace({ kind: 'decision', name: 'tracker.link.unlinked', actor: actorOf(link.tracker), taskId: link.taskId, reason: 'release', inputs: { link: link.id }, outcome: 'unlinked' });
    return { ok: true };
  }

  async function relink(req: { commandId: string; tracker: string; externalId: string }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const link = await getLink(linkId(req.tracker, req.externalId));
    if (!link) return { ok: false, reason: 'no such link' };
    if (nextLinkState(link.syncState, 'relink') === null) return link.syncState === 'ok' ? { ok: true } : { ok: false, reason: `a ${link.syncState} link cannot be relinked` };
    if (link.syncState === 'unlinked') {
      const own = pluginFor(link.tracker);
      const site = own ? ((await readView(own, link.externalId).catch(() => null))?.site ?? null) : null;
      const other = await otherTrackerHolding(link.tracker, link.externalId, site);
      if (other) return { ok: false, reason: other };
    }
    const plugin = pluginFor(link.tracker);
    let mark: string | null = link.mark;
    if (link.syncState === 'unlinked' && plugin?.mark) {
      mark = req.commandId;
      try {
        const res = await within(plugin.mark(link.externalId, mark) as Promise<void | { refused: string }>, T.pluginTimeoutMs);
        if (res && typeof res === 'object' && 'refused' in res) return { ok: false, reason: res.refused };
      } catch (e) {
        return { ok: false, reason: `writing the link mark failed: ${errText(e)}` };
      }
    }
    // The overwrite history starts again, and the next push writes the state value afresh.
    await moveLink(link, 'relink', { overwrites: {}, fieldHashes: { ...link.fieldHashes, state: null }, error: null, mark, dirty: true, attempts: 0, failingSince: null, nextAttemptAt: null });
    return { ok: true };
  }

  async function policyAnswer(req: { key: string; verdict: 'allow' | 'deny' }): Promise<{ ok: true } | { ok: false; reason: string }> {
    const hold = await storage.transaction((tx) => tx.get('policyHolds', req.key));
    if (!hold) return { ok: false, reason: 'no such held write' };
    if (hold.state !== 'pending') return { ok: true };
    await storage.transaction((tx) => tx.update('policyHolds', req.key, { state: req.verdict === 'allow' ? 'allowed' : 'denied' }));
    return { ok: true };
  }

  // ---- contract ---------------------------------------------------------------------------------------------------

  const handlers: Handlers<typeof trackerContract> = {
    assign: (req) => assign(req),
    release: (req) => release(req),
    relink: (req) => relink(req),
    sync: () => sync(),
    async plugins() {
      return opts.plugins.list();
    },
    policyAnswer: (req) => policyAnswer(req),
    async traceAck({ uptoSeq }) {
      return { removed: await outbox.ack(uptoSeq) };
    },
    async traceOutbox({ afterSeq, limit }) {
      return (await outbox.read(afterSeq, limit)) as never;
    },
    async links({ tracker, taskId, syncState, limit }) {
      const where: Record<string, unknown> = {};
      if (tracker) where.tracker = tracker;
      if (taskId) where.taskId = taskId;
      if (syncState) where.syncState = syncState;
      return (await storage.transaction((tx) => tx.find('links', { ...(Object.keys(where).length ? { where } : {}), limit }))) as never;
    },
    async assignments({ state, limit }) {
      return (await storage.transaction((tx) => tx.find('assignments', { ...(state ? { where: { state } } : {}), limit }))) as never;
    },
    async policyHolds({ state }) {
      return (await storage.transaction((tx) => tx.find('policyHolds', state ? { where: { state } } : {}))) as never;
    },
    async status() {
      const links = await allLinks();
      const counts: Record<string, number> = { ok: 0, lagging: 0, conflict: 0, unlinked: 0 };
      let maxLag = 0;
      const openLinks: Array<{ id: string; taskId: string; syncState: 'lagging' | 'conflict' }> = [];
      const reasons = new Set<string>();
      const missing = new Set<string>();
      // A link of a finished task has nothing left to synchronize: it adds neither lag nor a missing plugin. Only the links that could matter are looked at (failing, or without a plugin), one read of the task each.
      const finished = new Map<string, boolean>();
      const isFinished = async (taskId: string): Promise<boolean> => {
        if (!finished.has(taskId)) finished.set(taskId, ((await ledger.get({ id: taskId }).catch(() => null)) as TaskView | null)?.state === 'done');
        return finished.get(taskId) as boolean;
      };
      for (const l of links) {
        counts[l.syncState] = (counts[l.syncState] ?? 0) + 1;
        // A link that was let go is not synchronized any more: it adds no lag and no reason.
        if (l.syncState === 'unlinked') continue;
        const noPlugin = !pluginFor(l.tracker);
        const retrying = Object.keys(l.fieldHashes).some((k) => k.startsWith(RETRY_PREFIX) && readRetry(l, k.slice(RETRY_PREFIX.length)) !== null);
        const attention = l.syncState === 'lagging' || l.syncState === 'conflict';
        if (!retrying && !attention && !l.failingSince && !noPlugin) continue;
        // A link of a finished task needs nobody: it adds no reason, no lag, no missing plugin and no listed link. This skip comes before anything is computed from the link (the one filter of this status).
        if (await isFinished(l.taskId)) continue;
        if (retrying) reasons.add('policy-unavailable');
        if (l.syncState === 'lagging' || l.syncState === 'conflict') openLinks.push({ id: l.id, taskId: l.taskId, syncState: l.syncState });
        if (!l.failingSince && !noPlugin) continue;
        // No configured plugin is a fault of the installation, said by its own signal; it is not lag.
        if (noPlugin) {
          missing.add(l.tracker);
          continue;
        }
        maxLag = Math.max(maxLag, Math.floor((nowMs() - Date.parse(l.failingSince as string)) / 1000));
        reasons.add('plugin-error');
      }
      const holds = await storage.transaction((tx) => tx.find('policyHolds', {}));
      for (const h of holds) {
        if (h.state === 'pending') reasons.add('policy-ask');
        if (h.state === 'allowed' && String(h.reason ?? '').startsWith(RECHECK_MARK)) reasons.add('policy-recheck');
        if (h.state === 'denied' && nowMs() - Date.parse(String(h.at)) < T.overwriteWindowMs) reasons.add('policy-deny');
      }
      return { links: counts, maxLagSec: maxLag, missingPlugins: [...missing].sort(), openLinks: openLinks.sort((a, b) => a.id.localeCompare(b.id)), reasons: [...reasons].sort() };
    },
  };

  return { handlers, sync };
}
