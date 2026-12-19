// The grant design of grant-decisions.md (unit RG1a) as pure functions, so each case-table row is a test.
// Nothing here reads a store, a clock or a plugin: the caller passes what it observed (G7). Nothing here reads text (G4):
// every input is a code, a number, a boolean, an id or a timestamp, and the decision files are scanned for text matching in the tests.

import type { ReleaseNext } from '@kimbiseo/contracts';

// ---- R3: access ---------------------------------------------------------------------------------------------------

/** The three modes of a lease (G3). The contract's `shared` is `read`. */
export type AccessMode = 'read' | 'write' | 'exclusive';

// The one overlap rule lives in `contracts` (the report shows a held parent on its children by the same rule); re-exported here for the decisions and their tests.
import { START_TOLERANCE_MS, pathsOverlap } from '@kimbiseo/contracts';
import type { LivenessReading, ResourceObservation } from '@kimbiseo/contracts';
export { pathsOverlap };

/** `exclusive` conflicts with every overlapping lease; `read` and `write` never conflict with each other. Counts are limited in `decideAccess`. */
export function modesCompatible(a: AccessMode, b: AccessMode): boolean {
  return a !== 'exclusive' && b !== 'exclusive';
}

export interface HeldLease {
  path: string;
  mode: AccessMode;
}

export interface AccessInput {
  path: string;
  mode: AccessMode;
  /** Leases granted now (any path). Only those that overlap `path` count. */
  held: readonly HeldLease[];
  /** Maximum number of overlapping `write` leases (a required property of the resource, G2). */
  capacity: number;
  /** Maximum number of overlapping `read` leases (a required property of the resource, G2). */
  readCapacity: number;
}

export type AccessDecision = { ok: true } | { ok: false; reason: 'resource-lock' | 'capacity' };

/** R3: may a lease of `mode` on `path` be added. `resource-lock` when an exclusive lease is involved, `capacity` when a count limit is reached. */
export function decideAccess(i: AccessInput): AccessDecision {
  const overlapping = i.held.filter((h) => pathsOverlap(h.path, i.path));
  if (i.mode === 'exclusive') return overlapping.length > 0 ? { ok: false, reason: 'resource-lock' } : { ok: true };
  if (overlapping.some((h) => !modesCompatible(h.mode, i.mode))) return { ok: false, reason: 'resource-lock' };
  const same = overlapping.filter((h) => h.mode === i.mode).length;
  const limit = i.mode === 'write' ? i.capacity : i.readCapacity;
  return same >= limit ? { ok: false, reason: 'capacity' } : { ok: true };
}

// ---- Requests: entry validation (R1) and repeats (R9) ---------------------------------------------------------------

export interface RequestFields {
  requestId: string;
  workItem: string;
  sessionId: string;
  kind: string;
  resources: ReadonlyArray<{ path: string; mode: string }>;
  etaMin: number;
  priority: number;
  need: { memGiB: number; diskGiB: number };
}

export interface FieldError {
  field: string;
  code: 'required' | 'not-integer' | 'below-minimum' | 'bad-mode' | 'empty';
}

const MODES: ReadonlySet<string> = new Set(['read', 'write', 'exclusive']);

/** R1: the typed check of a request at entry. The list is empty when the request is valid; it never looks at the `note`. */
export function validateRequest(r: RequestFields, kinds: ReadonlySet<string>): FieldError[] {
  const errors: FieldError[] = [];
  for (const field of ['requestId', 'workItem', 'sessionId'] as const) if (r[field].length === 0) errors.push({ field, code: 'required' });
  if (!kinds.has(r.kind) && r.resources.length === 0) errors.push({ field: 'kind', code: 'required' });
  if (!Number.isInteger(r.etaMin)) errors.push({ field: 'etaMin', code: 'not-integer' });
  else if (r.etaMin < 1) errors.push({ field: 'etaMin', code: 'below-minimum' });
  if (!Number.isInteger(r.priority)) errors.push({ field: 'priority', code: 'not-integer' });
  if (!(r.need.memGiB >= 0)) errors.push({ field: 'need.memGiB', code: 'below-minimum' });
  if (!(r.need.diskGiB >= 0)) errors.push({ field: 'need.diskGiB', code: 'below-minimum' });
  r.resources.forEach((x, n) => {
    if (x.path.length === 0) errors.push({ field: `resources.${n}.path`, code: 'empty' });
    if (!MODES.has(x.mode)) errors.push({ field: `resources.${n}.mode`, code: 'bad-mode' });
  });
  return errors;
}

