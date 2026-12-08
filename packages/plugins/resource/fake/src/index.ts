import type { ResourceDef, ResourceObservation, ResourcePlugin, ResourcePluginObject } from '@kimbiseo/contracts';

export const manifest: ResourcePluginObject['manifest'] = {
  slot: 'resource',
  apiVersion: '1.0.0',
  capabilities: { bind: true, stop: true, availability: true },
};

/**
 * The options: `world` maps a resource id to what `observe` answers for it (default: present and available).
 * `failing` lists resource ids whose `observe` rejects. `stop` and `bind` record their calls in `calls`.
 */
export function create(ctx: { options: Record<string, unknown> }): ResourcePlugin & { calls: string[] } {
  const world = (ctx.options.world ?? {}) as Record<string, ResourceObservation>;
  const failing = new Set(Array.isArray(ctx.options.failing) ? (ctx.options.failing as string[]) : []);
  const calls: string[] = [];
  return {
    kind: 'fake',
    calls,
    async observe(def: ResourceDef): Promise<ResourceObservation> {
      if (failing.has(def.id)) throw new Error(`cannot observe ${def.id}`);
      return world[def.id] ?? { present: false, available: true };
    },
    async bind(def, lease) {
      calls.push(`bind:${def.id}:${lease.leaseId}`);
      return { env: {}, contextLines: [`fake resource ${def.id}`] };
    },
    async stop(def) {
      calls.push(`stop:${def.id}`);
      return { done: true };
    },
  };
}
