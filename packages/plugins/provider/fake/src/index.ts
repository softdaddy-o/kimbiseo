import { fileURLToPath } from 'node:url';
import type { ErrorClass, ParsedRun, PluginContext, Provider, ProviderPlugin, RunSpec } from '@kimbiseo/contracts';

export const manifest: ProviderPlugin['manifest'] = {
  slot: 'provider',
  apiVersion: '1.0.0',
  capabilities: {
    structuredOutput: 'none',
    sessionId: true,
    resume: false,
    reportsCostUsd: true,
    hooks: 'none',
    enforces: { hooks: false, denyCommands: false, allowTools: false, allowModels: false },
    windows: [],
    context: [],
  },
};

/** Absolute path of the scripted stand-in CLI that ships inside this package. */
export const cliPath: string = fileURLToPath(new URL('../fixtures/cli.mjs', import.meta.url));

interface Line {
  type?: string;
  subtype?: string;
  session_id?: string;
  result?: string;
  is_error?: boolean;
  api_error_status?: number | null;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  modelUsage?: Record<string, unknown>;
  message?: { model?: string };
  model?: string;
}

function parse(stdout: string, stderr: string, exitCode: number): ParsedRun {
  const models = new Set<string>();
  let sessionId: string | undefined;
  let result: Line | undefined;
  for (const raw of stdout.split(/\r?\n/)) {
    if (!raw.trim().startsWith('{')) continue;
    let o: Line;
    try {
      o = JSON.parse(raw) as Line;
    } catch {
      continue;
    }
    if (o.session_id) sessionId = o.session_id;
    if (o.model) models.add(o.model);
    if (o.message?.model) models.add(o.message.model);
    if (o.type === 'result') result = o;
  }
  const out: ParsedRun = { text: '', modelsUsed: [...models], ...(sessionId ? { sessionId } : {}) };
  if (result) {
    out.text = typeof result.result === 'string' ? result.result : '';
    const u = result.usage;
    if (u) {
      out.usage = {
        input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
        cachedInput: u.cache_read_input_tokens ?? 0,
        output: u.output_tokens ?? 0,
        ...(typeof result.total_cost_usd === 'number' ? { costUsd: result.total_cost_usd } : {}),
      };
    }
    if (result.is_error || (result.subtype && result.subtype !== 'success')) {
      out.error = { message: out.text || 'run failed', ...(result.api_error_status ? { status: result.api_error_status } : {}) };
    }
  } else if (exitCode !== 0) {
    out.error = { message: stderr.trim().split(/\r?\n/).pop() || `exit code ${exitCode}` };
  }
  return out;
}

function classifyError(p: ParsedRun, exitCode: number): { class: ErrorClass; retryAfterSec?: number } {
  if (!p.error && exitCode === 0) return { class: 'none' };
  if (p.error?.status === 429 || /rate limit/i.test(p.error?.message ?? '')) return { class: 'rate', retryAfterSec: 60 };
  return { class: 'crash' };
}

/**
 * A provider that runs the scripted stand-in CLI (see fixtures/cli.mjs for the prompt markers).
 * The option `executable` names the program that runs it; it defaults to the current Node runtime.
 * The option `lenient: true` makes it accept guards and context items it does not enforce, like a provider that
 * cannot enforce a profile. It then fails the provider contract on purpose, so it is only for tests of what the core
 * does with a run that used something its profile forbids.
 */
export function create(ctx: Pick<PluginContext, 'id' | 'options'>): Provider {
  const executable = typeof ctx.options.executable === 'string' ? ctx.options.executable : process.execPath;
  const lenient = ctx.options.lenient === true;
  return {
    id: ctx.id,
    capabilities: manifest.capabilities,
    command(spec: RunSpec) {
      // The fake enforces no guard and honours no context item, so it refuses a spec that asks for one.
      if (!lenient) {
        const guarded = Object.entries(spec.guards).find(([, list]) => Array.isArray(list) && list.length > 0);
        if (guarded) throw new Error(`the fake provider cannot enforce ${guarded[0]}`);
        if (spec.instructions !== undefined || Object.values(spec.context ?? {}).some((v) => v !== undefined)) throw new Error('the fake provider does not shape context');
      }
      return { file: executable, args: [cliPath, '--model', spec.model], env: {}, stdin: spec.prompt };
    },
    parse,
    classifyError,
  };
}
