import { afterEach, describe, expect, it } from 'vitest';
import type { LeaseView, ResourceView } from '@kimbiseo/contracts';
import type { Booted } from './helpers.js';
import { ask, boot, def, sync } from './helpers.js';
import { groupMachines } from '../src/machines.js';

// resources.machines: the one grouping of resources, held grants and waiting requests by machine (kim machines, kim report away and the web read it).

const open: Booted[] = [];
afterEach(async () => {
  while (open.length) await open.pop()!.storage.close();
});

const res = (id: string, o: Partial<ResourceView> = {}) => ({ id, kind: 'editor', machine: null, ...o }) as ResourceView;
const lease = (id: string, resourceId: string, state: string, o: Partial<LeaseView> = {}) => ({ id, resourceId, state, grantedAt: null, requestedAt: '2030-01-01T00:00:00Z', ...o }) as LeaseView;

describe('groupMachines', () => {
  it('groups by the machine of the resource, else the id before the first dot; an empty machine name is a name', () => {
    const g = groupMachines([res('ue.b'), res('ue.a'), res('gpu.1', { machine: 'rack1' }), res('solo'), res('x.y', { machine: '' })], []);
    expect(g.map((m) => [m.id, m.resources.map((r) => r.id)])).toEqual([['', ['x.y']], ['rack1', ['gpu.1']], ['solo', ['solo']], ['ue', ['ue.a', 'ue.b']]]);
  });

  it('puts held leases by grant time and queued ones by request time (ties by lease id), and skips ended leases', () => {
    const g = groupMachines([res('ue.a')], [
      lease('h2', 'ue.a', 'granted', { grantedAt: '2030-01-02T00:00:00Z' }),
      lease('h1', 'ue.a', 'granted', { grantedAt: '2030-01-01T00:00:00Z' }),
      lease('q2', 'ue.a', 'requested', { requestedAt: '2030-01-03T00:00:00Z' }),
      lease('q1b', 'ue.a', 'requested', { requestedAt: '2030-01-01T00:00:00Z' }),
      lease('q1a', 'ue.a', 'requested', { requestedAt: '2030-01-01T00:00:00Z' }),
      lease('gone', 'ue.a', 'released'),
    ]);
    expect(g[0]!.held.map((l) => l.id)).toEqual(['h1', 'h2']);
    expect(g[0]!.queued.map((l) => l.id)).toEqual(['q1a', 'q1b', 'q2']);
  });

  it('a lease of a resource without a definition goes by its resource id prefix; odd names are fine', () => {
    const g = groupMachines([res('constructor.x')], [lease('a', 'ghost.y', 'granted'), lease('b', '__proto__.z', 'requested')]);
    expect(g.map((m) => m.id).sort()).toEqual(['__proto__', 'constructor', 'ghost']);
  });
});

describe('resources.machines through the module', () => {
  it('answers with the live leases of each machine', async () => {
    const b = await boot();
    open.push(b);
    await sync(b, def('pc.editor'), def('pc.ubt'));
    const first = await ask(b, 'run-1', 'pc.editor');
    const second = await ask(b, 'run-2', 'pc.editor');
    const m = await b.c.machines({});
    expect(m.map((x) => x.id)).toEqual(['pc']);
    expect(m[0]!.resources.map((r) => r.id)).toEqual(['pc.editor', 'pc.ubt']);
    expect(m[0]!.held.map((l) => l.id)).toEqual([first.id]);
    expect(m[0]!.queued.map((l) => l.id)).toEqual([second.id]);
  });
});
