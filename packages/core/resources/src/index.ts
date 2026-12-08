import { ADOPT_UNVERSIONED, SCHEMA_VERSIONS, ensureSchema, resourcesContract as resourcesContractDef } from '@kimbiseo/contracts';
import type {
  Clock,
  CollectionSchema,
  DirectiveState,
  DirectiveView,
  Handlers,
  IdFactory,
  LeaseState,
  LeaseView,
  Logger,
  Rec,
  ResourceDef,
  ResourceObservation,
  ResourcePluginLookup,
  ResourceView,
  Storage,
  Tx,
  resourcesContract,
} from '@kimbiseo/contracts';
import { createOutbox, iso, newId, nullLogger, systemClock, traceOutboxSchema } from '@kimbiseo/contracts';
import { DIRECTIVE_OPEN, directiveNext, escalationOptions, leaseNext } from './tables.js';
import type { DirectiveEvent, LeaseEvent } from './tables.js';
import { decideGrant, queueOrder } from './grant.js';

export * from './tables.js';
export * from './grant.js';
export * from './decisions.js';

export const resourcesSchema: CollectionSchema[] = [
  {
    name: 'resource_defs',
    fields: {
      plugin: { type: 'string' },
      kind: { type: 'string' },
      machine: { type: 'string', nullable: true },
      capacity: { type: 'int' },
      userProtected: { type: 'bool' },
      /** False when the resource file is gone or disabled. Its leases stay readable. */
      active: { type: 'bool' },
      exclusiveWith: { type: 'json' },
      def: { type: 'json' },
      observedAt: { type: 'timestamp', nullable: true },
      present: { type: 'bool', nullable: true },
      available: { type: 'bool', nullable: true },
      busyReason: { type: 'string', nullable: true },
    },
    indexes: [['kind']],
  },
  {
    name: 'authority',
    fields: { holder: { type: 'string' }, at: { type: 'timestamp' } },
  },
  {
    name: 'leases',
    fields: {
      requestKey: { type: 'string' },
      resourceId: { type: 'string' },
      mode: { type: 'string', enum: ['exclusive', 'shared'] },
      state: { type: 'string', enum: ['requested', 'granted', 'revoked', 'expired', 'released'] },
      holder: { type: 'string' },
      holderKind: { type: 'string', enum: ['run', 'external'] },
      taskId: { type: 'string', nullable: true },
      runId: { type: 'string', nullable: true },
      host: { type: 'string', nullable: true },
      priority: { type: 'int', nullable: true },
      requestedAt: { type: 'timestamp' },
      grantedAt: { type: 'timestamp', nullable: true },
      startBy: { type: 'timestamp', nullable: true },
      expiresAt: { type: 'timestamp', nullable: true },
      heartbeatAt: { type: 'timestamp', nullable: true },
      ttlSec: { type: 'int' },
      endedAt: { type: 'timestamp', nullable: true },
      endReason: { type: 'string', nullable: true, enum: ['not-started', 'expired', 'returned', 'withdrawn'] },
      blockedReason: { type: 'string', nullable: true },
      reclaim: { type: 'string', enum: ['none', 'pending', 'confirmed'] },
      binding: { type: 'json', nullable: true },
    },
    unique: [['requestKey', 'resourceId']],
    indexes: [['resourceId'], ['state']],
  },
  {
    name: 'directives',
    fields: {
      resourceId: { type: 'string' },
      leaseId: { type: 'string', nullable: true },
      reason: { type: 'string' },
      state: { type: 'string', enum: ['requested', 'acked', 'done', 'failed', 'expired', 'escalated', 'cancelled'] },
      requestedAt: { type: 'timestamp' },
      ackBy: { type: 'timestamp' },
      doneBy: { type: 'timestamp', nullable: true },
      endedAt: { type: 'timestamp', nullable: true },
      questionId: { type: 'string', nullable: true },
      /** The resource id while the directive is open, `closed:<id>` after. Unique, so a resource has one open directive. */
      openKey: { type: 'string' },
    },
    unique: [['openKey']],
    indexes: [['resourceId'], ['state']],
  },
  { name: 'commands', fields: { result: { type: 'json' }, at: { type: 'timestamp' } } },
  traceOutboxSchema,
];

export interface ResourcesOptions {
  storage: Storage;
  plugins: ResourcePluginLookup;
  clock?: Clock;
  ids?: IdFactory;
  logger?: Logger;
  /** Who this server is when it claims the lease authority of a machine. */
  authorityId?: string;
  /** Lease length when the request gives none. */
  ttlDefaultSec?: number;
  /** Time a granted lease has to send its first heartbeat (core 5.5: 2 minutes). */
  startBySec?: number;
  /** Time a release directive waits for someone to take it (core 4.6: 2 minutes). */
  ackBySec?: number;
  /** Waiting time that raises a request by one priority step. */
  agingMinutes?: number;
  /** How long past expiry a lease may stay unreclaimed before `resources.lease_overrun` warns. */
  overrunGraceSec?: number;
}

