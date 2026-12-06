import { z } from 'zod';
import type { PluginContext, UsageManifestSchema } from './provider.js';

// ---- Usage reading slot: how full is an account window (core 4.15.16) -------------------------------

/** One measurement of one account window. */
export const UsageReading = z.object({
  /** Window kind, a name the provider plugin declares in its manifest (opaque to the core). */
  kind: z.string().min(1),
  usedPct: z.number().min(0).max(100),
  resetAt: z.string().nullable(),
  /** Who measured it (opaque). Part of the key of the stored row. */
  source: z.string().min(1),
  /** When it was measured. */
  at: z.string(),
});
export type UsageReading = z.infer<typeof UsageReading>;

/** What a reader is told about the account it reads. */
export interface UsageAccountRef {
  id: string;
  provider: string;
  /** The account's `usage.options` setting. */
  options: Record<string, unknown>;
}

export interface UsageReader {
  /** Opaque plugin id chosen in the plugin list. */
  id: string;
  /** Reads the windows of one account. A failure rejects; the caller treats it as "cannot measure". */
  readUsage(account: UsageAccountRef): Promise<UsageReading[]>;
}

export interface UsagePlugin {
  manifest: z.infer<typeof UsageManifestSchema>;
  create(ctx: PluginContext): Promise<UsageReader> | UsageReader;
}

export interface UsageCatalogEntry {
  id: string;
  providers: string[];
  windows: string[];
}

/** Looks up a loaded usage reader by its plugin id. */
export interface UsageLookup {
  get(id: string): UsageReader | undefined;
  list(): UsageCatalogEntry[];
}

/**
 * Which readers may serve an account, in order. One rule, used by `tokens` for every account:
 * a reader named in the account's settings is the only candidate; otherwise the readers whose manifest lists
 * the account's provider, in id order.
 */
export function usageCandidates(account: { provider: string; reader?: string | undefined }, catalog: UsageCatalogEntry[]): string[] {
  if (account.reader) return catalog.some((c) => c.id === account.reader) ? [account.reader] : [];
  return catalog
    .filter((c) => c.providers.includes(account.provider))
    .map((c) => c.id)
    .sort();
}
