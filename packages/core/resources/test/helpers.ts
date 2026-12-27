import { nullLogger, resourcesContract, systemClock } from '@kimbiseo/contracts';
import type { ContractClient, LivenessReading, LivenessSubject, Principal, ResourceDef, ResourceObservation, ResourcePlugin, Storage } from '@kimbiseo/contracts';
import { client, createInprocTransport, createDatabaseStorage, createMemoryStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createResources } from '@kimbiseo/resources';
import type { ResourcesOptions } from '@kimbiseo/resources';

export const START = '2030-01-01T00:00:00.000Z';

export interface FakeWorld {
  /** What `observe` answers per resource id. Missing means present and available. */
  obs: Map<string, ResourceObservation>;
  /** Resource ids whose observation throws. */
  failing: Set<string>;
  /** Resource ids whose observation never answers. */
  hang?: Set<string>;
  /** What an observation of a resource waits for before it answers. */
  slow?: Map<string, () => Promise<void>>;
  /** Every `observe` call, by resource id. */
  observed?: string[];
  /** With the boot option `liveness` the plugin has a `liveness` of its own; asked with the pids of the lease's record. */
  liveness?: (pids: number[]) => Promise<LivenessReading>;
  stopCalls: string[];
  bindCalls: string[];
}

export function def(id: string, extra: Partial<ResourceDef> = {}): ResourceDef {
  return { id, plugin: 'fake', enabled: true, capacity: 1, readCapacity: 1, startWithinMin: null, userProtected: false, exclusiveWith: [], gatedBy: [], options: {}, ...extra };
}

export interface Booted {
  c: ContractClient<typeof resourcesContract>;
  clock: ReturnType<typeof fixedClock>;
  world: FakeWorld;
  storage: Storage;
  at(sec: number): string;
  /** The same module as another caller (a principal the transport binds). */
  as(p: Principal): ContractClient<typeof resourcesContract>;
}

let counter = 0;

export async function boot(o: { db?: boolean; dataDir?: string; ns?: string; stop?: boolean; bind?: boolean; availability?: boolean; liveness?: boolean; options?: Partial<ResourcesOptions> } = {}): Promise<Booted> {
  const storage = o.db ? await createDatabaseStorage({ id: 's', options: o.dataDir ? { dataDir: o.dataDir } : {}, clock: systemClock, logger: nullLogger }) : await createMemoryStorage();
  const clock = fixedClock(START, 0);
  const world: FakeWorld = { obs: new Map(), failing: new Set(), stopCalls: [], bindCalls: [] };
  const plugin: ResourcePlugin = {
    kind: 'fake',
    async observe(d) {
      world.observed?.push(d.id);
      if (world.failing.has(d.id)) throw new Error(`cannot observe ${d.id}`);
      if (world.hang?.has(d.id)) await new Promise(() => undefined);
      await world.slow?.get(d.id)?.();
      return world.obs.get(d.id) ?? { present: true, ...(o.availability ? { available: true } : {}) };
    },
    ...(o.liveness ? { liveness: async (_d: ResourceDef, l: LivenessSubject) => world.liveness!(l.processes.map((p) => p.pid)) } : {}),
    ...(o.bind
      ? {
          async bind(d, lease) {
            world.bindCalls.push(`${d.id}:${lease.leaseId}`);
            return { env: { TOOL_PORT: '4101' }, contextLines: [`editor of ${d.id}`] };
          },
        }
      : {}),
    ...(o.stop
      ? {
          async stop(d) {
            world.stopCalls.push(d.id);
            return { done: true };
          },
        }
      : {}),
  };
  const mod = await createResources({
    storage: storage.namespace(o.ns ?? `resources${counter++}`),
    plugins: { get: (kind) => (kind === 'fake' ? plugin : undefined) },
    clock,
    ids: sequentialIds('r'),
    // the module default (a start limit for every grant) is switched off here; the tests of lease-reclaim.md ask for it
    startWithinDefaultMin: null,
    ...o.options,
  });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(resourcesContract, mod.handlers);
  const c = client(resourcesContract, t);
  return { c, clock, world, storage, at: (sec) => new Date(Date.parse(START) + sec * 1000).toISOString(), as: (p) => client(resourcesContract, { call: (m, op, req) => t.call(m, op, req, { principal: p }) }) };
}

let cmd = 0;
export const cid = (): string => `cmd-${++cmd}`;

export async function sync(b: Booted, ...defs: ResourceDef[]): Promise<void> {
  await b.c.syncDefs({ commandId: cid(), defs });
}

export async function ask(b: Booted, key: string, resource: string, extra: { mode?: 'exclusive' | 'shared' | 'read' | 'write'; priority?: number; kind?: 'run' | 'external'; ttlSec?: number } = {}) {
  const r = await b.c.request({
    commandId: cid(),
    requestKey: key,
    holder: { key, taskId: `task-${key}`, kind: extra.kind ?? 'run', runId: null },
    needs: [{ resource, mode: extra.mode ?? 'exclusive' }],
    priority: extra.priority ?? 0,
    ...(extra.ttlSec ? { ttlSec: extra.ttlSec } : {}),
  });
  return r.leases[0]!;
}
