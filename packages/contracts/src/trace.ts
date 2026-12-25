import { z } from 'zod';
import type { CollectionSchema, Rec, Storage, Tx } from './storage.js';
import type { Clock } from './util.js';
import { iso, redact } from './util.js';
import { FORMAT_VERSIONS, rowVersionField } from './version.js';

export const TRACE_COMPONENT = /^(ledger|dispatcher|sessions|resources|tokens|tracker|policy|notify|trace|health|hookd|server|auditor|plugin:[a-z0-9-]+)$/;

/** Closed list of trace event names. A name outside this list is rejected. */
export const TRACE_NAMES = [
  'ledger.transition.applied',
  'ledger.transition.rejected',
  'ledger.judgment_action.rejected',
  'ledger.judgment.settled',
  'media.reserve',
  'media.commit',
  'media.abort',
  'media.evict',
  'media.evicted',
  'media.delete',
  'media.pin',
  'dispatcher.profile.chosen_by_need',
  'dispatcher.candidate.selected',
  'dispatcher.candidate.skipped',
  'dispatcher.run.start_failed',
  'dispatcher.run.applied',
  'dispatcher.task.held',
  'dispatcher.task.start_failed_wait',
  'dispatcher.recovery.adopted',
  'dispatcher.run.resumed',
  'dispatcher.reconcile.acted',
  'dispatcher.workspace.lease_unknown',
  'dispatcher.workspace.lease_kept',
  'dispatcher.unit.orphaned',
  'dispatcher.unit.not_registered',
  'dispatcher.workspace.config_invalid',
  'dispatcher.schedule.fired',
  'dispatcher.schedule.skipped',
  'dispatcher.run.reattached',
  'dispatcher.judgment.deferred',
  'dispatcher.judgment.applied',
  'dispatcher.judgment.failed',
  'dispatcher.wait.refused',
  'dispatcher.wake.fired',
  'dispatcher.wake.refused',
  'dispatcher.wait.undecided',
  'dispatcher.rounds.window',
  'dispatcher.round.slow',
  'dispatcher.round.discarded',
  'sessions.run.reserved',
  'sessions.run.opened',
  'sessions.run.started',
  'sessions.run.ended',
  'sessions.run.lost',
  'sessions.run.cancelled',
  'sessions.run.adopted',
  'sessions.run.spawned',
  'sessions.run.unknown',
  'sessions.run.reachable',
  'sessions.run.collecting',
  'link.probe',
  'sessions.run.cancel-requested',
  'sessions.run.context',
  'sessions.run.policy',
  'sessions.run.revalidated',
  'sessions.run.idle',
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
  'resources.lease.amended',
  'resources.lease.requeued',
  'resources.lease.superseded',
  'resources.lease.extended',
  'resources.lease.reclaimed',
  'resources.lease.denied',
  'resources.lease.notice',
  'resources.lease.not_started_warning',
  'resources.lease.inactive_warning',
  'resources.lease.would_end',
  'resources.lease.holder_gone',
  'resources.lease.owner_released',
  'resources.lease.reentrant',
  'resources.lease.yield_ignored',
  'resources.lease.leftover',
  'resources.lease.refused',
  'resources.lease.actor_registered',
  'resources.lease.owner_transferred',
  'resources.approval.recorded',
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
  'server.config.rejected',
  'server.load.window',
  'server.loop.blocked',
  'server.started',
  'server.watchdog.killed',
  'server.watchdog.cap_reached',
] as const;
export type TraceName = (typeof TRACE_NAMES)[number];

/**
 * The steps of one dispatcher round that the code times today: settle, the tracker round, reconcile, schedules, start, and the trace pull after the round.
 * core-schema.md 5.6 describes the designed round (steps 1 to 8); this list is the part of it that exists, see core.md 4.4. A step added later is added here.
 */
export const ROUND_STAGES = ['settle', 'tracker', 'reconcile', 'schedules', 'start', 'afterTick'] as const;
export type RoundStage = (typeof ROUND_STAGES)[number];

