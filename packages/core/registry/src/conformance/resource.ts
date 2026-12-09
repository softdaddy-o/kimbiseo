import type { ResourceDef, ResourcePlugin } from '@kimbiseo/contracts';
import type { ConformanceCase } from './types.js';

/** What a resource conformance case gets: the plugin and a resource file that the plugin can observe (a probe that matches nothing is fine). */
export interface ResourceSubject {
  plugin: ResourcePlugin;
  def: ResourceDef;
}

/** A resource file the plugin kind can read and that is expected to be absent. Plugins with their own shape give their own probe. */
export function probeDef(kind: string, match?: Record<string, unknown>): ResourceDef {
  return {
    id: 'conformance-probe',
    plugin: kind,
    enabled: true,
    match: match ?? { name: 'kimbiseo-conformance-probe-does-not-exist' },
    capacity: 1,
    readCapacity: 1,
    startWithinMin: null,
    userProtected: false,
    exclusiveWith: [],
    gatedBy: [],
    options: {},
  };
}

const isStringRecord = (v: unknown): v is Record<string, string> =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v) && Object.values(v as object).every((x) => typeof x === 'string');

export const resourceCases: ConformanceCase<ResourceSubject>[] = [
  {
    name: 'observe answers whether the resource is up',
    async run({ plugin, def }) {
      const o = await plugin.observe(def);
      if (typeof o.present !== 'boolean') throw new Error('observe must return present as a boolean');
    },
  },
  {
    name: 'observe can be repeated and gives the same answer for an unchanged resource',
    async run({ plugin, def }) {
      const a = await plugin.observe(def);
      const b = await plugin.observe(def);
      if (a.present !== b.present) throw new Error('two observations of an unchanged resource differ');
    },
  },
  {
    name: 'available and busyReason have the right types and busyReason comes with available=false',
    async run({ plugin, def }) {
      const o = await plugin.observe(def);
      if (o.available !== undefined && typeof o.available !== 'boolean') throw new Error('available must be a boolean');
      if (o.busyReason !== undefined && typeof o.busyReason !== 'string') throw new Error('busyReason must be a string');
      if (o.busyReason !== undefined && o.available !== false) throw new Error('busyReason is only given when available is false');
    },
  },
  {
    name: 'pids are whole numbers',
    async run({ plugin, def }) {
      const o = await plugin.observe(def);
      if (o.pids && !o.pids.every((p) => Number.isInteger(p) && p > 0)) throw new Error('pids must be positive whole numbers');
    },
  },
  {
    name: 'a resource that is not present has no pids',
    async run({ plugin, def }) {
      const o = await plugin.observe(def);
      if (!o.present && o.pids && o.pids.length > 0) throw new Error('present=false with pids');
    },
  },
  {
    name: 'activity entries name a reported process and carry bornAt, or say lastAt null (a plugin that reports activity)',
    async run({ plugin, def }) {
      const o = await plugin.observe(def);
      for (const a of o.activity ?? []) {
        if (!Number.isInteger(a.pid) || a.pid <= 0) throw new Error('activity pid must be a positive whole number');
        if (o.pids && !o.pids.includes(a.pid)) throw new Error('activity names a pid that pids does not list');
        if (a.lastAt !== null && Number.isNaN(Date.parse(a.lastAt))) throw new Error('activity lastAt must be an ISO time or null');
        if (a.bornAt === undefined && a.lastAt !== null) throw new Error('activity with a lastAt must carry bornAt, so that a recycled pid is told from the lease process (M-3)');
        if (a.bornAt !== undefined && Number.isNaN(Date.parse(a.bornAt))) throw new Error('activity bornAt must be an ISO time');
      }
    },
  },
  {
    name: 'bind (when implemented) returns string env values and context lines',
    async run({ plugin, def }) {
      if (!plugin.bind) return;
      const b = await plugin.bind(def, { leaseId: 'l1', resourceId: def.id, mode: 'exclusive', holder: 'h', runId: null });
      if (!isStringRecord(b.env)) throw new Error('bind env must map strings to strings');
      if (!Array.isArray(b.contextLines) || !b.contextLines.every((l) => typeof l === 'string')) throw new Error('bind contextLines must be strings');
    },
  },
];