export type RepeatDecision = { ok: true; noop: true } | { ok: false; reason: 'request-conflict' | 'request-closed' };

/** R9: a request id that was seen before. Same `kind` and `resources` is a no-op; another `kind` or `resources` is a conflict; a closed id is never reused. */
export function decideRepeat(existing: { open: boolean; kind: string; resources: ReadonlyArray<{ path: string; mode: string }> }, incoming: { kind: string; resources: ReadonlyArray<{ path: string; mode: string }> }): RepeatDecision {
  if (!existing.open) return { ok: false, reason: 'request-closed' };
  const key = (l: ReadonlyArray<{ path: string; mode: string }>) => l.map((x) => `${x.path}\u0000${x.mode}`).sort().join('\u0001');
  if (existing.kind !== incoming.kind || key(existing.resources) !== key(incoming.resources)) return { ok: false, reason: 'request-conflict' };
  return { ok: true, noop: true };
}

// ---- Hold reasons, classes and the head of the queue (R2) -------------------------------------------------------------

export type HoldReason =
  | 'resource-lock'
  | 'capacity'
  | 'window-closed'
  | 'capacity-memory'
  | 'capacity-disk'
  | 'workspace-behind'
  | 'prepare-pending'
  | 'presence-unknown'
  | 'needs-approval'
  | 'queue';

export type HoldClass = 'reserving' | 'non-reserving' | 'behind';

/** The closed set of hold reasons and their class (grant-decisions.md section 3). */
export const HOLD_CLASS: Readonly<Record<HoldReason, HoldClass>> = {
  'resource-lock': 'reserving',
  capacity: 'reserving',
  'window-closed': 'reserving',
  'capacity-memory': 'reserving',
  'capacity-disk': 'reserving',
  'workspace-behind': 'reserving',
  'prepare-pending': 'reserving',
  'presence-unknown': 'reserving',
  'needs-approval': 'non-reserving',
  queue: 'behind',
};

export function holdClass(reason: HoldReason): HoldClass {
  return HOLD_CLASS[reason];
}

/** Default of the manager setting `reserveCapMin`; the manager passes its configured value. */
export const RESERVE_CAP_MINUTES = 30;

export interface HeadHold {
  reason: HoldReason;
  /** Minutes the head has been held for consecutively. */
  heldMinutes: number;
}

/** R2: does a held head keep a follower back. Only a reserving hold within the cap, and only for a follower that wants the same resources. */
export function headBlocksFollower(head: HeadHold, followerWantsSame: boolean, reserveCapMin: number = RESERVE_CAP_MINUTES): boolean {
  if (!followerWantsSame) return false;
  if (holdClass(head.reason) !== 'reserving') return false;
  return head.heldMinutes < reserveCapMin;
}

/** R7: a `needs-approval` hold that has lasted `approvalWaitMin` minutes ends with a `deny`. */
export function approvalWaitOver(heldMinutes: number, approvalWaitMin: number): boolean {
  return heldMinutes >= approvalWaitMin;
}

/** R14: a hold event is written only when the reason code changes; numbers of the detail are updated in place. */
export function holdEventNeeded(previous: HoldReason | null, next: HoldReason | null): boolean {
  return previous !== next;
}

/** R7: whether a request must hold for an approval record. */
export function needsApproval(r: { irreversible: boolean; touchesOrphan: boolean; approvalScopes: ReadonlyArray<'irreversible' | 'touchesOrphan'> }): boolean {
  if (r.irreversible && !r.approvalScopes.some((s) => s === 'irreversible')) return true;
  if (r.touchesOrphan && !r.approvalScopes.some((s) => s === 'touchesOrphan')) return true;
  return false;
}

// ---- G9: one evaluation of a request ----------------------------------------------------------------------------------

export type Evaluation = { grant: true } | { grant: false; reason: HoldReason; detail?: { unknown: true } };

/** The order in which hold reasons win when several hold at once (grant-decisions.md, G9). The first one that applies is the only one reported. */
export const HOLD_PRIORITY: readonly HoldReason[] = [
  'needs-approval',
  'window-closed',
  'presence-unknown',
  'workspace-behind',
  'prepare-pending',
  'resource-lock',
  'capacity',
  'capacity-disk',
  'capacity-memory',
  'queue',
];

