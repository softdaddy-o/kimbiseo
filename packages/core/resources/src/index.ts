import { ADOPT_UNVERSIONED, START_TOLERANCE_MS, leaseDueAt, SCHEMA_VERSIONS, ensureSchema, resourcesContract as resourcesContractDef } from '@kimbiseo/contracts';
import type {
  CallContext,
  Clock,
  CollectionSchema,
  DbMigration,
  DirectiveState,
  DirectiveView,
  GrantSnapshotEntry,
  Handlers,
  HoldDetail,
  HoldReason as StoredHoldReason,
  IdFactory,
  LeaseState,
  LeaseView,
  Logger,
  Rec,
  ResourceDef,
  LivenessReading,
  ResourceObservation,
  ResourcePluginLookup,
  ResourceView,
  Storage,
  Tx,
  resourcesContract,
} from '@kimbiseo/contracts';
import type { ReleaseNext } from '@kimbiseo/contracts';
import { CREDENTIAL_SESSION, ContractError, SYSTEM_CONTEXT, createOutbox, principalString, iso, newId, nullLogger, systemClock, traceOutboxSchema } from '@kimbiseo/contracts';
import { DIRECTIVE_OPEN, directiveNext, escalationOptions, leaseNext } from './tables.js';
import type { DirectiveEvent, LeaseEvent } from './tables.js';
import { queueOrder } from './grant.js';
import { waiterView } from './status.js';
import { groupMachines } from './machines.js';
import {
  admit,
  approvalWaitOver,
  decideAccess,
  decideRelease,
  releaseNextOf,
  decideRepeat,
  evaluateRequest,
  headBlocksFollower,
  HOLD_PRIORITY,
  holdEventNeeded,
  isHolderOrActor,
  needsApproval,
  notStarted,
  DEFAULT_START_WITHIN_MIN,
  reclaimModeOf,
  machineIdle,
  queueSilentMs,
  inactiveReclaimAtMs,
  pathsOverlap,
  modesCompatible,
  confirmedAbsent,
  livenessFromObservation,
  livenessState,
  reclaimDecision,
  requestReply,
  startByMs,
  validateRequest,
  yieldIgnored,
  RESERVE_CAP_MINUTES,
  YIELD_IGNORED_MINUTES,
} from './decisions.js';
import type { AccessDecision, AccessMode, AdmissionDecision, HeldLease, HoldReason, LeaseKind, LeasePhase } from './decisions.js';

export * from './tables.js';
export * from './grant.js';
export * from './decisions.js';
export * from './request-family.js';
import { supersedes } from './request-family.js';
import { createProbe, PROBE_AGE } from './probe.js';
import type { Check, ProbeNeed } from './probe.js';
export * from './review-note.js';
export * from './machines.js';

/** Version 3: the lease row carries `evidenceSource`; a row written before it stays null (unknown), which a reader treats as substituted (the safe side: no made-up use). */
/** Version 2: the three modes (`shared` became `read`), the typed request and lease properties of grant-decisions.md section 3, `ttlSec` 0 for a lease with no time limit of its own. */
const MIGRATIONS: DbMigration[] = [
  ADOPT_UNVERSIONED,
  {
    from: 1,
    to: 2,
    name: 'shared leases become read leases',
    run: async (tx) => {
      const codes = new Set<string>(HOLD_PRIORITY);
      for (const l of await tx.find('leases', {})) {
        const patch: Rec = {};
        if ((l.mode as string) === 'shared') patch.mode = 'read';
        // Version 1 stored free text such as `busy:<text>` and `exclusive-with:<id>`, and did not clear it when a lease ended.
        // A waiting lease gets the closed code with a typed detail; any other lease loses it.
        const text = (l.blockedReason as string | null) ?? null;
        if (text !== null && !codes.has(text)) {
          if (l.state !== 'requested') patch.blockedReason = null;
          else {
            patch.blockedReason = 'resource-lock';
            if (text.startsWith('busy')) patch.holdDetail = { cause: 'busy' };
            else if (text.startsWith('exclusive-with:')) patch.holdDetail = { cause: 'exclusive-with', with: text.slice('exclusive-with:'.length) };
            else if (text === 'directive-open') patch.holdDetail = { cause: 'directive-open' };
          }
        } else if (text !== null && l.state !== 'requested') patch.blockedReason = null;
        if (Object.keys(patch).length > 0) await tx.update('leases', l.id as string, patch);
      }
    },
  },
  // Version 3 adds a nullable column and fills nothing: a lease written before it has an unknown evidence source (null), never a guess.
  { from: 2, to: 3, name: 'leases carry the source of their evidence times', run: async () => undefined },
];

const OPEN_STATES = ['requested', 'granted'] as const;

export const resourcesSchema: CollectionSchema[] = [
  {
    name: 'resource_defs',
    fields: {
      plugin: { type: 'string' },
      kind: { type: 'string' },
      machine: { type: 'string', nullable: true },
      capacity: { type: 'int' },
      userProtected: { type: 'bool' },
      /** False when the resource file is gone or disabled. Its leases stay readable. */
      active: { type: 'bool' },
      exclusiveWith: { type: 'json' },
      def: { type: 'json' },
      observedAt: { type: 'timestamp', nullable: true },
      present: { type: 'bool', nullable: true },
      available: { type: 'bool', nullable: true },
      busyReason: { type: 'string', nullable: true },
    },
    indexes: [['kind']],
  },
  {
    name: 'authority',
    fields: { holder: { type: 'string' }, at: { type: 'timestamp' } },
  },
  {
    name: 'leases',
    fields: {
      requestKey: { type: 'string' },
      resourceId: { type: 'string' },
      mode: { type: 'string', enum: ['exclusive', 'read', 'write'] },
      state: { type: 'string', enum: ['requested', 'granted', 'revoked', 'expired', 'released'] },
      holder: { type: 'string' },
      holderKind: { type: 'string', enum: ['run', 'external'] },
      taskId: { type: 'string', nullable: true },
      runId: { type: 'string', nullable: true },
      host: { type: 'string', nullable: true },
      priority: { type: 'int', nullable: true },
      requestedAt: { type: 'timestamp' },
      grantedAt: { type: 'timestamp', nullable: true },
      startBy: { type: 'timestamp', nullable: true },
      /** Only a run-bound lease has an end of its own. A session grant ends by release or reclaim (grant-decisions.md section 6). */
      expiresAt: { type: 'timestamp', nullable: true },
      heartbeatAt: { type: 'timestamp', nullable: true },
      /** Seconds of the run-bound time limit; 0 for a lease that has none. */
      ttlSec: { type: 'int' },
      endedAt: { type: 'timestamp', nullable: true },
      endReason: { type: 'string', nullable: true, enum: ['not-started', 'expired', 'returned', 'withdrawn', 'superseded', 'denied', 'inactive', 'holder-gone', 'owner-released'] },
      /** The hold reason code of the last decision (closed set); its typed detail is `holdDetail`. */
      blockedReason: { type: 'string', nullable: true },
      reclaim: { type: 'string', enum: ['none', 'pending', 'confirmed'] },
      binding: { type: 'json', nullable: true },
      // Grant design (RG1b-2). All nullable: a column cannot be added as required to a table that has rows.
      holdDetail: { type: 'json', nullable: true },
      /** Start of the current run of consecutive holds; cleared when the lease is granted or ends. */
      holdSince: { type: 'timestamp', nullable: true },
      /** The need as asked (`resource` id or `kind:<kind>`): what a repeat of the request id is compared with (R9). */
      needKey: { type: 'string', nullable: true },
      leaseKind: { type: 'string', nullable: true },
      /** Where `startedAt` and `heartbeatAt` came from (R15-b): `recorded` (the holder's own) or `substituted` (filled at the grant import). Null: unknown. */
      evidenceSource: { type: 'string', nullable: true, enum: ['recorded', 'substituted'] },
      actors: { type: 'json', nullable: true },
      etaMin: { type: 'int', nullable: true },
      startedAt: { type: 'timestamp', nullable: true },
      phase: { type: 'string', nullable: true },
      jobOpen: { type: 'bool', nullable: true },
      denyReason: { type: 'string', nullable: true },
      outcome: { type: 'string', nullable: true },
      reference: { type: 'json', nullable: true },
      need: { type: 'json', nullable: true },
      irreversible: { type: 'bool', nullable: true },
      touchesOrphan: { type: 'bool', nullable: true },
      approvalRef: { type: 'string', nullable: true },
      /** Free text: stored and shown, never read by a decision (G4). */
      note: { type: 'string', nullable: true },
      notices: { type: 'json', nullable: true },
      /** The process that was still running at release (pids and time). It counts an instance while `leftoverOpen` is true (R12). */
      leftover: { type: 'json', nullable: true },
      leftoverOpen: { type: 'bool', nullable: true },
      /** The process record of the lease: who started which process (pid and start time). Reclaim evidence and the leftover read only these (D6). */
      processes: { type: 'json', nullable: true },
    },
    unique: [['requestKey', 'resourceId']],
    indexes: [['resourceId'], ['state'], ['leftoverOpen']],
  },
  {
    name: 'approvals',
    fields: {
      requestKey: { type: 'string' },
      scope: { type: 'string', enum: ['irreversible', 'touchesOrphan'] },
      approver: { type: 'string' },
      at: { type: 'timestamp' },
    },
    indexes: [['requestKey']],
  },
  {
    name: 'directives',
    fields: {
      resourceId: { type: 'string' },
      leaseId: { type: 'string', nullable: true },
      reason: { type: 'string' },
      state: { type: 'string', enum: ['requested', 'acked', 'done', 'failed', 'expired', 'escalated', 'cancelled'] },
      requestedAt: { type: 'timestamp' },
      ackBy: { type: 'timestamp' },
      doneBy: { type: 'timestamp', nullable: true },
      endedAt: { type: 'timestamp', nullable: true },
      questionId: { type: 'string', nullable: true },
      /** The resource id while the directive is open, `closed:<id>` after. Unique, so a resource has one open directive. */
      openKey: { type: 'string' },
    },
    unique: [['openKey']],
    indexes: [['resourceId'], ['state']],
  },
  { name: 'commands', fields: { result: { type: 'json' }, at: { type: 'timestamp' } } },
  traceOutboxSchema,
];

export interface ResourcesOptions {
  storage: Storage;
  plugins: ResourcePluginLookup;
  clock?: Clock;
  ids?: IdFactory;
  logger?: Logger;
  /** Who this server is when it claims the lease authority of a machine. */
  authorityId?: string;
  /** Time limit of a run-bound lease when the request gives none. */
  ttlDefaultSec?: number;
  /** Time a release directive waits for someone to take it (core 4.6: 2 minutes). */
  ackBySec?: number;
  /** How long past expiry a lease may stay unreclaimed before `resources.lease_overrun` warns. */
  overrunGraceSec?: number;
  /**
   * Minutes a grant may stay unused before it is revoked as `not-started`, for a resource whose own `startWithinMin` is null (R8, lease-reclaim.md). It applies to every
   * resource id (the machine itself, `pc`, as well as `pc.ubt`) and to a holder that can show a sign of life. Absent: 30; null: no default.
   */
  startWithinDefaultMin?: number | null;
  /** Minutes before `startBy` that an unstarted grant is warned (a notice on the lease, a trace event and the health signal `resources.lease_unstarted`); at most half of the window. Default 5. */
  notStartedWarnMin?: number;
  /**
   * Minutes the waiter of a queued request may be silent (no `heartbeat` on the requested lease, else since it was requested) before the request is cancelled as `holder-gone`
   * (lease-reclaim.md 6). Each request is judged by its own sign of life, never by another lease of the same holder string. Default 240.
   */
  queueMaxSilentMin?: number;
  /** Minutes before the moment an overdue silent grant can be reclaimed that its holder is warned (a notice on the lease and a trace event). Default 5. */
  inactiveWarnLeadMin?: number;
  /** Minutes a reserving hold of the head of a queue keeps followers back (manager setting `reserveCapMin`). */
  reserveCapMin?: number;
  /** Minutes a `needs-approval` hold waits before the request is denied (manager setting `approvalWaitMin`). */
  approvalWaitMin?: number;
  /** Minutes without evidence of use before an overdue lease can be reclaimed (manager setting `inactiveMin`). */
  inactiveMin?: number;
  /** Minutes a `yield` notice may stay without a release before it is raised (manager setting `yieldIgnoredMin`). */
  yieldIgnoredMin?: number;
  /** Seconds between evaluations, for the `nextEvaluationAt` of a reply. */
  roundSec?: number;
  /** Milliseconds a resource plugin may take to answer `observe` (G7). A later answer is dropped and the observation counts as failed. Default 15 s, and 60 s beside the rounds. */
  observeTimeoutMs?: number;
  /**
   * Given: the plugins are read beside the rounds (grant-decisions.md 9.4). A round starts the checks that are due, never waits for one, and decides from the last results by
   * their age. `onResult` is called when a check ended that a decision was waiting for, so that a new round can use it. Absent: every read is made and awaited where it is needed.
   */
  besideRounds?: { onResult: () => void };
}

/** Time without a good check of a resource after which the health signal names it. */
const UNREAD_WARN_MS = 10 * 60_000;

const MODES: ReadonlySet<string> = new Set(['read', 'write', 'exclusive']);

/** The contract's `shared` is `read` (G3). */
const storedMode = (m: string): AccessMode => (m === 'shared' ? 'read' : (m as AccessMode));

/** `dueAt` is the one derived end of the lease's time (`leaseDueAt` of the contracts), filled when a view is built. */
const withDue = (v: LeaseView): LeaseView => ({ ...v, dueAt: leaseDueAt(v) });

type Leftover = NonNullable<LeaseView['leftover']> & { definition?: ResourceDef };

function publicLeftover(row: Rec): LeaseView['leftover'] {
  const left = row.leftover as Leftover | null;
  return left ? { pids: left.pids, at: left.at } : null;
}

const leaseView = (r: Rec): LeaseView => withDue({
  id: r.id as string,
  requestKey: r.requestKey as string,
  resourceId: r.resourceId as string,
  mode: storedMode(r.mode as string),
  state: r.state as LeaseState,
  holder: r.holder as string,
  holderKind: r.holderKind as LeaseView['holderKind'],
  taskId: (r.taskId as string | null) ?? null,
  runId: (r.runId as string | null) ?? null,
  host: (r.host as string | null) ?? null,
  priority: (r.priority as number | null) ?? null,
  requestedAt: r.requestedAt as string,
  grantedAt: (r.grantedAt as string | null) ?? null,
  startBy: (r.startBy as string | null) ?? null,
  expiresAt: (r.expiresAt as string | null) ?? null,
  heartbeatAt: (r.heartbeatAt as string | null) ?? null,
  ttlSec: (r.ttlSec as number) > 0 ? (r.ttlSec as number) : null,
  endedAt: (r.endedAt as string | null) ?? null,
  endReason: (r.endReason as LeaseView['endReason']) ?? null,
  blockedReason: (r.blockedReason as StoredHoldReason | null) ?? null,
  holdDetail: (r.holdDetail as HoldDetail | null) ?? null,
  workItem: (r.taskId as string | null) ?? null,
  actors: (r.actors as string[] | null) ?? [],
  leaseKind: ((r.leaseKind as LeaseKind | null) ?? 'normal') as LeaseView['leaseKind'],
  evidenceSource: (r.evidenceSource as LeaseView['evidenceSource'] | null | undefined) ?? null,
  etaMin: (r.etaMin as number | null) ?? null,
  startedAt: (r.startedAt as string | null) ?? null,
  phase: (r.phase as LeaseView['phase']) ?? null,
  jobOpen: (r.jobOpen as boolean | null) ?? false,
  denyReason: (r.denyReason as LeaseView['denyReason']) ?? null,
  outcome: (r.outcome as LeaseView['outcome']) ?? null,
  reference: (r.reference as LeaseView['reference']) ?? null,
  need: (r.need as LeaseView['need'] | null) ?? { memGiB: 0, diskGiB: 0 },
  irreversible: (r.irreversible as boolean | null) ?? false,
  touchesOrphan: (r.touchesOrphan as boolean | null) ?? false,
  approvalRef: (r.approvalRef as string | null) ?? null,
  note: (r.note as string | null) ?? '',
  notices: (r.notices as LeaseView['notices'] | null) ?? [],
  leftover: publicLeftover(r),
  reclaim: r.reclaim as LeaseView['reclaim'],
  dueAt: null,
  liveness: null,
});

