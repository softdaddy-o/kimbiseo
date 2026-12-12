import type { LeaseView, ResourceView } from '@kimbiseo/contracts';

type LeaseKeys = Pick<LeaseView, 'id' | 'resourceId' | 'state' | 'grantedAt' | 'requestedAt'>;
interface Machine<L> {
  id: string;
  resources: ResourceView[];
  held: L[];
  queued: L[];
}

/**
 * Groups resources and live leases by machine: the machine named on the resource (an empty name is a name), else the part of its id before the first
 * dot. A lease of a resource that has no definition goes by its resource id the same way. Machines by name; resources by id; held by grant time, queued
 * by request time, ties by lease id.
 */
export function groupMachines<L extends LeaseKeys>(resources: readonly ResourceView[], leases: readonly L[]): Array<Machine<L>> {
  const prefix = (id: string): string => id.split('.')[0] ?? id;
  const machineOf = new Map(resources.map((r) => [r.id, r.machine ?? prefix(r.id)]));
  const groups = new Map<string, Machine<L>>();
  const group = (id: string): Machine<L> => {
    let g = groups.get(id);
    if (!g) groups.set(id, (g = { id, resources: [], held: [], queued: [] }));
    return g;
  };
  for (const r of resources) group(machineOf.get(r.id) as string).resources.push(r);
  for (const l of leases) {
    const g = group(machineOf.get(l.resourceId) ?? prefix(l.resourceId));
    if (l.state === 'granted') g.held.push(l);
    else if (l.state === 'requested') g.queued.push(l);
  }
  const by = (key: (l: L) => string) => (a: L, b: L): number => key(a).localeCompare(key(b)) || a.id.localeCompare(b.id);
  return [...groups.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((g) => ({
      id: g.id,
      resources: g.resources.sort((a, b) => a.id.localeCompare(b.id)),
      held: g.held.sort(by((l) => l.grantedAt ?? '')),
      queued: g.queued.sort(by((l) => l.requestedAt)),
    }));
}
