import type { Clock, CollectionSchema, Handlers, Rec, Storage } from '@kimbiseo/contracts';
import { FORMAT_VERSIONS, SCHEMA_VERSIONS, ensureSchema, rowReadable, rowVersionField, systemClock, traceContract as contract } from '@kimbiseo/contracts';
import type { traceContract } from '@kimbiseo/contracts';

/** Version of the trace collections. 0 -> 1 adopts data written before versions (the `v` column is added by `define`). */
export const TRACE_SCHEMA_VERSION = SCHEMA_VERSIONS.trace!;
const MIGRATIONS = [{ from: 0, to: 1, name: 'adopt unversioned data', run: async () => {} }];


/** What `trace` needs from every module: the two outbox operations of its contract. */
export interface OutboxSource {
  traceOutbox(req: { afterSeq: number; limit: number }): Promise<Array<Record<string, unknown> & { outboxSeq: number }>>;
  traceAck(req: { commandId: string; uptoSeq: number }): Promise<unknown>;
}

export const traceSchema: CollectionSchema[] = [
  {
    name: 'trace',
    kind: 'log',
    fields: {
      v: rowVersionField,
      src: { type: 'string' },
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
    unique: [['src']],
    indexes: [['taskId'], ['runId'], ['name', 'at']],
  },
  { name: 'cursors', fields: { afterSeq: { type: 'int' } } },
];

export interface TraceOptions {
  storage: Storage;
  sources: Record<string, OutboxSource>;
  clock?: Clock;
}

export async function createTrace(opts: TraceOptions): Promise<{
  handlers: Handlers<typeof traceContract>;
  pull(): Promise<number>;
}> {
  const { storage, sources } = opts;
  void (opts.clock ?? systemClock);
  await storage.define(traceSchema);
  await ensureSchema({ storage, namespace: 'trace', migrations: MIGRATIONS, current: TRACE_SCHEMA_VERSION, appVersion: contract.version, now: () => (opts.clock ?? systemClock).now() });

  async function pullOne(module: string, source: OutboxSource): Promise<number> {
    let total = 0;
    for (;;) {
      const cursorRow = await storage.transaction((tx) => tx.get('cursors', module));
      const cursor = cursorRow ? Number(cursorRow.afterSeq) : 0;
      const rows = await source.traceOutbox({ afterSeq: cursor, limit: 200 });
      if (rows.length === 0) break;
      const last = rows[rows.length - 1]!.outboxSeq;
      await storage.transaction(async (tx) => {
        for (const r of rows) {
          const { outboxSeq, ...rest } = r;
          await tx.append('trace', { ...rest, src: `${module}:${outboxSeq}` } as Rec);
        }
        if (cursorRow) await tx.update('cursors', module, { afterSeq: last });
        else await tx.insert('cursors', { id: module, afterSeq: last });
      });
      total += rows.length;
      try {
        await source.traceAck({ commandId: `ack:${module}:${last}`, uptoSeq: last });
      } catch {
        // The cursor already protects against duplicates; the next pull retries the trim.
      }
    }
    return total;
  }

  async function pull(): Promise<number> {
    let total = 0;
    for (const [module, source] of Object.entries(sources)) {
      try {
        total += await pullOne(module, source);
      } catch {
        // A module that cannot be read must not stop the others (fail-open).
      }
    }
    return total;
  }

  const handlers: Handlers<typeof traceContract> = {
    async pull() {
      return { pulled: await pull() };
    },
    async prune({ olderThan }) {
      // The log is in time order, so what is older than the limit is a leading run of rows.
      let last = 0;
      for (let after = 0; ; ) {
        const rows = await storage.transaction((tx) => tx.read('trace', after, 500));
        if (rows.length === 0) break;
        const old = rows.filter((r) => String(r.at) < olderThan);
        if (old.length) last = Number(old[old.length - 1]!.seq);
        if (old.length < rows.length) break;
        after = Number(rows[rows.length - 1]!.seq);
      }
      return { removed: last > 0 ? await storage.transaction((tx) => tx.trim('trace', last)) : 0 };
    },
    async query({ taskId, runId, component, kind, name, since, limit }) {
      const where: Record<string, unknown> = {};
      if (taskId) where.taskId = taskId;
      if (runId) where.runId = runId;
      if (component) where.component = component;
      if (kind) where.kind = kind;
      if (name) where.name = name;
      if (since) where.at = { gte: since };
      const rows = await storage.transaction((tx) =>
        tx.find('trace', { where: Object.keys(where).length ? where : undefined, orderBy: [{ field: 'at' }, { field: 'seq' }], limit }),
      );
      // A row written by a newer program stays in the store; this reader skips what it cannot interpret.
      return rows.filter((r) => rowReadable(r, FORMAT_VERSIONS.traceEvent)) as never;
    },
  };
  return { handlers, pull };
}
