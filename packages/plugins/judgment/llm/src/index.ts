import type { JudgmentEngine, JudgmentInput, JudgmentPlugin, JudgmentPrepared, PluginContext } from '@kimbiseo/contracts';

export const manifest: JudgmentPlugin['manifest'] = {
  slot: 'judgment',
  apiVersion: '1.0.0',
  capabilities: { llm: true },
};

/**
 * The prompt of a judgment run, in the fixed order of 4.17.2: identity, common rules, appended instructions, the site prompt, the
 * allowed actions, then the input of this run. The part before the input does not change between runs, so a provider can cache it.
 */
export function buildPrompt(input: JudgmentInput): string {
  const { persona, bundle } = input;
  const { recent, ...rest } = bundle.context;
  const parts = [
    persona.identity,
    persona.rules,
    ...persona.appended,
    persona.sitePrompt,
    `Allowed actions at this site: ${persona.allowedOps.join(', ')}.`,
    'Reply with only one JSON object, no other text: {"summary": string, "actions": [{"op": <one of the allowed actions>, ...the fields of that action}]}. The key of the action name is "op".',
    'Input:',
    // The conversation so far comes before the entries to judge, so the prompt reads in time order.
    JSON.stringify({ site: input.site, ...(recent !== undefined ? { recent } : {}), entries: bundle.entries, ...rest }, null, 1),
  ];
  return parts.filter((p) => p.trim() !== '').join('\n\n');
}

/**
 * The options may name a `model`, an `effort` or `tools` for the run. The core checks them against the profile's guards
 * before anything starts, so a value outside the profile is refused there.
 */
export function create(ctx: Pick<PluginContext, 'options'>): JudgmentEngine {
  const model = typeof ctx.options.model === 'string' && ctx.options.model !== '' ? ctx.options.model : undefined;
  const effort = typeof ctx.options.effort === 'string' && ctx.options.effort !== '' ? ctx.options.effort : undefined;
  const tools = Array.isArray(ctx.options.tools) ? (ctx.options.tools as unknown[]).filter((t): t is string => typeof t === 'string') : undefined;
  return {
    capabilities: { llm: true },
    async prepare(input: JudgmentInput): Promise<JudgmentPrepared> {
      return { kind: 'run', runSpec: { prompt: buildPrompt(input), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(tools ? { tools } : {}) } };
    },
  };
}