const directiveView = (r: Rec): DirectiveView => ({
  id: r.id as string,
  resourceId: r.resourceId as string,
  leaseId: (r.leaseId as string | null) ?? null,
  reason: r.reason as string,
  state: r.state as DirectiveState,
  requestedAt: r.requestedAt as string,
  ackBy: r.ackBy as string,
  doneBy: (r.doneBy as string | null) ?? null,
  endedAt: (r.endedAt as string | null) ?? null,
  questionId: (r.questionId as string | null) ?? null,
});

const addSec = (d: Date, sec: number): Date => new Date(d.getTime() + sec * 1000);
const minutesBetween = (fromIso: string | null | undefined, to: Date): number => (fromIso ? Math.max(0, (to.getTime() - Date.parse(fromIso)) / 60_000) : 0);

export class TransitionError extends Error {
  override name = 'TransitionError';
}

function stepLease(from: LeaseState | null, event: LeaseEvent) {
  const row = leaseNext(from, event);
  if (!row) throw new TransitionError(`lease ${from ?? '(none)'} cannot take ${event}`);
  return row;
}

function stepDirective(from: DirectiveState | null, event: DirectiveEvent) {
  const row = directiveNext(from, event);
  if (!row) throw new TransitionError(`directive ${from ?? '(none)'} cannot take ${event}`);
  return row;
}

/** The first lock cause that holds a request for a reason other than the mode and count rules (typed, G4). */
interface LockCause {
  cause: 'busy' | 'directive-open' | 'exclusive-with' | 'user-lease' | 'not-checked';
  with?: string;
}

