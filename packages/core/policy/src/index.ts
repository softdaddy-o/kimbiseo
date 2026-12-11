import { createHash } from 'node:crypto';
import type { Clock, Logger, PolicyAction, PolicyContext, PolicyDecision, PolicyGate, PolicyPlugin, PolicyResult, PolicyVerdict, TraceInput } from '@kimbiseo/contracts';
import { IRREVERSIBLE_COMMANDS, PolicyResultSchema, VERDICT_ORDER, matchIrreversible, nullLogger, systemClock } from '@kimbiseo/contracts';

// The policy slot (core 4.15.4). The engine is a library the call sites share (`hookd` and `sessions` for `command`,
// `tracker` for `tracker.write`, artifact publishing). It owns no storage: a held write is the call site's record.

// ---- Built-in irreversible patterns (data) -------------------------------------------------------------

// The list is kept in contracts (one source of truth) because provider guard hooks use it too.
export type { IrreversiblePattern } from '@kimbiseo/contracts';
export { matchIrreversible } from '@kimbiseo/contracts';
/** What is blocked when no plugin can decide: actions that cannot be undone. */
export const BUILTIN_IRREVERSIBLE = IRREVERSIBLE_COMMANDS;

/** The text of a `command` action: the payload as a string, or its `command` field. */
export function commandText(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (payload && typeof payload === 'object') {
    const c = (payload as { command?: unknown }).command;
    if (typeof c === 'string') return c;
  }
  return '';
}

// ---- The engine ------------------------------------------------------------------------------------------

export interface PolicyEngineOptions {
  /** The loaded policy plugins, in the order they are asked. Looked up at every decision. */
  plugins: () => PolicyPlugin[];
  clock?: Clock;
  logger?: Logger;
  /** A plugin that does not answer in this time counts as failed. */
  timeoutMs?: number;
  /** Receives the `policy` events (`policy.verdict` for deny and ask, `policy.fallback` when a plugin failed or none decided). */
  record?: (t: TraceInput) => void | Promise<void>;
}

class PolicyTimeout extends Error {
  override name = 'PolicyTimeout';
}

/** The hash that stands for a payload in a policy event (the content itself is never recorded). */
const digest = (v: unknown): string => createHash('sha256').update(JSON.stringify(v) ?? 'null').digest('hex').slice(0, 16);

async function within<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new PolicyTimeout(`the policy plugin did not answer in ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([p, limit]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function createPolicyEngine(opts: PolicyEngineOptions): PolicyGate {
  void (opts.clock ?? systemClock);
  const logger = opts.logger ?? nullLogger;
  const timeoutMs = opts.timeoutMs ?? 5_000;

  const record = async (t: Omit<TraceInput, 'component' | 'actor'>, actor: string): Promise<void> => {
    try {
      await opts.record?.({ component: 'policy', actor, ...t });
    } catch {
      // Recording must never stop a decision.
    }
  };

  return {
    async decide(action: PolicyAction, ctx: PolicyContext): Promise<PolicyDecision> {
      const handlers = opts.plugins().filter((p) => p.actions.includes(action.kind));
      let verdict: PolicyVerdict = 'allow';
      let reason = handlers.length === 0 ? 'no policy plugin decides this action' : 'allowed';
      let key: string | undefined;
      let payload: unknown = action.payload;
      let source: PolicyDecision['source'] = handlers.length === 0 ? 'none' : 'plugin';
      let failed = false;

      for (const p of handlers) {
        let result: PolicyResult;
        try {
          result = PolicyResultSchema.parse(await within(p.check({ kind: action.kind, payload }, ctx), timeoutMs));
        } catch (e) {
          failed = true;
          const irreversible = p.irreversible.includes(action.kind);
          logger.warn('policy plugin failed', { action: action.kind, error: (e as Error).message });
          await record({ kind: 'failure', name: 'policy.fallback', taskId: ctx.taskId ?? null, runId: ctx.runId ?? null, reason: 'plugin-error', inputs: { action: action.kind, irreversible }, outcome: irreversible ? 'ask' : 'pass', error: { class: 'plugin', message: String((e as Error).message).slice(0, 300) } }, ctx.actor);
          if (irreversible) {
            // A built-in pattern cannot replace a state-dependent decision, so the person is asked (a pattern hit below still denies).
            if (VERDICT_ORDER.ask > VERDICT_ORDER[verdict]) {
              verdict = 'ask';
              reason = 'the policy plugin failed on an irreversible action';
            }
          }
          continue;
        }
        if (VERDICT_ORDER[result.verdict] > VERDICT_ORDER[verdict] || (result.verdict === verdict && verdict !== 'allow')) {
          verdict = result.verdict;
          reason = result.reason;
          key = result.key ?? key;
        } else if (verdict === 'allow' && result.verdict === 'allow') {
          reason = result.reason;
        }
        if (result.verdict === 'allow' && result.rewrite !== undefined && action.kind !== 'command') {
          await record({ kind: 'decision', name: 'policy.rewrite', taskId: ctx.taskId ?? null, runId: ctx.runId ?? null, reason: 'plugin-rewrite', inputs: { action: action.kind, originalHash: digest(payload), changedHash: digest(result.rewrite) }, outcome: 'rewritten' }, ctx.actor);
          payload = result.rewrite;
        }
      }

      // Built-in patterns block when no plugin could decide (none loaded, or one failed). A hit denies, which is stricter than the ask of a failed irreversible plugin.
      if (action.kind === 'command' && verdict !== 'deny' && (handlers.length === 0 || failed)) {
        const hit = matchIrreversible(commandText(action.payload));
        if (hit) {
          verdict = 'deny';
          reason = `${hit.id}: ${hit.reason}`;
          source = 'builtin';
        }
      }

      if (verdict !== 'allow') {
        await record({ kind: 'decision', name: 'policy.verdict', taskId: ctx.taskId ?? null, runId: ctx.runId ?? null, reason: source === 'builtin' ? 'builtin-pattern' : 'plugin-verdict', inputs: { action: action.kind, verdict, key: key ?? null }, outcome: verdict }, ctx.actor);
      }
      const fallback = handlers.length === 0 || failed;
      const out: PolicyDecision = { verdict, reason, source, fallback, payload };
      if (key !== undefined) out.key = key;
      return out;
    },
  };
}
