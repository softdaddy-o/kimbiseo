import type { PluginContext, UsageAccountRef, UsageReader, UsageReading } from '@kimbiseo/contracts';

export const manifest = {
  slot: 'usage' as const,
  apiVersion: '1.0.0',
  capabilities: { providers: ['fake'], windows: ['5h', 'weekly'] },
};

/**
 * The options: `readings` maps an account id to the readings it gets (`kind`, `usedPct`, optional `resetAt`);
 * `failing` lists account ids whose read rejects. An account with no entry gets no readings.
 */
export function create(ctx: Pick<PluginContext, 'id' | 'options' | 'clock'>): UsageReader {
  const readings = (ctx.options.readings ?? {}) as Record<string, Array<{ kind: string; usedPct: number; resetAt?: string | null }>>;
  const failing = new Set(Array.isArray(ctx.options.failing) ? (ctx.options.failing as string[]) : []);
  return {
    id: ctx.id,
    async readUsage(account: UsageAccountRef): Promise<UsageReading[]> {
      if (failing.has(account.id)) throw new Error(`cannot measure ${account.id}`);
      const at = ctx.clock.now().toISOString();
      return (readings[account.id] ?? []).map((r) => ({ kind: r.kind, usedPct: r.usedPct, resetAt: r.resetAt ?? null, source: 'fake', at }));
    },
  };
}