export interface EvaluationInput {
  needsApproval: boolean;
  /** The registered time window of the resource is open now. */
  windowOpen: boolean;
  /** The presence of the user on a gated machine could not be read. */
  presenceUnknown: boolean;
  /** `ok` also when the request has no reference to compare with. */
  workspace: 'ok' | 'behind' | 'unknown';
  prepare: 'done' | 'pending' | 'unknown';
  access: AccessDecision;
  admission: AdmissionDecision;
  /** A reserving request ahead wants the same resources and is within its cap (R2). */
  reservedByHead: boolean;
}

/**
 * G9: one evaluation of a request is a grant or exactly one hold reason, chosen by `HOLD_PRIORITY`. A request whose resources are free,
 * that needs no approval, whose reads are fine, whose admission passes and that no reserving head holds back is always granted.
 */
export function evaluateRequest(i: EvaluationInput): Evaluation {
  if (i.needsApproval) return { grant: false, reason: 'needs-approval' };
  if (!i.windowOpen) return { grant: false, reason: 'window-closed' };
  if (i.presenceUnknown) return { grant: false, reason: 'presence-unknown', detail: { unknown: true } };
  if (i.workspace === 'behind') return { grant: false, reason: 'workspace-behind' };
  if (i.workspace === 'unknown') return { grant: false, reason: 'workspace-behind', detail: { unknown: true } };
  if (i.prepare === 'pending') return { grant: false, reason: 'prepare-pending' };
  if (i.prepare === 'unknown') return { grant: false, reason: 'prepare-pending', detail: { unknown: true } };
  if (!i.access.ok) return { grant: false, reason: i.access.reason };
  if (!i.admission.ok) return i.admission.detail ? { grant: false, reason: i.admission.reason, detail: i.admission.detail } : { grant: false, reason: i.admission.reason };
  if (i.reservedByHead) return { grant: false, reason: 'queue' };
  return { grant: true };
}

// ---- R4: admission against the declared need ------------------------------------------------------------------------

export interface AdmissionInput {
  /** True when every access of the request is `read`: it uses no memory and no disk. */
  readOnly: boolean;
  need: { memGiB: number; diskGiB: number };
  /** Free memory and free disk now, null when they could not be read. */
  free: { memGiB: number | null; diskGiB: number | null };
  /** The registered minimums of the machine. */
  minimum: { memGiB: number; diskGiB: number };
}

export type AdmissionDecision = { ok: true } | { ok: false; reason: 'capacity-memory' | 'capacity-disk'; detail?: { unknown: true } };

/** R4 and R5: `free - need >= minimum`. A read-only request passes. Memory that cannot be read holds only a request that declared a memory need. */
export function admit(i: AdmissionInput): AdmissionDecision {
  if (i.readOnly) return { ok: true };
  if (i.free.diskGiB === null) return { ok: false, reason: 'capacity-disk', detail: { unknown: true } };
  if (i.free.diskGiB - i.need.diskGiB < i.minimum.diskGiB) return { ok: false, reason: 'capacity-disk' };
  if (i.free.memGiB === null) return i.need.memGiB > 0 ? { ok: false, reason: 'capacity-memory', detail: { unknown: true } } : { ok: true };
  if (i.free.memGiB - i.need.memGiB < i.minimum.memGiB) return { ok: false, reason: 'capacity-memory' };
  return { ok: true };
}

// ---- R5: inputs that cannot be read ----------------------------------------------------------------------------------

export type ReadKind =
  | 'workspace-revision'
  | 'prepare'
  | 'presence'
  | 'memory'
  | 'disk'
  | 'liveness'
  | 'activity'
  | 'ownership'
  | 'occupancy'
  | 'resource-observe';

export type ReadRole = 'grant' | 'act' | 'advisory';

/** The role of every read (R5). */
export const READ_ROLE: Readonly<Record<ReadKind, { role: ReadRole; reason?: HoldReason }>> = {
  'workspace-revision': { role: 'grant', reason: 'workspace-behind' },
  prepare: { role: 'grant', reason: 'prepare-pending' },
  presence: { role: 'grant', reason: 'presence-unknown' },
  memory: { role: 'grant', reason: 'capacity-memory' },
  disk: { role: 'grant', reason: 'capacity-disk' },
  liveness: { role: 'act' },
  activity: { role: 'act' },
  ownership: { role: 'act' },
  occupancy: { role: 'act' },
  'resource-observe': { role: 'advisory' },
};

