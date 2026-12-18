import type { ContractClient, Principal, Storage } from '@kimbiseo/contracts';
import { conflictKey, ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { HolderKind, StoredConflict } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import type { LedgerOptions } from '@kimbiseo/ledger';

export const T0 = '2030-01-01T00:00:00.000Z';
export const MIN = 60_000;
export const HOUR = 60 * MIN;

export type C = ContractClient<typeof ledgerContract>;
export interface H {
  c: C;
  /** The same ledger as another caller (a principal the transport binds). */
  as(p: Principal): C;
  /** The handlers themselves, to call one with no caller context. */
  handlers: Record<string, (req: never, ctx?: never) => Promise<unknown>>;
  storage: Storage;
  clock: ReturnType<typeof fixedClock>;
  now(): number;
  iso(offsetMs?: number): string;
  cid(): string;
}

export async function boot(opts: Partial<LedgerOptions> = {}): Promise<H> {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const clock = fixedClock(T0, 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('id'), ...opts });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  let n = 0;
  return {
    c: client(ledgerContract, t),
    as: (p: Principal) => client(ledgerContract, { call: (m, op, req) => t.call(m, op, req, { principal: p }) }),
    handlers: ledger.handlers as never,
    storage,
    clock,
    now: () => clock.now().getTime(),
    iso: (offset = 0) => new Date(clock.now().getTime() + offset).toISOString(),
    cid: () => `cmd-${++n}`,
  };
}

export interface MkOpts {
  state?: 'backlog' | 'ready';
  ack?: 'auto' | 'user';
  project?: string | null;
  blockedBy?: string[];
  actor?: string;
  origin?: string;
  lane?: 'fast' | 'normal';
  title?: string;
}

export async function mk(h: H, o: MkOpts = {}): Promise<{ id: string; rev: number }> {
  const r = await h.c.create({
    commandId: h.cid(),
    title: o.title ?? 't',
    lane: o.lane ?? 'normal',
    actor: o.actor ?? 'user',
    ack: o.ack ?? 'auto',
    state: o.state ?? 'ready',
    project: o.project ?? null,
    blockedBy: o.blockedBy ?? [],
    origin: o.origin ?? 'local',
  });
  if (!r.ok) throw new Error(`create failed: ${r.reason}`);
  return { id: r.id, rev: r.rev };
}

export async function get(h: H, id: string) {
  const t = await h.c.get({ id });
  if (!t) throw new Error(`no task ${id}`);
  return t;
}

/** Sends one transition at the task's current revision. */
export async function tr(h: H, id: string, event: Parameters<C['transition']>[0]['event'], actor: string, evidence: Record<string, unknown> = {}, rev?: number) {
  const t = await get(h, id);
  return h.c.transition({ commandId: h.cid(), taskId: id, event, rev: rev ?? t.rev, actor, evidence });
}

export async function ok(r: Promise<{ ok: boolean }>) {
  const v = (await r) as { ok: boolean; reason?: string } & Record<string, unknown>;
  if (!v.ok) throw new Error(`expected ok, got ${String(v.reason)}`);
  return v;
}

let runCounter = 0;
/** ready -> running (V4). */
export async function start(h: H, id: string): Promise<string> {
  const runId = `run-${++runCounter}`;
  await ok(tr(h, id, 'run-start', 'dispatcher', { runId }));
  return runId;
}

export async function artifact(h: H, taskId: string, kind: 'result' | 'review' | 'report' | 'evidence' | 'change', meta: Record<string, unknown> = {}): Promise<string> {
  const r = await ok(h.c.registerArtifact({ commandId: h.cid(), taskId, kind, path: `out/${kind}.md`, meta }));
  return r.id as string;
}

export interface WaitIn {
  kind: 'time' | 'task' | 'lease' | 'file' | 'external' | 'judgment' | 'composite' | 'vcs';
  on: Record<string, unknown>;
  until?: string;
  label?: string;
  onExpire?: 'recheck_extend' | 'escalate_user' | 'judgment' | 'fail';
}

/** A wait that the run asks for: external signal, due in 30 minutes unless told otherwise. */
export const extWait = (h: H, over: Partial<WaitIn> = {}): WaitIn => ({ kind: 'external', on: { source: 's', key: 'k' }, until: h.iso(30 * MIN), label: 'signal', ...over });

/** ready -> running -> waiting. */
export async function toWaiting(h: H, o: MkOpts = {}, wait?: Partial<WaitIn>) {
  const t = await mk(h, o);
  const runId = await start(h, t.id);
  const r = await ok(tr(h, t.id, 'run-end:wait', 'dispatcher', { runId, wait: extWait(h, wait) }));
  return { id: t.id, waitId: r.waitId as string };
}

/** ready -> running with an open question (V9). */
export async function toAsking(h: H, o: MkOpts = {}, subject = 'which-way') {
  const t = await mk(h, o);
  const runId = await start(h, t.id);
  const r = await ok(tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject, question: 'Which way?', options: ['a', 'b'] } }));
  return { id: t.id, askId: r.askId as string };
}

export async function ns(h: H, collection: string, where?: Record<string, unknown>) {
  return h.storage.namespace('ledger').transaction((tx) => tx.find(collection, { where, limit: 1000 }));
}

export async function lastTransition(h: H, id: string) {
  const rows = await h.c.transitions({ taskId: id });
  return rows[rows.length - 1];
}

/** A conflict as the ledger stores it (holder kind attributed, no detail). */
export function vcsConflict(holderKind: HolderKind, over: Partial<Omit<StoredConflict, 'key' | 'holderKind'>> = {}): StoredConflict {
  const base = {
    vcs: 'p4' as const,
    kind: 'opened-in-other-unit' as const,
    resource: { type: 'path' as const, id: '//depot/a.cpp' },
    holder: { unit: { type: 'change' as const, ref: '72471' }, ...(holderKind === 'task' || holderKind === 'unclaimed' ? { unitKey: '1111111111111111' } : {}), sameIdentity: holderKind !== 'other-identity' },
    phase: 'run' as const,
    at: '2030-01-01T00:00:00.000Z',
    ...over,
  };
  return { ...base, key: conflictKey(base), holderKind };
}

/** The evidence of `claim-unit`. */
export function unitClaim(requestedBy: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { requestedBy, vcs: 'p4', type: 'change', ref: '73620', unitKey: '2222222222222222', machine: 'm1', project: null, via: 'claim', ...over };
}

/** The evidence of `run-end:conflict`. */
export function conflictEvidence(runId: string, conflicts: StoredConflict[], over: Record<string, unknown> = {}): Record<string, unknown> {
  return { runId, attempt: 1, phase: 'run', machine: null, project: null, plugin: 'workspace-x', supportsRecheck: true, adopt: false, conflicts, ...over };
}
