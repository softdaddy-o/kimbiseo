import { z } from 'zod';
import { defineContract } from '../contract.js';
import { traceOutboxOps } from '../trace.js';
import { ResourceDefSchema } from '../resource.js';

export const LeaseState = z.enum(['requested', 'granted', 'revoked', 'expired', 'released']);
export type LeaseState = z.infer<typeof LeaseState>;

export const DirectiveState = z.enum(['requested', 'acked', 'done', 'failed', 'expired', 'escalated', 'cancelled']);
export type DirectiveState = z.infer<typeof DirectiveState>;

/** The access a request asks for (grant-decisions.md G3). `shared` is the old name of `read`; it is stored as `read`. */
export const AccessModeInput = z.enum(['exclusive', 'shared', 'read', 'write']);
export const StoredMode = z.enum(['exclusive', 'read', 'write']);
export type StoredMode = z.infer<typeof StoredMode>;

export const LeaseKind = z.enum(['normal', 'user', 'fasttrack', 'service']);
export type LeaseKind = z.infer<typeof LeaseKind>;

/** The closed set of hold reasons (grant-decisions.md section 3). */
export const HoldReason = z.enum(['resource-lock', 'capacity', 'window-closed', 'capacity-memory', 'capacity-disk', 'workspace-behind', 'prepare-pending', 'presence-unknown', 'needs-approval', 'queue']);
export type HoldReason = z.infer<typeof HoldReason>;

/** The typed detail of a hold: never text, never numbers inside a string (G4). */
export const HoldDetail = z.union([
  z.object({ unknown: z.literal(true) }).strict(),
  z.object({ freeGiB: z.number(), minimumGiB: z.number() }).strict(),
  z.object({ cause: z.enum(['busy', 'directive-open', 'exclusive-with', 'user-lease', 'not-checked']), with: z.string().optional() }).strict(),
]);
export type HoldDetail = z.infer<typeof HoldDetail>;

export const Reference = z.union([z.object({ type: z.literal('head') }).strict(), z.object({ type: z.literal('revision'), revision: z.number().int() }).strict()]);
export type Reference = z.infer<typeof Reference>;

export const NeedAmount = z.object({ memGiB: z.number().default(0), diskGiB: z.number().default(0) }).strict();

export const FieldError = z.object({ field: z.string(), code: z.enum(['required', 'not-integer', 'below-minimum', 'bad-mode', 'empty']) });

export const DenyReason = z.enum(['invalid-request', 'unknown-resource', 'approval-expired']);
export type DenyReason = z.infer<typeof DenyReason>;

export const Outcome = z.enum(['ok', 'fail', 'invalid', 'aborted', 'partial']);
export type Outcome = z.infer<typeof Outcome>;

export const Phase = z.enum(['idle', 'working', 'critical']);

/** The caller of a holder command: the full session id (G8). */
export const Caller = z.object({ sessionId: z.string().min(1), requestId: z.string().min(1).optional() });

/** The reply of a request or an amend (R9). `rank` is 1 for the next lease to be granted, 0 when nothing of the request waits. */
export const RequestReply = z.object({
  waitReason: z.union([HoldReason, z.literal('none')]),
  rank: z.number().int(),
  nextEvaluationAt: z.string(),
  resources: z.array(z.string()),
  /** Ids of the granted leases the request waits for. */
  conflicts: z.array(z.string()),
});
export type RequestReply = z.infer<typeof RequestReply>;

/** A lease asks for one resource by id, or for any resource of a kind. */
export const ResourceNeed = z
  .object({ resource: z.string().min(1).optional(), kind: z.string().min(1).optional(), mode: AccessModeInput.default('exclusive') })
  .refine((n) => !(n.resource && n.kind), { message: 'give resource or kind, not both' });

export const LeaseHolder = z.object({
  /** The run key (or another stable name) of the holder. */
  key: z.string().min(1),
  taskId: z.string().nullable().default(null),
  /** `run`: a process that a run started (sessions can end the run). `external`: anything else (an editor a person opened). */
  kind: z.enum(['run', 'external']).default('run'),
  runId: z.string().nullable().default(null),
});

