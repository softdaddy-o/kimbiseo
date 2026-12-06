import { z } from 'zod';
import type { PluginContext } from './provider.js';

// ---- The `policy` slot (core 4.15.4) -------------------------------------------------------------

export const PolicyVerdict = z.enum(['allow', 'deny', 'ask']);
export type PolicyVerdict = z.infer<typeof PolicyVerdict>;

/** The strictest verdict wins: deny over ask over allow. */
export const VERDICT_ORDER: Record<PolicyVerdict, number> = { allow: 0, ask: 1, deny: 2 };

export interface PolicyAction {
  /** `command`, `tracker.write`, `artifact.publish`, or a kind a pack adds. */
  kind: string;
  payload: unknown;
}

export interface PolicyContext {
  taskId?: string;
  runId?: string;
  actor: string;
  /** The answer to an earlier `ask` of the same key (the next run of the same action sees it). */
  answer?: unknown;
}

export const PolicyResultSchema = z
  .object({
    verdict: PolicyVerdict,
    reason: z.string(),
    key: z.string().optional(),
    rewrite: z.unknown().optional(),
  })
  .refine((r) => r.rewrite === undefined || r.verdict === 'allow', { message: 'rewrite is allowed only with allow' });
export type PolicyResult = z.infer<typeof PolicyResultSchema>;

export interface PolicyPlugin {
  /** The action kinds this plugin decides. */
  actions: string[];
  /** Those among `actions` that cannot be undone. On a plugin error or timeout they take the `ask` path. */
  irreversible: string[];
  check(action: PolicyAction, ctx: PolicyContext): Promise<PolicyResult>;
}

export const PolicyManifestSchema = z.object({
  slot: z.literal('policy'),
  apiVersion: z.string(),
  capabilities: z.object({ actions: z.array(z.string()), irreversible: z.array(z.string()) }),
});

export interface PolicyPluginModule {
  manifest: z.infer<typeof PolicyManifestSchema>;
  create(ctx: PluginContext): Promise<PolicyPlugin> | PolicyPlugin;
}

export interface PolicyCatalogEntry {
  id: string;
  capabilities: z.infer<typeof PolicyManifestSchema>['capabilities'];
}

/** The loaded policy plugins, in the order they are asked. */
export interface PolicyLookup {
  get(id: string): PolicyPlugin | undefined;
  list(): PolicyCatalogEntry[];
  /** The loaded plugins themselves, in the order of `list`. */
  plugins(): PolicyPlugin[];
}

/** What a call site gets from the policy engine. `fallback` is true when a plugin error or timeout (or no plugin) decided it. */
export interface PolicyDecision extends PolicyResult {
  source: 'plugin' | 'builtin' | 'none';
  fallback: boolean;
  /** The payload to use when the verdict is `allow` (the original, or the plugin's rewrite chain). */
  payload: unknown;
}

/** What `tracker` and `sessions` call just before an action. The engine in `core/policy` implements it. */
export interface PolicyGate {
  decide(action: PolicyAction, ctx: PolicyContext): Promise<PolicyDecision>;
}
