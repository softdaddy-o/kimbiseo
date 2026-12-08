import type { ContractClient, PolicyPlugin, Storage, TrackerLookup } from '@kimbiseo/contracts';
import { ledgerContract, nullLogger, trackerContract } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { createPolicyEngine } from '@kimbiseo/policy';
import { createTracker } from '@kimbiseo/tracker';
import type { TrackerOptions } from '@kimbiseo/tracker';
import { client, createDatabaseStorage, createInprocTransport, createMemoryStorage, createTestRegistry, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';

// The helpers of the tracker tests: the tracker engine against the real ledger and the fake tracker plugin.
export const T0 = '2030-01-01T00:00:00.000Z';
export const MIN = 60_000;

/** The parts of the fake plugin's world the tests use (the plugin is reached only through the registry). */
export interface World {
  issues: Map<string, { id: string; state: string | null; linkMark: string | null; liveSession: boolean; status: string; comments: Array<{ id: string; text: string; by: string; localRef: string | null }> }>;
  down: boolean;
  failNext: number;
  writes: Array<{ op: string; id: string; detail: unknown }>;
  addIssue(over?: Record<string, unknown>): { id: string };
  edit(id: string, patch: Record<string, unknown>): void;
  setState(id: string, state: string): void;
  comment(id: string, text: string, by?: string): string;
  close(id: string, kind?: 'done' | 'cancelled'): void;
  reopen(id: string): void;
  removeMark(id: string): void;
}

export interface H {
  storage: Storage;
  ledger: ContractClient<typeof ledgerContract>;
  tracker: ContractClient<typeof trackerContract>;
  world: World;
  clock: ReturnType<typeof fixedClock>;
  sync(): Promise<ReturnType<ContractClient<typeof trackerContract>['sync']> extends Promise<infer R> ? R : never>;
  /** What the coordinator's S5 row does: sends `assign` again for every unfinished intent row, with the row's own command id. */
  recover(): Promise<void>;
  statusWrites(): number;
  cid(): string;
  trace(): Promise<string[]>;
  /** The events the policy engine recorded (its `record` hook). */
  policyEvents: Array<{ name: string; reason?: string | null; outcome?: string | null }>;
  /** The world of the second fake tracker plugin (`fake2`), when booted with `second`. */
  world2: World | null;
  /** Assigns through the second tracker plugin. */
  tracker2Assign(externalId: string): Promise<{ ok: boolean; reason?: string }>;
}

const open: Storage[] = [];
/** Closes the storages the helpers opened; each test file calls it from its own `afterEach`. */
export async function closeOpen(): Promise<void> {
  for (const s of open.splice(0)) await s.close();
}

export async function boot(o: { database?: boolean; lookup?: (base: TrackerLookup) => TrackerLookup; tracker?: Partial<TrackerOptions>; policies?: PolicyPlugin[]; second?: boolean } = {}): Promise<H> {
  const storage = o.database ? await createDatabaseStorage({ options: { strictIndexes: false } }) : await createMemoryStorage();
  open.push(storage);
  const clock = fixedClock(T0, 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('task') });
  const registry = await createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/tracker-fake' }, ...(o.second ? [{ id: 'fake2', package: '@kimbiseo/tracker-fake' }] : [])] });
  const policyEvents: H['policyEvents'] = [];
  const base = registry.trackers;
  const tracker = await createTracker({
    storage: storage.namespace('tracker'),
    ledger: client(ledgerContract, (() => {
      const t = createInprocTransport({ validateResponses: true });
      t.mount(ledgerContract, ledger.handlers);
      return t;
    })()),
    plugins: o.lookup ? o.lookup(base) : base,
    clock,
    logger: nullLogger,
    ...(o.policies ? { policy: createPolicyEngine({ plugins: () => o.policies as PolicyPlugin[], clock, record: (t) => void policyEvents.push({ name: String(t.name), reason: t.reason ?? null, outcome: t.outcome ?? null }) }) } : {}),
    ...o.tracker,
  });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  t.mount(trackerContract, tracker.handlers);
  const world = (base.get('fake') as unknown as { world: World }).world;
  let n = 0;
  const tc = client(trackerContract, t);
  return {
    storage,
    ledger: client(ledgerContract, t),
    tracker: tc,
    world,
    clock,
    sync: () => tc.sync({}),
    recover: async () => {
      for (const a of await tc.assignments({ state: 'assigning' })) await tc.assign({ commandId: a.commandId, tracker: a.tracker, externalId: a.externalId, via: a.via });
    },
    statusWrites: () => world.writes.filter((w) => w.op === 'status').length,
    cid: () => `cmd-${++n}`,
    trace: async () => (await tc.traceOutbox({ afterSeq: 0, limit: 1000 })).map((r) => `${r.name}:${r.reason ?? ''}`),
    policyEvents,
    world2: o.second ? (base.get('fake2') as unknown as { world: World }).world : null,
    tracker2Assign: async (externalId) => {
      const r = await tc.assign({ commandId: `cmd2-${++n}`, tracker: 'fake2', externalId, via: 'entry-2' });
      return r.ok ? { ok: true } : { ok: false, reason: r.reason };
    },
  };
}

export async function taken(h: H, over: Record<string, unknown> = {}): Promise<{ ext: string; taskId: string; cmd: string }> {
  const issue = h.world.addIssue(over);
  const cmd = h.cid();
  const r = await h.tracker.assign({ commandId: cmd, tracker: 'fake', externalId: issue.id, via: 'user-entry-1' });
  if (!r.ok) throw new Error(`assign failed: ${r.reason}`);
  return { ext: issue.id, taskId: r.taskId, cmd };
}

export async function task(h: H, id: string) {
  const t = await h.ledger.get({ id });
  if (!t) throw new Error(`no task ${id}`);
  return t;
}

let runs = 0;
export async function run(h: H, id: string): Promise<string> {
  const t = await task(h, id);
  const runId = `run-${++runs}`;
  const r = await h.ledger.transition({ commandId: h.cid(), taskId: id, event: 'run-start', rev: t.rev, actor: 'dispatcher', evidence: { runId } });
  if (!r.ok) throw new Error(r.reason);
  return runId;
}

export async function asking(h: H, id: string, options = ['a', 'b']): Promise<string> {
  const runId = await run(h, id);
  const t = await task(h, id);
  const r = await h.ledger.transition({ commandId: h.cid(), taskId: id, event: 'run-end:ask', rev: t.rev, actor: 'dispatcher', evidence: { runId, ask: { kind: 'direction', subject: 'which', question: 'Which way?', options } } });
  if (!r.ok) throw new Error(r.reason);
  return (r as { askId: string }).askId;
}

export const links = async (h: H) => h.tracker.links({});