const leaseView = (r: Rec): LeaseView => ({
  id: r.id as string,
  requestKey: r.requestKey as string,
  resourceId: r.resourceId as string,
  mode: r.mode as LeaseView['mode'],
  state: r.state as LeaseState,
  holder: r.holder as string,
  holderKind: r.holderKind as LeaseView['holderKind'],
  taskId: (r.taskId as string | null) ?? null,
  runId: (r.runId as string | null) ?? null,
  host: (r.host as string | null) ?? null,
  priority: (r.priority as number | null) ?? null,
  requestedAt: r.requestedAt as string,
  grantedAt: (r.grantedAt as string | null) ?? null,
  startBy: (r.startBy as string | null) ?? null,
  expiresAt: (r.expiresAt as string | null) ?? null,
  heartbeatAt: (r.heartbeatAt as string | null) ?? null,
  ttlSec: r.ttlSec as number,
  endedAt: (r.endedAt as string | null) ?? null,
  endReason: (r.endReason as LeaseView['endReason']) ?? null,
  blockedReason: (r.blockedReason as string | null) ?? null,
  reclaim: r.reclaim as LeaseView['reclaim'],
});

const directiveView = (r: Rec): DirectiveView => ({
  id: r.id as string,
  resourceId: r.resourceId as string,
  leaseId: (r.leaseId as string | null) ?? null,
  reason: r.reason as string,
  state: r.state as DirectiveState,
  requestedAt: r.requestedAt as string,
  ackBy: r.ackBy as string,
  doneBy: (r.doneBy as string | null) ?? null,
  endedAt: (r.endedAt as string | null) ?? null,
  questionId: (r.questionId as string | null) ?? null,
});

const addSec = (d: Date, sec: number): Date => new Date(d.getTime() + sec * 1000);

/** Priority is stored as a whole number; a fraction is rounded down. */
const storedPriority = (p: number | null): number | null => (p === null ? null : Math.trunc(p));

export class TransitionError extends Error {
  override name = 'TransitionError';
}

function stepLease(from: LeaseState | null, event: LeaseEvent) {
  const row = leaseNext(from, event);
  if (!row) throw new TransitionError(`lease ${from ?? '(none)'} cannot take ${event}`);
  return row;
}

function stepDirective(from: DirectiveState | null, event: DirectiveEvent) {
  const row = directiveNext(from, event);
  if (!row) throw new TransitionError(`directive ${from ?? '(none)'} cannot take ${event}`);
  return row;
}

