import { z } from 'zod';
import { FORMAT_VERSIONS } from './version.js';

// ---- Settings file accounts/*.json (core 4.7, 4.15.16) ---------------------------------------------

export const WindowConfig = z.object({
  /** How many tokens fill the whole window. Needed to turn an estimate into a percentage. */
  capacityTokens: z.number().int().positive(),
});

export const AccountConfig = z.object({
  id: z.string().min(1),
  /** Provider plugin id (opaque). */
  provider: z.string().min(1),
  enabled: z.boolean().default(true),
  /** Windows the decision looks at, by kind. */
  windows: z.record(z.string().min(1), WindowConfig).default({}),
  /** The highest percent of a window KimBiseo may push the account to, its own reservations included. */
  ceilingPct: z.number().min(0).max(100).default(100),
  /** A measurement older than this is not used. */
  staleAfterSec: z.number().int().positive().default(900),
  reservationTtlSec: z.number().int().positive().default(3600),
  usage: z
    .object({
      /** Plugin id of the reader that serves this account. Without it the provider's readers are candidates. */
      reader: z.string().min(1).optional(),
      timeoutSec: z.number().int().positive().default(10),
      options: z.record(z.string(), z.unknown()).default({}),
    })
    .prefault({}),
});
export type AccountConfig = z.output<typeof AccountConfig>;

export const AccountsFileSchema = z.object({
  schemaVersion: z.literal(FORMAT_VERSIONS.config),
  accounts: z.array(AccountConfig).default([]),
});
export type AccountsFile = z.output<typeof AccountsFileSchema>;