export const LeaseView = z.object({
  id: z.string(),
  requestKey: z.string(),
  resourceId: z.string(),
  mode: StoredMode,
  state: LeaseState,
  holder: z.string(),
  holderKind: z.enum(['run', 'external']),
  taskId: z.string().nullable(),
  runId: z.string().nullable(),
  /** Machine that runs the holder, when it is a remote runner. Null for a run on the server's own machine. */
  host: z.string().nullable(),
  priority: z.number().nullable(),
  requestedAt: z.string(),
  grantedAt: z.string().nullable(),
  startBy: z.string().nullable(),
  expiresAt: z.string().nullable(),
  /** The end of the lease's time (`leaseDueAt`: expiresAt, else grantedAt + etaMin); derived when the view is built, never stored. Null: no time limit of its own. */
  dueAt: z.string().nullable().default(null),
  /** The liveness state of the lease's resource (alive, idle, gone, unknown), derived by `livenessState` from the stored observation when `machines` builds the view; never stored. Null: not derived for this view. */
  liveness: z.enum(['alive', 'idle', 'gone', 'unknown']).nullable().default(null),
  heartbeatAt: z.string().nullable(),
  /** Null for a lease that has no time limit of its own (a session grant): it ends by release or reclaim only. */
  ttlSec: z.number().int().nullable(),
  endedAt: z.string().nullable(),
  endReason: z.enum(['not-started', 'expired', 'returned', 'withdrawn', 'superseded', 'denied', 'inactive', 'holder-gone', 'owner-released']).nullable(),
  /** The hold reason of the last decision, a code of the closed set; null when the lease is not held. */
  blockedReason: HoldReason.nullable(),
  holdDetail: HoldDetail.nullable(),
  workItem: z.string().nullable(),
  /** Session ids that the owner registered besides the owner `holder` (R10). */
  actors: z.array(z.string()),
  leaseKind: LeaseKind,
  etaMin: z.number().nullable(),
  startedAt: z.string().nullable(),
  phase: Phase.nullable(),
  jobOpen: z.boolean(),
  outcome: Outcome.nullable(),
  denyReason: DenyReason.nullable(),
  reference: Reference.nullable(),
  need: NeedAmount,
  irreversible: z.boolean(),
  touchesOrphan: z.boolean(),
  approvalRef: z.string().nullable(),
  /** Free text, stored and shown, never read by a decision (G4). */
  note: z.string(),
  /** Notices recorded on the lease (R13). */
  notices: z.array(z.object({ kind: z.enum(['hold', 'yield', 'unstarted', 'inactive', 'would-end']), at: z.string(), ignoredAt: z.string().nullable() })),
  /** A process that was still running at release; it keeps counting an instance until it ends (R12). */
  leftover: z.object({ pids: z.array(z.number().int()), at: z.string() }).nullable(),
  /** Reclaim of an expired lease: `pending` until the owner of the process confirms. */
  reclaim: z.enum(['none', 'pending', 'confirmed']),
  /**
   * Where `startedAt` and `heartbeatAt` came from (R15-b). `recorded`: the holder's own start and heartbeats. `substituted`: filled by code at the grant import
   * (the grant time and the import time), so they say nothing about use. Null: not known (a lease written before version 3); a reader treats it as `substituted`.
   */
  evidenceSource: z.enum(['recorded', 'substituted']).nullable().optional(),
});
export type LeaseView = z.infer<typeof LeaseView>;

/** What a waiter of a request is told (R14-a). `null` while a lease of the request still waits. */
export const WaiterEvent = z.enum(['granted', 'denied', 'withdrawn', 'expired', 'released', 'revoked']);
export type WaiterEvent = z.infer<typeof WaiterEvent>;

/** The state of a request id for its waiter (R14). `unknown-request`: no lease of this id exists, so there is nothing to wait for. */
export const RequestStatus = z.object({
  refusal: z.enum(['unknown-request']).nullable(),
  /** `open`: a lease still waits; `held`: every lease is granted; `ended`: none waits or is held. */
  state: z.enum(['open', 'held', 'ended']).nullable(),
  event: WaiterEvent.nullable(),
  /** The `denyReason` of a denied request, the `endReason` of an ended one, the hold reason of an open one. */
  reason: z.string().nullable(),
  /** Place in the queue while open; null otherwise. */
  reply: RequestReply.nullable(),
  leases: z.array(LeaseView),
});
export type RequestStatus = z.infer<typeof RequestStatus>;