export async function createResources(opts: ResourcesOptions): Promise<{ handlers: Handlers<typeof resourcesContract> }> {
  const { storage } = opts;
  const clock = opts.clock ?? systemClock;
  const ids = opts.ids ?? newId;
  const logger = opts.logger ?? nullLogger;
  const authorityId = opts.authorityId ?? 'local';
  const ttlDefaultSec = opts.ttlDefaultSec ?? 1800;
  const startBySec = opts.startBySec ?? 120;
  const ackBySec = opts.ackBySec ?? 120;
  const agingMs = (opts.agingMinutes ?? 10) * 60_000;
  const overrunGraceSec = opts.overrunGraceSec ?? 60;

  await storage.define(resourcesSchema);
  await ensureSchema({ storage, namespace: 'resources', migrations: [ADOPT_UNVERSIONED], current: SCHEMA_VERSIONS.resources!, appVersion: resourcesContractDef.version, now: () => clock.now() });
  const outbox = createOutbox(storage, clock);

  // One lease decision at a time. The database transaction checks again, so this only saves repeated observation.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };

  const defOf = (r: Rec): ResourceDef => r.def as ResourceDef;

  /** Observes a resource outside any transaction. A failed observation is not an answer: the caller decides what to do without it. */
  async function observe(r: Rec): Promise<{ obs: ResourceObservation | null; failure: string | null }> {
    const plugin = opts.plugins.get(r.plugin as string);
    if (!plugin) return { obs: null, failure: `no resource plugin of kind ${String(r.plugin)}` };
    try {
      return { obs: await plugin.observe(defOf(r)), failure: null };
    } catch (e) {
      return { obs: null, failure: (e as Error).message };
    }
  }

  async function traceObserveFailure(resourceId: string, failure: string): Promise<void> {
    logger.warn('resource observation failed', { resourceId, failure });
    await outbox.recordAlone({ component: 'resources', kind: 'failure', name: 'resources.observe.failed', actor: 'resources', reason: 'observe-failed', inputs: { resourceId, failure }, outcome: 'unknown', error: { class: 'observe', message: failure } });
  }

  const record = (tx: Tx, name: Parameters<typeof outbox.record>[1]['name'], extra: { kind?: 'decision' | 'action' | 'failure'; leaseId?: string | null; directiveId?: string | null; commandId?: string | null; taskId?: string | null; runId?: string | null; reason?: string | null; inputs?: Record<string, unknown>; outcome?: string | null }) =>
    outbox.record(tx, {
      component: 'resources',
      kind: extra.kind ?? 'action',
      name,
      actor: 'resources',
      leaseId: extra.leaseId ?? null,
      directiveId: extra.directiveId ?? null,
      commandId: extra.commandId ?? null,
      taskId: extra.taskId ?? null,
      runId: extra.runId ?? null,
      reason: extra.reason ?? null,
      inputs: extra.inputs ?? {},
      outcome: extra.outcome ?? null,
    });

  async function leaseById(tx: Tx, id: string): Promise<Rec | null> {
    return tx.get('leases', id);
  }

  // ---- directives -------------------------------------------------------------------------------

  /** Opens a release directive unless the resource already has one. Runs inside the caller's transaction. */
  async function openDirective(tx: Tx, o: { resourceId: string; leaseId: string | null; reason: string; at: Date; commandId?: string }): Promise<{ row: Rec; created: boolean }> {
    const open = await tx.find('directives', { where: { openKey: o.resourceId }, limit: 1 });
    if (open[0]) return { row: open[0], created: false };
    stepDirective(null, 'request');
    const id = ids();
    const row: Rec = {
      id,
      resourceId: o.resourceId,
      leaseId: o.leaseId,
      reason: o.reason,
      state: 'requested',
      requestedAt: iso(o.at),
      ackBy: iso(addSec(o.at, ackBySec)),
      doneBy: null,
      endedAt: null,
      questionId: null,
      openKey: o.resourceId,
    };
    await tx.insert('directives', row);
    await record(tx, 'resources.directive.requested', { directiveId: id, leaseId: o.leaseId, commandId: o.commandId ?? null, reason: o.reason, inputs: { resourceId: o.resourceId }, outcome: 'requested' });
    return { row, created: true };
  }

  async function moveDirective(tx: Tx, row: Rec, event: DirectiveEvent, at: Date, extra: Rec = {}): Promise<Rec> {
    const step = stepDirective(row.state as DirectiveState, event);
    const closing = step.to === 'done' || step.to === 'cancelled';
    const patch: Rec = { state: step.to, ...(closing ? { endedAt: iso(at), openKey: `closed:${row.id as string}` } : {}), ...extra };
    const ok = await tx.update('directives', row.id as string, patch, { state: row.state });
    if (!ok) throw new TransitionError(`directive ${row.id as string} changed under the transition`);
    const next = { ...row, ...patch };
    const name = step.to === 'done' ? 'resources.directive.done' : step.to === 'cancelled' ? 'resources.directive.cancelled' : step.to === 'escalated' ? 'resources.directive.escalated' : null;
    if (name) await record(tx, name, { directiveId: row.id as string, leaseId: (row.leaseId as string | null) ?? null, reason: event, inputs: { resourceId: row.resourceId, from: row.state }, outcome: step.to });
    return next;
  }

  // ---- grant ------------------------------------------------------------------------------------

  /** Grants what can be granted on the given resources (all with waiting leases when none are given). */
  function grantPass(only?: string[]): Promise<{ granted: number; observeFailures: number }> {
    return serial(() => grantPassInner(only));
  }

  // ---- sweep ------------------------------------------------------------------------------------

  function sweep(nowIso?: string) {
    return serial(async () => {
      const now = nowIso ? new Date(nowIso) : clock.now();
      const report = { granted: 0, revoked: 0, expired: 0, directivesDone: 0, directivesEscalated: 0, observeFailures: 0 };

      // 1. Leases that never started and leases past their end.
      const expiredExternal = await storage.transaction(async (tx) => {
        const out: Array<{ leaseId: string; resourceId: string }> = [];
        for (const l of await tx.find('leases', { where: { state: 'granted' } })) {
          const nowMs = now.getTime();
          const notStarted = l.heartbeatAt === null && nowMs > Date.parse(l.startBy as string);
          const expired = !notStarted && nowMs > Date.parse(l.expiresAt as string);
          if (!notStarted && !expired) continue;
          const step = stepLease('granted', notStarted ? 'not-started' : 'expire');
          const reclaim = expired && l.holderKind === 'run' ? 'pending' : 'none';
          const patch: Rec = { state: step.to, endedAt: iso(now), endReason: step.endReason ?? null, reclaim };
          if (!(await tx.update('leases', l.id as string, patch, { state: 'granted' }))) continue;
          if (notStarted) {
            report.revoked++;
            await record(tx, 'resources.lease.revoked', { kind: 'decision', leaseId: l.id as string, taskId: (l.taskId as string | null) ?? null, runId: (l.runId as string | null) ?? null, reason: 'not-started', inputs: { resourceId: l.resourceId, startBy: l.startBy }, outcome: 'revoked' });
          } else {
            report.expired++;
            await record(tx, 'resources.lease.expired', { kind: 'decision', leaseId: l.id as string, taskId: (l.taskId as string | null) ?? null, runId: (l.runId as string | null) ?? null, reason: 'expired', inputs: { resourceId: l.resourceId, expiresAt: l.expiresAt, reclaim }, outcome: 'expired' });
            if (l.holderKind === 'external') out.push({ leaseId: l.id as string, resourceId: l.resourceId as string });
          }
        }
        return out;
      });

      // 2. A resource that an outside holder still has up after the lease ended gets a release directive.
      //    The system only asks; it never ends the process (core 4.6).
      for (const e of expiredExternal) {
        const def = await storage.transaction((tx) => tx.get('resource_defs', e.resourceId));
        if (!def) continue;
        const { obs, failure } = await observe(def);
        if (failure) {
          report.observeFailures++;
          await traceObserveFailure(e.resourceId, failure);
        }
        if (obs && !obs.present) continue;
        await storage.transaction(async (tx) => {
          await openDirective(tx, { resourceId: e.resourceId, leaseId: e.leaseId, reason: 'lease-expired', at: now });
        });
      }

      // 3. Follow up open directives.
      const open = await storage.transaction((tx) => tx.find('directives', { where: { state: { in: [...DIRECTIVE_OPEN] } } }));
      for (const d of open) {
        const def = await storage.transaction((tx) => tx.get('resource_defs', d.resourceId as string));
        let gone = false;
        if (def) {
          const { obs, failure } = await observe(def);
          if (failure) {
            report.observeFailures++;
            await traceObserveFailure(d.resourceId as string, failure);
          } else if (obs && !obs.present) gone = true;
        }
        await storage.transaction(async (tx) => {
          const row = await tx.get('directives', d.id as string);
          if (!row || row.state !== d.state) return;
          if (gone && directiveNext(row.state as DirectiveState, 'observed-gone')) {
            await moveDirective(tx, row, 'observed-gone', now);
            report.directivesDone++;
          } else if (row.state === 'requested' && now.getTime() > Date.parse(row.ackBy as string)) {
            const expired = await moveDirective(tx, row, 'ack-timeout', now);
            await moveDirective(tx, expired, 'escalate', now);
            report.directivesEscalated++;
          }
        });
      }

      // 4. Grant what the cleanup freed.
      const g = await grantPassInner(undefined, true);
      report.granted = g.granted;
      report.observeFailures += g.observeFailures;
      return report;
    });
  }

  // `sweep` already holds the serial slot, so it runs the pass body directly (`grantPass` would wait behind itself).
  async function grantPassInner(only?: string[], alsoHeld = false): Promise<{ granted: number; observeFailures: number }> {
    let granted = 0;
    let observeFailures = 0;
    // A sweep also looks at resources that are only held, so what `resources` shows stays current.
    const live = await storage.transaction((tx) => tx.find('leases', { where: { state: alsoHeld ? { in: ['requested', 'granted'] } : 'requested' } }));
    for (const resourceId of [...new Set(live.map((l) => l.resourceId as string))].filter((id) => !only || only.includes(id))) {
      const r = await grantResource(resourceId);
      granted += r.granted;
      observeFailures += r.observeFailures;
    }
    return { granted, observeFailures };
  }

  // One resource: observe, then grant in queue order. Shared by grantPass and sweep.
  async function grantResource(resourceId: string): Promise<{ granted: number; observeFailures: number }> {
    const def = await storage.transaction((tx) => tx.get('resource_defs', resourceId));
    if (!def) return { granted: 0, observeFailures: 0 };
    const own = await observe(def);
    if (own.failure) await traceObserveFailure(resourceId, own.failure);
    let failures = own.failure ? 1 : 0;
    // The user's presence is read by the resources that other resources name in `gatedBy`. Only a failure to read
    // presence blocks a lease (fail-closed: a lease on a PC the user is using breaks `available=false` means no lease).
    // A failure to observe any other resource follows that resource's own rule (fail-open).
    const allDefs = await storage.transaction((tx) => tx.find('resource_defs', {}));
    const isGate = allDefs.some((d) => d.active === true && ((d.def as ResourceDef).gatedBy ?? []).includes(resourceId));
    let presenceUnknown = isGate && own.failure !== null;
    // Gates: the resource is usable only while every resource that gates it says `available`. A gate that is not
    // registered (or switched off) cannot be read, so presence is unknown and no lease is granted.
    let obs = own.obs;
    for (const gateId of ((def.def as ResourceDef).gatedBy ?? [])) {
      const gate = allDefs.find((d) => d.id === gateId && d.active === true);
      if (!gate) {
        presenceUnknown = true;
        await outbox.recordAlone({ component: 'resources', kind: 'failure', name: 'resources.observe.failed', actor: 'resources', reason: 'gate-missing', inputs: { resourceId, gateId }, outcome: 'blocked', error: { class: 'config', message: `gatedBy names ${gateId}, which is not a registered resource` } });
        continue;
      }
      const g = await observe(gate);
      if (g.failure) {
        failures++;
        presenceUnknown = true;
        await traceObserveFailure(gateId, g.failure);
        continue;
      }
      if (g.obs?.available === false && obs?.available !== false) obs = { present: obs?.present ?? true, ...(obs?.pids ? { pids: obs.pids } : {}), available: false, busyReason: g.obs.busyReason ?? `gated-by:${gateId}` };
      else if (g.obs?.available === false && !obs) obs = { present: true, available: false, busyReason: g.obs.busyReason ?? `gated-by:${gateId}` };
    }
    const now = clock.now();
    const granted = await storage.transaction(async (tx) => {
      const fresh = await tx.get('resource_defs', resourceId);
      if (!fresh || fresh.active !== true) return 0;
      if (obs) await tx.update('resource_defs', resourceId, { observedAt: iso(now), present: obs.present, available: obs.available ?? null, busyReason: obs.busyReason ?? null });
      const leases = await tx.find('leases', { where: { resourceId } });
      const heldModes = leases.filter((l) => l.state === 'granted').map((l) => l.mode as 'exclusive' | 'shared');
      const queue = queueOrder(
        leases.filter((l) => l.state === 'requested').map((l) => ({ id: l.id as string, priority: (l.priority as number | null) ?? null, requestedAt: l.requestedAt as string, row: l })),
        now.getTime(),
        agingMs,
      );
      const directiveOpen = (await tx.find('directives', { where: { openKey: resourceId }, limit: 1 })).length > 0;
      const linked = new Set<string>(((fresh.exclusiveWith as string[]) ?? []).filter(Boolean));
      for (const d of await tx.find('resource_defs', {})) if (((d.exclusiveWith as string[]) ?? []).includes(resourceId)) linked.add(d.id as string);
      const conflicts: string[] = [];
      for (const other of linked) if ((await tx.find('leases', { where: { resourceId: other, state: 'granted' }, limit: 1 })).length > 0) conflicts.push(other);
      let count = 0;
      let blockedAhead = false;
      for (const item of queue) {
        const l = item.row;
        const decision = decideGrant({ capacity: fresh.capacity as number, mode: l.mode as 'exclusive' | 'shared', held: heldModes, waitingAhead: blockedAhead, conflicts, available: obs?.available !== false, busyReason: obs?.busyReason, directiveOpen, presenceUnknown });
        if (!decision.grant) {
          blockedAhead = true;
          if (l.blockedReason !== decision.reason) {
            await tx.update('leases', l.id as string, { blockedReason: decision.reason });
            await record(tx, 'resources.lease.blocked', { kind: 'decision', leaseId: l.id as string, taskId: (l.taskId as string | null) ?? null, reason: decision.reason, inputs: { resourceId }, outcome: 'blocked' });
          }
          continue;
        }
        const step = stepLease('requested', 'grant');
        const patch: Rec = { state: step.to, grantedAt: iso(now), startBy: iso(addSec(now, startBySec)), expiresAt: iso(addSec(now, l.ttlSec as number)), blockedReason: null };
        if (!(await tx.update('leases', l.id as string, patch, { state: 'requested' }))) continue;
        heldModes.push(l.mode as 'exclusive' | 'shared');
        count++;
        await record(tx, 'resources.lease.granted', { kind: 'decision', leaseId: l.id as string, taskId: (l.taskId as string | null) ?? null, runId: (l.runId as string | null) ?? null, inputs: { resourceId, mode: l.mode, holder: l.holder }, outcome: 'granted' });
      }
      return count;
    });
    return { granted, observeFailures: failures };
  }

  const once = async <T>(commandId: string, fn: (tx: Tx) => Promise<T>): Promise<T> =>
    storage.transaction(async (tx) => {
      const prev = await tx.get('commands', commandId);
      if (prev) return prev.result as T;
      const result = await fn(tx);
      await tx.insert('commands', { id: commandId, result: result as unknown, at: iso(clock.now()) });
      return result;
    });

  const views = async (ids_: string[]): Promise<LeaseView[]> =>
    storage.transaction(async (tx) => {
      const out: LeaseView[] = [];
      for (const id of ids_) {
        const r = await leaseById(tx, id);
        if (r) out.push(leaseView(r));
      }
      return out;
    });

  const handlers: Handlers<typeof resourcesContract> = {
    async syncDefs({ commandId, defs }) {
      return once(commandId, async (tx) => {
        const seen = new Set<string>();
        let active = 0;
        for (const d of defs) {
          seen.add(d.id);
          const row: Rec = {
            plugin: d.plugin,
            kind: d.kind ?? d.plugin,
            machine: d.machine ?? null,
            capacity: d.capacity,
            userProtected: d.userProtected,
            active: d.enabled,
            exclusiveWith: d.exclusiveWith,
            def: d,
          };
          if (await tx.get('resource_defs', d.id)) await tx.update('resource_defs', d.id, row);
          else await tx.insert('resource_defs', { id: d.id, ...row, observedAt: null, present: null, available: null, busyReason: null });
          if (d.enabled) active++;
        }
        let inactive = defs.length - active;
        for (const r of await tx.find('resource_defs', {})) {
          if (!seen.has(r.id as string) && r.active === true) {
            await tx.update('resource_defs', r.id as string, { active: false });
            inactive++;
          }
        }
        return { active, inactive };
      });
    },

    async claimAuthority({ commandId, machineId, authorityId: who }) {
      return once(commandId, async (tx) => {
        const row = await tx.get('authority', machineId);
        if (row && row.holder !== who) {
          await record(tx, 'resources.authority.refused', { kind: 'decision', commandId, reason: 'held-elsewhere', inputs: { machineId, holder: row.holder, asked: who }, outcome: 'refused' });
          return { ok: false, holder: row.holder as string };
        }
        if (!row) {
          await tx.insert('authority', { id: machineId, holder: who, at: iso(clock.now()) });
          await record(tx, 'resources.authority.claimed', { commandId, inputs: { machineId, holder: who }, outcome: 'claimed' });
        }
        return { ok: true, holder: who };
      });
    },

    async request(req) {
      const result = await once(req.commandId, async (tx) => {
        const now = clock.now();
        const defs = await tx.find('resource_defs', {});
        const leaseIds: string[] = [];
        const rejected: Array<{ need: string; reason: string }> = [];
        for (const need of req.needs) {
          const label = need.resource ?? `kind:${need.kind}`;
          const matching = defs.filter((d) => (need.resource ? d.id === need.resource : d.kind === need.kind));
          if (matching.length === 0) {
            rejected.push({ need: label, reason: need.resource ? 'unknown-resource' : 'no-resource-of-kind' });
            continue;
          }
          const existing = await tx.find('leases', { where: { requestKey: req.requestKey } });
          const again = existing.find((l) => matching.some((d) => d.id === l.resourceId) && l.mode === need.mode);
          if (again) {
            leaseIds.push(again.id as string);
            continue;
          }
          // Only resources this server may lease: switched on, and (when tied to a machine) the machine's authority is ours.
          const usable: Rec[] = [];
          let why = 'inactive';
          for (const d of matching) {
            if (d.active !== true) continue;
            if (typeof d.machine === 'string') {
              const auth = await tx.get('authority', d.machine);
              if (!auth) {
                why = 'no-authority';
                continue;
              }
              if (auth.holder !== authorityId) {
                why = 'authority-elsewhere';
                continue;
              }
            }
            usable.push(d);
          }
          if (usable.length === 0) {
            rejected.push({ need: label, reason: why });
            continue;
          }
          // Of several resources of one kind, take the one with the fewest leases held or waiting (ties: by id).
          let best: Rec | null = null;
          let bestLoad = Infinity;
          for (const d of [...usable].sort((a, b) => ((a.id as string) < (b.id as string) ? -1 : 1))) {
            const load = (await tx.find('leases', { where: { resourceId: d.id as string, state: { in: ['requested', 'granted'] } } })).length;
            if (load < bestLoad) {
              best = d;
              bestLoad = load;
            }
          }
          const d = best as Rec;
          const step = stepLease(null, 'request');
          const id = ids();
          await tx.insert('leases', {
            id,
            requestKey: req.requestKey,
            resourceId: d.id as string,
            mode: need.mode,
            state: step.to,
            holder: req.holder.key,
            holderKind: req.holder.kind,
            taskId: req.holder.taskId,
            runId: req.holder.runId,
            host: null,
            priority: storedPriority(req.priority),
            requestedAt: iso(now),
            grantedAt: null,
            startBy: null,
            expiresAt: null,
            heartbeatAt: null,
            ttlSec: req.ttlSec ?? ttlDefaultSec,
            endedAt: null,
            endReason: null,
            blockedReason: null,
            reclaim: 'none',
            binding: null,
          });
          leaseIds.push(id);
          await record(tx, 'resources.lease.requested', { leaseId: id, commandId: req.commandId, taskId: req.holder.taskId, runId: req.holder.runId, inputs: { resourceId: d.id, mode: need.mode, priority: req.priority }, outcome: 'requested' });
        }
        return { leaseIds, rejected };
      });
      await grantPass();
      return { leases: await views(result.leaseIds), rejected: result.rejected };
    },

    async heartbeat({ leaseId }) {
      const now = clock.now();
      return storage.transaction(async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (!l) return { ok: false, state: null };
        if (l.state !== 'granted') return { ok: false, state: l.state as LeaseState };
        stepLease('granted', 'heartbeat');
        await tx.update('leases', leaseId, { heartbeatAt: iso(now), expiresAt: iso(addSec(now, l.ttlSec as number)) }, { state: 'granted' });
        return { ok: true, state: 'granted' as LeaseState };
      });
    },

    async release({ commandId, leaseId, reason }) {
      const out = await once(commandId, async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (!l) return { id: null as string | null };
        const event: LeaseEvent | null = l.state === 'granted' ? 'return' : l.state === 'requested' ? 'withdraw' : null;
        if (!event) return { id: leaseId }; // already ended: nothing to do
        const step = stepLease(l.state as LeaseState, event);
        await tx.update('leases', leaseId, { state: step.to, endedAt: iso(clock.now()), endReason: step.endReason ?? null }, { state: l.state });
        await record(tx, 'resources.lease.released', { leaseId, commandId, taskId: (l.taskId as string | null) ?? null, runId: (l.runId as string | null) ?? null, reason, inputs: { resourceId: l.resourceId, from: l.state }, outcome: step.to });
        return { id: leaseId };
      });
      if (!out.id) return { lease: null };
      await grantPass();
      return { lease: (await views([out.id]))[0] ?? null };
    },

    async bind({ commandId, leaseId }) {
      void commandId;
      const lease = await storage.transaction((tx) => leaseById(tx, leaseId));
      if (!lease || lease.state !== 'granted') throw new TransitionError(`lease ${leaseId} is not granted`);
      const def = await storage.transaction((tx) => tx.get('resource_defs', lease.resourceId as string));
      const plugin = def ? opts.plugins.get(def.plugin as string) : undefined;
      if (!def || !plugin?.bind) return { env: {}, contextLines: [] };
      const b = await plugin.bind(defOf(def), { leaseId, resourceId: lease.resourceId as string, mode: lease.mode as 'exclusive' | 'shared', holder: lease.holder as string, runId: (lease.runId as string | null) ?? null });
      await storage.transaction((tx) => tx.update('leases', leaseId, { binding: b }));
      return b;
    },

    async attribute({ commandId, leaseId, runId, host }) {
      await once(commandId, async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (l) await tx.update('leases', leaseId, { runId: runId ?? (l.runId as string | null) ?? null, host });
        return { ok: true };
      });
      return { lease: (await views([leaseId]))[0] ?? null };
    },

    async confirmReclaim({ commandId, leaseId }) {
      await once(commandId, async (tx) => {
        const l = await leaseById(tx, leaseId);
        if (l && l.state === 'expired' && l.reclaim === 'pending') {
          await tx.update('leases', leaseId, { reclaim: 'confirmed' });
          await record(tx, 'resources.lease.reclaim_confirmed', { leaseId, commandId, runId: (l.runId as string | null) ?? null, outcome: 'confirmed' });
        }
        return { ok: true };
      });
      return { lease: (await views([leaseId]))[0] ?? null };
    },

    async sweep({ now }) {
      return sweep(now);
    },

    async directRelease({ commandId, resourceId, reason, leaseId }) {
      return once(commandId, async (tx) => {
        const def = await tx.get('resource_defs', resourceId);
        if (!def) return { directive: null, reason: 'unknown-resource' };
        const r = await openDirective(tx, { resourceId, leaseId, reason, at: clock.now(), commandId });
        return { directive: directiveView(r.row), reason: r.created ? null : 'already-open' };
      });
    },

    async cancelDirective({ commandId, directiveId }) {
      return once(commandId, async (tx) => {
        const d = await tx.get('directives', directiveId);
        if (!d) return { directive: null };
        const event: DirectiveEvent | null = d.state === 'escalated' ? 'user-keep' : directiveNext(d.state as DirectiveState, 'reason-gone') ? 'reason-gone' : null;
        if (!event) return { directive: directiveView(d) };
        return { directive: directiveView(await moveDirective(tx, d, event, clock.now())) };
      });
    },

    async markQuestion({ commandId, directiveId, questionId }) {
      return once(commandId, async (tx) => {
        const d = await tx.get('directives', directiveId);
        if (!d) return { directive: null };
        if (d.state === 'escalated') await tx.update('directives', directiveId, { questionId });
        return { directive: directiveView({ ...d, ...(d.state === 'escalated' ? { questionId } : {}) }) };
      });
    },

    async lease({ leaseId }) {
      return (await views([leaseId]))[0] ?? null;
    },

    async leases(q) {
      const where: Record<string, unknown> = {};
      if (q.state) where.state = q.state;
      if (q.resourceId) where.resourceId = q.resourceId;
      if (q.holder) where.holder = q.holder;
      if (q.host) where.host = q.host;
      if (q.requestKey) where.requestKey = q.requestKey;
      const rows = await storage.transaction((tx) => tx.find('leases', { where, orderBy: [{ field: 'requestedAt' }, { field: 'id' }], limit: 1000 }));
      return rows.map(leaseView);
    },

    async resources() {
      return storage.transaction(async (tx) => {
        const out: ResourceView[] = [];
        for (const d of await tx.find('resource_defs', { orderBy: [{ field: 'id' }] })) {
          const held = (await tx.find('leases', { where: { resourceId: d.id as string, state: 'granted' } })).length;
          out.push({
            id: d.id as string,
            plugin: d.plugin as string,
            kind: d.kind as string,
            machine: (d.machine as string | null) ?? null,
            capacity: d.capacity as number,
            userProtected: d.userProtected as boolean,
            active: d.active as boolean,
            exclusiveWith: (d.exclusiveWith as string[]) ?? [],
            observedAt: (d.observedAt as string | null) ?? null,
            present: (d.present as boolean | null) ?? null,
            available: (d.available as boolean | null) ?? null,
            busyReason: (d.busyReason as string | null) ?? null,
            held,
          });
        }
        return out;
      });
    },

    async directives({ state, resourceId }) {
      const where: Record<string, unknown> = {};
      if (state) where.state = state;
      if (resourceId) where.resourceId = resourceId;
      const rows = await storage.transaction((tx) => tx.find('directives', { where, orderBy: [{ field: 'requestedAt' }, { field: 'id' }], limit: 1000 }));
      return rows.map(directiveView);
    },

    async escalations() {
      return storage.transaction(async (tx) => {
        const out = [];
        for (const d of await tx.find('directives', { where: { state: 'escalated' } })) {
          if (d.questionId) continue;
          const def = await tx.get('resource_defs', d.resourceId as string);
          const plugin = def ? opts.plugins.get(def.plugin as string) : undefined;
          out.push({
            directiveId: d.id as string,
            resourceId: d.resourceId as string,
            subject: `release:${d.resourceId as string}`,
            options: escalationOptions({ pluginCanStop: typeof plugin?.stop === 'function', userProtected: def?.userProtected === true }),
          });
        }
        return out;
      });
    },

    async healthSignals({ now: nowIso }) {
      const now = nowIso ? new Date(nowIso) : clock.now();
      const graceMs = overrunGraceSec * 1000;
      const leases = await storage.transaction((tx) => tx.find('leases', { where: { state: { in: ['granted', 'expired'] } } }));
      // Overrun: still `granted` past its end (a sweep has not run), or expired and nobody confirmed the reclaim.
      const ages: number[] = [];
      for (const l of leases) {
        if (l.state === 'granted' && now.getTime() - Date.parse(l.expiresAt as string) > graceMs) ages.push(now.getTime() - Date.parse(l.expiresAt as string));
        if (l.state === 'expired' && l.reclaim === 'pending' && now.getTime() - Date.parse(l.endedAt as string) > graceMs) ages.push(now.getTime() - Date.parse(l.endedAt as string));
      }
      const oldest = ages.length ? Math.max(...ages) : 0;
      const level = ages.length === 0 ? 'ok' : oldest > graceMs * 10 ? 'critical' : 'warn';
      return [
        {
          name: 'resources.lease_overrun',
          level,
          value: ages.length,
          reason: ages.length === 0 ? 'no lease is past its end' : `${ages.length} lease(s) past their end, the oldest by ${Math.round(oldest / 1000)} s`,
        },
      ];
    },

    async traceOutbox({ afterSeq, limit }) {
      return (await outbox.read(afterSeq, limit)) as never;
    },
    async traceAck({ uptoSeq }) {
      return { removed: await outbox.ack(uptoSeq) };
    },
  };
  return { handlers };
}