export type UnknownEffect = { effect: 'hold'; reason: HoldReason; detail: { unknown: true } } | { effect: 'grant' } | { effect: 'no-act' } | { effect: 'grant-with-trace' };

/**
 * R5: what an unreadable input means. A grant read holds when the request depends on it (`dependsOn`), an act read causes no act,
 * an advisory read is traced and the grant goes on. `unknown` is never read as `busy` or `available`.
 */
export function unknownInput(kind: ReadKind, dependsOn: boolean): UnknownEffect {
  const r = READ_ROLE[kind];
  if (r.role === 'act') return { effect: 'no-act' };
  if (r.role === 'advisory') return { effect: 'grant-with-trace' };
  return dependsOn && r.reason ? { effect: 'hold', reason: r.reason, detail: { unknown: true } } : { effect: 'grant' };
}

// ---- R8: from grant to first use --------------------------------------------------------------------------------------

/** R8: minutes a grant of a holder that can show a sign of life may stay unused when its resource sets no limit of its own (lease-reclaim.md). */
export const DEFAULT_START_WITHIN_MIN = 30;

export type ReclaimMode = 'off' | 'warn' | 'on';

/** R11: the mode of a resource (lease-reclaim.md 7). `off` is the explicit opt-out for a resource where an abrupt end loses work, `warn` shows what `on` would end without ending it; absent is `on`. */
export function reclaimModeOf(def: { reclaimMode?: ReclaimMode } | null | undefined): ReclaimMode {
  return def?.reclaimMode ?? 'on';
}

/** R8: `startBy` of a grant; null when the resource has no limit. */
export function startByMs(grantedAtMs: number, startWithinMin: number | null): number | null {
  return startWithinMin === null ? null : grantedAtMs + startWithinMin * 60_000;
}

/** R8: a granted lease that was never started at its `startBy` is revoked as `not-started`. */
export function notStarted(i: { nowMs: number; startByMs: number | null; startedAtMs: number | null }): boolean {
  return i.startByMs !== null && i.startedAtMs === null && i.nowMs >= i.startByMs;
}

// ---- R11: reclaim ---------------------------------------------------------------------------------------------------

export type LeaseKind = 'normal' | 'user' | 'fasttrack' | 'service';
export type LeasePhase = 'idle' | 'working' | 'critical';

/** What a plugin's facts add up to (`livenessState`): alive and idle for a present holder, gone for a confirmed absence, unknown when nothing can be said. */
export type LivenessState = 'alive' | 'idle' | 'gone' | 'unknown';

export interface ReclaimInput {
  nowMs: number;
  grantedAtMs: number;
  etaMin: number;
  /** The liveness state of the holder (`livenessState`, computed by the caller from the plugin's reading, the holder's keepalive and the quiet window). */
  liveness: LivenessState;
  kind: LeaseKind;
  /** The mode of the resource: `off` is never reclaimed. `warn` and `on` give the same answer here; what the caller does with it is the difference (lease-reclaim.md 7). */
  reclaimMode: ReclaimMode;
  phase: LeasePhase;
  jobOpen: boolean;
  machineHasUserLease: boolean;
}

export type ReclaimDecision = { action: 'reclaim'; endReason: 'inactive' } | { action: 'none'; why: 'exempt' | 'user-lease' | 'not-overdue' | 'unknown' | 'protected' | 'active' };

/** R11: all conditions of a reclaim, in a fixed order so the answer says the first thing that stops it. */
export function reclaimDecision(i: ReclaimInput): ReclaimDecision {
  if (i.kind !== 'normal' || i.reclaimMode === 'off') return { action: 'none', why: 'exempt' };
  if (i.machineHasUserLease) return { action: 'none', why: 'user-lease' };
  if (i.nowMs <= i.grantedAtMs + i.etaMin * 60_000) return { action: 'none', why: 'not-overdue' };
  if (i.liveness === 'unknown') return { action: 'none', why: 'unknown' };
  if (i.phase === 'critical' || i.jobOpen) return { action: 'none', why: 'protected' };
  if (i.liveness === 'alive') return { action: 'none', why: 'active' };
  return { action: 'reclaim', endReason: 'inactive' };
}

// ---- Liveness: does a holder still use the resource (docs/architecture/resource-liveness.md, #2089) ------------------------------------------

