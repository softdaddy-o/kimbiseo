import type { JudgmentEngine, JudgmentInput, JudgmentPlugin, JudgmentPrepared, PluginContext } from '@kimbiseo/contracts';

export const manifest: JudgmentPlugin['manifest'] = {
  slot: 'judgment',
  apiVersion: '1.0.0',
  capabilities: { llm: false },
};

/** One scripted answer. */
export type Step =
  /** Answers with these actions. */
  | { result: { summary?: string; actions: Array<Record<string, unknown> & { op: string }> } }
  /** Rejects with this message, like an engine whose model could not be reached. */
  | { fail: string }
  /** Never answers, like a stuck engine. */
  | { hang: true };

/**
 * The options: `script` is a list of steps used one per call, in order; the last step repeats. Without a script the engine
 * answers every call with an empty result, which is what the contract tests need.
 */
export function create(ctx: Pick<PluginContext, 'options'>): JudgmentEngine & { calls: JudgmentInput[] } {
  const script = Array.isArray(ctx.options.script) ? (ctx.options.script as Step[]) : [{ result: { actions: [] } }];
  let n = 0;
  const calls: JudgmentInput[] = [];
  return {
    capabilities: { llm: false },
    calls,
    async prepare(input: JudgmentInput): Promise<JudgmentPrepared> {
      calls.push(input);
      const step = script[Math.min(n, script.length - 1)] as Step;
      n += 1;
      if ('fail' in step) throw new Error(step.fail);
      if ('hang' in step) return new Promise<JudgmentPrepared>(() => undefined);
      return { kind: 'result', result: { summary: step.result.summary ?? 'scripted', actions: step.result.actions } };
    },
  };
}
