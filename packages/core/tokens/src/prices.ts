import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { FORMAT_VERSIONS } from '@kimbiseo/contracts';

/** USD per million tokens for the models whose name starts with `match`. The longest matching `match` wins. */
export const PriceEntry = z.object({
  match: z.string().min(1),
  input: z.number().min(0),
  cachedInput: z.number().min(0),
  output: z.number().min(0),
});

export const PriceTableSchema = z.object({
  schemaVersion: z.literal(FORMAT_VERSIONS.config),
  unit: z.string().optional(),
  note: z.string().optional(),
  models: z.array(PriceEntry).default([]),
});
export type PriceTable = z.output<typeof PriceTableSchema>;

/** The price table that ships with this package (a data file). */
export function defaultPrices(): PriceTable {
  return PriceTableSchema.parse(JSON.parse(readFileSync(new URL('../prices.default.json', import.meta.url), 'utf8')));
}

/** Entries of `over` replace entries of `base` with the same `match`; the rest are added. */
export function overlayPrices(base: PriceTable, over: PriceTable): PriceTable {
  const byMatch = new Map(base.models.map((m) => [m.match, m] as const));
  for (const m of over.models) byMatch.set(m.match, m);
  return { ...base, models: [...byMatch.values()] };
}

/** The cost of one run in USD, or null when the model has no price. */
export function priceUsage(table: PriceTable, model: string, u: { input: number; cachedInput: number; output: number }): number | null {
  let best: z.output<typeof PriceEntry> | undefined;
  for (const e of table.models) if (model.startsWith(e.match) && (!best || e.match.length > best.match.length)) best = e;
  if (!best) return null;
  return (u.input * best.input + u.cachedInput * best.cachedInput + u.output * best.output) / 1_000_000;
}
