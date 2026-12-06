import { z } from 'zod';

// ---- Allowed models with scope and period (core 4.15.6) ---------------------------------------------

const isoTime = z.string().refine((s) => !Number.isNaN(Date.parse(s)), { message: 'must be a time like 2030-01-01T00:00:00Z' });

export const ModelPermission = z
  .object({
    model: z.string().min(1),
    scope: z.object({ task: z.string().optional(), project: z.string().optional() }).optional(),
    from: isoTime.optional(),
    to: isoTime.optional(),
  })
  .refine((e) => !(e.from && e.to) || Date.parse(e.from) < Date.parse(e.to), { message: '`from` must be before `to`' });
export type ModelPermission = z.infer<typeof ModelPermission>;

export type ModelDecisionReason = 'unrestricted' | 'allowed' | 'not-listed' | 'out-of-scope' | 'not-yet' | 'expired';

export interface ModelDecision {
  allowed: boolean;
  reason: ModelDecisionReason;
  /** When a matching permission starts, if one starts later. */
  retryAt: string | null;
}

export interface ModelContext {
  model: string;
  now: Date;
  task?: string | null | undefined;
  project?: string | null | undefined;
}

/**
 * The one decision function shared by `tokens.reserve` (before a run) and the check of the models a run really used.
 * No list (or an empty one) means no restriction. Otherwise the model needs an entry that matches the scope and whose
 * period holds now: `from` is included, `to` is not.
 */
export function evaluateModelPermission(entries: readonly ModelPermission[] | undefined, ctx: ModelContext): ModelDecision {
  if (!entries || entries.length === 0) return { allowed: true, reason: 'unrestricted', retryAt: null };
  const now = ctx.now.getTime();
  const own = entries.filter((e) => e.model === ctx.model);
  if (own.length === 0) return { allowed: false, reason: 'not-listed', retryAt: null };
  let notYet: string | null = null;
  let expired = false;
  let scoped = false;
  for (const e of own) {
    if (e.scope?.task !== undefined && e.scope.task !== ctx.task) continue;
    if (e.scope?.project !== undefined && e.scope.project !== ctx.project) continue;
    scoped = true;
    if (e.from && Date.parse(e.from) > now) {
      if (notYet === null || Date.parse(e.from) < Date.parse(notYet)) notYet = e.from;
      continue;
    }
    if (e.to && Date.parse(e.to) <= now) {
      expired = true;
      continue;
    }
    return { allowed: true, reason: 'allowed', retryAt: null };
  }
  if (notYet) return { allowed: false, reason: 'not-yet', retryAt: notYet };
  if (expired) return { allowed: false, reason: 'expired', retryAt: null };
  return { allowed: false, reason: scoped ? 'not-listed' : 'out-of-scope', retryAt: null };
}