/**
 * One lease of the grants an earlier system holds, as the private adapter writes it (the adapter is the only reader of the old
 * text, grant-decisions.md section 8). `grantedAt` set: the lease is held; null: the request waits. The entries of one `requestKey`
 * are one request (R2) and are all held or all waiting. The list order is the order of the old queue.
 */
export const GrantSnapshotEntry = z
  .object({
    requestKey: z.string().min(1),
    resource: z.string().min(1),
    mode: StoredMode,
    /** The full id of the owner session. */
    holder: z.string().min(1),
    taskId: z.string().nullable().default(null),
    priority: z.number().int().default(0),
    /** ISO UTC with a trailing `Z` (an offset such as +09:00 is refused as invalid-time); the adapter writes every time this way. */
    requestedAt: z.string(),
    grantedAt: z.string().nullable().default(null),
    /** When the holder first showed use; absent: the grant time counts (the old system already accepted it). */
    startedAt: z.string().nullable().default(null),
    /** The last sign of life; absent: the time of the import counts, so a grant is not reclaimed at once. */
    heartbeatAt: z.string().nullable().default(null),
    /** Minutes the holder expects to use it. */
    etaMin: z.number().int().min(1).default(60),
    leaseKind: LeaseKind.default('normal'),
    need: NeedAmount.default({ memGiB: 0, diskGiB: 0 }),
    /** Display only (G4). */
    note: z.string().default(''),
  })
  .strict();
export type GrantSnapshotEntry = z.infer<typeof GrantSnapshotEntry>;

/** The file `kim import grants` reads. */
export const PortableGrantsV1 = z.object({ schemaVersion: z.literal(1), entries: z.array(GrantSnapshotEntry) }).strict();
export type PortableGrantsV1 = z.infer<typeof PortableGrantsV1>;

export const GrantImportReport = z.object({
  dryRun: z.boolean(),
  /** Requests written (held plus waiting). */
  imported: z.object({ held: z.number().int(), waiting: z.number().int() }),
  /** Request ids that already exist here: nothing changed for them (the import is safe to run again). */
  alreadyImported: z.array(z.string()),
  /** Requests that were refused as a whole, with the reason. */
  refused: z.array(z.object({ requestKey: z.string(), reason: z.enum(['unknown-resource', 'mixed-state', 'conflicts-with-held', 'duplicate-resource', 'invalid-time', 'inactive-resource', 'mixed-holder']) })),
  /** Waiting requests of one resource whose snapshot order differs from the queue order the rules give (priority, then request time). */
  orderDiffers: z.array(z.string()),
});
export type GrantImportReport = z.infer<typeof GrantImportReport>;

export const DirectiveView = z.object({
  id: z.string(),
  resourceId: z.string(),
  leaseId: z.string().nullable(),
  reason: z.string(),
  state: DirectiveState,
  requestedAt: z.string(),
  ackBy: z.string(),
  doneBy: z.string().nullable(),
  endedAt: z.string().nullable(),
  /** Set once the user question for an escalated directive is open. */
  questionId: z.string().nullable(),
});
export type DirectiveView = z.infer<typeof DirectiveView>;

export const ResourceView = z.object({
  id: z.string(),
  plugin: z.string(),
  kind: z.string(),
  machine: z.string().nullable(),
  capacity: z.number().int(),
  readCapacity: z.number().int(),
  startWithinMin: z.number().int().nullable(),
  userProtected: z.boolean(),
  active: z.boolean(),
  exclusiveWith: z.array(z.string()),
  observedAt: z.string().nullable(),
  present: z.boolean().nullable(),
  available: z.boolean().nullable(),
  busyReason: z.string().nullable(),
  /** Leases held now. */
  held: z.number().int(),
});
export type ResourceView = z.infer<typeof ResourceView>;

/** The question an escalated directive turns into (core 4.6): the caller opens it in the ledger. */
export const EscalationView = z.object({
  directiveId: z.string(),
  resourceId: z.string(),
  subject: z.string(),
  options: z.array(z.enum(['user-brings-down', 'keep-as-is', 'plugin-forces-down'])),
});