const stageStat = z.object({ p95Ms: z.number(), maxMs: z.number() });
const stageMs = z.object(Object.fromEntries(ROUND_STAGES.map((k) => [k, z.number()])) as Record<RoundStage, z.ZodNumber>);

/**
 * The shape of `inputs` for the events that carry measurements. One schema per name, so a reader of `trace` can rely on it.
 * Events not listed here keep free-form `inputs`.
 */
export const TRACE_INPUT_SCHEMAS = {
  /** One window of rounds, written every `windowMs` (default 5 minutes). The only record of round time after a restart. */
  'dispatcher.rounds.window': z.object({
    windowStart: z.string(),
    windowMs: z.number(),
    n: z.number().int(),
    p50Ms: z.number(),
    p95Ms: z.number(),
    maxMs: z.number(),
    /** Largest interval between two round starts in the window (and from the last round of the window before). */
    maxGapMs: z.number(),
    stages: z.object(Object.fromEntries(ROUND_STAGES.map((k) => [k, stageStat])) as Record<RoundStage, typeof stageStat>),
    /** Candidate skips of the window by reason. */
    skipped: z.record(z.string(), z.number().int()),
    started: z.number().int(),
    discarded: z.number().int(),
  }),
  /** One round over `slowRoundMs`, with the time of each step of that round. */
  /** `scheduleParts` splits the `schedules` step (cron schedules, the judgment batch, the stale specification questions); absent in rows written before it existed. */
  'dispatcher.round.slow': z.object({ durationMs: z.number(), slowRoundMs: z.number(), stages: stageMs, started: z.number().int(), candidates: z.number().int().nullable(), scheduleParts: z.object({ cron: z.number(), batch: z.number(), specGaps: z.number() }).optional() }),
  /** A round that stopped before its end: it threw, so its remaining steps did not run. */
  'dispatcher.round.discarded': z.object({ stage: z.enum(ROUND_STAGES), limitMs: z.number().nullable(), elapsedMs: z.number() }),
  'sessions.run.idle': z.object({ sinceOutputMs: z.number(), lastEvent: z.string(), idleAfterMs: z.number() }),
  'server.load.window': z.object({
    windowStart: z.string(),
    windowMs: z.number(),
    samples: z.number().int(),
    cpuPct: z.object({ p95: z.number(), max: z.number() }).nullable(),
    procCpuPct: z.number().nullable(),
    rssMb: z.number(),
    loopLagMs: z.object({ p95: z.number(), max: z.number() }),
    diskQueue: z.object({ max: z.number() }).nullable(),
    headlessRuns: z.number().int().nullable(),
    tokenRatePct: z.number().nullable(),
  }),
  /** One load sample came `lagMs` late: the event loop was blocked that long. Written at once, so a stall is found without waiting for the window; `inRound` and `roundMs` are read at that late sample, not at the block: a round may have ended (or the next begun) in between. */
  /** A change of a settings file that fails its checks while the server runs: the settings in use stay (core.md 4.7). */
  'server.config.rejected': z.object({ file: z.string(), problem: z.string() }),
  'server.loop.blocked': z.object({ lagMs: z.number(), blockedLoopMs: z.number(), inRound: z.boolean(), roundMs: z.number().nullable() }),
  'server.started': z.object({ previousExit: z.enum(['clean', 'crash', 'killed-hung', 'unknown']), downMs: z.number().nullable(), pid: z.number().int() }),
  'server.watchdog.killed': z.object({ reason: z.string(), silentMs: z.number(), restartCount: z.number().int() }),
  'server.watchdog.cap_reached': z.object({ restartCount: z.number().int(), windowMs: z.number() }),
} as const;

/** Checks the `inputs` of an event against the schema of its name. Names without a schema are accepted as they are. */
export function parseTraceInputs(name: string, inputs: unknown): { ok: true } | { ok: false; problems: string } {
  const schema = (TRACE_INPUT_SCHEMAS as Record<string, z.ZodType | undefined>)[name];
  if (!schema) return { ok: true };
  const r = schema.safeParse(inputs);
  return r.success ? { ok: true } : { ok: false, problems: r.error.issues.map((i) => (i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ') };
}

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