/** Two start times name the same process when they are within the tolerance. An entry without a start time cannot be told apart, so it is taken as the same (it only delays a reclaim). */
export function sameBirth(recorded: string, observed: string | undefined): boolean {
  if (observed === undefined) return true;
  const a = Date.parse(recorded);
  const b = Date.parse(observed);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return true;
  return Math.abs(a - b) <= START_TOLERANCE_MS;
}

/**
 * The default reading for a plugin without `liveness`, from its observation. `process`: a failed read (null) or `present: false` with `busyReason: 'unreachable'` is
 * `unreadable` (M6: could not observe is not confirmed absent); `present: false` otherwise is `absent`. The use evidence is the activity of the lease's own processes
 * (same pid and start time, D6). With no process record no activity counts: the activity of the resource as a whole, which other leases make, says nothing about this
 * lease. Activity older than `since` (the grant time) is not the holder's either; the entry still counts as read, it only adds no use.
 * `observedAt`: when the observation was made (a stored one, read without observing again). One made before `since` says nothing about this holder, so it is `unreadable`.
 */
export function livenessFromObservation(obs: ResourceObservation | null | undefined, own: ReadonlyArray<{ pid: number; bornAt: string }> = [], since?: string, observedAt?: string | null): LivenessReading {
  if (obs === null || obs === undefined || (since !== undefined && observedAt !== undefined && (observedAt === null || Date.parse(observedAt) < Date.parse(since)))) return { process: 'unreadable', useReadable: false, lastUseAt: null, signals: [] };
  if (!obs.present) return { process: obs.busyReason === 'unreachable' ? 'unreadable' : 'absent', useReadable: false, lastUseAt: null, signals: [] };
  const sinceMs = since === undefined ? Number.NEGATIVE_INFINITY : Date.parse(since);
  const mine = (obs.activity ?? []).filter((a) => own.some((p) => p.pid === a.pid && sameBirth(p.bornAt, a.bornAt)));
  const readable = mine.filter((a) => a.lastAt !== null);
  const newest = readable.reduce<number | null>((m, a) => {
    const t = Date.parse(a.lastAt as string);
    return Number.isFinite(t) && t >= sinceMs ? Math.max(m ?? 0, t) : m;
  }, null);
  return {
    process: 'present',
    useReadable: readable.length > 0,
    lastUseAt: newest === null || !Number.isFinite(newest) ? null : new Date(newest).toISOString(),
    signals: mine.map((a) => ({ name: `process:${a.pid}`, readable: a.lastAt !== null, at: a.lastAt, kind: 'proxy' as const })),
  };
}

export interface LivenessInput {
  nowMs: number;
  /** Minutes without evidence after which a present holder is idle (resource `quietMin`, default 5). */
  quietMin: number;
  /** The holder's own newest keepalive; null for none. */
  heartbeatMs: number | null;
  grantedAtMs: number;
  /**
   * The holder is expected to keep the grant alive itself (R11: a grant past its estimate stays only while the holder heartbeats). Then the lease row is a readable use
   * signal even when the plugin reads nothing, and silence is evidence. False: only the plugin's signals count, and a plugin that reads nothing says `unknown`.
   */
  keepaliveExpected?: boolean;
}

/**
 * The one table that turns facts into a state. gone: the process check ran and found nothing. unknown: the check could not run, or the process is there but no use
 * can be read (cannot tell busy from idle), so nothing ends. alive: use or a keepalive inside the quiet window (a lease granted inside the window counts as just started).
 * idle: the process is there, use is readable and older than the window.
 */
export function livenessState(r: LivenessReading, i: LivenessInput): LivenessState {
  if (r.process === 'unreadable') return 'unknown';
  const quietMs = i.quietMin * 60_000;
  const use = r.lastUseAt === null ? null : Date.parse(r.lastUseAt);
  const newest = Math.max(use !== null && Number.isFinite(use) ? use : -Infinity, i.heartbeatMs ?? -Infinity);
  const fresh = Number.isFinite(newest) && i.nowMs - newest <= quietMs;
  // The check found no process, but the holder's own keepalive says it is in use: the two disagree, so nothing may end (a wrong match in a resource file must not end a healthy lease).
  if (r.process === 'absent') return fresh ? 'unknown' : 'gone';
  if (fresh) return 'alive';
  // A signal that could not be read might have shown use: not idle.
  if (r.signals.some((s) => !s.readable)) return 'unknown';
  if (!r.useReadable && i.keepaliveExpected !== true) return 'unknown';
  if (i.nowMs - i.grantedAtMs <= quietMs) return 'alive';
  return 'idle';
}

