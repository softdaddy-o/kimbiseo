import { z } from 'zod';
import { defineContract } from '../contract.js';
import { traceOutboxOps } from '../trace.js';
import { ResourceDefSchema } from '../resource.js';

export const LeaseState = z.enum(['requested', 'granted', 'revoked', 'expired', 'released']);
export type LeaseState = z.infer<typeof LeaseState>;

export const DirectiveState = z.enum(['requested', 'acked', 'done', 'failed', 'expired', 'escalated', 'cancelled']);
export type DirectiveState = z.infer<typeof DirectiveState>;

/** A lease asks for one resource by id, or for any resource of a kind. */
export const ResourceNeed = z
  .object({ resource: z.string().min(1).optional(), kind: z.string().min(1).optional(), mode: z.enum(['exclusive', 'shared']).default('exclusive') })
  .refine((n) => Boolean(n.resource) !== Boolean(n.kind), { message: 'give resource or kind, not both' });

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
  mode: z.enum(['exclusive', 'shared']),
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
  heartbeatAt: z.string().nullable(),
  ttlSec: z.number().int(),
  endedAt: z.string().nullable(),
  endReason: z.enum(['not-started', 'expired', 'returned', 'withdrawn', 'superseded', 'denied', 'inactive']).nullable(),
  /** Why the lease was not granted at the last decision. */
  blockedReason: z.string().nullable(),
  /** Reclaim of an expired lease: `pending` until the owner of the process confirms. */
  reclaim: z.enum(['none', 'pending', 'confirmed']),
});
export type LeaseView = z.infer<typeof LeaseView>;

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
});

export const HealthSignal = z.object({
  name: z.string(),
  level: z.enum(['ok', 'warn', 'critical']),
  value: z.number(),
  reason: z.string(),
});

export const resourcesContract = defineContract({
  module: 'resources',
  version: '1.0.0',
  commands: {
    /** Loads the resource list (the `resources.d` files). Disabled or removed files turn the resource inactive; leases stay. */
    syncDefs: { req: z.object({ commandId: z.string(), defs: z.array(ResourceDefSchema.omit({ schemaVersion: true })) }), res: z.object({ active: z.number().int(), inactive: z.number().int() }) },
    /** This server takes the lease authority of a machine. Only one authority per machine exists. */
    claimAuthority: { req: z.object({ commandId: z.string(), machineId: z.string().min(1), authorityId: z.string().min(1) }), res: z.object({ ok: z.boolean(), holder: z.string() }) },
    request: {
      req: z.object({
        commandId: z.string(),
        /** One request key per run; asking again with the same key and need returns the same lease. */
        requestKey: z.string().min(1),
        holder: LeaseHolder,
        needs: z.array(ResourceNeed).min(1),
        /** Null when the priority lookup failed: it counts as the lowest and never blocks the head of the queue. */
        priority: z.number().nullable().default(0),
        ttlSec: z.number().int().min(1).optional(),
      }),
      res: z.object({
        leases: z.array(LeaseView),
        rejected: z.array(z.object({ need: z.string(), reason: z.string() })),
      }),
    },
    /** The holder is alive. Extends `expiresAt`. A lease that is not `granted` answers `ok: false`. */
    heartbeat: { req: z.object({ leaseId: z.string() }), res: z.object({ ok: z.boolean(), state: LeaseState.nullable() }), naturallyIdempotent: true },
    /** The holder is finished (granted) or no longer wants it (requested). */
    release: { req: z.object({ commandId: z.string(), leaseId: z.string(), reason: z.string().default('returned') }), res: z.object({ lease: LeaseView.nullable() }) },
    /** Produces the connection details of a granted lease through the resource plugin (core 4.15.2). */
    bind: { req: z.object({ commandId: z.string(), leaseId: z.string() }), res: z.object({ env: z.record(z.string(), z.string()), contextLines: z.array(z.string()) }) },
    /** Remote run attribution: which run and which machine hold the lease. */
    attribute: { req: z.object({ commandId: z.string(), leaseId: z.string(), runId: z.string().nullable().default(null), host: z.string().nullable().default(null) }), res: z.object({ lease: LeaseView.nullable() }) },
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
    resources: { req: z.object({}).default({}), res: z.array(ResourceView) },
    directives: { req: z.object({ state: DirectiveState.optional(), resourceId: z.string().optional() }).default({}), res: z.array(DirectiveView) },
    /** Escalated directives that have no user question yet. */
    escalations: { req: z.object({}).default({}), res: z.array(EscalationView) },
    /** Health signals this module owns (core 4.9): `resources.lease_overrun`. */
    healthSignals: { req: z.object({ now: z.string().optional() }).default({}), res: z.array(HealthSignal) },
    ...traceOutboxOps.queries,
  },
});
