import type { ErrorClass, ParsedRun, PluginContext, Provider, ProviderPlugin, RunSpec } from '@kimbiseo/contracts';

export const manifest: ProviderPlugin['manifest'] = {
  slot: 'provider',
  apiVersion: '1.0.0',
  capabilities: {
    // The first slice does not request schema-validated output; the final answer is plain text.
    structuredOutput: 'none',
    sessionId: true,
    resume: true,
    reportsCostUsd: true,
    hooks: 'command',
    // The user's own settings and hooks stay active, so no guard is enforced by this plugin yet.
    enforces: { hooks: false, denyCommands: false, allowTools: false, allowModels: false },
    windows: ['5h', 'weekly'],
  },
};

export interface ClaudeOptions {
  /** Executable to run. Defaults to the Claude Code CLI on PATH. */
  executable?: string;
  /** Arguments placed before the provider arguments (lets tests run a script through a runtime). */
  prefixArgs?: string[];
}

interface StreamLine {
  type?: string;
  subtype?: string;
  model?: string;
  session_id?: string;
  message?: { model?: string };
  result?: string;
  is_error?: boolean;
  api_error_status?: number | null;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  modelUsage?: Record<string, unknown>;
}

export function parseStream(stdout: string, stderr: string, exitCode: number): ParsedRun {
  let sessionId: string | undefined;
  const models = new Set<string>();
  let result: StreamLine | undefined;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let obj: StreamLine;
    try {
      obj = JSON.parse(line) as StreamLine;
    } catch {
      continue;
    }
    if (obj.session_id) sessionId = obj.session_id;
    if (obj.type === 'system' && obj.model) models.add(obj.model);
    if (obj.type === 'assistant' && obj.message?.model) models.add(obj.message.model);
    if (obj.type === 'result') result = obj;
  }
  if (result?.modelUsage) for (const m of Object.keys(result.modelUsage)) models.add(m);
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
      out.error = { message: out.text || `run ended with ${result.subtype ?? 'error'}`, ...(result.api_error_status ? { status: result.api_error_status } : {}) };
    }
  } else if (exitCode !== 0) {
    out.error = { message: stderr.trim().split(/\r?\n/).pop() || `exit code ${exitCode}` };
  }
  return out;
}

export function classify(p: ParsedRun, exitCode: number): { class: ErrorClass; retryAfterSec?: number } {
  const msg = p.error?.message ?? '';
  const status = p.error?.status;
  if (!p.error && exitCode === 0) return { class: 'none' };
  if (/usage limit|quota|credit balance|billing/i.test(msg)) return { class: 'quota' };
  if (status === 429 || /rate.?limit|too many requests/i.test(msg)) return { class: 'rate', retryAfterSec: 60 };
  if (status === 401 || status === 403 || /not logged in|please run \/login|authenticat|invalid api key|oauth/i.test(msg)) return { class: 'auth' };
  if ((status && status >= 500) || /overloaded|temporarily unavailable|internal server error/i.test(msg)) return { class: 'api' };
  return { class: 'crash' };
}

export function create(ctx: PluginContext): Provider {
  const options = ctx.options as ClaudeOptions;
  return {
    id: ctx.id,
    capabilities: manifest.capabilities,
    command(spec: RunSpec) {
      const g = spec.guards;
      if (g.hooks.length || g.allowTools.length || g.denyCommands.length || g.allowModels.length) {
        throw new Error('this provider cannot enforce guards yet; refusing to run a profile that requires them');
      }
      const args = [
        ...(options.prefixArgs ?? []),
        '-p',
        '--output-format',
        'stream-json',
        '--verbose',
        '--model',
        spec.model,
        '--no-session-persistence',
        '--tools',
        '',
        '--disable-slash-commands',
      ];
      if (spec.effort) args.push('--effort', spec.effort);
      if (spec.resumeSessionId) args.push('--resume', spec.resumeSessionId);
      return { file: options.executable ?? 'claude', args, env: {}, stdin: spec.prompt };
    },
    parse: parseStream,
    classifyError: classify,
  };
}