export const SweepReport = z.object({
  granted: z.number().int(),
  revoked: z.number().int(),
  expired: z.number().int(),
  directivesDone: z.number().int(),
  directivesEscalated: z.number().int(),
  observeFailures: z.number().int(),
  reclaimed: z.number().int().default(0),
  /** Overdue leases whose evidence of use could not be read: no reclaim, the round is unknown (R5). */
  reclaimUnknown: z.number().int().default(0),
  denied: z.number().int().default(0),
  /** Queued requests cancelled because their holder's grant was just ended for silence (lease-reclaim.md 2). */
  holderGone: z.number().int().default(0),
  /** Leases of a `reclaimMode: warn` resource that R11 would have ended in this round and were first noted (lease-reclaim.md 7). */
  wouldEnd: z.number().int().default(0),
});

export const HealthSignal = z.object({
  name: z.string(),
  level: z.enum(['ok', 'warn', 'critical']),
  value: z.number(),
  reason: z.string(),
});

/**
 * One machine with its resources, the grants it holds and the requests waiting for it. A resource belongs to the machine named in its definition, else
 * to the part of its id before the first dot. This is the one place that groups; `kim machines`, `kim report away` and the web read it.
 */
export const MachineView = z.object({
  id: z.string(),
  /** By resource id. */
  resources: z.array(ResourceView),
  /** Granted leases, oldest grant first. */
  held: z.array(LeaseView),
  /** Requested leases, oldest request first. */
  queued: z.array(LeaseView),
});
export type MachineView = z.infer<typeof MachineView>;

/** The typed next action of a refused release. */
export const ReleaseNext = z.discriminatedUnion('kind', [
  /** Send `contractProtection: free`: the session says it no longer needs the grant. */
  z.object({ kind: z.literal('pass-contract-protection'), value: z.literal('free') }),
  /** The lease belongs to another session; only it (or an actor of the request) or the owner can release it. */
  z.object({ kind: z.literal('ask-holder'), holder: z.string() }),
  /** The lease belongs to a run; the module gives it back when the run ends. */
  z.object({ kind: z.literal('run-owns-lease'), run: z.string() }),
]);
export type ReleaseNext = z.infer<typeof ReleaseNext>;