export async function createResources(opts: ResourcesOptions): Promise<{ handlers: Handlers<typeof resourcesContract> }> {
  const { storage } = opts;
  const clock = opts.clock ?? systemClock;
  const ids = opts.ids ?? newId;
  const logger = opts.logger ?? nullLogger;
  const authorityId = opts.authorityId ?? 'local';
  const ttlDefaultSec = opts.ttlDefaultSec ?? 1800;
  const ackBySec = opts.ackBySec ?? 120;
  const overrunGraceSec = opts.overrunGraceSec ?? 60;
  const startWithinDefaultMin = opts.startWithinDefaultMin === undefined ? DEFAULT_START_WITHIN_MIN : opts.startWithinDefaultMin;
  const notStartedWarnMin = opts.notStartedWarnMin ?? 5;
  const queueMaxSilentMin = opts.queueMaxSilentMin ?? 240;
  const inactiveWarnLeadMin = opts.inactiveWarnLeadMin ?? 5;
  /** R8: the limit of a resource, or the default for a machine resource that has none. */
  const startWithinOf = (resourceId: string, own: number | null | undefined, l?: Rec): number | null => {
    if (own !== null && own !== undefined) return own;
    if (startWithinDefaultMin === null) return null;
    // The default is for a holder that can show a sign of life: a run (the dispatcher beats for it) or a normal session grant. A person, the owner and a user, fasttrack or service lease cannot, so they have no default limit.
    if (l && (l.holderKind !== 'run' && (l.leaseKind !== 'normal' || /^(person:|owner$)/.test(String(l.holder))))) return null;
    return startWithinDefaultMin;
  };
  /** The time before `startBy` from which an unstarted grant is warned: the lead, or half of the window when that is shorter. */
  const warnFromMs = (l: Rec): number | null => {
    if (!l.startBy || !l.grantedAt) return null;
    const startBy = Date.parse(l.startBy as string);
    const window = startBy - Date.parse(l.grantedAt as string);
    return startBy - Math.min(notStartedWarnMin * 60_000, window / 2);
  };
  const reserveCapMin = opts.reserveCapMin ?? RESERVE_CAP_MINUTES;
  const approvalWaitMin = opts.approvalWaitMin ?? 60;
  const inactiveMin = opts.inactiveMin ?? 30;
  const yieldIgnoredMin = opts.yieldIgnoredMin ?? YIELD_IGNORED_MINUTES;
  const roundSec = opts.roundSec ?? 60;
  const observeTimeoutMs = opts.observeTimeoutMs ?? (opts.besideRounds ? 60_000 : 15_000);

  await storage.define(resourcesSchema);
  // `ensureSchema` validates an enum check that was added NOT VALID once the migration has rewritten the old rows.
  await ensureSchema({ storage, namespace: 'resources', migrations: MIGRATIONS, current: SCHEMA_VERSIONS.resources!, appVersion: resourcesContractDef.version, now: () => clock.now() });
  const outbox = createOutbox(storage, clock);

  // One lease decision at a time. The database transaction checks again, so this only saves repeated observation.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };

  const defOf = (r: Rec): ResourceDef => r.def as ResourceDef;
  // Until the first edit, the current definition is also the definition at release.
  const leftoverDef = (lease: Rec, defs: Map<string, Rec>): Rec | undefined => {
    const saved = (lease.leftover as Leftover | null)?.definition;
    return saved ? { id: saved.id, plugin: saved.plugin, def: saved } : defs.get(lease.resourceId as string);
  };

  /**
   * The start limit of a granted lease, as one rule: the stored `startBy` when the grant had one, else `grantedAt` + the limit the resource and the module default give now
   * (`startWithinOf`). A grant made before the default existed has no stored `startBy` and is judged by the same rule as a new one (lease-reclaim.md 1); the judgment reads
   * the rule, not a copy that an old row may lack.
   */
  async function startByOfLease(tx: Tx, l: Rec): Promise<string | null> {
    if (l.startBy) return l.startBy as string;
    if (!l.grantedAt) return null;
    const d = await tx.get('resource_defs', l.resourceId as string);
    const by = startByMs(Date.parse(l.grantedAt as string), startWithinOf(l.resourceId as string, d ? defOf(d).startWithinMin : undefined, l));
    return by === null ? null : new Date(by).toISOString();
  }
  const withStartBy = async (tx: Tx, rows: Rec[]): Promise<Rec[]> => Promise.all(rows.map(async (l) => ({ ...l, startBy: await startByOfLease(tx, l) })));

  /** A decision found no result it may use: the end of the next check is told to the host. */
  let awaited = false;
  /** Failed checks that no sweep has reported yet. */
  let failedChecks = 0;
  const probe = createProbe({
    nowMs: () => clock.now().getTime(),
    timeoutMs: observeTimeoutMs,
    inline: opts.besideRounds === undefined,
    onFailed: (name, failure) => {
      failedChecks++;
      return traceObserveFailure(name, failure);
    },
    onResult: () => {
      if (!awaited) return;
      awaited = false;
      opts.besideRounds?.onResult();
    },
  });

  // One rule for every decision: the check is asked for before the transaction (G7), and its result is read inside the transaction that acts on it, for the rows as they are
  // there. The question is a part of the key, so a definition, a grant or a process record that changed meanwhile finds no result. The age is judged once, when the transaction reads; a transaction waits for nothing outside the database.
  const resourceKey = (def: Rec): string => `resource:${def.id as string}:${JSON.stringify(def.def)}`;
  const resourceCheck = (def: Rec): Check<ResourceObservation> => ({
    key: resourceKey(def),
    name: def.id as string,
    run: async () => {
      const plugin = opts.plugins.get(def.plugin as string);
      if (!plugin) throw new Error(`no resource plugin of kind ${String(def.plugin)}`);
      return plugin.observe(defOf(def));
    },
    isSilent: (o) => o.busyReason === 'unreachable',
  });

  /** What one rule may use of the last check of a resource. `obs` is the last answer, also when it is too old for the rule (`state: 'old'`); a failed check has none. */
  interface Seen {
    state: 'ok' | 'failed' | 'old';
    obs: ResourceObservation | null;
    startedAtMs: number | null;
  }
  function seen(def: Rec, need: ProbeNeed): Seen {
    const a = probe.read<ResourceObservation>(resourceKey(def), need);
    if (a.state === 'old') awaited = true;
    return { state: a.state, obs: a.state === 'ok' ? a.value : a.state === 'old' ? a.last : null, startedAtMs: a.startedAtMs };
  }
  /** Asks for a check of a resource by its id. Never inside a transaction. */
  async function askFor(resourceId: string): Promise<void> {
    const def = await storage.transaction((tx) => tx.get('resource_defs', resourceId));
    if (def) await probe.ask(resourceCheck(def));
  }

  /** The start of the newest process in a lease's record: a check from before it cannot have seen that process. A start that cannot be read is later than every check. */
  const newestBirthMs = (l: Rec): number => ((l.processes as Array<{ bornAt?: string }> | null) ?? []).reduce((m, p) => Math.max(m, Date.parse(p.bornAt ?? '') || Number.POSITIVE_INFINITY), 0);
  /** A rule that ends something needs a check that is young and began after the grant (and after the lease's processes started). */
  const endNeed = (l: Rec): ProbeNeed => ({ maxAgeMs: PROBE_AGE.endMs, sinceMs: Math.max(Date.parse((l.grantedAt as string | null) ?? '') || 0, newestBirthMs(l)) });

  /**
   * The processes of a lease's own record that are still there when it ends (R11, R12, D6); other leases of the resource make their own. Read in the transaction that ends
   * the lease. Without a check that may be used for this record, all of them count as still there: the next good check clears those that are gone.
   */
  async function leftPids(tx: Tx, l: Rec): Promise<number[]> {
    const own = ((l.processes as Array<{ pid: number }> | null) ?? []).map((p) => p.pid);
    const def = await tx.get('resource_defs', l.resourceId as string);
    if (!def || own.length === 0) return [];
    const s = seen(def, endNeed(l));
    if (s.state !== 'ok' || livenessFromObservation(s.obs).process === 'unreadable') return own;
    return (s.obs?.pids ?? []).filter((p) => own.some((q) => q === p));
  }

  async function traceObserveFailure(resourceId: string, failure: string): Promise<void> {
    logger.warn('resource observation failed', { resourceId, failure });
    await outbox.recordAlone({ component: 'resources', kind: 'failure', name: 'resources.observe.failed', actor: 'resources', reason: 'observe-failed', inputs: { resourceId, failure }, outcome: 'unknown', error: { class: 'observe', message: failure } });
  }

  const record = (tx: Tx, name: Parameters<typeof outbox.record>[1]['name'], extra: { kind?: 'decision' | 'action' | 'failure'; leaseId?: string | null; directiveId?: string | null; commandId?: string | null; taskId?: string | null; runId?: string | null; reason?: string | null; inputs?: Record<string, unknown>; outcome?: string | null }) =>
    outbox.record(tx, {
      component: 'resources',
      kind: extra.kind ?? 'action',
      name,
      actor: 'resources',
      leaseId: extra.leaseId ?? null,
      directiveId: extra.directiveId ?? null,
      commandId: extra.commandId ?? null,
      taskId: extra.taskId ?? null,
      runId: extra.runId ?? null,
      reason: extra.reason ?? null,
      inputs: extra.inputs ?? {},
      outcome: extra.outcome ?? null,
    });

  /** The trace of a lease event: the lease ids and the typed inputs, never the note. */
  const recordLease = (tx: Tx, name: Parameters<typeof outbox.record>[1]['name'], l: Rec, extra: { kind?: 'decision' | 'action' | 'failure'; commandId?: string | null; reason?: string | null; inputs?: Record<string, unknown>; outcome?: string | null } = {}) =>
    record(tx, name, { kind: extra.kind ?? 'action', leaseId: l.id as string, taskId: (l.taskId as string | null) ?? null, runId: (l.runId as string | null) ?? null, commandId: extra.commandId ?? null, reason: extra.reason ?? null, inputs: { resourceId: l.resourceId, ...(extra.inputs ?? {}) }, outcome: extra.outcome ?? null });

  async function leaseById(tx: Tx, id: string): Promise<Rec | null> {
    return tx.get('leases', id);
  }

  // ---- directives -------------------------------------------------------------------------------

  /** Opens a release directive unless the resource already has one. Runs inside the caller's transaction. */
  async function openDirective(tx: Tx, o: { resourceId: string; leaseId: string | null; reason: string; at: Date; commandId?: string }): Promise<{ row: Rec; created: boolean }> {
    const open = await tx.find('directives', { where: { openKey: o.resourceId }, limit: 1 });
    if (open[0]) return { row: open[0], created: false };
    stepDirective(null, 'request');
    const id = ids();
    const row: Rec = {
      id,
      resourceId: o.resourceId,
      leaseId: o.leaseId,
      reason: o.reason,
      state: 'requested',
      requestedAt: iso(o.at),
      ackBy: iso(addSec(o.at, ackBySec)),
      doneBy: null,
      endedAt: null,
      questionId: null,
      openKey: o.resourceId,
    };
    await tx.insert('directives', row);
    await record(tx, 'resources.directive.requested', { directiveId: id, leaseId: o.leaseId, commandId: o.commandId ?? null, reason: o.reason, inputs: { resourceId: o.resourceId }, outcome: 'requested' });
    return { row, created: true };
  }

  async function moveDirective(tx: Tx, row: Rec, event: DirectiveEvent, at: Date, extra: Rec = {}): Promise<Rec> {
    const step = stepDirective(row.state as DirectiveState, event);
    const closing = step.to === 'done' || step.to === 'cancelled';
    const patch: Rec = { state: step.to, ...(closing ? { endedAt: iso(at), openKey: `closed:${row.id as string}` } : {}), ...extra };
    const ok = await tx.update('directives', row.id as string, patch, { state: row.state });
    if (!ok) throw new TransitionError(`directive ${row.id as string} changed under the transition`);
    const next = { ...row, ...patch };
    const name = step.to === 'done' ? 'resources.directive.done' : step.to === 'cancelled' ? 'resources.directive.cancelled' : step.to === 'escalated' ? 'resources.directive.escalated' : null;
    if (name) await record(tx, name, { directiveId: row.id as string, leaseId: (row.leaseId as string | null) ?? null, reason: event, inputs: { resourceId: row.resourceId, from: row.state }, outcome: step.to });
    return next;
  }

  // ---- grant ------------------------------------------------------------------------------------

  /** One evaluation round over every waiting request. Safe to repeat. */
  function grantPass(_only?: string[]): Promise<{ granted: number }> {
    return serial(() => grantPassInner());
  }

  interface ResourceReading {
    obs: ResourceObservation | null;
    /** `obs` is too old for a decision: only its "not available" still counts, and that is in `busy`. The rest is for display. */
    old: boolean;
    startedAtMs: number | null;
    presenceUnknown: boolean;
    busy: boolean;
    /** There is no answer yet, or the last one is too old for what it says (its own or that of a gate). */
    notChecked: boolean;
  }

  const gatesOf = (def: Rec, allDefs: Rec[]): Rec[] => (defOf(def).gatedBy ?? []).map((g) => allDefs.find((d) => d.id === g && d.active === true)).filter((d): d is Rec => d !== undefined);
  // The user's presence is read by the resources that other resources name in `gatedBy`. A failure to read presence holds the
  // lease (R5: a read that decides a grant and cannot be read never grants). A failure to observe any other resource is advisory.
  const isGate = (id: string, allDefs: Rec[]): boolean => allDefs.some((d) => d.active === true && ((d.def as ResourceDef).gatedBy ?? []).some((g) => g === id));
  /**
   * How young the last check must be for a grant. An answer that holds a fact a grant rests on ages. One without any (an application: only its presence) holds nothing back at any
   * age, but there must have been one, because only the answer shows which kind it is. A failure does not age either: it says that nothing can be read, until a later check
   * ends, and a slow check fails long after its start; for a resource that is no gate it is advisory (R5). The same rule holds for a gate.
   */
  const grantNeed = (def: Rec): ProbeNeed => {
    const young = { maxAgeMs: PROBE_AGE.grantMs };
    const any = { maxAgeMs: Number.POSITIVE_INFINITY };
    const last = probe.read<ResourceObservation>(resourceKey(def), any);
    if (last.state !== 'ok') return any;
    const o = last.value;
    return [o.available, o.windowOpen, o.prepare, o.workspace, o.free].some((x) => x !== undefined) ? young : any;
  };
  /** No usable answer yet, for a resource or gate that a request needs. An old "not available" is one: it goes on holding. */
  const unanswered = (def: Rec): boolean => {
    const a = probe.read<ResourceObservation>(resourceKey(def), grantNeed(def));
    return a.state === 'old' && a.last?.available !== false;
  };
  /** The given resources with the gates they name, each once. */
  const withGates = (own: Rec[], allDefs: Rec[]): Rec[] => [...new Map([...own, ...own.flatMap((d) => gatesOf(d, allDefs))].map((d) => [d.id as string, d])).values()];

  /** Judges the last check of one resource and of the gates that name it (R5). An old "not available" still holds; an old "available" does not grant. */
  async function readResource(tx: Tx, def: Rec, allDefs: Rec[]): Promise<ResourceReading> {
    const resourceId = def.id as string;
    const gate = isGate(resourceId, allDefs);
    const own = seen(def, grantNeed(def));
    let busy = own.obs?.available === false;
    let notChecked = own.state === 'old' && !busy;
    let presenceUnknown = gate && own.state === 'failed';
    for (const gateId of defOf(def).gatedBy ?? []) {
      const g = allDefs.find((d) => d.id === gateId && d.active === true);
      if (!g) {
        presenceUnknown = true;
        await outbox.record(tx, { component: 'resources', kind: 'failure', name: 'resources.observe.failed', actor: 'resources', reason: 'gate-missing', inputs: { resourceId, gateId }, outcome: 'blocked', error: { class: 'config', message: `gatedBy names ${gateId}, which is not a registered resource` } });
        continue;
      }
      const s = seen(g, grantNeed(g));
      if (s.obs?.available === false) busy = true;
      else if (s.state === 'old') notChecked = true;
      else if (s.state === 'failed') presenceUnknown = true;
    }
    return { obs: own.obs, old: own.state === 'old', startedAtMs: own.startedAtMs, presenceUnknown, busy, notChecked };
  }

  /**
   * One round of grants over every waiting request, in the one queue order (R2). A request is granted as a unit: every lease of it
   * or none (G9, grant-decisions.md R2 atomic acquisition). A held request reserves the paths of all its leases for the
   * followers that overlap them, so a request for an ancestor path is not pushed back by a stream of requests for its descendants.
   * `alsoHeld` (a sweep) also refreshes the observation of resources that are only held, so what `resources` shows stays current.
   */
  async function grantPassInner(alsoHeld = false): Promise<{ granted: number }> {
    const { waiting, held0, leftover0, allDefs } = await storage.transaction(async (tx) => ({
      waiting: await tx.find('leases', { where: { state: 'requested' } }),
      held0: alsoHeld ? await tx.find('leases', { where: { state: 'granted' } }) : [],
      leftover0: await tx.find('leases', { where: { leftoverOpen: true } }),
      allDefs: await tx.find('resource_defs', {}),
    }));
    const byId = new Map(allDefs.map((d) => [d.id as string, d]));
    const defsOf = (rows: Rec[]): Rec[] => [...new Set(rows.map((l) => l.resourceId as string))].map((id) => byId.get(id)).filter((d): d is Rec => d !== undefined);
    const wanted = defsOf([...waiting, ...held0, ...leftover0]);
    const waitedFor = new Set(defsOf(waiting).map((d) => d.id as string));
    const asked = new Map(withGates(wanted, allDefs).map((d) => [resourceKey(d), d]));
    for (const lease of leftover0) {
      const def = leftoverDef(lease, byId);
      if (def) asked.set(resourceKey(def), def);
    }
    for (const def of asked.values()) await probe.ask(resourceCheck(def));
    // One turn of the event loop: a check that needs nothing from outside this process (a local machine) has its result now, without a wait.
    await new Promise((r) => setImmediate(r));
    const now = clock.now();

    const granted = await storage.transaction(async (tx) => {
      // The definitions as they are now: a resource or a gate that changed since the checks were asked for finds no result.
      const defRows = new Map((await tx.find('resource_defs', {})).map((d) => [d.id as string, d]));
      const readings = new Map<string, ResourceReading>();
      for (const { id } of wanted) {
        const def = defRows.get(id as string);
        if (!def) continue;
        // A resource that is only held is read for display: nothing waits for it.
        const before = awaited;
        const r = await readResource(tx, def, [...defRows.values()]);
        if (!waitedFor.has(id as string)) awaited = before;
        readings.set(id as string, r);
        if (!r.obs || r.startedAtMs === null) continue;
        // The time shown is the start of the check, whatever its age.
        const row: Rec = { observedAt: iso(new Date(r.startedAtMs)), present: r.obs.present, available: r.obs.available ?? null, busyReason: r.obs.busyReason ?? null };
        if (Object.keys(row).some((k) => def[k] !== row[k])) await tx.update('resource_defs', id as string, row);
      }

      // A process that outlived its lease keeps counting an instance until it is observed gone (R12). The lease's own pids are
      // looked for in the observation of its resource; an unreadable observation keeps it counting.
      const leftovers = await tx.find('leases', { where: { leftoverOpen: true } });
      for (const o of leftovers) {
        const def = leftoverDef(o, defRows);
        const left = o.leftover as Leftover | null;
        // Only a check that began after the lease ended can say that its processes are gone, and only one that reached the machine.
        const s = def ? seen(def, { maxAgeMs: PROBE_AGE.endMs, sinceMs: Date.parse(left?.at ?? '') || 0 }) : null;
        if (!s || s.state !== 'ok' || !s.obs || livenessFromObservation(s.obs).process === 'unreadable') continue;
        // An answer from before its plugin went away is not used: the signal says that the place stays taken.
        if (!opts.plugins.get(def!.plugin as string)) continue;
        const mine = (left?.pids ?? []).filter((p) => (s.obs?.pids ?? []).some((q) => q === p));
        if (mine.length > 0) continue;
        await tx.update('leases', o.id as string, { leftoverOpen: false });
        await recordLease(tx, 'resources.lease.leftover', o, { reason: 'ended', outcome: 'ended' });
        o.leftoverOpen = false;
      }

      const grantedRows = await tx.find('leases', { where: { state: 'granted' } });
      const held: HeldLease[] = [...grantedRows, ...leftovers.filter((o) => o.leftoverOpen === true)].map((l) => ({ path: l.resourceId as string, mode: storedMode(l.mode as string) }));
      const requested = (await tx.find('leases', { where: { state: 'requested' } })).map((l) => ({ id: l.id as string, priority: (l.priority as number | null) ?? 0, requestedAt: l.requestedAt as string, row: l }));
      if (requested.length === 0) return 0;
      const queue = queueOrder(requested);
      const machineOf = new Map([...defRows].map(([id, d]) => [id, (d.machine as string | null) ?? null]));
      const userMachines = new Set(grantedRows.filter((g) => g.leaseKind === 'user').map((g) => machineOf.get(g.resourceId as string) ?? null).filter((m): m is string => m !== null));
      const openDirectives = new Set((await tx.find('directives', { where: { state: { in: [...DIRECTIVE_OPEN] } } })).map((d) => d.resourceId as string));
      const approvals = await tx.find('approvals', {});
      const byRequest = new Map<string, Rec[]>();
      for (const q of queue) byRequest.set(q.row.requestKey as string, [...(byRequest.get(q.row.requestKey as string) ?? []), q.row]);

      type Verdict = { grant: true; lag: number | null } | { grant: false; reason: HoldReason; detail: HoldDetail | null };
      const evaluate = (l: Rec, group: Rec[], heads: Array<{ path: string; mode: AccessMode; reason: HoldReason; heldMinutes: number }>): Verdict | null => {
        const resourceId = l.resourceId as string;
        const fresh = defRows.get(resourceId);
        const rd = readings.get(resourceId);
        if (!fresh || fresh.active !== true || !rd) return null;
        const rdef = defOf(fresh);
        const obs = rd.old ? null : rd.obs;
        const mode = storedMode(l.mode as string);
        const kind = ((l.leaseKind as string | null) ?? 'normal') as LeaseKind;
        const linked = new Set<string>(((fresh.exclusiveWith as string[]) ?? []).filter(Boolean));
        for (const d of defRows.values()) if (((d.exclusiveWith as string[]) ?? []).some((x) => x === resourceId)) linked.add(d.id as string);
        const exclusiveWithHeld = [...linked].find((other) => grantedRows.some((g) => g.resourceId === other));
        const machine = (fresh.machine as string | null) ?? null;
        const lockCause: LockCause | null = openDirectives.has(resourceId)
          ? { cause: 'directive-open' }
          : rd.busy
            ? { cause: 'busy' }
            : exclusiveWithHeld !== undefined
              ? { cause: 'exclusive-with', with: exclusiveWithHeld }
              : machine !== null && userMachines.has(machine) && kind !== 'user' && kind !== 'fasttrack'
                ? { cause: 'user-lease' }
                : null;
        const access: AccessDecision = lockCause ? { ok: false, reason: 'resource-lock' } : decideAccess({ path: resourceId, mode, held, capacity: rdef.capacity ?? (fresh.capacity as number), readCapacity: rdef.readCapacity ?? 1 });

        const reference = (l.reference as { type: 'head' } | { type: 'revision'; revision: number } | null) ?? null;
        let workspace: 'ok' | 'behind' | 'unknown' = 'ok';
        let lag: number | null = null;
        const ws = obs?.workspace;
        if (rd.old) {
          // Nothing is known yet: the request waits for the check, not for the workspace.
        } else if (reference) {
          if (!ws || ws.revision === null) workspace = 'unknown';
          else if (reference.type === 'head') workspace = ws.head === null ? 'unknown' : ws.revision < ws.head ? 'behind' : 'ok';
          else workspace = ws.revision < reference.revision ? 'behind' : 'ok';
        } else if (ws && ws.revision !== null && ws.head !== null && ws.revision < ws.head) lag = ws.head - ws.revision;

        const readOnly = group.every((x) => storedMode(x.mode as string) === 'read');
        const need = (l.need as { memGiB: number; diskGiB: number } | null) ?? { memGiB: 0, diskGiB: 0 };
        const minimum = rdef.minimum;
        const free = obs?.free ?? { memGiB: null, diskGiB: null };
        const admission: AdmissionDecision = minimum && !rd.old ? admit({ readOnly, need, free, minimum }) : { ok: true };
        const scopes = approvals.filter((a) => a.requestKey === l.requestKey).map((a) => a.scope as 'irreversible' | 'touchesOrphan');
        const exempt = kind === 'user' || kind === 'fasttrack';
        // R2: a follower is held back only on the paths the head wants, and a read does not contend with a write (G3, R3-b).
        const reservedByHead = !exempt && heads.some((h) => pathsOverlap(h.path, resourceId) && headBlocksFollower(h, h.mode === 'exclusive' || mode === 'exclusive' || h.mode === mode, reserveCapMin));
        const ev = evaluateRequest({
          needsApproval: needsApproval({ irreversible: l.irreversible === true, touchesOrphan: l.touchesOrphan === true, approvalScopes: scopes }),
          windowOpen: obs?.windowOpen !== false,
          presenceUnknown: rd.presenceUnknown,
          workspace,
          prepare: obs?.prepare ?? 'done',
          access,
          admission,
          reservedByHead,
        });
        // Everything that is known passes. A missing check is the reason only now, so it never hides a real one.
        if (ev.grant && rd.notChecked) return { grant: false, reason: 'resource-lock', detail: { cause: 'not-checked' } };
        if (ev.grant) return { grant: true, lag };
        let detail: HoldDetail | null = ev.detail ?? null;
        if (!detail && (ev.reason === 'capacity-disk' || ev.reason === 'capacity-memory') && minimum) {
          const f = ev.reason === 'capacity-disk' ? free.diskGiB : free.memGiB;
          if (f !== null) detail = { freeGiB: f, minimumGiB: ev.reason === 'capacity-disk' ? minimum.diskGiB : minimum.memGiB };
        }
        if (!detail && ev.reason === 'resource-lock' && lockCause) detail = lockCause.with ? { cause: lockCause.cause, with: lockCause.with } : { cause: lockCause.cause };
        return { grant: false, reason: ev.reason, detail };
      };

      const waitsForCheck = (d: HoldDetail | null): boolean => d !== null && 'cause' in d && d.cause === 'not-checked';
      let count = 0;
      /** The held requests ahead of the one being decided (R2): their paths, mode, reason and how long they have been held. */
      const heads: Array<{ path: string; mode: AccessMode; reason: HoldReason; heldMinutes: number }> = [];
      const done = new Set<string>();
      for (const item of queue) {
        const key = item.row.requestKey as string;
        if (done.has(key)) continue;
        done.add(key);
        const group = byRequest.get(key) ?? [];
        const verdicts = group.map((l) => ({ l, v: evaluate(l, group, heads) }));
        // A lease whose resource is gone or switched off cannot be decided: the request waits (a sweep denies it).
        if (verdicts.some((x) => x.v === null)) continue;
        const blocking = verdicts
          .map((x) => x.v as Verdict)
          .filter((v): v is Extract<Verdict, { grant: false }> => !v.grant)
          // A missing check comes last of all: it must not hide what is known to stop another resource of the request.
          .sort((a, b) => Number(waitsForCheck(a.detail)) - Number(waitsForCheck(b.detail)) || HOLD_PRIORITY.indexOf(a.reason) - HOLD_PRIORITY.indexOf(b.reason))[0];

        if (blocking) {
          // The whole request holds, and every lease of it shows the reason of the one that stops it.
          for (const { l } of verdicts) {
            const prevReason = (l.blockedReason as HoldReason | null) ?? null;
            const patch: Rec = {};
            // An event only when the reason code changes; the numbers of the detail are updated in place (R14).
            if (holdEventNeeded(prevReason, blocking.reason)) patch.blockedReason = blocking.reason;
            if (JSON.stringify(blocking.detail) !== JSON.stringify((l.holdDetail as HoldDetail | null) ?? null)) patch.holdDetail = blocking.detail;
            if (!l.holdSince) patch.holdSince = iso(now);
            if (Object.keys(patch).length > 0) await tx.update('leases', l.id as string, patch);
            if (holdEventNeeded(prevReason, blocking.reason)) await recordLease(tx, 'resources.lease.blocked', l, { kind: 'decision', reason: blocking.reason, outcome: 'blocked' });
            heads.push({ path: l.resourceId as string, mode: storedMode(l.mode as string), reason: blocking.reason, heldMinutes: minutesBetween((patch.holdSince as string | undefined) ?? (l.holdSince as string | null), now) });
          }
          continue;
        }

        // Every lease can be granted: grant them together.
        const toHold: HeldLease[] = [];
        for (const { l, v } of verdicts) {
          const resourceId = l.resourceId as string;
          const rdef = defOf(defRows.get(resourceId)!);
          const step = stepLease('requested', 'grant');
          const ttl = l.ttlSec as number;
          const by = startByMs(now.getTime(), startWithinOf(resourceId, rdef.startWithinMin, l));
          const patch: Rec = { state: step.to, grantedAt: iso(now), startBy: by === null ? null : new Date(by).toISOString(), expiresAt: ttl > 0 ? iso(addSec(now, ttl)) : null, blockedReason: null, holdDetail: null, holdSince: null };
          // The round holds the serial slot, so the row cannot have changed; a failure here rolls the whole transaction back and no lease of the request is granted.
          if (!(await tx.update('leases', l.id as string, patch, { state: 'requested' }))) throw new TransitionError(`lease ${l.id as string} changed under the grant`);
          toHold.push({ path: resourceId, mode: storedMode(l.mode as string) });
          count++;
          const lag = v && v.grant ? v.lag : null;
          await recordLease(tx, 'resources.lease.granted', l, { kind: 'decision', inputs: { mode: storedMode(l.mode as string), holder: l.holder, ...(lag !== null ? { workspaceLag: lag } : {}) }, outcome: 'granted' });
        }
        held.push(...toHold);
      }
      return count;
    });
    return { granted };
  }

  // ---- reclaim, deny, release -------------------------------------------------------------------

  type ReclaimWhy = 'reclaimed' | 'unknown-lease' | 'not-granted' | 'exempt' | 'user-lease' | 'not-overdue' | 'unknown' | 'protected' | 'active' | 'would-end';

  const UNREADABLE: LivenessReading = { process: 'unreadable', useReadable: false, lastUseAt: null, signals: [] };
  const ownProcesses = (l: Rec) => (l.processes as Array<{ pid: number; bornAt: string }> | null) ?? [];
  /** The plugin's own `liveness` of one lease as a check; null when the plugin has none and its `observe` is read. */
  function livenessCheck(l: Rec, def: Rec): Check<LivenessReading> | null {
    const plugin = opts.plugins.get(def.plugin as string);
    const read = plugin?.liveness?.bind(plugin);
    if (!read) return null;
    return { key: `lease:${l.id as string}:${l.grantedAt as string}:${JSON.stringify(ownProcesses(l))}:${resourceKey(def)}`, name: def.id as string, run: () => read(defOf(def), { processes: ownProcesses(l), since: l.grantedAt as string }), isSilent: (r) => r.process === 'unreadable', isUnread: (r) => r.process === 'unreadable' };
  }

  /** Asks for the check that a reclaim, or the warning before it, rests on. Without a `liveness` of the plugin that is the check of the resource (livenessFromObservation). */
  async function askLiveness(l: Rec, def: Rec | null | undefined): Promise<void> {
    if (!def) return;
    const own = livenessCheck(l, def);
    await (own ? probe.ask(own) : probe.ask(resourceCheck(def)));
  }

  /**
   * The reading of one lease and the start of the check it comes from; without a usable one, unreadable. The evidence is the activity of the processes in this lease's own record
   * (D6): the activity of the resource as a whole, which other leases make, says nothing about this one, so without a record no activity counts.
   */
  function readLiveness(l: Rec, def: Rec | null | undefined, sinceMark?: number): { reading: LivenessReading; atMs: number | null } {
    if (!def) return { reading: { process: 'present', useReadable: false, lastUseAt: null, signals: [] }, atMs: null };
    const need: ProbeNeed = { ...endNeed(l), ...(sinceMark !== undefined ? { sinceMark } : {}) };
    const check = livenessCheck(l, def);
    if (check) {
      const a = probe.read<LivenessReading>(check.key, need);
      if (a.state === 'old') awaited = true;
      return { reading: a.state === 'ok' ? a.value : UNREADABLE, atMs: a.startedAtMs };
    }
    const s = seen(def, need);
    return { reading: s.state === 'ok' ? livenessFromObservation(s.obs, ownProcesses(l), l.grantedAt as string) : UNREADABLE, atMs: s.startedAtMs };
  }

  /**
   * R11 for one lease at one moment: the decision and the liveness it rests on. The sweep reclaims with it at `atMs` = now; the warning before an inactive reclaim asks the same
   * function for the moment the reclaim could first happen, so the two cannot drift (one predicate, `reclaimDecision`).
   */
  async function decideReclaimAt(tx: Tx, l: Rec, def: Rec | null | undefined, reading: LivenessReading, atMs: number): Promise<ReturnType<typeof reclaimDecision>> {
      const rdef = def ? defOf(def) : null;
      const machine = (def?.machine as string | null) ?? null;
      let machineHasUserLease = false;
      if (machine !== null) {
        const defs = await tx.find('resource_defs', { where: { machine } });
        for (const d of defs) if ((await tx.find('leases', { where: { resourceId: d.id as string, state: 'granted', leaseKind: 'user' }, limit: 1 })).length > 0) machineHasUserLease = true;
      }
      const grantedAtMs = Date.parse(l.grantedAt as string);
      const liveness = livenessState(reading, { nowMs: atMs, quietMin: rdef?.quietMin ?? inactiveMin, heartbeatMs: l.heartbeatAt ? Date.parse(l.heartbeatAt as string) : null, grantedAtMs, keepaliveExpected: true });
      const d = reclaimDecision({
        nowMs: atMs,
        grantedAtMs,
        etaMin: (l.etaMin as number | null) ?? Number.POSITIVE_INFINITY,
        liveness,
        kind: ((l.leaseKind as string | null) ?? 'normal') as LeaseKind,
        reclaimMode: reclaimModeOf(rdef),
        phase: ((l.phase as string | null) ?? 'idle') as LeasePhase,
        jobOpen: l.jobOpen === true,
        machineHasUserLease,
      });
    return d;
  }

  /** R11 for one lease. The reads happen first, each with its own failure handling (G7); the decision and the event share one transaction. */
  async function tryReclaim(leaseId: string, now: Date, o: { bySweep?: boolean; sinceMark?: number } = {}): Promise<ReclaimWhy> {
    const pre = await storage.transaction((tx) => leaseById(tx, leaseId));
    if (!pre) return 'unknown-lease';
    if (pre.state !== 'granted') return 'not-granted';
    if (pre.etaMin === null || pre.etaMin === undefined) return 'exempt';
    // A person or the owner cannot heartbeat: silence says nothing about them (lease-reclaim.md 1).
    if (/^(person:|owner$)/.test(String(pre.holder))) return 'exempt';
    await askLiveness(pre, await storage.transaction((tx) => tx.get('resource_defs', pre.resourceId as string)));
    return storage.transaction(async (tx) => {
      const l = await leaseById(tx, leaseId);
      if (!l) return 'unknown-lease';
      if (l.state !== 'granted') return 'not-granted';
      const def = await tx.get('resource_defs', l.resourceId as string);
      const { reading, atMs } = readLiveness(l, def, o.sinceMark);
      // The lease is judged at the start of the check: a use between that moment and now is not in the reading, so the time since then must not count as silence.
      const d = await decideReclaimAt(tx, l, def, reading, Math.min(now.getTime(), atMs ?? Number.POSITIVE_INFINITY));
      if (d.action === 'none') return d.why;
      // `warn` governs only what the sweep does by itself (lease-reclaim.md 7.2): it says once what `on` would end. An explicit reclaim is a person's decision and ends the lease.
      if (o.bySweep && reclaimModeOf(def ? defOf(def) : null) === 'warn') {
        const notices = (l.notices as Array<{ kind: string; at: string; ignoredAt: string | null }> | null) ?? [];
        if (notices.some((n) => n.kind === 'would-end')) return 'active';
        await tx.update('leases', leaseId, { notices: [...notices, { kind: 'would-end', at: iso(now), ignoredAt: null }] });
        await recordLease(tx, 'resources.lease.would_end', l, { kind: 'decision', reason: 'inactive', inputs: { resourceId: l.resourceId, holder: l.holder, etaMin: l.etaMin, inactiveMin }, outcome: 'granted' });
        return 'would-end';
      }
      const step = stepLease('granted', 'reclaim');
      const patch: Rec = { state: step.to, endedAt: iso(now), endReason: step.endReason ?? null, outcome: 'aborted' };
      if (!(await tx.update('leases', leaseId, patch, { state: 'granted' }))) return 'not-granted';
      await recordLease(tx, 'resources.lease.reclaimed', l, { kind: 'decision', reason: d.endReason, inputs: { etaMin: l.etaMin, inactiveMin }, outcome: 'released' });
      return 'reclaimed';
    });
  }

  async function denyLease(tx: Tx, l: Rec, reason: 'invalid-request' | 'unknown-resource' | 'approval-expired', at: Date, commandId?: string): Promise<void> {
    const step = stepLease('requested', 'deny');
    await tx.update('leases', l.id as string, { state: step.to, endedAt: iso(at), endReason: step.endReason ?? null, denyReason: reason, blockedReason: null, holdDetail: null, holdSince: null }, { state: 'requested' });
    await recordLease(tx, 'resources.lease.denied', l, { kind: 'decision', commandId: commandId ?? null, reason, outcome: 'released' });
  }

  // ---- sweep ------------------------------------------------------------------------------------

  function sweep(nowIso?: string) {
    return serial(async () => {
      const now = nowIso ? new Date(nowIso) : clock.now();
      const report = { granted: 0, revoked: 0, expired: 0, directivesDone: 0, directivesEscalated: 0, observeFailures: 0, reclaimed: 0, reclaimUnknown: 0, denied: 0, holderGone: 0, wouldEnd: 0 };
      if (!opts.besideRounds) failedChecks = 0;

      // 0. A request that has waited for an approval for `approvalWaitMin` minutes is denied (R7).
      await storage.transaction(async (tx) => {
        for (const l of await tx.find('leases', { where: { state: 'requested', blockedReason: 'needs-approval' } })) {
          if (!approvalWaitOver(minutesBetween(l.holdSince as string | null, now), approvalWaitMin)) continue;
          await denyLease(tx, l, 'approval-expired', now);
          report.denied++;
        }
      });

      // 0b. A waiting request whose resource is gone or switched off is denied as a unit (R1, 6).
      await storage.transaction(async (tx) => {
        const gone = new Set<string>();
        for (const l of await tx.find('leases', { where: { state: 'requested' } })) {
          const d = await tx.get('resource_defs', l.resourceId as string);
          if (!d || d.active !== true) gone.add(l.requestKey as string);
        }
        for (const l of await tx.find('leases', { where: { state: 'requested' } })) {
          if (!gone.has(l.requestKey as string)) continue;
          await denyLease(tx, l, 'unknown-resource', now);
          report.denied++;
        }
      });

      // 0. R8 warning: a grant that is about to be revoked as `not-started` says so first, once (a notice on the lease and a trace event).
      await storage.transaction(async (tx) => {
        for (const l of await withStartBy(tx, await tx.find('leases', { where: { state: 'granted' } }))) {
          if (l.startedAt || l.heartbeatAt || !l.startBy) continue;
          const from = warnFromMs(l);
          if (from === null || now.getTime() < from || now.getTime() >= Date.parse(l.startBy as string)) continue;
          const notices = (l.notices as Array<{ kind: string; at: string; ignoredAt: string | null }> | null) ?? [];
          if (notices.some((n) => n.kind === 'unstarted')) continue;
          await tx.update('leases', l.id as string, { notices: [...notices, { kind: 'unstarted', at: iso(now), ignoredAt: null }] });
          await recordLease(tx, 'resources.lease.not_started_warning', l, { kind: 'decision', reason: 'not-started-soon', inputs: { resourceId: l.resourceId, holder: l.holder, startBy: l.startBy }, outcome: 'warned' });
        }
      });

      // 1. Leases that never started and leases past their end.
      const expiredExternal = await storage.transaction(async (tx) => {
        const out: Array<{ leaseId: string; resourceId: string }> = [];
        for (const l of await withStartBy(tx, await tx.find('leases', { where: { state: 'granted' } }))) {
          const nowMs = now.getTime();
          const startedAt = (l.startedAt as string | null) ?? (l.heartbeatAt as string | null);
          const never = notStarted({ nowMs, startByMs: l.startBy ? Date.parse(l.startBy as string) : null, startedAtMs: startedAt ? Date.parse(startedAt) : null });
          const expired = !never && l.expiresAt !== null && l.expiresAt !== undefined && nowMs > Date.parse(l.expiresAt as string);
          if (!never && !expired) continue;
          const step = stepLease('granted', never ? 'not-started' : 'expire');
          const reclaim = expired && l.holderKind === 'run' ? 'pending' : 'none';
          const patch: Rec = { state: step.to, endedAt: iso(now), endReason: step.endReason ?? null, reclaim };
          if (!(await tx.update('leases', l.id as string, patch, { state: 'granted' }))) continue;
          if (never) {
            report.revoked++;
            await record(tx, 'resources.lease.revoked', { kind: 'decision', leaseId: l.id as string, taskId: (l.taskId as string | null) ?? null, runId: (l.runId as string | null) ?? null, reason: 'not-started', inputs: { resourceId: l.resourceId, startBy: l.startBy }, outcome: 'revoked' });
          } else {
            report.expired++;
            await record(tx, 'resources.lease.expired', { kind: 'decision', leaseId: l.id as string, taskId: (l.taskId as string | null) ?? null, runId: (l.runId as string | null) ?? null, reason: 'expired', inputs: { resourceId: l.resourceId, expiresAt: l.expiresAt, reclaim }, outcome: 'expired' });
            // M5 (#2089 U3): the end of the right and the block against the next holder are one step. The directive is opened in this transaction, so a crash
            // after it can never leave an ended lease of an outside holder without the directive that holds the resource until its end is confirmed.
            if (l.holderKind === 'external') {
              await openDirective(tx, { resourceId: l.resourceId as string, leaseId: l.id as string, reason: 'lease-expired', at: now });
              out.push({ leaseId: l.id as string, resourceId: l.resourceId as string });
            }
          }
        }
        return out;
      });

      // 1b. Overdue session grants: reclaim only when every condition of R11 holds. Unreadable evidence is no reclaim and marks the round `unknown`.
      const candidates = await storage.transaction((tx) => tx.find('leases', { where: { state: 'granted' } }));
      for (const l of candidates) {
        if (l.etaMin === null || l.etaMin === undefined) continue;
        if (now.getTime() <= Date.parse(l.grantedAt as string) + (l.etaMin as number) * 60_000) continue;
        const why = await tryReclaim(l.id as string, now, { bySweep: true });
        if (why === 'reclaimed') report.reclaimed++;
        else if (why === 'would-end') report.wouldEnd++;
        else if (why === 'unknown') report.reclaimUnknown++;
      }

      // 1b2. lease-reclaim.md 6: a granted, overdue, silent lease is warned once, `inactiveWarnLeadMin` before R11 can reclaim it (a notice on the lease and a trace event, as the not-started warning).
      // The window comes from the pure facts of the lease; whether R11 would really reclaim is asked of the same predicate the sweep uses (`decideReclaimAt`), at the moment of the reclaim,
      // so a lease R11 protects (critical phase, open job, user lease on the machine, process evidence, not reclaimable) is never warned.
      const warnCandidates: Array<{ id: string; at: number }> = [];
      const grantedNow = await storage.transaction((tx) => tx.find('leases', { where: { state: 'granted' } }));
      for (const l of grantedNow) {
        if (l.etaMin === null || l.etaMin === undefined || l.leaseKind !== 'normal' || /^(person:|owner$)/.test(String(l.holder))) continue;
        const rd = await storage.transaction((tx) => tx.get('resource_defs', l.resourceId as string));
        if (!rd || reclaimModeOf(defOf(rd)) !== 'on') continue; // `warn` says `would-end` instead; `off` never
        const at = inactiveReclaimAtMs({ grantedAt: l.grantedAt as string, etaMin: l.etaMin as number, heartbeatAt: (l.heartbeatAt as string | null) ?? null, startedAt: (l.startedAt as string | null) ?? null }, defOf(rd).quietMin ?? inactiveMin);
        if (!Number.isFinite(at)) continue;
        if (now.getTime() < at - inactiveWarnLeadMin * 60_000 || now.getTime() >= at) continue;
        if (((l.notices as Array<{ kind: string }> | null) ?? []).some((n) => n.kind === 'inactive')) continue;
        warnCandidates.push({ id: l.id as string, at });
      }
      for (const c of warnCandidates) {
        const pre = await storage.transaction((tx) => tx.get('leases', c.id));
        if (!pre || pre.state !== 'granted') continue;
        await askLiveness(pre, await storage.transaction((tx) => tx.get('resource_defs', pre.resourceId as string)));
        await storage.transaction(async (tx) => {
          const l = await tx.get('leases', c.id);
          if (!l || l.state !== 'granted') return;
          const notices = (l.notices as Array<{ kind: string; at: string; ignoredAt: string | null }> | null) ?? [];
          if (notices.some((n) => n.kind === 'inactive')) return;
          const def = await tx.get('resource_defs', l.resourceId as string);
          const { reading } = readLiveness(l, def);
          const d = await decideReclaimAt(tx, l, def, reading, c.at + 1); // R11 reclaims strictly after the boundary (`<=` is still active/not overdue)
          if (d.action !== 'reclaim') return;
          await tx.update('leases', c.id, { notices: [...notices, { kind: 'inactive', at: iso(now), ignoredAt: null }] });
          await recordLease(tx, 'resources.lease.inactive_warning', l, { kind: 'decision', reason: 'inactive-soon', inputs: { resourceId: l.resourceId, holder: l.holder, reclaimAt: new Date(c.at).toISOString() }, outcome: 'granted' });
        });
      }

      // 1b3. lease-reclaim.md 6: a queued request whose own waiter has been silent past the queue limit is cancelled (`holder-gone`). Each request is judged by itself; a person, the owner
      // and a run holder are never cancelled this way, and another lease of the same holder string proves nothing either way.
      report.holderGone += await storage.transaction(async (tx) => {
        let n = 0;
        for (const q of await tx.find('leases', { where: { state: 'requested' } })) {
          if (q.holderKind !== 'external' || /^(person:|owner$)/.test(String(q.holder))) continue;
          const silent = queueSilentMs({ requestedAt: q.requestedAt as string, heartbeatAt: (q.heartbeatAt as string | null) ?? null }, now.getTime());
          if (silent === null || silent <= queueMaxSilentMin * 60_000) continue; // unreadable timestamps are unknown: the request is kept (fail-open)
          const step = stepLease('requested', 'holder-gone');
          if (!(await tx.update('leases', q.id as string, { state: step.to, endedAt: iso(now), endReason: step.endReason ?? null, blockedReason: null, holdDetail: null, holdSince: null }, { state: 'requested' }))) continue;
          await recordLease(tx, 'resources.lease.holder_gone', q, { kind: 'decision', reason: 'queue-silent', inputs: { resourceId: q.resourceId, holder: q.holder, silentMin: Math.floor(silent / 60_000) }, outcome: 'released' });
          n++;
        }
        return n;
      });

      // 1c. A `yield` notice that nobody followed with a release is raised once (R13).
      await storage.transaction(async (tx) => {
        for (const l of await tx.find('leases', { where: { state: 'granted' } })) {
          const notices = (l.notices as Array<{ kind: 'hold' | 'yield'; at: string; ignoredAt: string | null }> | null) ?? [];
          let changed = false;
          const next = notices.map((n) => {
            if (n.kind !== 'yield' || n.ignoredAt !== null || !yieldIgnored(Date.parse(n.at), now.getTime(), false, yieldIgnoredMin)) return n;
            changed = true;
            return { ...n, ignoredAt: iso(now) };
          });
          if (!changed) continue;
          await tx.update('leases', l.id as string, { notices: next });
          await recordLease(tx, 'resources.lease.yield_ignored', l, { kind: 'decision', reason: 'yield-ignored', inputs: { owner: l.holder }, outcome: 'raised' });
        }
      });

      /** Only a confirmed absence (M6), seen by a check that began after the directive, closes it; an unreadable or unreachable resource keeps it open. */
      const seenGone = async (tx: Tx, directive: Rec): Promise<'gone' | 'there' | 'not-checked'> => {
        const def = await tx.get('resource_defs', directive.resourceId as string);
        if (!def) return 'there';
        const s = seen(def, { maxAgeMs: PROBE_AGE.endMs, sinceMs: Date.parse(directive.requestedAt as string) || 0 });
        if (s.state === 'old') return 'not-checked';
        return s.state === 'ok' && confirmedAbsent(s.obs) ? 'gone' : 'there';
      };

      // 2. A resource that an outside holder still has up after the lease ended gets a release directive.
      //    The system only asks; it never ends the process (core 4.6).
      for (const e of expiredExternal) {
        await askFor(e.resourceId);
        await storage.transaction(async (tx) => {
          const own = (await tx.find('directives', { where: { leaseId: e.leaseId, state: 'requested' }, limit: 1 }))[0];
          if (own && (await seenGone(tx, own)) === 'gone') await moveDirective(tx, own, 'observed-gone', now);
        });
      }

      // 3. Follow up open directives.
      const open = await storage.transaction((tx) => tx.find('directives', { where: { state: { in: [...DIRECTIVE_OPEN] } } }));
      for (const d of open) {
        await askFor(d.resourceId as string);
        await storage.transaction(async (tx) => {
          const row = await tx.get('directives', d.id as string);
          if (!row || row.state !== d.state) return;
          const what = await seenGone(tx, row);
          // An overdue directive waits for the check that is on its way, for as long as a check may take, before a person is asked.
          const overdueMs = now.getTime() - Date.parse(row.ackBy as string);
          if (what === 'gone' && directiveNext(row.state as DirectiveState, 'observed-gone')) {
            await moveDirective(tx, row, 'observed-gone', now);
            report.directivesDone++;
          } else if (row.state === 'requested' && overdueMs > (what === 'not-checked' ? PROBE_AGE.endMs : 0)) {
            const expired = await moveDirective(tx, row, 'ack-timeout', now);
            await moveDirective(tx, expired, 'escalate', now);
            report.directivesEscalated++;
          }
        });
      }

      // 4. Grant what the cleanup freed.
      const g = await grantPassInner(true);
      report.granted = g.granted;
      // Beside the rounds: the failures since the last sweep. Inline: those of this sweep.
      report.observeFailures = failedChecks;
      failedChecks = 0;
      return report;
    });
  }

  /** How long a command waits for a check of its own. */
  const COMMAND_WAIT_MS = 15_000;
  const REQUEST_WAIT_MS = 5_000;

  /** Beside the rounds only: reads the machines and gates that decide these requests, when their last check is too old. */
  async function checkForGrant(leaseIds: string[]): Promise<void> {
    if (!opts.besideRounds) return;
    const defs = await storage.transaction(async (tx) => {
      const allDefs = await tx.find('resource_defs', {});
      const rows = await Promise.all(leaseIds.map((id) => leaseById(tx, id)));
      return withGates(allDefs.filter((d) => rows.some((l) => l?.resourceId === d.id)), allDefs).filter((d) => probe.read(resourceKey(d), grantNeed(d)).state === 'old');
    });
    await Promise.all(defs.map((d) => probe.fresh(resourceCheck(d), REQUEST_WAIT_MS)));
  }

  async function checkForReclaim(leaseId: string): Promise<void> {
    if (!opts.besideRounds) return;
    const { l, def } = await storage.transaction(async (tx) => {
      const row = await leaseById(tx, leaseId);
      return { l: row, def: row ? await tx.get('resource_defs', row.resourceId as string) : null };
    });
    if (l?.state !== 'granted' || !def) return;
    const own = livenessCheck(l, def);
    await (own ? probe.fresh(own, COMMAND_WAIT_MS) : probe.fresh(resourceCheck(def), COMMAND_WAIT_MS));
  }

  const once = async <T>(commandId: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    storage.transaction(async (tx) => {
      const prev = await tx.get('commands', commandId);
      if (prev) return prev.result as T;
      const result = await fn(tx);
      await tx.insert('commands', { id: commandId, result: result as unknown, at: iso(clock.now()) });
      return result;
    });

  const views = async (ids_: string[]): Promise<LeaseView[]> =>
    storage.transaction(async (tx) => {
      const out: LeaseView[] = [];
      for (const id of ids_) {
        const r = await leaseById(tx, id);
        if (r) out.push(leaseView(r));
      }
      return out;
    });

  /** The reply of a request or amend (R9): hold reason, rank, next evaluation, the resources and the leases it waits for. */
  async function replyFor(requestKey: string): Promise<ReturnType<typeof requestReply> & { resources: string[]; conflicts: string[] }> {
    return storage.transaction(async (tx) => {
      const own = (await tx.find('leases', { where: { requestKey }, orderBy: [{ field: 'id' }] })).filter((l) => l.state === 'requested' || l.state === 'granted');
      const granted = await tx.find('leases', { where: { state: 'granted' } });
      let holdReason: HoldReason | null = null;
      let rank = 0;
      const conflicts = new Set<string>();
      for (const l of own) {
        if (l.state !== 'requested') continue;
        const reason = (l.blockedReason as HoldReason | null) ?? null;
        if (reason && !holdReason) holdReason = reason;
        const queue = queueOrder((await tx.find('leases', { where: { resourceId: l.resourceId as string, state: 'requested' } })).map((x) => ({ id: x.id as string, priority: (x.priority as number | null) ?? 0, requestedAt: x.requestedAt as string })));
        const place = queue.findIndex((x) => x.id === l.id) + 1;
        if (place > 0 && (rank === 0 || place < rank)) rank = place;
        if (reason === 'resource-lock' || reason === 'capacity') {
          const mode = storedMode(l.mode as string);
          for (const g of granted) if (pathsOverlap(g.resourceId as string, l.resourceId as string) && (reason === 'resource-lock' ? !modesCompatible(storedMode(g.mode as string), mode) : storedMode(g.mode as string) === mode)) conflicts.add(g.id as string);
        }
      }
      return { ...requestReply({ holdReason, rank, nowMs: clock.now().getTime(), roundSec }), resources: own.map((l) => l.resourceId as string), conflicts: [...conflicts].sort() };
    });
  }

  /** Every resource with the number of grants it holds, read inside the caller's transaction. */
  const resourceViews = async (tx: Tx): Promise<ResourceView[]> => {
    const out: ResourceView[] = [];
    for (const d of await tx.find('resource_defs', { orderBy: [{ field: 'id' }] })) {
      const held = (await tx.find('leases', { where: { resourceId: d.id as string, state: 'granted' } })).length;
      const rdef = defOf(d);
      out.push({
        id: d.id as string,
        plugin: d.plugin as string,
        kind: d.kind as string,
        machine: (d.machine as string | null) ?? null,
        capacity: d.capacity as number,
        readCapacity: rdef.readCapacity ?? 1,
        startWithinMin: startWithinOf(d.id as string, rdef.startWithinMin),
        userProtected: d.userProtected as boolean,
        active: d.active as boolean,
        exclusiveWith: (d.exclusiveWith as string[]) ?? [],
        observedAt: (d.observedAt as string | null) ?? null,
        present: (d.present as boolean | null) ?? null,
        available: (d.available as boolean | null) ?? null,
        busyReason: (d.busyReason as string | null) ?? null,
        held,
      });
    }
    return out;
  };

  const handlers: Handlers<typeof resourcesContract> = {
    // No command cache: loading the list is the same for the same input, and a repeat of an old list (A, B, A) must apply again.
    async syncDefs({ defs }) {
      return storage.transaction(async (tx) => {
        const seen = new Set<string>();
        let active = 0;
        for (const d of defs) {
          seen.add(d.id);
          const row: Rec = {
            plugin: d.plugin,
            kind: d.kind ?? d.plugin,
            machine: d.machine ?? null,
            capacity: d.capacity,
            userProtected: d.userProtected,
            active: d.enabled,
            exclusiveWith: d.exclusiveWith,
            def: d,
          };
          const old = await tx.get('resource_defs', d.id);
          if (old) {
            // Preserve the question for every open leftover, including ones created before this field existed.
            if (resourceKey(old) !== resourceKey({ ...row, id: d.id })) {
              for (const lease of await tx.find('leases', { where: { resourceId: d.id, leftoverOpen: true } })) {
                const left = lease.leftover as Leftover | null;
                if (left && !left.definition) await tx.update('leases', lease.id as string, { leftover: { ...left, definition: defOf(old) } });
              }
            }
            await tx.update('resource_defs', d.id, row);
          } else await tx.insert('resource_defs', { id: d.id, ...row, observedAt: null, present: null, available: null, busyReason: null });
          if (d.enabled) active++;
        }
        let inactive = defs.length - active;
        for (const r of await tx.find('resource_defs', {})) {
          if (!seen.has(r.id as string) && r.active === true) {
            await tx.update('resource_defs', r.id as string, { active: false });
            inactive++;
          }
        }
        return { active, inactive };
      });
    },

    async importGrants({ commandId, dryRun, entries }) {
      const now = clock.now();
      const run = async (tx: Tx, write: boolean) => {
        const defs = new Map((await tx.find('resource_defs', {})).map((d) => [d.id as string, d]));
        const held: HeldLease[] = (await tx.find('leases', { where: { state: 'granted' } })).map((l) => ({ path: l.resourceId as string, mode: storedMode(l.mode as string) }));
        const groups = new Map<string, GrantSnapshotEntry[]>();
        for (const e of entries) groups.set(e.requestKey, [...(groups.get(e.requestKey) ?? []), e]);
        const report = { dryRun, imported: { held: 0, waiting: 0 }, alreadyImported: [] as string[], refused: [] as Array<{ requestKey: string; reason: 'unknown-resource' | 'mixed-state' | 'conflicts-with-held' | 'duplicate-resource' | 'invalid-time' | 'inactive-resource' | 'mixed-holder' }>, orderDiffers: [] as string[] };
        // The last request time per resource and priority: a later waiting request is never earlier than an earlier one, so the queue keeps the snapshot order.
        const lastAt = new Map<string, number>();
        const waitingOrder = new Map<string, Array<{ key: string; priority: number; at: string }>>();
        for (const [requestKey, group] of groups) {
          if ((await tx.find('leases', { where: { requestKey }, limit: 1 })).length > 0) {
            report.alreadyImported.push(requestKey);
            continue;
          }
          const refuse = (reason: (typeof report.refused)[number]['reason']) => void report.refused.push({ requestKey, reason });
          if (group.some((e) => !defs.get(e.resource))) { refuse('unknown-resource'); continue; }
          if (group.some((e) => defs.get(e.resource)!.active !== true)) { refuse('inactive-resource'); continue; }
          if (new Set(group.map((e) => `${e.holder}
${e.priority}`)).size > 1) { refuse('mixed-holder'); continue; }
          if (new Set(group.map((e) => e.resource)).size !== group.length) { refuse('duplicate-resource'); continue; }
          if (new Set(group.map((e) => e.grantedAt === null)).size > 1) { refuse('mixed-state'); continue; }
          // Every time field must be a real ISO UTC time (the storage refuses anything else, which would fail the whole import), a grant is not earlier than its request, and no time is in the future.
          const iso_ = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
          const bad = (t: string | null): boolean => t !== null && (!iso_.test(t) || Number.isNaN(Date.parse(t)) || Date.parse(t) > now.getTime());
          if (group.some((e) => bad(e.requestedAt) || bad(e.grantedAt) || bad(e.startedAt) || bad(e.heartbeatAt) || (e.grantedAt !== null && Date.parse(e.grantedAt) < Date.parse(e.requestedAt)))) { refuse('invalid-time'); continue; }
          const isHeld = group[0]!.grantedAt !== null;
          if (isHeld) {
            const added: HeldLease[] = [];
            const ok = group.every((e) => {
              const d = defOf(defs.get(e.resource)!);
              const verdict = decideAccess({ path: e.resource, mode: e.mode, held: [...held, ...added], capacity: d.capacity, readCapacity: d.readCapacity });
              if (verdict.ok) added.push({ path: e.resource, mode: e.mode });
              return verdict.ok;
            });
            if (!ok) { refuse('conflicts-with-held'); continue; }
            held.push(...added);
            report.imported.held++;
          } else report.imported.waiting++;
          const times = group.map((e) => {
            if (isHeld) return e.requestedAt;
            const k = `${e.resource}:${e.priority}`;
            const prev = lastAt.get(k);
            const at = Date.parse(e.requestedAt);
            const fixed = prev !== undefined && at <= prev ? prev + 1 : at;
            lastAt.set(k, fixed);
            const text = new Date(fixed).toISOString();
            waitingOrder.set(e.resource, [...(waitingOrder.get(e.resource) ?? []), { key: requestKey, priority: e.priority, at: text }]);
            return text;
          });
          if (!write) continue;
          for (const [i, e] of group.entries()) {
            const requestedAt = times[i]!;
            stepLease(null, 'request');
            if (isHeld) stepLease('requested', 'grant');
            const id = ids();
            const row: Rec = {
              id,
              requestKey,
              resourceId: e.resource,
              mode: e.mode,
              state: isHeld ? 'granted' : 'requested',
              holder: e.holder,
              holderKind: 'external',
              taskId: e.taskId,
              runId: null,
              host: null,
              priority: e.priority,
              requestedAt,
              grantedAt: e.grantedAt,
              startBy: null,
              expiresAt: null,
              heartbeatAt: isHeld ? (e.heartbeatAt ?? iso(now)) : null,
              ttlSec: 0,
              endedAt: null,
              endReason: null,
              blockedReason: null,
              reclaim: 'none',
              binding: null,
              holdDetail: null,
              holdSince: null,
              needKey: e.resource,
              leaseKind: e.leaseKind,
              // A held lease whose old record had no start or no heartbeat gets those times from code (below): its evidence is substituted.
              evidenceSource: isHeld && (e.startedAt == null || e.heartbeatAt == null) ? 'substituted' : 'recorded',
              actors: [],
              etaMin: e.etaMin,
              startedAt: isHeld ? (e.startedAt ?? e.grantedAt) : null,
              phase: null,
              jobOpen: false,
              denyReason: null,
              outcome: null,
              reference: null,
              need: e.need,
              irreversible: false,
              touchesOrphan: false,
              approvalRef: null,
              note: e.note,
              notices: [],
              leftover: null,
              leftoverOpen: false,
            };
            await tx.insert('leases', row);
            await recordLease(tx, 'resources.lease.requested', row, { commandId, reason: 'imported', inputs: { mode: e.mode, priority: e.priority }, outcome: 'imported' });
            if (isHeld) await recordLease(tx, 'resources.lease.granted', row, { kind: 'decision', commandId, reason: 'imported', inputs: { mode: e.mode, holder: e.holder }, outcome: 'granted' });
          }
        }
        // The order the rules give (priority, then request time) against the order of the snapshot, per resource.
        for (const [resource, list] of waitingOrder) {
          const rules = queueOrder(list.map((x) => ({ id: x.key, priority: x.priority, requestedAt: x.at }))).map((x) => x.id);
          if (rules.join('\n') !== list.map((x) => x.key).join('\n')) for (const k of new Set(list.map((x) => x.key))) if (!report.orderDiffers.includes(k) && resource) report.orderDiffers.push(k);
        }
        return report;
      };
      if (dryRun) return storage.transaction((tx) => run(tx, false));
      const report = await once(commandId, (tx) => run(tx, true));
      if (report.imported.waiting > 0) await grantPass();
      return report;
    },

    async claimAuthority({ commandId, machineId, authorityId: who }) {
      return once(commandId, async (tx) => {
        const row = await tx.get('authority', machineId);
        if (row && row.holder !== who) {
          await record(tx, 'resources.authority.refused', { kind: 'decision', commandId, reason: 'held-elsewhere', inputs: { machineId, holder: row.holder, asked: who }, outcome: 'refused' });
          return { ok: false, holder: row.holder as string };
        }
        if (!row) {
          await tx.insert('authority', { id: machineId, holder: who, at: iso(clock.now()) });
          await record(tx, 'resources.authority.claimed', { commandId, inputs: { machineId, holder: who }, outcome: 'claimed' });
        }
        return { ok: true, holder: who };
      });
    },

    async request(req) {
      let reentrant = false;
      const result = await once(req.commandId, async (tx) => {
        const now = clock.now();
        const defs = await tx.find('resource_defs', {});
        const needKeyOf = (n: { resource?: string | undefined; kind?: string | undefined }): string => n.resource ?? `kind:${n.kind ?? ''}`;
        // R1: a request with no need, or a need that names neither a resource nor a kind, has no kind: denied at entry with a typed error.
        if (req.needs.length === 0 || req.needs.some((n) => !n.resource && !n.kind)) {
          const errors = validateRequest({ requestId: req.requestKey, workItem: req.holder.taskId ?? req.holder.key, sessionId: req.holder.key, kind: '', resources: [], etaMin: req.etaMin ?? 1, priority: req.priority, need: req.need }, new Set());
          await record(tx, 'resources.lease.denied', { kind: 'decision', commandId: req.commandId, taskId: req.holder.taskId, reason: 'invalid-request', inputs: { requestKey: req.requestKey, errors }, outcome: 'denied' });
          return { leaseIds: [] as string[], rejected: [] as Array<{ need: string; reason: string }>, errors, refusal: null as 'request-conflict' | 'request-closed' | null, requestKey: req.requestKey };
        }
        const incoming = req.needs.map((n) => ({ path: needKeyOf(n), mode: storedMode(n.mode) }));

        // R9: a request id seen before. The same needs are a no-op, other needs are a conflict, a closed id is never reused.
        const existing = await tx.find('leases', { where: { requestKey: req.requestKey } });
        if (existing.length > 0) {
          // G8: another session's request id is not this session's; it is never answered with the other session's leases.
          const verdict = existing.some((l) => l.holder !== req.holder.key) ? ({ ok: false, reason: 'request-conflict' } as const) : decideRepeat(
            { open: existing.some((l) => l.state === 'requested' || l.state === 'granted'), kind: '', resources: existing.map((l) => ({ path: (l.needKey as string | null) ?? (l.resourceId as string), mode: storedMode(l.mode as string) })) },
            { kind: '', resources: incoming },
          );
          if (!verdict.ok) {
            await record(tx, 'resources.lease.refused', { kind: 'decision', commandId: req.commandId, taskId: req.holder.taskId, reason: verdict.reason, inputs: { requestKey: req.requestKey }, outcome: 'refused' });
            return { leaseIds: [] as string[], rejected: [] as Array<{ need: string; reason: string }>, errors: [] as Array<{ field: string; code: 'required' | 'not-integer' | 'below-minimum' | 'bad-mode' | 'empty' }>, refusal: verdict.reason as 'request-conflict' | 'request-closed' | null, requestKey: req.requestKey };
          }
          return { leaseIds: existing.map((l) => l.id as string), rejected: [], errors: [], refusal: null, requestKey: req.requestKey };
        }

        // Re-entrant ask (occupancy v2): a worker inside a run, named by the run id of its holder (the binder sets it from a worker credential and clears it for every other caller), that asks for resources the bundle already holds is
        // answered with those leases. No second lease is made (it would wait behind its own run), and the worker is not their holder, so its release cannot return them.
        if (req.holder.kind === 'external' && req.needs.every((n) => n.resource)) {
          const mine = (req.holder.runId ? await tx.find('leases', { where: { runId: req.holder.runId, state: 'granted' } }) : []).filter((l) => l.holderKind === 'run' && String(l.requestKey).startsWith('ws:'));
          const covering = req.needs.map((n) => mine.find((l) => l.resourceId === n.resource && (l.mode === 'exclusive' || l.mode === storedMode(n.mode))));
          if (covering.every((l) => l !== undefined)) {
            reentrant = true;
            const ids = [...new Set(covering.map((l) => (l as Rec).id as string))];
            await record(tx, 'resources.lease.reentrant', { kind: 'decision', commandId: req.commandId, taskId: req.holder.taskId, runId: req.holder.runId, reason: 'held-by-run-bundle', inputs: { requestKey: req.requestKey, leases: ids }, outcome: 'answered' });
            return { leaseIds: ids, rejected: [] as Array<{ need: string; reason: string }>, errors: [] as Array<{ field: string; code: 'required' | 'not-integer' | 'below-minimum' | 'bad-mode' | 'empty' }>, refusal: null as 'request-conflict' | 'request-closed' | null, requestKey: req.requestKey };
          }
        }

        // Resolve each need to the resource it will be leased on.
        const picked: Array<{ need: (typeof req.needs)[number]; d: Rec }> = [];
        const rejected: Array<{ need: string; reason: string }> = [];
        for (const need of req.needs) {
          const label = need.resource ?? `kind:${need.kind}`;
          const matching = defs.filter((d) => (need.resource ? d.id === need.resource : d.kind === need.kind));
          if (matching.length === 0) {
            rejected.push({ need: label, reason: need.resource ? 'unknown-resource' : 'no-resource-of-kind' });
            continue;
          }
          // Only resources this server may lease: switched on, and (when tied to a machine) the machine's authority is ours.
          const usable: Rec[] = [];
          let why = 'inactive';
          for (const d of matching) {
            if (d.active !== true) continue;
            if (typeof d.machine === 'string') {
              const auth = await tx.get('authority', d.machine);
              if (!auth) {
                why = 'no-authority';
                continue;
              }
              if (auth.holder !== authorityId) {
                why = 'authority-elsewhere';
                continue;
              }
            }
            usable.push(d);
          }
          if (usable.length === 0) {
            rejected.push({ need: label, reason: why });
            continue;
          }
          // Of several resources of one kind, take the one with the fewest leases held or waiting (ties: by id).
          let best: Rec | null = null;
          let bestLoad = Infinity;
          for (const d of [...usable].sort((a, b) => ((a.id as string) < (b.id as string) ? -1 : 1))) {
            const load = (await tx.find('leases', { where: { resourceId: d.id as string, state: { in: [...OPEN_STATES] } } })).length + picked.filter((p) => p.d.id === d.id).length;
            if (load < bestLoad) {
              best = d;
              bestLoad = load;
            }
          }
          picked.push({ need, d: best as Rec });
        }
        // A request is one unit (R2, atomic acquisition): when any need cannot be leased, none is.
        if (rejected.length > 0) return { leaseIds: [], rejected, errors: [], refusal: null, requestKey: req.requestKey };

        // R1: the typed check at entry. A request that fails is denied at once; it never waits and never reserves.
        const etaMin = req.etaMin ?? Math.ceil((req.ttlSec ?? ttlDefaultSec) / 60);
        const errors = validateRequest(
          {
            requestId: req.requestKey,
            workItem: req.holder.taskId ?? req.holder.key,
            sessionId: req.holder.key,
            kind: picked[0]!.need.kind ?? (picked[0]!.d.kind as string),
            resources: picked.map((p) => ({ path: p.d.id as string, mode: storedMode(p.need.mode) })),
            etaMin,
            priority: req.priority,
            need: req.need,
          },
          new Set(defs.map((d) => d.kind as string)),
        );
        if (errors.length > 0) {
          await record(tx, 'resources.lease.denied', { kind: 'decision', commandId: req.commandId, taskId: req.holder.taskId, reason: 'invalid-request', inputs: { requestKey: req.requestKey, errors }, outcome: 'denied' });
          return { leaseIds: [], rejected, errors, refusal: null, requestKey: req.requestKey };
        }

        // R9 supersede: a new request id of the same family from the same work item and session closes the older request that
        // still waits. Another family (a subagent's own request under the shared session id) waits beside it.
        if (!req.additional && req.holder.taskId !== null) {
          for (const old of await tx.find('leases', { where: { taskId: req.holder.taskId, holder: req.holder.key, state: 'requested' } })) {
            if (!supersedes(req.requestKey, old.requestKey as string)) continue;
            const step = stepLease('requested', 'supersede');
            await tx.update('leases', old.id as string, { state: step.to, endedAt: iso(now), endReason: step.endReason ?? null, blockedReason: null, holdDetail: null, holdSince: null }, { state: 'requested' });
            await recordLease(tx, 'resources.lease.superseded', old, { kind: 'decision', commandId: req.commandId, reason: 'superseded', inputs: { by: req.requestKey }, outcome: 'released' });
          }
        }

        const leaseIds: string[] = [];
        for (const { need, d } of picked) {
          const step = stepLease(null, 'request');
          const id = ids();
          const sessionGrant = req.etaMin !== undefined && req.ttlSec === undefined;
          await tx.insert('leases', {
            id,
            requestKey: req.requestKey,
            resourceId: d.id as string,
            mode: storedMode(need.mode),
            state: step.to,
            holder: req.holder.key,
            holderKind: req.holder.kind,
            taskId: req.holder.taskId,
            runId: req.holder.runId,
            host: null,
            priority: Math.trunc(req.priority),
            requestedAt: iso(now),
            grantedAt: null,
            startBy: null,
            expiresAt: null,
            heartbeatAt: null,
            ttlSec: sessionGrant ? 0 : (req.ttlSec ?? ttlDefaultSec),
            endedAt: null,
            endReason: null,
            blockedReason: null,
            reclaim: 'none',
            binding: null,
            holdDetail: null,
            holdSince: null,
            needKey: needKeyOf(need),
            leaseKind: req.leaseKind,
            evidenceSource: 'recorded',
            actors: [],
            etaMin: req.etaMin ?? null,
            startedAt: null,
            phase: null,
            jobOpen: false,
            denyReason: null,
            outcome: null,
            reference: req.reference,
            need: req.need,
            irreversible: req.irreversible,
            touchesOrphan: req.touchesOrphan,
            approvalRef: req.approvalRef,
            note: req.note,
            notices: [],
            leftover: null,
            leftoverOpen: false,
          });
          leaseIds.push(id);
          await record(tx, 'resources.lease.requested', { leaseId: id, commandId: req.commandId, taskId: req.holder.taskId, runId: req.holder.runId, inputs: { resourceId: d.id, mode: storedMode(need.mode), priority: req.priority }, outcome: 'requested' });
        }
        return { leaseIds, rejected, errors: [], refusal: null, requestKey: req.requestKey };
      });
      if (result.leaseIds.length > 0 && !reentrant) {
        // A person or a session waits for its answer, so the check is made now, before the serial slot is taken. A run is started by a round, which never waits: it asks again.
        if (req.holder.kind !== 'run') await checkForGrant(result.leaseIds);
        await grantPass();
      }
      const reply = result.leaseIds.length > 0 && !reentrant ? await replyFor(result.requestKey) : null;
      return { leases: await views(result.leaseIds), rejected: result.rejected, errors: result.errors, refusal: result.refusal, reply };
    },

    async heartbeat({ leaseId, caller, phase, jobOpen }) {
      const now = clock.now();
      return storage.transaction(async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (!l) return { ok: false, state: null, refusal: null };
        // lease-reclaim.md 6: a waiter of a queued request says it is alive; only `heartbeatAt` changes, with the same caller rule.
        if (l.state === 'requested') {
          if (!caller || !isHolderOrActor(caller.sessionId, { owner: l.holder as string, actors: (l.actors as string[] | null) ?? [] })) return { ok: false, state: 'requested' as LeaseState, refusal: null };
          stepLease('requested', 'heartbeat');
          await tx.update('leases', leaseId, { heartbeatAt: iso(now) }, { state: 'requested' });
          return { ok: true, state: 'requested' as LeaseState, refusal: null };
        }
        if (l.state !== 'granted') return { ok: false, state: l.state as LeaseState, refusal: null };
        // R10: the evidence of use is the holder's own. A session grant needs its caller; a run-bound lease is beaten by the module that started the run.
        if ((caller || l.holderKind !== 'run') && !(caller && isHolderOrActor(caller.sessionId, { owner: l.holder as string, actors: (l.actors as string[] | null) ?? [] }))) return { ok: false, state: 'granted' as LeaseState, refusal: 'not-holder' as const };
        stepLease('granted', 'heartbeat');
        const patch: Rec = { heartbeatAt: iso(now) };
        if (!l.startedAt) patch.startedAt = iso(now);
        if ((l.ttlSec as number) > 0) patch.expiresAt = iso(addSec(now, l.ttlSec as number));
        if (phase !== undefined) patch.phase = phase;
        if (jobOpen !== undefined) patch.jobOpen = jobOpen;
        await tx.update('leases', leaseId, patch, { state: 'granted' });
        return { ok: true, state: 'granted' as LeaseState, refusal: null };
      });
    },

    async release({ commandId, leaseId, reason, caller, outcome, contractProtection }) {
      // What still runs on the resource is read before the transaction (G7) and recorded as a leftover (R12).
      const pre = await storage.transaction((tx) => leaseById(tx, leaseId));
      if (pre?.state === 'granted') await askFor(pre.resourceId as string);
      const out = await once(commandId, async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (!l) return { id: null as string | null, refusal: null as 'tuple-mismatch' | 'not-holder' | 'contract-needs-lease' | 'caller-required' | null, next: null as ReleaseNext | null, already: false };
        const already = l.state !== 'granted' && l.state !== 'requested';
        // R10, R12: only a lease that a run started is returned by the module itself; a session grant needs its caller.
        if (!caller && l.holderKind !== 'run') {
          await recordLease(tx, 'resources.lease.refused', l, { kind: 'decision', commandId, reason: 'caller-required', outcome: 'refused' });
          return { id: leaseId, refusal: 'caller-required' as 'tuple-mismatch' | 'not-holder' | 'contract-needs-lease' | 'caller-required' | null, next: null as ReleaseNext | null, already: false };
        }
        if (caller) {
          const d = decideRelease({
            caller: { requestId: caller.requestId ?? (l.requestKey as string), sessionId: caller.sessionId },
            lease: { requestId: l.requestKey as string, owner: l.holder as string, actors: (l.actors as string[] | null) ?? [] },
            contractProtection: l.state === 'granted' ? (contractProtection ?? 'unreadable') : 'free',
            alreadyReleased: already,
          });
          if (!d.ok) {
            await recordLease(tx, 'resources.lease.refused', l, { kind: 'decision', commandId, reason: d.reason, outcome: 'refused' });
            return { id: leaseId, refusal: d.reason, next: releaseNextOf(d.reason, l.holderKind as string, l.holder as string), already: false };
          }
        }
        const event: LeaseEvent | null = l.state === 'granted' ? 'return' : l.state === 'requested' ? 'withdraw' : null;
        if (!event) return { id: leaseId, refusal: null, next: null as ReleaseNext | null, already };
        const step = stepLease(l.state as LeaseState, event);
        const patch: Rec = { state: step.to, endedAt: iso(clock.now()), endReason: step.endReason ?? null, blockedReason: null, holdDetail: null, holdSince: null };
        if (l.state === 'granted') patch.outcome = outcome ?? 'ok';
        const pids = l.state === 'granted' ? await leftPids(tx, l) : [];
        if (pids.length > 0) {
          patch.leftover = { pids, at: iso(clock.now()) };
          patch.leftoverOpen = true;
        }
        await tx.update('leases', leaseId, patch, { state: l.state });
        await record(tx, 'resources.lease.released', { leaseId, commandId, taskId: (l.taskId as string | null) ?? null, runId: (l.runId as string | null) ?? null, reason, inputs: { resourceId: l.resourceId, from: l.state }, outcome: step.to });
        if (patch.leftover) await recordLease(tx, 'resources.lease.leftover', l, { kind: 'decision', commandId, reason: 'leftover', inputs: { owner: l.holder, pids }, outcome: 'recorded' });
        return { id: leaseId, refusal: null, next: null as ReleaseNext | null, already: false };
      });
      if (!out.id) return { lease: null, refusal: null, next: null, alreadyReleased: false };
      if (!out.refusal) await grantPass();
      return { lease: (await views([out.id]))[0] ?? null, refusal: out.refusal, next: out.next, alreadyReleased: out.already };
    },

    async releaseAsOwner({ commandId, actor, requestKey, reason }, ctx) {
      // The caller is the connection's principal whenever there is one (a session that names `user` stays a session). Only a call made inside the host's own process (the owner's
      // CLI without a server, where no connection exists) keeps the name it gives; it must be the owner (`user`) or a coordinator. Nothing of the host itself sends this command.
      const p = ctx?.principal;
      const by = p && p.kind !== 'system' ? principalString(p) : actor;
      if (by !== 'user' && !/^coordinator:\S+$/.test(by)) return { ok: false, reason: 'not-owner' as const, released: [] };
      const pre = await storage.transaction(async (tx) => (await tx.find('leases', { where: { requestKey } })).filter((l) => l.state === 'granted' || l.state === 'requested'));
      // What still runs on a granted resource is read before the transaction (G7), as `release` does, and recorded as a leftover.
      for (const id of new Set(pre.filter((l) => l.state === 'granted').map((l) => l.resourceId as string))) await askFor(id);
      const out = await once(commandId, async (tx) => {
        const released: Array<{ leaseId: string; resourceId: string; from: 'requested' | 'granted' }> = [];
        for (const l of (await tx.find('leases', { where: { requestKey } })).filter((x) => x.state === 'granted' || x.state === 'requested')) {
          const from = l.state as 'requested' | 'granted';
          const step = stepLease(from, 'owner-release');
          const patch: Rec = { state: step.to, endedAt: iso(clock.now()), endReason: step.endReason ?? null, blockedReason: null, holdDetail: null, holdSince: null };
          if (from === 'granted') patch.outcome = 'aborted';
          const left = from === 'granted' ? await leftPids(tx, l) : [];
          if (left.length > 0) {
            patch.leftover = { pids: left, at: iso(clock.now()) };
            patch.leftoverOpen = true;
          }
          if (!(await tx.update('leases', l.id as string, patch, { state: from }))) continue;
          await recordLease(tx, 'resources.lease.owner_released', l, { kind: 'action', commandId, reason, inputs: { by, holder: l.holder, resourceId: l.resourceId, from }, outcome: step.to });
          if (left.length > 0) await recordLease(tx, 'resources.lease.leftover', l, { kind: 'decision', commandId, reason: 'leftover', inputs: { owner: l.holder, pids: left }, outcome: 'recorded' });
          released.push({ leaseId: l.id as string, resourceId: l.resourceId as string, from });
        }
        return released;
      });
      if (out.length === 0) return { ok: false, reason: 'unknown-request' as const, released: [] };
      await grantPass();
      return { ok: true, reason: null, released: out };
    },

    async releaseBundle({ commandId, requestKey, reason, outcome }) {
      // The same pre-read as `release` (G7): what still runs on a granted resource of this key is recorded as a leftover. Only the processes in each lease's own record count.
      const pre = await storage.transaction(async (tx) => (await tx.find('leases', { where: { requestKey } })).filter((l) => l.state === 'granted' || l.state === 'requested'));
      for (const id of new Set(pre.filter((l) => l.state === 'granted').map((l) => l.resourceId as string))) await askFor(id);
      const out = await once(commandId, async (tx) => {
        const open = (await tx.find('leases', { where: { requestKey } })).filter((l) => l.state === 'granted' || l.state === 'requested');
        // One holder that is not a run refuses the whole call before anything is changed: the bundle is never half-ended.
        if (open.some((l) => l.holderKind !== 'run')) {
          await recordLease(tx, 'resources.lease.refused', open.find((l) => l.holderKind !== 'run') as Rec, { kind: 'decision', commandId, reason: 'not-run-holder', inputs: { requestKey }, outcome: 'refused' });
          return { refusal: 'not-run-holder' as const, released: [] as Array<{ leaseId: string; resourceId: string; from: 'requested' | 'granted' }> };
        }
        const released: Array<{ leaseId: string; resourceId: string; from: 'requested' | 'granted' }> = [];
        for (const l of open) {
          const from = l.state as 'requested' | 'granted';
          const step = stepLease(from, from === 'granted' ? 'return' : 'withdraw');
          const patch: Rec = { state: step.to, endedAt: iso(clock.now()), endReason: step.endReason ?? null, blockedReason: null, holdDetail: null, holdSince: null };
          if (from === 'granted') patch.outcome = outcome ?? 'ok';
          const left = from === 'granted' ? await leftPids(tx, l) : [];
          if (left.length > 0) {
            patch.leftover = { pids: left, at: iso(clock.now()) };
            patch.leftoverOpen = true;
          }
          // A lease that changed since the read makes the transaction fail as a whole, so the bundle ends together or not at all.
          if (!(await tx.update('leases', l.id as string, patch, { state: from }))) throw new Error(`lease ${String(l.id)} changed during releaseBundle`);
          await record(tx, 'resources.lease.released', { leaseId: l.id as string, commandId, taskId: (l.taskId as string | null) ?? null, runId: (l.runId as string | null) ?? null, reason, inputs: { resourceId: l.resourceId, from, bundle: requestKey }, outcome: step.to });
          if (left.length > 0) await recordLease(tx, 'resources.lease.leftover', l, { kind: 'decision', commandId, reason: 'leftover', inputs: { owner: l.holder, pids: left }, outcome: 'recorded' });
          released.push({ leaseId: l.id as string, resourceId: l.resourceId as string, from });
        }
        return { refusal: null, released };
      });
      if (!out.refusal && out.released.length > 0) await grantPass();
      return { ok: out.refusal === null, refusal: out.refusal, released: out.released };
    },

    async amend({ commandId, leaseId, caller, changes }) {
      const out = await once(commandId, async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (!l) return { refusal: 'unknown-lease' as const, errors: [] as Array<{ field: string; code: 'required' | 'not-integer' | 'below-minimum' | 'bad-mode' | 'empty' }> };
        if (!isHolderOrActor(caller.sessionId, { owner: l.holder as string, actors: (l.actors as string[] | null) ?? [] })) return { refusal: 'not-holder' as const, errors: [] };
        if (l.state !== 'requested') return { refusal: 'not-requested' as const, errors: [] };
        // R9: a move to another resource keeps the id and the place in the queue. The target must be usable by this server, as in `request`.
        let target: Rec | null = null;
        if (changes.resource !== undefined && changes.resource !== l.resourceId) {
          target = await tx.get('resource_defs', changes.resource);
          if (!target || target.active !== true) return { refusal: 'unknown-resource' as const, errors: [] };
          if (typeof target.machine === 'string') {
            const auth = await tx.get('authority', target.machine);
            if (!auth || auth.holder !== authorityId) return { refusal: 'unknown-resource' as const, errors: [] };
          }
          if ((await tx.find('leases', { where: { requestKey: l.requestKey as string, resourceId: changes.resource }, limit: 1 })).length > 0) return { refusal: 'request-conflict' as const, errors: [] };
        }
        const mode = changes.mode !== undefined ? storedMode(changes.mode) : storedMode(l.mode as string);
        const next = {
          etaMin: changes.etaMin ?? (l.etaMin as number | null) ?? Math.ceil((((l.ttlSec as number) || ttlDefaultSec)) / 60),
          priority: changes.priority ?? ((l.priority as number | null) ?? 0),
          need: changes.need ?? (l.need as { memGiB: number; diskGiB: number } | null) ?? { memGiB: 0, diskGiB: 0 },
        };
        const errors = validateRequest(
          { requestId: l.requestKey as string, workItem: (l.taskId as string | null) ?? (l.holder as string), sessionId: l.holder as string, kind: '', resources: [{ path: (target?.id as string | undefined) ?? (l.resourceId as string), mode }], ...next },
          new Set(['']),
        );
        if (errors.length > 0) return { refusal: 'invalid-request' as const, errors };
        stepLease('requested', 'amend');
        const patch: Rec = { mode, etaMin: next.etaMin, priority: Math.trunc(next.priority), need: next.need };
        if (target) Object.assign(patch, { resourceId: target.id as string, needKey: target.id as string, blockedReason: null, holdDetail: null, holdSince: null });
        if (changes.reference !== undefined) patch.reference = changes.reference;
        if (changes.note !== undefined) patch.note = changes.note;
        await tx.update('leases', leaseId, patch, { state: 'requested' });
        await recordLease(tx, 'resources.lease.amended', l, { commandId, inputs: { fields: Object.keys(changes).sort() }, outcome: 'requested' });
        return { refusal: null, errors: [] };
      });
      if (out.refusal === null) await grantPass();
      const lease = (await views([leaseId]))[0] ?? null;
      return { lease, refusal: out.refusal, errors: out.errors, reply: lease && out.refusal === null ? await replyFor(lease.requestKey) : null };
    },

    async requeue({ commandId, leaseId, caller }) {
      const { refusal } = await once(commandId, async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (!l) return { refusal: 'unknown-lease' as const };
        if (!isHolderOrActor(caller.sessionId, { owner: l.holder as string, actors: (l.actors as string[] | null) ?? [] })) return { refusal: 'not-holder' as const };
        if (l.state !== 'granted') return { refusal: 'not-granted' as const };
        if (l.startedAt || l.heartbeatAt) return { refusal: 'already-started' as const };
        const step = stepLease('granted', 'requeue');
        // The request time is kept, so the lease is back at its original place in the queue.
        await tx.update('leases', leaseId, { state: step.to, grantedAt: null, startBy: null, expiresAt: null, blockedReason: null, holdDetail: null, holdSince: null, notices: ((l.notices as Array<{ kind: string }> | null) ?? []).filter((n) => n.kind !== 'unstarted') }, { state: 'granted' });
        await recordLease(tx, 'resources.lease.requeued', l, { commandId, outcome: 'requested' });
        return { refusal: null };
      });
      // The freed slot is evaluated now. The lease keeps its original place, so a request that is ahead of it by priority takes the slot.
      if (refusal === null) await grantPass();
      return { lease: (await views([leaseId]))[0] ?? null, refusal };
    },

    async extend({ commandId, leaseId, caller, etaMin }) {
      const { refusal } = await once(commandId, async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (!l) return { refusal: 'unknown-lease' as const };
        if (caller.sessionId !== l.holder) return { refusal: 'not-holder' as const };
        if (l.state !== 'granted') return { refusal: 'not-granted' as const };
        if (!Number.isInteger(etaMin) || etaMin < 1) return { refusal: 'invalid-request' as const };
        if (l.etaMin !== null && l.etaMin !== undefined && etaMin <= (l.etaMin as number)) return { refusal: 'not-raised' as const };
        stepLease('granted', 'extend');
        await tx.update('leases', leaseId, { etaMin }, { state: 'granted' });
        await recordLease(tx, 'resources.lease.extended', l, { commandId, inputs: { from: l.etaMin ?? null, to: etaMin }, outcome: 'granted' });
        return { refusal: null };
      });
      return { lease: (await views([leaseId]))[0] ?? null, refusal };
    },

    async reclaim({ commandId, leaseId }) {
      // The check starts after the command and is waited for here, outside the serial slot, so no round waits with it.
      const sinceMark = probe.mark();
      await checkForReclaim(leaseId);
      const why = await serial(async () => {
        const prev = await storage.transaction((tx) => tx.get('commands', commandId));
        if (prev) return (prev.result as { why: ReclaimWhy }).why;
        const w = await tryReclaim(leaseId, clock.now(), { sinceMark });
        await storage.transaction((tx) => tx.insert('commands', { id: commandId, result: { why: w }, at: iso(clock.now()) }));
        return w;
      });
      if (why === 'reclaimed') await grantPass();
      return { lease: (await views([leaseId]))[0] ?? null, reclaimed: why === 'reclaimed', why };
    },

    async deny({ commandId, leaseId, reason }) {
      const { refusal } = await once(commandId, async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (!l) return { refusal: 'unknown-lease' as const };
        if (l.state !== 'requested') return { refusal: 'not-requested' as const };
        await denyLease(tx, l, reason, clock.now(), commandId);
        return { refusal: null };
      });
      if (refusal === null) await grantPass();
      return { lease: (await views([leaseId]))[0] ?? null, refusal };
    },

    async notice({ commandId, leaseId, kind }) {
      const { refusal } = await once(commandId, async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (!l) return { refusal: 'unknown-lease' as const };
        if (l.state !== 'granted') return { refusal: 'not-granted' as const };
        const notices = ((l.notices as unknown[] | null) ?? []).concat([{ kind, at: iso(clock.now()), ignoredAt: null }]);
        await tx.update('leases', leaseId, { notices });
        await recordLease(tx, 'resources.lease.notice', l, { commandId, reason: kind, outcome: 'recorded' });
        return { refusal: null };
      });
      return { lease: (await views([leaseId]))[0] ?? null, refusal };
    },

    async registerActor({ commandId, leaseId, caller, actor }) {
      const { refusal } = await once(commandId, async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (!l) return { refusal: 'unknown-lease' as const };
        if (caller.sessionId !== l.holder) return { refusal: 'not-holder' as const };
        if (l.state !== 'requested' && l.state !== 'granted') return { refusal: 'not-open' as const };
        const actors = (l.actors as string[] | null) ?? [];
        if (!actors.some((a) => a === actor)) await tx.update('leases', leaseId, { actors: [...actors, actor] });
        await recordLease(tx, 'resources.lease.actor_registered', l, { commandId, inputs: { actor }, outcome: 'recorded' });
        return { refusal: null };
      });
      return { lease: (await views([leaseId]))[0] ?? null, refusal };
    },

    async transferOwner({ commandId, leaseId, caller, target }) {
      const { refusal } = await once(commandId, async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (!l) return { refusal: 'unknown-lease' as const };
        if (caller.sessionId !== l.holder) return { refusal: 'not-holder' as const };
        if (l.state !== 'requested' && l.state !== 'granted') return { refusal: 'not-open' as const };
        const actors = (l.actors as string[] | null) ?? [];
        if (!actors.some((a) => a === target)) return { refusal: 'target-not-registered' as const };
        await tx.update('leases', leaseId, { holder: target, actors: [...actors.filter((a) => a !== target), l.holder as string] });
        await recordLease(tx, 'resources.lease.owner_transferred', l, { commandId, inputs: { from: l.holder, to: target }, outcome: 'recorded' });
        return { refusal: null };
      });
      return { lease: (await views([leaseId]))[0] ?? null, refusal };
    },

    async approve({ commandId, requestKey, scope, approver }) {
      const out = await once(commandId, async (tx) => {
        // R7: the record is for one open request, and its author is never the requester.
        const own = await tx.find('leases', { where: { requestKey } });
        if (own.length === 0) return { approvalId: null as string | null, refusal: 'unknown-request' as 'unknown-request' | 'not-open' | 'self-approval' | null };
        if (!own.some((l) => l.state === 'requested' || l.state === 'granted')) return { approvalId: null, refusal: 'not-open' as const };
        if (own.some((l) => l.holder === approver)) return { approvalId: null, refusal: 'self-approval' as const };
        const id = ids();
        await tx.insert('approvals', { id, requestKey, scope, approver, at: iso(clock.now()) });
        for (const l of await tx.find('leases', { where: { requestKey } })) await tx.update('leases', l.id as string, { approvalRef: id });
        await record(tx, 'resources.approval.recorded', { commandId, inputs: { requestKey, scope, approver }, outcome: 'recorded' });
        return { approvalId: id as string | null, refusal: null };
      });
      await grantPass();
      return out;
    },

    async bind({ commandId, leaseId }) {
      void commandId;
      const lease = await storage.transaction((tx) => leaseById(tx, leaseId));
      if (!lease || lease.state !== 'granted') throw new TransitionError(`lease ${leaseId} is not granted`);
      const def = await storage.transaction((tx) => tx.get('resource_defs', lease.resourceId as string));
      const plugin = def ? opts.plugins.get(def.plugin as string) : undefined;
      if (!def || !plugin?.bind) return { env: {}, contextLines: [] };
      const b = await plugin.bind(defOf(def), { leaseId, resourceId: lease.resourceId as string, mode: storedMode(lease.mode as string), holder: lease.holder as string, runId: (lease.runId as string | null) ?? null });
      await storage.transaction((tx) => tx.update('leases', leaseId, { binding: b }));
      return b;
    },

    async attribute({ commandId, leaseId, runId, host, processes }) {
      await once(commandId, async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (l) await tx.update('leases', leaseId, { runId: runId ?? (l.runId as string | null) ?? null, host, ...(processes ? { processes } : {}) });
        return { ok: true };
      });
      return { lease: (await views([leaseId]))[0] ?? null };
    },

    async confirmReclaim({ commandId, leaseId }) {
      await once(commandId, async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (l && l.state === 'expired' && l.reclaim === 'pending') {
          await tx.update('leases', leaseId, { reclaim: 'confirmed' });
          await record(tx, 'resources.lease.reclaim_confirmed', { leaseId, commandId, runId: (l.runId as string | null) ?? null, outcome: 'confirmed' });
        }
        return { ok: true };
      });
      return { lease: (await views([leaseId]))[0] ?? null };
    },

    async sweep({ now }) {
      return sweep(now);
    },

    async directRelease({ commandId, resourceId, reason, leaseId }) {
      return once(commandId, async (tx) => {
        const def = await tx.get('resource_defs', resourceId);
        if (!def) return { directive: null, reason: 'unknown-resource' };
        const r = await openDirective(tx, { resourceId, leaseId, reason, at: clock.now(), commandId });
        return { directive: directiveView(r.row), reason: r.created ? null : 'already-open' };
      });
    },

    async cancelDirective({ commandId, directiveId }) {
      return once(commandId, async (tx) => {
        const d = await tx.get('directives', directiveId);
        if (!d) return { directive: null };
        const event: DirectiveEvent | null = d.state === 'escalated' ? 'user-keep' : directiveNext(d.state as DirectiveState, 'reason-gone') ? 'reason-gone' : null;
        if (!event) return { directive: directiveView(d) };
        return { directive: directiveView(await moveDirective(tx, d, event, clock.now())) };
      });
    },

    async markQuestion({ commandId, directiveId, questionId }) {
      return once(commandId, async (tx) => {
        const d = await tx.get('directives', directiveId);
        if (!d) return { directive: null };
        if (d.state === 'escalated') await tx.update('directives', directiveId, { questionId });
        return { directive: directiveView({ ...d, ...(d.state === 'escalated' ? { questionId } : {}) }) };
      });
    },

    async lease({ leaseId }) {
      return (await views([leaseId]))[0] ?? null;
    },

    async leases(q) {
      const where: Record<string, unknown> = {};
      if (q.state) where.state = q.state;
      if (q.resourceId) where.resourceId = q.resourceId;
      if (q.holder) where.holder = q.holder;
      if (q.host) where.host = q.host;
      if (q.requestKey) where.requestKey = q.requestKey;
      const rows = await storage.transaction((tx) => tx.find('leases', { where, orderBy: [{ field: 'requestedAt' }, { field: 'id' }], limit: 1000 }));
      return rows.map(leaseView);
    },

    async requestStatus({ requestKey }) {
      const leases = await handlers.leases({ requestKey }, SYSTEM_CONTEXT);
      const w = waiterView(leases);
      if (!w) return { refusal: 'unknown-request', state: null, event: null, reason: null, reply: null, leases: [] };
      return { refusal: null, state: w.state, event: w.event, reason: w.reason, reply: w.state === 'open' ? await replyFor(requestKey) : null, leases };
    },

    async resources() {
      return storage.transaction((tx) => resourceViews(tx));
    },

    async machines() {
      // one transaction: the resources, the grants and the waiting requests are one snapshot, so a lease never shows under a state the resources do not match
      return storage.transaction(async (tx) => {
        const defs = await resourceViews(tx);
        const find = (state: string) => tx.find('leases', { where: { state }, orderBy: [{ field: 'requestedAt' }, { field: 'id' }], limit: 1000 });
        const granted = await find('granted');
        const requested = await find('requested');
        // A read must not run a plugin, so the reading is the stored observation of the resource: present or absent as the last sweep saw it, unreadable when never observed.
        // Use is not stored, so a present process is alive inside its first quiet window or while its heartbeat is fresh, else unknown (idle needs a plugin reading, done in tryReclaim).
        const defOfId = new Map(defs.map((d) => [d.id, d]));
        const nowMs = clock.now().getTime();
        const withLiveness = (l: LeaseView): LeaseView => {
          if (l.state !== 'granted') return l;
          const d = defOfId.get(l.resourceId);
          const reading = livenessFromObservation(d && d.present !== null ? { present: d.present, ...(d.available !== null ? { available: d.available } : {}), ...(d.busyReason !== null ? { busyReason: d.busyReason } : {}) } : null, [], l.grantedAt ?? undefined, d?.observedAt ?? null);
          const grantedAtMs = l.grantedAt ? Date.parse(l.grantedAt) : nowMs;
          return { ...l, liveness: livenessState(reading, { nowMs, quietMin: inactiveMin, heartbeatMs: l.heartbeatAt ? Date.parse(l.heartbeatAt) : null, grantedAtMs, keepaliveExpected: false }) };
        };
        return groupMachines(defs, [...granted, ...requested].map(leaseView).map(withLiveness));
      });
    },

    async directives({ state, resourceId }) {
      const where: Record<string, unknown> = {};
      if (state) where.state = state;
      if (resourceId) where.resourceId = resourceId;
      const rows = await storage.transaction((tx) => tx.find('directives', { where, orderBy: [{ field: 'requestedAt' }, { field: 'id' }], limit: 1000 }));
      return rows.map(directiveView);
    },

    async escalations() {
      return storage.transaction(async (tx) => {
        const out = [];
        for (const d of await tx.find('directives', { where: { state: 'escalated' } })) {
          if (d.questionId) continue;
          const def = await tx.get('resource_defs', d.resourceId as string);
          const plugin = def ? opts.plugins.get(def.plugin as string) : undefined;
          out.push({
            directiveId: d.id as string,
            resourceId: d.resourceId as string,
            subject: `release:${d.resourceId as string}`,
            options: escalationOptions({ pluginCanStop: typeof plugin?.stop === 'function', userProtected: def?.userProtected === true }),
          });
        }
        return out;
      });
    },

    async leaseEscalations() {
      return storage.transaction(async (tx) => {
        const out = [];
        for (const l of await tx.find('leases', { where: { state: 'granted' }, orderBy: [{ field: 'requestedAt' }, { field: 'id' }] })) {
          const raised = ((l.notices as Array<{ kind: string; ignoredAt: string | null }> | null) ?? []).some((n) => n.kind === 'yield' && n.ignoredAt !== null);
          if (raised) out.push({ leaseId: l.id as string, resourceId: l.resourceId as string, owner: l.holder as string, subject: `yield:${l.resourceId as string}` });
        }
        return out;
      });
    },

    async machineIdle({ now: nowIso }) {
      const now = nowIso ? new Date(nowIso) : clock.now();
      // A machine whose resources are all switched off (`enabled: false` in the resource file) is retired, not idle: only active resources count.
      const facts = await storage.transaction(async (tx) => {
        const activeIds = new Set((await tx.find('resource_defs', {})).filter((d) => d.active === true).map((d) => d.id as string));
        return (await tx.find('leases', {})).filter((l) => activeIds.has(l.resourceId as string) && (l.state === 'granted' || l.startedAt || l.heartbeatAt || l.holderKind === 'run')).map((l) => ({ resourceId: l.resourceId as string, state: l.state as string, holder: l.holder as string, holderKind: l.holderKind as string, grantedAt: (l.grantedAt as string | null) ?? null, startedAt: (l.startedAt as string | null) ?? null, heartbeatAt: (l.heartbeatAt as string | null) ?? null, endedAt: (l.endedAt as string | null) ?? null }));
      });
      return machineIdle(facts, now.getTime());
    },

    async uncheckedFor({ resourceIds }) {
      if (!opts.besideRounds) return { waitingFor: [] };
      const allDefs = await storage.transaction((tx) => tx.find('resource_defs', {}));
      const needed = withGates(allDefs.filter((d) => resourceIds.some((id) => id === d.id)), allDefs);
      for (const d of needed) await probe.ask(resourceCheck(d));
      await new Promise((r) => setImmediate(r));
      const waitingFor = needed.filter((d) => unanswered(d));
      if (waitingFor.length > 0) awaited = true;
      return { waitingFor: waitingFor.map((d) => d.id as string) };
    },

    async healthSignals({ now: nowIso }) {
      const now = nowIso ? new Date(nowIso) : clock.now();
      const graceMs = overrunGraceSec * 1000;
      const leases = await storage.transaction(async (tx) => withStartBy(tx, await tx.find('leases', { where: { state: { in: ['granted', 'expired'] } } })));
      // Overrun: still `granted` past its end (a sweep has not run), or expired and nobody confirmed the reclaim.
      const ages: number[] = [];
      for (const l of leases) {
        if (l.state === 'granted' && l.expiresAt && now.getTime() - Date.parse(l.expiresAt as string) > graceMs) ages.push(now.getTime() - Date.parse(l.expiresAt as string));
        if (l.state === 'expired' && l.reclaim === 'pending' && now.getTime() - Date.parse(l.endedAt as string) > graceMs) ages.push(now.getTime() - Date.parse(l.endedAt as string));
      }
      const unstarted = leases.filter((l) => {
        if (l.state !== 'granted' || l.startedAt || l.heartbeatAt || !l.startBy) return false;
        const from = warnFromMs(l);
        return from !== null && now.getTime() >= from && now.getTime() < Date.parse(l.startBy as string);
      });
      const oldest = ages.length ? Math.max(...ages) : 0;
      const unread = probe.without(UNREAD_WARN_MS);
      const level = ages.length === 0 ? 'ok' : oldest > graceMs * 10 ? 'critical' : 'warn';
      const leftovers = await storage.transaction((tx) => tx.find('leases', { where: { leftoverOpen: true } }));
      const defs = new Map((await storage.transaction((tx) => tx.find('resource_defs', {}))).map((d) => [d.id as string, d]));
      // Such a leftover cannot close by itself, so the signal says what is missing.
      const leftoverText = (l: Rec): string => {
        const def = leftoverDef(l, defs);
        const since = (l.leftover as Leftover | null)?.at ?? 'an unknown time';
        const missing = def ? (opts.plugins.get(def.plugin as string) ? '' : `; its plugin "${def.plugin as string}" is not loaded, so the place stays taken until that plugin is back`) : '; the resource is not defined, so the place stays taken until it is defined again';
        return `${l.resourceId as string} since ${since}${missing}`;
      };
      const pendingChecks = (await storage.pendingChecks?.()) ?? [];
      const ignored = (await storage.transaction((tx) => tx.find('leases', { where: { state: 'granted' } }))).filter((l) => ((l.notices as Array<{ kind: string; ignoredAt: string | null }> | null) ?? []).some((n) => n.kind === 'yield' && n.ignoredAt !== null));
      // Only a resource that is `warn` now: after warn -> off or on the old notice says nothing about what the sweep does.
      const wouldEnd = await storage.transaction(async (tx) => {
        const out: Rec[] = [];
        for (const l of await tx.find('leases', { where: { state: 'granted' } })) {
          if (!((l.notices as Array<{ kind: string }> | null) ?? []).some((n) => n.kind === 'would-end')) continue;
          const rd = await tx.get('resource_defs', l.resourceId as string);
          if (rd && reclaimModeOf(defOf(rd)) === 'warn') out.push(l);
        }
        return out;
      });
      return [
        {
          name: 'resources.lease_overrun',
          level,
          value: ages.length,
          reason: ages.length === 0 ? 'no lease is past its end' : `${ages.length} lease(s) past their end, the oldest by ${Math.round(oldest / 1000)} s`,
        },
        {
          name: 'resources.lease_unstarted',
          level: unstarted.length === 0 ? ('ok' as const) : ('warn' as const),
          value: unstarted.length,
          reason: unstarted.length === 0 ? 'no grant is about to be revoked for not starting' : `${unstarted.length} grant(s) will be revoked as not-started soon: ${unstarted.map((l) => `${l.resourceId as string} (holder ${l.holder as string})`).join(', ')}`,
        },
        {
          name: 'resources.lease_leftover',
          level: leftovers.length === 0 ? ('ok' as const) : ('warn' as const),
          value: leftovers.length,
          reason: leftovers.length === 0 ? 'no process is left after a release' : `${leftovers.length} released lease(s) left a process running: ${leftovers.map(leftoverText).join(', ')}`,
        },
        {
          name: 'resources.check_unread',
          level: unread.length === 0 ? ('ok' as const) : ('warn' as const),
          value: unread.length,
          reason: unread.length === 0 ? 'every resource that is in use or waited for can be checked' : `no good check for ${UNREAD_WARN_MS / 60_000} minutes, so nothing of it is ended or cleared: ${unread.join(', ')}`,
        },
        {
          name: 'resources.enum_check_pending',
          level: pendingChecks.length === 0 ? ('ok' as const) : ('warn' as const),
          value: pendingChecks.reduce((n, p) => n + p.rows, 0),
          reason: pendingChecks.length === 0 ? 'every enum check is validated' : pendingChecks.map((p) => `${p.collection}.${p.field}: ${p.rows} row(s) hold a value outside the list`).join('; '),
        },
        {
          // Informational (lease-reclaim.md 7.1): a warn period is intended, so the level is always ok; the count says how many leases R11 would end if the mode were on.
          name: 'resources.would_end',
          level: 'ok' as const,
          value: wouldEnd.length,
          reason: wouldEnd.length === 0 ? 'no lease of a warn-mode resource would be reclaimed' : `${wouldEnd.length} lease(s) of warn-mode resources would be reclaimed if reclaim were on: ${wouldEnd.map((l) => `${l.resourceId as string} (holder ${l.holder as string})`).join(', ')}`,
        },
        {
          name: 'resources.yield_ignored',
          level: ignored.length === 0 ? ('ok' as const) : ('warn' as const),
          value: ignored.length,
          reason: ignored.length === 0 ? 'no yield notice is ignored' : `${ignored.length} lease(s) did not release after a yield notice`,
        },
      ];
    },

    async traceOutbox({ afterSeq, limit }) {
      return (await outbox.read(afterSeq, limit)) as never;
    },
    async traceAck({ uptoSeq }) {
      return { removed: await outbox.ack(uptoSeq) };
    },
  };
  return { handlers: bindResourceCaller(handlers, logger) };
}

