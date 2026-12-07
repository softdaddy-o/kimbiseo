import { z } from 'zod';
import type { CollectionSchema, Rec, Storage, Tx } from './storage.js';
import type { Clock } from './util.js';
import { iso, redact } from './util.js';
import { FORMAT_VERSIONS, rowVersionField } from './version.js';

export const TRACE_COMPONENT = /^(ledger|dispatcher|sessions|resources|tokens|tracker|policy|notify|trace|health|hookd|server|plugin:[a-z0-9-]+)$/;

/** Closed list of trace event names. A name outside this list is rejected. */
export const TRACE_NAMES = [
  'ledger.transition.applied',
  'ledger.transition.rejected',
  'ledger.judgment_action.rejected',
  'dispatcher.candidate.selected',
  'dispatcher.candidate.skipped',
  'dispatcher.run.start_failed',
  'dispatcher.run.applied',
  'dispatcher.task.held',
  'dispatcher.recovery.adopted',
  'dispatcher.run.resumed',
  'dispatcher.reconcile.acted',
  'dispatcher.schedule.fired',
  'dispatcher.schedule.skipped',
  'dispatcher.run.reattached',
  'sessions.run.reserved',
  'sessions.run.started',
  'sessions.run.ended',
  'sessions.run.lost',
  'sessions.run.cancelled',
  'sessions.run.adopted',
  'sessions.run.context',
  'sessions.run.policy',
  'sessions.run.revalidated',
  'sessions.workspace.prepared',
  'sessions.workspace.finalized',
  'resources.authority.claimed',
  'resources.authority.refused',
  'resources.lease.requested',
  'resources.lease.granted',
  'resources.lease.blocked',
  'resources.lease.revoked',
  'resources.lease.expired',
  'resources.lease.released',
  'resources.lease.reclaim_confirmed',
  'resources.directive.requested',
  'resources.directive.done',
  'resources.directive.escalated',
  'resources.directive.cancelled',
  'resources.observe.failed',
  'tokens.reserve.allowed',
  'tokens.usage.recorded',
  'tracker.assign.started',
  'tracker.assign.done',
  'tracker.assign.cancelled',
  'tracker.link.unlinked',
  'tracker.sync.pushed',
  'tracker.sync.pulled',
  'tracker.sync.failed',
  'tracker.sync.conflict',
  'tracker.sync.recovered',
  'tracker.write.denied',
  'tracker.write.held',
  'policy.verdict',
  'policy.fallback',
  'policy.rewrite',
  'tokens.reserve.denied',
  'tokens.reserve.unmeasured',
  'tokens.reservation.released',
  'tokens.window.observed',
  'tokens.window.ignored',
  'tokens.usage.read_failed',
  'tokens.models.refused',
] as const;
export type TraceName = (typeof TRACE_NAMES)[number];

export const TraceKind = z.enum(['decision', 'action', 'failure']);

const nullableString = z.string().nullable().default(null);

export const TraceInputSchema = z.object({
  component: z.string().regex(TRACE_COMPONENT),
  kind: TraceKind,
  name: z.enum(TRACE_NAMES),
  actor: z.string(),
  taskId: nullableString,
  runId: nullableString,
  leaseId: nullableString,
  directiveId: nullableString,
  commandId: nullableString,
  correlationId: nullableString,
  transitionSeq: z.number().int().nullable().default(null),
  /** Reason code, e.g. `stub-allow`, `retryable`. */
  reason: nullableString,
  /** What the decision read. Kept small. */
  inputs: z.record(z.string(), z.unknown()).default({}),
  outcome: nullableString,
  durationMs: z.number().int().nullable().default(null),
  error: z.object({ class: z.string(), message: z.string() }).nullable().default(null),
});
export type TraceInput = z.input<typeof TraceInputSchema>;

export const TraceEventSchema = TraceInputSchema.extend({
  /** Version of the event row; absent or null on rows written before versions (read as 0). */
  v: z.number().int().nullable().optional(),
  seq: z.number().int(),
  at: z.string(),
});
export type TraceEvent = z.output<typeof TraceEventSchema>;

/** An outbox row: the event as written by its module, keyed by the module's own outbox sequence. */
export const OutboxRowSchema = TraceInputSchema.extend({
  v: z.number().int().nullable().optional(),
  outboxSeq: z.number().int(),
  at: z.string(),
});

export const OUTBOX = 'trace_outbox';

export const traceOutboxSchema: CollectionSchema = {
  name: OUTBOX,
  kind: 'log',
  fields: {
    v: rowVersionField,
    at: { type: 'timestamp' },
    component: { type: 'string' },
    kind: { type: 'string', enum: ['decision', 'action', 'failure'] },
    name: { type: 'string' },
    actor: { type: 'string' },
    taskId: { type: 'string', nullable: true },
    runId: { type: 'string', nullable: true },
    leaseId: { type: 'string', nullable: true },
    directiveId: { type: 'string', nullable: true },
    commandId: { type: 'string', nullable: true },
    correlationId: { type: 'string', nullable: true },
    transitionSeq: { type: 'int', nullable: true },
    reason: { type: 'string', nullable: true },
    inputs: { type: 'json' },
    outcome: { type: 'string', nullable: true },
    durationMs: { type: 'int', nullable: true },
    error: { type: 'json', nullable: true },
  },
  indexes: [['taskId']],
};

export interface Outbox {
  /** Writes inside the caller's transaction, so a rolled back state change leaves no event. */
  record(tx: Tx, input: TraceInput): Promise<void>;
  /** Writes in its own transaction (decisions and failures that change no state). Never throws. */
  recordAlone(input: TraceInput): Promise<void>;
  read(afterSeq: number, limit: number): Promise<Rec[]>;
  ack(uptoSeq: number): Promise<number>;
}

export function createOutbox(storage: Storage, clock: Clock): Outbox {
  const toRow = (input: TraceInput): Rec => {
    const parsed = TraceInputSchema.parse(redact(input));
    return { ...parsed, v: FORMAT_VERSIONS.traceEvent, at: iso(clock.now()) };
  };
  return {
    async record(tx, input) {
      await tx.append(OUTBOX, toRow(input));
    },
    async recordAlone(input) {
      try {
        const row = toRow(input);
        await storage.transaction((tx) => tx.append(OUTBOX, row));
      } catch {
        // Tracing must never stop real work.
      }
    },
    read: async (afterSeq, limit) =>
      (await storage.transaction((tx) => tx.read(OUTBOX, afterSeq, limit))).map(({ seq, ...rest }) => ({ ...rest, outboxSeq: seq as number })),
    ack: (uptoSeq) => storage.transaction((tx) => tx.trim(OUTBOX, uptoSeq)),
  };
}

/** The two operations every module contract exposes so `trace` can pull its outbox. */
export const traceOutboxOps = {
  queries: {
    traceOutbox: {
      req: z.object({ afterSeq: z.number().int(), limit: z.number().int().min(1).max(1000) }),
      res: z.array(OutboxRowSchema),
    },
  },
  commands: {
    traceAck: {
      req: z.object({ commandId: z.string(), uptoSeq: z.number().int() }),
      res: z.object({ removed: z.number().int() }),
    },
  },
};
