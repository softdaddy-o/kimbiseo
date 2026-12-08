import type { PluginContext, UsageAccountRef, UsagePlugin, UsageReader, UsageReading } from '@kimbiseo/contracts';

export const manifest: UsagePlugin['manifest'] = {
  slot: 'usage',
  apiVersion: '1.0.0',
  capabilities: { providers: ['fake'], windows: ['5h', 'weekly'] },
};

type Scripted = { kind: string; usedPct: number; resetAt?: string | null };

/**
 * The options: `readings` maps an account id to the readings it gets; a kind outside the manifest windows is refused
 * when the reader is created. `failing` lists account ids whose read rejects. An account with no entry gets one reading
 * per window at 10 percent, so the contract cases always check real readings; `readings: {}` with `empty: true` gives none.
 */
export function create(ctx: Pick<PluginContext, 'id' | 'options' | 'clock'>): UsageReader {
  const readings = (ctx.options.readings ?? {}) as Record<string, Scripted[]>;
  const windows = manifest.capabilities.windows;
  for (const list of Object.values(readings)) {
    for (const r of list) if (!windows.includes(r.kind)) throw new Error(`the usage fake has no window ${r.kind}; declared: ${windows.join(', ')}`);
  }
  const failing = new Set(Array.isArray(ctx.options.failing) ? (ctx.options.failing as string[]) : []);
  const empty = ctx.options.empty === true;
  return {
    id: ctx.id,
    async readUsage(account: UsageAccountRef): Promise<UsageReading[]> {
      if (failing.has(account.id)) throw new Error(`cannot measure ${account.id}`);
      const at = ctx.clock.now().toISOString();
      const list: Scripted[] = readings[account.id] ?? (empty ? [] : windows.map((kind) => ({ kind, usedPct: 10 })));
      return list.map((r) => ({ kind: r.kind, usedPct: r.usedPct, resetAt: r.resetAt ?? null, source: 'fake', at }));
    },
  };
}