/**
 * Binds the caller of a grant call (caller-identity.md, ID1c). A session, a declared session or a worker acts only as itself:
 * `caller.sessionId`, the key of an external holder and `approver` become its id (a different name is replaced and logged as
 * `identity.claim.overridden`). The user and a coordinator act for other sessions (a release left by a session that is gone),
 * so their names stand; an unknown caller's names stand too, as before identity was bound. Calls of the host itself are not touched.
 * The placeholder a client sends when it has a credential and no session id (`CREDENTIAL_SESSION`) becomes the id of any principal
 * that has one (the owner is `owner`); for a principal that has none the call is refused, so the placeholder is never stored.
 * A `run` holder belongs to the module: no principal but the host may name one.
 */
export function bindResourceCaller<H extends Record<string, (req: never, ctx: CallContext) => Promise<unknown>>>(handlers: H, logger?: Pick<Logger, 'info'>): H {
  const out: Record<string, (req: never, ctx: CallContext) => Promise<unknown>> = {};
  for (const [op, fn] of Object.entries(handlers)) {
    out[op] = async (req, ctx) => {
      const p = ctx?.principal;
      if (!p || p.kind === 'system' || req === null || typeof req !== 'object') return fn(req, ctx);
      const r = { ...(req as Record<string, unknown>) };
      const caller = r.caller as { sessionId?: unknown } | undefined;
      let holder = r.holder as { key?: unknown; kind?: unknown } | undefined;
      if (holder && typeof holder === 'object' && holder.kind === 'run') throw new ContractError(`resources.${op}: a run holder belongs to the module; a caller names itself with an external holder`);
      // The run an external holder says it works in is not a claim the caller can make: a worker's credential names its run (its id is the run id), nobody else works in a run.
      // The module answers a request for what the run's bundle holds with the bundle's lease (re-entrant ask), so a forged run id would skip the queue.
      if (holder && typeof holder === 'object' && holder.kind === 'external') r.holder = { ...holder, runId: p.kind === 'worker' && p.id !== null ? p.id : null };
      holder = r.holder as typeof holder;
      const itself = (p.kind === 'session' || p.kind === 'declared' || p.kind === 'worker') && p.id !== null;
      const me = p.id;
      const hasPlaceholder = (caller && typeof caller === 'object' && caller.sessionId === CREDENTIAL_SESSION) || (holder && typeof holder === 'object' && holder.key === CREDENTIAL_SESSION) || r.approver === CREDENTIAL_SESSION;
      if (hasPlaceholder && me === null) throw new ContractError(`resources.${op}: the session is taken from a credential, and this caller (${principalString(p)}) has none; give the session id`);
      if (me === null) return fn(r as never, ctx);
      const note = (field: string, claimed: unknown): void => {
        if (claimed !== me) logger?.info('caller name replaced by the principal', { event: 'identity.claim.overridden', op: 'resources.' + op, field, claimed: String(claimed), principal: principalString(p) });
      };
      // Whose name is replaced: every name of a caller that acts only as itself, and the placeholder of any other.
      const takes = (v: unknown): boolean => itself || v === CREDENTIAL_SESSION;
      if (caller && typeof caller === 'object' && takes(caller.sessionId)) {
        note('caller.sessionId', caller.sessionId);
        r.caller = { ...caller, sessionId: me };
      }
      if (holder && typeof holder === 'object' && holder.kind === 'external' && takes(holder.key)) {
        note('holder.key', holder.key);
        r.holder = { ...holder, key: me };
      }
      if (typeof r.approver === 'string' && takes(r.approver)) {
        note('approver', r.approver);
        r.approver = me;
      }
      return fn(r as never, ctx);
    };
  }
  return out as H;
}
