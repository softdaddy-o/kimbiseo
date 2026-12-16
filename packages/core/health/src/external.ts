import { ContractError, HealthExternalValue } from '@kimbiseo/contracts';
import type { Clock, CollectionSchema, HealthExternalRow, Storage } from '@kimbiseo/contracts';

// ---- health.external (core-extensions 4.15.15) -----------------------------------------------------------------------------------
// The latest value of each metric that a collector measured outside the modules. This is the only thing the health module stores: levels,
// scores and views are derived from it every time and never written. A value is replaced only by one that was measured later.

export const EXTERNAL_COLLECTION = 'external';

/** One row per metric id: `value` is a number (GiB for the disk family), `at` is the measurement time, `source` the collector. */
export const externalSchema: CollectionSchema[] = [
  { name: EXTERNAL_COLLECTION, fields: { value: { type: 'json' }, at: { type: 'timestamp' }, source: { type: 'string' }, receivedAt: { type: 'timestamp' } } },
];

export interface ExternalStore {
  /** Throws when the input does not pass the schema (the stored value stays). `stored: false`: a value measured later is already there. */
  put(input: unknown): Promise<{ stored: boolean }>;
  list(prefix?: string): Promise<HealthExternalRow[]>;
}

/** A measurement time may be at most this far ahead of the clock (clock skew between machines); anything later is refused. */
export const FUTURE_SLACK_MS = 5 * 60_000;

export async function createExternalStore(o: { storage: Storage; clock: Clock }): Promise<ExternalStore> {
  const { storage, clock } = o;
  await storage.define(externalSchema);
  const nowIso = (): string => clock.now().toISOString();
  return {
    async put(input) {
      const parsed = HealthExternalValue.parse(input);
      const atMs = Date.parse(parsed.at);
      if (atMs > clock.now().getTime() + FUTURE_SLACK_MS) throw new ContractError(`at ${parsed.at} is more than ${FUTURE_SLACK_MS / 60_000} minutes in the future`);
      const at = new Date(atMs).toISOString();
      const row = { value: parsed.value, at, source: parsed.source, receivedAt: nowIso() };
      return storage.transaction(async (tx) => {
        const old = await tx.get(EXTERNAL_COLLECTION, parsed.id);
        if (!old) {
          await tx.insert(EXTERNAL_COLLECTION, { id: parsed.id, ...row });
          return { stored: true };
        }
        if (Date.parse(String(old.at)) > atMs) return { stored: false };
        await tx.update(EXTERNAL_COLLECTION, parsed.id, row);
        return { stored: true };
      });
    },
    async list(prefix) {
      const rows = await storage.transaction((tx) => tx.find(EXTERNAL_COLLECTION, { orderBy: [{ field: 'id', dir: 'asc' }] }));
      return rows
        .filter((r) => prefix === undefined || String(r.id).startsWith(prefix))
        .map((r) => ({ id: String(r.id), value: Number(r.value), at: String(r.at), source: String(r.source), receivedAt: String(r.receivedAt) }));
    },
  };
}
