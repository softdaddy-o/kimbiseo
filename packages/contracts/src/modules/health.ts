import { z } from 'zod';
import { defineContract } from '../contract.js';

export const HealthLevel = z.enum(['green', 'yellow', 'red', 'unknown']);
export type HealthLevel = z.infer<typeof HealthLevel>;

export const HealthReason = z.object({
  traceSeq: z.number().int().optional(),
  taskId: z.string().optional(),
  runId: z.string().optional(),
  leaseId: z.string().optional(),
  directiveId: z.string().optional(),
  /** A short human sentence for reasons that have no id (for example "no backup yet"). */
  note: z.string().optional(),
});

export const HealthScoreSignal = z.object({
  id: z.string(),
  module: z.string(),
  value: z.number().nullable(),
  unit: z.string(),
  level: HealthLevel,
  thresholds: z.object({ yellow: z.number(), red: z.number(), direction: z.enum(['above', 'below']) }),
  window: z.string(),
  /** Up to 20 problem events, tasks or runs that crossed the threshold. */
  reasons: z.array(HealthReason).max(20),
  /** Why the signal is `unknown`, or the way it was measured when that is not obvious. */
  note: z.string().nullable().default(null),
  /** True when this build, this provider or the settings make the signal impossible to measure. Not a fault: it never ages into yellow. */
  unavailable: z.boolean().default(false),
  /** When the value was measured, for a signal fed from outside (`health.observe`); null for a signal the server computes itself. */
  sampledAt: z.string().nullable().default(null),
  computedAt: z.string(),
});
export type HealthScoreSignal = z.infer<typeof HealthScoreSignal>;

export const HealthModuleReport = z.object({ level: HealthLevel, score: z.number().nullable(), signals: z.array(HealthScoreSignal) });

export const HealthReport = z.object({
  overall: z.object({ level: HealthLevel, score: z.number().nullable() }),
  modules: z.record(z.string(), HealthModuleReport),
  computedAt: z.string(),
});
export type HealthReport = z.infer<typeof HealthReport>;

/**
 * The id of an external metric (core-extensions 4.15.15): a dotted name, then `:`-separated parts such as the machine and the drive.
 * `machine.disk_free_gib:<machine>:<drive>` is the one family that the health report derives signals from.
 */
export const HEALTH_EXTERNAL_ID = /^[a-z][a-z0-9_]*(\.[a-z0-9_]+)*(:[A-Za-z0-9._-]{1,64}){0,3}$/;

/** The disk family of external metrics: the free space of one drive of one machine, in GiB. The report and the alert both read the id with `parseDiskKey`. */
export const DISK_PREFIX = 'machine.disk_free_gib:';
const DISK_KEY = /^machine\.disk_free_gib:([A-Za-z0-9._-]{1,64}):([A-Za-z0-9_-]{1,16})$/;
export const diskKey = (machine: string, drive: string): string => `${DISK_PREFIX}${machine}:${drive}`;
export function parseDiskKey(id: string): { machine: string; drive: string } | null {
  const m = DISK_KEY.exec(id);
  return m ? { machine: m[1] as string, drive: m[2] as string } : null;
}

/** One external measurement: the latest value of an id, as the health module keeps it in `health.external`. */
export const HealthExternalValue = z.object({
  id: z.string().min(1).max(200).regex(HEALTH_EXTERNAL_ID),
  /** A finite number of at least 0 (GiB for the disk family). */
  value: z.number().finite().min(0),
  /** An ISO time with a zone: when it was measured. */
  at: z.string().refine((v) => Number.isFinite(Date.parse(v)) && /[zZ]|[+-]\d\d:?\d\d$/.test(v), 'at must be an ISO time with a zone'),
  /** Who measured (a collector id). */
  source: z.string().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/),
});
export type HealthExternalValue = z.infer<typeof HealthExternalValue>;

/** The stored row of an external value: the time is normalized to UTC. */
export const HealthExternalRow = HealthExternalValue.extend({ receivedAt: z.string() });
export type HealthExternalRow = z.infer<typeof HealthExternalRow>;

/** The score is derived every time and nothing of it is stored (core 4.9); the one write is the latest external measurement. */
export const healthContract = defineContract({
  module: 'health',
  version: '1.1.0',
  commands: {
    /**
     * Puts the latest value of an external metric (`health.signal` of core-extensions 4.15.15; the name `signal` is taken by the query below).
     * Only the latest value per id is kept: a value whose `at` is older than the stored one is not stored. A value that does not pass the
     * schema is refused and the stored one stays. Replaying it changes nothing, so it needs no `commandId`.
     */
    observe: { req: HealthExternalValue.omit({ at: true }).extend({ at: HealthExternalValue.shape.at.optional() }), res: z.object({ stored: z.boolean() }), naturallyIdempotent: true },
  },
  queries: {
    /** The stored external values (the latest per id), oldest id first; `prefix` keeps the ids that start with it. */
    external: { req: z.object({ prefix: z.string().max(200).optional() }).default({}), res: z.array(HealthExternalRow) },
    report: { req: z.object({}).default({}), res: HealthReport },
    signal: { req: z.object({ id: z.string() }), res: HealthScoreSignal.nullable() },
  },
});