export const resourcesContract = defineContract({
  module: 'resources',
  version: '2.13.0',
  commands: {
    /** Loads the resource list (a repeat of the same or an older list applies again; `commandId` is not kept) (the `resources.d` files). Disabled or removed files turn the resource inactive; leases stay. */
    syncDefs: { req: z.object({ commandId: z.string(), defs: z.array(ResourceDefSchema.omit({ schemaVersion: true })) }), res: z.object({ active: z.number().int(), inactive: z.number().int() }) },
    /** Writes the grants and the queue of an earlier system as leases and waiting requests. A request id that exists is left as it is. */
    importGrants: { req: z.object({ commandId: z.string(), dryRun: z.boolean().default(false), entries: z.array(GrantSnapshotEntry) }), res: GrantImportReport },
    /** This server takes the lease authority of a machine. Only one authority per machine exists. */
    claimAuthority: { req: z.object({ commandId: z.string(), machineId: z.string().min(1), authorityId: z.string().min(1) }), res: z.object({ ok: z.boolean(), holder: z.string() }) },
    request: {
      req: z.object({
        commandId: z.string(),
        /** The request id (G8). Asking again with the same id and the same needs returns the same leases; another need set is refused `request-conflict`, a closed id `request-closed` (R9). */
        requestKey: z.string().min(1),
        /** `key` is the full id of the owner session; `taskId` is the work item. */
        holder: LeaseHolder,
        /** A request with no need, or a need with neither resource nor kind, is denied at entry with a typed error on `kind` (R1). */
        needs: z.array(ResourceNeed),
        /** Higher first (R2). A whole number (R1). */
        priority: z.number().default(0),
        /** Time limit of a run-bound lease. A request that gives `etaMin` and no `ttlSec` is a session grant: it has no time limit of its own. */
        ttlSec: z.number().optional(),
        /** Minutes the holder expects to use the lease (R1: a whole number of at least 1). */
        etaMin: z.number().optional(),
        need: NeedAmount.default({ memGiB: 0, diskGiB: 0 }),
        reference: Reference.nullable().default(null),
        irreversible: z.boolean().default(false),
        touchesOrphan: z.boolean().default(false),
        approvalRef: z.string().nullable().default(null),
        leaseKind: LeaseKind.default('normal'),
        /** True: a second request of the same work item and session that does not replace the first (R9). */
        additional: z.boolean().default(false),
        /** Display only (G4). */
        note: z.string().default(''),
      }),
      res: z.object({
        leases: z.array(LeaseView),
        rejected: z.array(z.object({ need: z.string(), reason: z.string() })),
        /** Typed errors of an invalid request (R1): the request is denied at entry and nothing is stored. */
        errors: z.array(FieldError).default([]),
        /** Set when a repeat of the id was refused (R9). */
        refusal: z.enum(['request-conflict', 'request-closed']).nullable().default(null),
        reply: RequestReply.nullable().default(null),
      }),
    },
    /** The holder is alive. The first heartbeat sets `startedAt` (R8); it extends `expiresAt` of a lease that has one. A lease that is not `granted` answers `ok: false`. */
    heartbeat: {
      /** The caller must be the owner or an actor (R10). Needed for a session grant; a run-bound lease may be beaten by the module that started the run. */
      req: z.object({ leaseId: z.string(), caller: Caller.optional(), phase: Phase.optional(), jobOpen: z.boolean().optional() }),
      res: z.object({ ok: z.boolean(), state: LeaseState.nullable(), refusal: z.enum(['not-holder']).nullable().default(null) }),
      naturallyIdempotent: true,
    },
    /** The holder is finished (granted) or no longer wants it (requested). With a `caller`, the holder rule and the contract protection of R12 apply; without one it is the module's own return of a run-bound lease. */
    release: {
      req: z.object({
        commandId: z.string(),
        leaseId: z.string(),
        reason: z.string().default('returned'),
        caller: Caller.optional(),
        outcome: Outcome.optional(),
        /** The protection check of the session contract: `needed`, `free` or `unreadable`. An unreadable check, and a call that did not send one, count as needed (R12). */
        contractProtection: z.enum(['needed', 'free', 'unreadable']).optional(),
      }),
      res: z.object({
        lease: LeaseView.nullable(),
        refusal: z.enum(['tuple-mismatch', 'not-holder', 'contract-needs-lease', 'caller-required']).nullable().default(null),
        /** What the refused caller can do about it, as data: every client renders it, none keeps its own table of refusal codes (occupancy-u8-workarounds.md item 1). Null when nothing is refused or nothing helps. */
        next: ReleaseNext.nullable().default(null),
        alreadyReleased: z.boolean().default(false),
      }),
    },
    /**
     * The owner or a coordinator ends every open lease (`requested` or `granted`) of a request key that is not theirs, with a reason that stays on the lease's event
     * (lease-reclaim.md 2). The caller is the connection's principal; any other caller gets `not-owner`. The contract-protection check of `release` is not applied: the owner overrides it.
     */
    releaseAsOwner: {
      /** `actor` names the caller (`user` for the owner's CLI and web); a connection's principal replaces it, so only a call of the host's own process keeps the name it gives. */
      req: z.object({ commandId: z.string(), actor: z.string(), requestKey: z.string().min(1), reason: z.string().min(1).max(500) }),
      res: z.object({
        ok: z.boolean(),
        reason: z.enum(['not-owner', 'unknown-request']).nullable().default(null),
        released: z.array(z.object({ leaseId: z.string(), resourceId: z.string(), from: z.enum(['requested', 'granted']) })).default([]),
      }),
    },
    /**
     * The module's own return of a whole run-bound request (the start bundle `ws:<runId>`): every open lease of the key ends in one transaction, a granted one by `return`, a requested one by `withdraw`,
     * so no state exists in which a smaller bundle is held or granted (occupancy-v2.md 8b M3). No caller: only leases held by a run are touched, any other holder kind refuses the whole call and changes nothing.
     * A key with no open lease answers `ok` with an empty list (a repeat is harmless).
     */
    releaseBundle: {
      req: z.object({ commandId: z.string(), requestKey: z.string().min(1), reason: z.string().default('returned'), outcome: Outcome.optional() }),
      res: z.object({
        ok: z.boolean(),
        refusal: z.enum(['not-run-holder']).nullable().default(null),
        released: z.array(z.object({ leaseId: z.string(), resourceId: z.string(), from: z.enum(['requested', 'granted']) })).default([]),
      }),
    },
    /** Changes a `requested` lease in place, keeping id and queue position (R9). */
    amend: {
      req: z.object({
        commandId: z.string(),
        leaseId: z.string(),
        caller: Caller,
        changes: z.object({
          /** Moves the lease to another resource, keeping id and queue position (R9). */
          resource: z.string().min(1).optional(),
          mode: AccessModeInput.optional(),
          reference: Reference.nullable().optional(),
          etaMin: z.number().optional(),
          need: NeedAmount.optional(),
          priority: z.number().optional(),
          note: z.string().optional(),
        }),
      }),
      res: z.object({
        lease: LeaseView.nullable(),
        refusal: z.enum(['unknown-lease', 'not-holder', 'not-requested', 'invalid-request', 'unknown-resource', 'request-conflict']).nullable(),
        errors: z.array(FieldError).default([]),
        reply: RequestReply.nullable().default(null),
      }),
    },
    /** A granted lease that was never started goes back to `requested` at its original position (R8). */
    requeue: {
      req: z.object({ commandId: z.string(), leaseId: z.string(), caller: Caller }),
      res: z.object({ lease: LeaseView.nullable(), refusal: z.enum(['unknown-lease', 'not-holder', 'not-granted', 'already-started']).nullable() }),
    },
    /** The owner raises `etaMin` of a granted lease (R11). */
    extend: {
      req: z.object({ commandId: z.string(), leaseId: z.string(), caller: Caller, etaMin: z.number() }),
      res: z.object({ lease: LeaseView.nullable(), refusal: z.enum(['unknown-lease', 'not-holder', 'not-granted', 'invalid-request', 'not-raised']).nullable() }),
    },
    /** Reclaim of one lease when every condition of R11 holds; the check runs in the transaction of the event. A sweep does this for every granted session lease. */
    reclaim: {
      req: z.object({ commandId: z.string(), leaseId: z.string() }),
      res: z.object({
        lease: LeaseView.nullable(),
        reclaimed: z.boolean(),
        why: z.enum(['reclaimed', 'unknown-lease', 'not-granted', 'exempt', 'user-lease', 'not-overdue', 'unknown', 'protected', 'active', 'would-end']),
      }),
    },
    /** The manager refuses a `requested` lease (R1, R7). A sweep denies a request whose approval wait is over. */
    deny: {
      req: z.object({ commandId: z.string(), leaseId: z.string(), reason: DenyReason }),
      res: z.object({ lease: LeaseView.nullable(), refusal: z.enum(['unknown-lease', 'not-requested']).nullable() }),
    },
    /** A `hold` (pause) or `yield` (stop and release) notice is recorded on a granted lease; it revokes nothing (R13). */
    notice: {
      req: z.object({ commandId: z.string(), leaseId: z.string(), kind: z.enum(['hold', 'yield']) }),
      res: z.object({ lease: LeaseView.nullable(), refusal: z.enum(['unknown-lease', 'not-granted']).nullable() }),
    },
    /** The owner registers a session that may release and amend the lease (R10). */
    registerActor: {
      req: z.object({ commandId: z.string(), leaseId: z.string(), caller: Caller, actor: z.string().min(1) }),
      res: z.object({ lease: LeaseView.nullable(), refusal: z.enum(['unknown-lease', 'not-holder', 'not-open']).nullable() }),
    },
    /** The owner hands the lease to a registered actor (R10). */
    transferOwner: {
      req: z.object({ commandId: z.string(), leaseId: z.string(), caller: Caller, target: z.string().min(1) }),
      res: z.object({ lease: LeaseView.nullable(), refusal: z.enum(['unknown-lease', 'not-holder', 'not-open', 'target-not-registered']).nullable() }),
    },
    /** A typed approval record for one request (R7). It is the only thing that ends a hold `needs-approval`; the `note` of a request never does. */
    approve: {
      req: z.object({ commandId: z.string(), requestKey: z.string().min(1), scope: z.enum(['irreversible', 'touchesOrphan']), approver: z.string().min(1) }),
      /** The approver is never the owner of the request, and the request must be open (R7: one author for the record). */
      res: z.object({ approvalId: z.string().nullable(), refusal: z.enum(['unknown-request', 'not-open', 'self-approval']).nullable().default(null) }),
    },
    /** Produces the connection details of a granted lease through the resource plugin (core 4.15.2). */
    bind: { req: z.object({ commandId: z.string(), leaseId: z.string() }), res: z.object({ env: z.record(z.string(), z.string()), contextLines: z.array(z.string()) }) },
    /** Remote run attribution: which run and which machine hold the lease. */
    attribute: {
      req: z.object({
        commandId: z.string(),
        leaseId: z.string(),
        runId: z.string().nullable().default(null),
        host: z.string().nullable().default(null),
        /** The process record of the lease: who started which process (R11, R12). Reclaim evidence and the leftover of a release read only these pids. */
        processes: z.array(z.object({ pid: z.number().int(), bornAt: z.string() })).optional(),
      }), res: z.object({ lease: LeaseView.nullable() }) },
    /** The owner of the process (sessions) confirms it ended the process of an expired lease. */
    confirmReclaim: { req: z.object({ commandId: z.string(), leaseId: z.string() }), res: z.object({ lease: LeaseView.nullable() }) },
    /** One round of lease cleanup (tick step 3): grant, not-started, expiry, directive follow-up. Safe to repeat. */
    sweep: { req: z.object({ now: z.string().optional() }).default({}), res: SweepReport, naturallyIdempotent: true },
    /** "Please bring this resource down." The system never kills the process (core 4.6). */
    directRelease: { req: z.object({ commandId: z.string(), resourceId: z.string(), reason: z.string(), leaseId: z.string().nullable().default(null) }), res: z.object({ directive: DirectiveView.nullable(), reason: z.string().nullable() }) },
    /** The reason for a directive went away, or the user chose to keep the resource as it is. */
    cancelDirective: { req: z.object({ commandId: z.string(), directiveId: z.string() }), res: z.object({ directive: DirectiveView.nullable() }) },
    /** The caller opened the user question of an escalated directive. */
    markQuestion: { req: z.object({ commandId: z.string(), directiveId: z.string(), questionId: z.string() }), res: z.object({ directive: DirectiveView.nullable() }) },
    ...traceOutboxOps.commands,
  },
  queries: {
    lease: { req: z.object({ leaseId: z.string() }), res: LeaseView.nullable() },
    leases: {
      req: z.object({ state: LeaseState.optional(), resourceId: z.string().optional(), holder: z.string().optional(), host: z.string().optional(), requestKey: z.string().optional() }).default({}),
      res: z.array(LeaseView),
    },
    /** The waiter's view of one request id (R14): its leases, its place in the queue, and the event that ended the wait. */
    requestStatus: { req: z.object({ requestKey: z.string().min(1) }), res: RequestStatus },
    resources: { req: z.object({}).default({}), res: z.array(ResourceView) },
    /** The resources, held grants and waiting requests grouped by machine, by machine id. Read only; since 2.4. */
    machines: { req: z.object({}).default({}), res: z.array(MachineView) },
    directives: { req: z.object({ state: DirectiveState.optional(), resourceId: z.string().optional() }).default({}), res: z.array(DirectiveView) },
    /** Escalated directives that have no user question yet. */
    escalations: { req: z.object({}).default({}), res: z.array(EscalationView) },
    /** Leases whose `yield` notice was not followed by a release for `yieldIgnoredMin` minutes: the user is asked (R13). */
    leaseEscalations: { req: z.object({}).default({}), res: z.array(z.object({ leaseId: z.string(), resourceId: z.string(), owner: z.string(), subject: z.string() })) },
    /**
     * Per machine, the hours since the last sign of work on it (lease-reclaim.md 3): a lease with `startedAt` or `heartbeatAt`, or the end of a run's lease; 0 while a run holds
     * the machine; `idleHours` null when nothing was ever seen. `heldBy` names the granted session lease on the machine, if any. The health module turns it into a signal with thresholds.
     */
    machineIdle: {
      req: z.object({ now: z.string().optional() }).default({}),
      res: z.array(z.object({ machine: z.string(), idleHours: z.number().nullable(), heldBy: z.object({ holder: z.string(), resourceId: z.string() }).nullable(), lastUseAt: z.string().nullable() })),
    },
    /**
     * Asked before a run is made: names the resources whose last check is too old to decide a grant on, and starts their checks. It never waits. A request made now would only
     * be held for that, and the run undone. Empty: a request can be decided now.
     */
    uncheckedFor: { req: z.object({ resourceIds: z.array(z.string()) }), res: z.object({ waitingFor: z.array(z.string()) }) },
    /** Health signals this module owns (core 4.9): `resources.lease_overrun`. */
    healthSignals: { req: z.object({ now: z.string().optional() }).default({}), res: z.array(HealthSignal) },
    ...traceOutboxOps.queries,
  },
});