/** M6 (#2089 U3) as one row of the liveness table: only a check that ran and found nothing is a confirmed absence. */
export function confirmedAbsent(obs: ResourceObservation | null | undefined): boolean {
  return livenessFromObservation(obs).process === 'absent';
}

// ---- R12: release ---------------------------------------------------------------------------------------------------

export interface ReleaseInput {
  /** The request id and session id of the caller. */
  caller: { requestId: string; sessionId: string };
  lease: { requestId: string; owner: string; actors: readonly string[] };
  /** The result of the contract protection check: `needed`, `free` or `unreadable`. */
  contractProtection: 'needed' | 'free' | 'unreadable';
  /** The lease is already released (a second release call). */
  alreadyReleased?: boolean;
}

export type ReleaseDecision = { ok: true; alreadyReleased?: true } | { ok: false; reason: 'tuple-mismatch' | 'not-holder' | 'contract-needs-lease' };

/** R12: the caller must be owner or actor of that request; a lease the session contract needs is not released, and an unreadable check counts as needed. */
export function decideRelease(i: ReleaseInput): ReleaseDecision {
  if (i.caller.requestId !== i.lease.requestId) return { ok: false, reason: 'tuple-mismatch' };
  if (i.caller.sessionId !== i.lease.owner && !i.lease.actors.some((a) => a === i.caller.sessionId)) return { ok: false, reason: 'not-holder' };
  if (i.alreadyReleased) return { ok: true, alreadyReleased: true };
  if (i.contractProtection !== 'free') return { ok: false, reason: 'contract-needs-lease' };
  return { ok: true };
}

/** What a refused caller can do next (occupancy-u8-workarounds.md item 1): data, so no client keeps its own table of refusal codes. */
export function releaseNextOf(reason: 'tuple-mismatch' | 'not-holder' | 'contract-needs-lease', holderKind: string, holder: string): ReleaseNext | null {
  if (reason === 'contract-needs-lease') return { kind: 'pass-contract-protection', value: 'free' };
  if (reason === 'not-holder') return holderKind === 'run' ? { kind: 'run-owns-lease', run: holder } : { kind: 'ask-holder', holder };
  return null;
}

// ---- R9 and R13: replies and notices ------------------------------------------------------------------------------------

/** The reply of a request or amend (R9). `rank` is 1 for the next lease to be granted. */
export interface RequestReply {
  waitReason: HoldReason | 'none';
  rank: number;
  nextEvaluationAt: string;
}

export function requestReply(i: { holdReason: HoldReason | null; rank: number; nowMs: number; roundSec: number }): RequestReply {
  return { waitReason: i.holdReason ?? 'none', rank: i.rank, nextEvaluationAt: new Date(i.nowMs + i.roundSec * 1000).toISOString() };
}

/** Default of the manager setting `yieldIgnoredMin`. */
export const YIELD_IGNORED_MINUTES = 30;

/** R13: a `yield` that was not followed by a release raises `lease.yield_ignored` after `yieldIgnoredMin` minutes. */
export function yieldIgnored(yieldAtMs: number, nowMs: number, released: boolean, yieldIgnoredMin: number = YIELD_IGNORED_MINUTES): boolean {
  return !released && nowMs - yieldAtMs >= yieldIgnoredMin * 60_000;
}

// ---- R10: holder and actors ---------------------------------------------------------------------------------------------

/** R10: the caller is the owner or a registered actor. Ids are compared whole, never shortened (G8). */
export function isHolderOrActor(sessionId: string, lease: { owner: string; actors: readonly string[] }): boolean {
  return sessionId === lease.owner || lease.actors.some((a) => a === sessionId);
}

// ---- Idle machine (lease-reclaim.md 3) ------------------------------------------------------------------------------------

export interface MachineLeaseFact {
  resourceId: string;
  state: string;
  holder: string;
  holderKind: string;
  grantedAt: string | null;
  startedAt: string | null;
  heartbeatAt: string | null;
  endedAt: string | null;
}

export interface MachineIdleRow {
  machine: string;
  /** Hours since the last sign of work on the machine; 0 while a run holds it; null when nothing was ever seen (not measured). The thresholds belong to the health signal. */
  idleHours: number | null;
  /** The granted lease that holds the machine without a sign of use, when there is one. */
  heldBy: { holder: string; resourceId: string } | null;
  /** The newest sign of work, ISO; null when there is none. */
  lastUseAt: string | null;
}

