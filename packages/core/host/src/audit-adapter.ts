import { readFileSync } from 'node:fs';
import { COORDINATOR_ACTOR, askIdOfItem } from '@kimbiseo/contracts';
import type { ContractClient, Rec, Storage, ledgerContract } from '@kimbiseo/contracts';
import { AT_WORK } from '@kimbiseo/dispatcher';
import type { AuditAdapter, AuditFinding, AuditRound } from '@kimbiseo/dispatcher';

/** Where the audit writes: evidence of its own task. `path` names the kind of record, `hash` the finding or the time of the round. (Records of the audit before 2168 have a path that begins with `audit:`; they are history and are not read.) */
const FINDING = 'audit-finding';
const ROUND = 'audit-round';
const ALL = 1_000_000;

export function auditAdapter(d: { storage: (namespace: string) => Storage; ledger: ContractClient<typeof ledgerContract>; file: string }): AuditAdapter {
  // A read that fails ends the round: an empty answer would say that everything is gone.
  const rows = (namespace: string, collection: string, where: Rec = {}): Promise<Rec[]> => d.storage(namespace).transaction((tx) => tx.find(collection, { where, limit: ALL }));
  let taskId: string | null = null;
  async function auditTask(): Promise<string> {
    // The task may have been moved or finished by hand; it is the audit's by its body.
    taskId ??= (await rows('ledger', 'tasks')).filter((t) => (t.body as { kind?: unknown } | null)?.kind === 'audit').map((t) => String(t.id))[0] ?? null;
    if (taskId === null) {
      // In the backlog (one made before #2168 stays where it is): it only holds the records, so nobody is asked to work on it.
      const made = await d.ledger.create({ commandId: 'audit-task', title: 'Operational audit findings', body: { kind: 'audit', system: true }, lane: 'normal', actor: 'dispatcher', ack: 'auto', project: null, origin: 'local', state: 'backlog' });
      if (!made.ok) throw new Error(`the task of the audit cannot be made: ${made.reason}`);
      taskId = made.id;
    }
    return taskId;
  }
  async function save(path: string, hash: string, at: string, meta: object): Promise<void> {
    const r = await d.ledger.registerArtifact({ commandId: `${path}:${hash}:${at}`, taskId: await auditTask(), kind: 'evidence', path, hash, meta: meta as Record<string, unknown> });
    if (!r.ok) throw new Error(r.reason ?? 'refused');
  }
  const newest = async <T extends { at: string }>(path: string, key: (r: T) => string): Promise<T[]> => {
    const out = new Map<string, T>();
    for (const row of await rows('ledger', 'artifacts', { kind: 'evidence', path })) {
      const meta = row.meta as T;
      const old = out.get(key(meta));
      if (!old || meta.at >= old.at) out.set(key(meta), meta);
    }
    return [...out.values()];
  };
  return {
    async load() {
      const [tasks, projects, milestones, waits, asks, artifacts, runs, leases] = await Promise.all([
        rows('ledger', 'tasks'),
        rows('ledger', 'projects'),
        rows('ledger', 'milestones'),
        rows('ledger', 'waits', { resolvedAt: { isNull: true } }),
        rows('ledger', 'asks', { status: 'open' }),
        rows('ledger', 'artifacts', { kind: { in: ['result', 'report'] } }),
        rows('sessions', 'runs'),
        rows('resources', 'leases', { state: 'granted' }),
      ]);
      const ids = tasks.filter((t) => AT_WORK.includes(String(t.state))).map((t) => t.id);
      const thread = ids.length > 0 ? await rows('ledger', 'thread', { taskId: { in: ids } }) : [];
      const withCoordinator = (await d.ledger.todo({ actor: COORDINATOR_ACTOR, limit: 1000 })).map((i) => askIdOfItem(i.id)).filter((id): id is string => id !== null);
      return { tasks, projects, milestones, waits, asks, withCoordinator, artifacts, runs, leases, thread };
    },
    async instruction() {
      try {
        return readFileSync(d.file, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
      }
    },
    findings: () => newest<AuditFinding>(FINDING, (f) => f.id),
    lastRound: async () => (await newest<AuditRound>(ROUND, () => 'last'))[0] ?? null,
    saveFinding: (f) => save(FINDING, f.id, f.at, f),
    saveRound: (r) => save(ROUND, r.at, r.at, r),
    addThread: async (req) => {
      const r = await d.ledger.addThread(req);
      if (!r.ok) throw new Error('the entry was refused');
    },
  };
}