/** The machine of a resource id: the part before the first dot (`pc.ubt` is on `pc`, `pc` is `pc`). */
export function machineOfResource(resourceId: string): string {
  const i = resourceId.indexOf('.');
  return i < 0 ? resourceId : resourceId.slice(0, i);
}

/**
 * One row per machine that has any lease in its history. Work is seen when a lease has `startedAt` or `heartbeatAt`, or when a run holder's lease ended (the run used it).
 * A machine with no lease at all is not listed (nothing is measured; fail open). A granted lease of a session holder is named as the holder when the machine is idle (the "wrongly held" case); its own `grantedAt` starts the silence when nothing was ever used.
 */
export function machineIdle(leases: readonly MachineLeaseFact[], nowMs: number): MachineIdleRow[] {
  const byMachine = new Map<string, MachineLeaseFact[]>();
  for (const l of leases) {
    const m = machineOfResource(l.resourceId);
    byMachine.set(m, [...(byMachine.get(m) ?? []), l]);
  }
  const rows: MachineIdleRow[] = [];
  for (const [machine, ls] of [...byMachine.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    let last = Number.NEGATIVE_INFINITY;
    let granted: MachineLeaseFact | null = null;
    for (const l of ls) {
      for (const t of [l.startedAt, l.heartbeatAt, l.holderKind === 'run' ? l.endedAt : null]) {
        const ms = t ? Date.parse(t) : Number.NaN;
        if (Number.isFinite(ms) && ms > last) last = ms;
      }
      if (l.state === 'granted' && l.holderKind !== 'run') granted = l;
    }
    const seen = Number.isFinite(last);
    const anyRunGranted = ls.some((l) => l.state === 'granted' && l.holderKind === 'run');
    // Nothing was ever seen on this machine: the first lease time is the start of the silence only when a lease is held without use; otherwise no measure.
    const sinceMs = seen ? last : granted && granted.grantedAt ? Date.parse(granted.grantedAt) : Number.NaN;
    if (anyRunGranted) {
      rows.push({ machine, idleHours: 0, heldBy: granted ? { holder: granted.holder, resourceId: granted.resourceId } : null, lastUseAt: seen ? new Date(last).toISOString() : null });
      continue;
    }
    if (!Number.isFinite(sinceMs)) {
      rows.push({ machine, idleHours: null, heldBy: null, lastUseAt: null });
      continue;
    }
    const idleHours = (nowMs - sinceMs) / 3_600_000;
    rows.push({ machine, idleHours, heldBy: granted ? { holder: granted.holder, resourceId: granted.resourceId } : null, lastUseAt: seen ? new Date(last).toISOString() : null });
  }
  return rows;
}

// ---- lease-reclaim.md 6: queue silence and the inactive warning ----------------------------------------------------------------------------------------

/** How long the waiter of a queued request has been silent (null when a timestamp cannot be read): since its own newest sign (`heartbeatAt`), else since it was requested. */
export function queueSilentMs(l: { requestedAt: string; heartbeatAt: string | null }, nowMs: number): number | null {
  const last = Math.max(Date.parse(l.requestedAt), l.heartbeatAt ? Date.parse(l.heartbeatAt) : Number.NEGATIVE_INFINITY);
  return Number.isFinite(last) && Number.isFinite(nowMs) ? nowMs - last : null; // an unparseable timestamp is unknown, not silent
}

/**
 * The earliest moment R11 can reclaim an overdue, silent grant: its end (grantedAt + etaMin), the newest sign of use plus the quiet window, and the first quiet window after
 * the grant. Pure facts of the lease; the plugin's reading can only make the real reclaim later, so the warning may be early, never late.
 */
export function inactiveReclaimAtMs(l: { grantedAt: string; etaMin: number; heartbeatAt: string | null; startedAt: string | null }, quietMin: number): number {
  const granted = Date.parse(l.grantedAt);
  const sign = Math.max(l.heartbeatAt ? Date.parse(l.heartbeatAt) : Number.NEGATIVE_INFINITY, l.startedAt ? Date.parse(l.startedAt) : Number.NEGATIVE_INFINITY);
  const quietUntil = Number.isFinite(sign) ? sign + quietMin * 60_000 : Number.NEGATIVE_INFINITY;
  return Math.max(granted + l.etaMin * 60_000, quietUntil, granted + quietMin * 60_000);
}
