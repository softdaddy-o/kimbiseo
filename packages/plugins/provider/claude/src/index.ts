import type { ErrorClass, ParsedRun, PluginContext, Provider, ProviderPlugin, RunSpec } from '@kimbiseo/contracts';
import { modelAllowed } from '@kimbiseo/contracts';

export const manifest: ProviderPlugin['manifest'] = {
  slot: 'provider',
  apiVersion: '1.0.0',
  capabilities: {
    // The final answer is plain text; schema-validated output is not requested yet.
    structuredOutput: 'none',
    sessionId: true,
    resume: true,
    reportsCostUsd: true,
    hooks: 'command',
    // hooks: the run reports which hooks it loaded (`system/hook_started`), so a missing guard hook is detected.
    // allowTools and denyCommands are passed as `--tools` and `--disallowedTools`. allowModels is checked before
    // the run (the `--model` argument) and after it (the models that appeared in the output).
    enforces: { hooks: true, denyCommands: true, allowTools: true, allowModels: true },
    windows: ['5h', 'weekly'],
    context: ['settings', 'tools', 'mcp', 'skills', 'systemAppend', 'instructions', 'bare'],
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
  hook_name?: string;
  tools?: string[];
  mcp_servers?: Array<{ name?: string }>;
  message?: { model?: string; content?: Array<{ type?: string; text?: string }> | string };
  result?: string;
  is_error?: boolean;
  api_error_status?: number | null;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  modelUsage?: Record<string, unknown>;
}

/** True when the text is only a leftover tool-call markup tag (for example "<invoke:Bash>"). Empty text is not a fragment. */
export function isToolCallFragment(text: string): boolean {
  return /^<\/?(?:antml:)?(?:function_calls|invoke|parameter)(?:[:\s][^<>]*)?>?$/i.test(text.trim());
}

/** The text of one assistant event, and whether it holds a tool call. */
function assistantParts(obj: StreamLine): { text: string; toolUse: boolean } {
  const c = obj.message?.content;
  if (typeof c === 'string') return { text: c, toolUse: false };
  if (!Array.isArray(c)) return { text: '', toolUse: false };
  return {
    text: c.filter((x) => x.type === 'text' && typeof x.text === 'string').map((x) => x.text as string).join(''),
    toolUse: c.some((x) => x.type === 'tool_use'),
  };
}

export function parseStream(stdout: string, stderr: string, exitCode: number): ParsedRun {
  let sessionId: string | undefined;
  const models = new Set<string>();
  const hooks = new Set<string>();
  let tools: string[] | undefined;
  let mcp: string[] | undefined;
  let result: StreamLine | undefined;
  let lastAnswer: string | undefined;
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
    if (obj.type === 'system' && obj.subtype === 'init') {
      if (Array.isArray(obj.tools)) tools = obj.tools;
      if (Array.isArray(obj.mcp_servers)) mcp = obj.mcp_servers.map((m) => m.name ?? '').filter(Boolean);
    }
    if (obj.type === 'system' && obj.subtype === 'hook_started' && obj.hook_name) hooks.add(obj.hook_name);
    if (obj.type === 'assistant' && obj.message?.model) models.add(obj.message.model);
    if (obj.type === 'assistant') {
      // Only text after the last tool call can be the final answer; a fragment is never one.
      const part = assistantParts(obj);
      if (part.toolUse) lastAnswer = undefined;
      else if (part.text.trim() !== '' && !isToolCallFragment(part.text)) lastAnswer = part.text;
    }
    if (obj.type === 'result') result = obj;
  }
  if (result?.modelUsage) for (const m of Object.keys(result.modelUsage)) models.add(m);
  const out: ParsedRun = { text: '', modelsUsed: [...models], ...(sessionId ? { sessionId } : {}) };
  // The init event is only reported by a run that got as far as starting; without it nothing is claimed about what loaded.
  if (tools || mcp) out.loaded = { hooks: [...hooks], tools: tools ?? [], mcp: mcp ?? [] };
  if (result) {
    out.text = typeof result.result === 'string' ? result.result : '';
    // The result field can carry a tool-call fragment instead of the answer; the last assistant message without a tool call is the answer.
    if (!result.is_error && lastAnswer && isToolCallFragment(out.text)) out.text = lastAnswer;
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

const EMPTY_MCP = '{"mcpServers":{}}';

/** Converts a run spec into Claude Code arguments. Refuses (throws) when a guard would be dropped by a shrinking item. */
export function buildArgs(spec: RunSpec): string[] {
  const g = spec.guards;
  const c = spec.context ?? {};
  if (c.bare && g.hooks.length) {
    throw new Error('refused: --bare reads no hooks, so it cannot be used with a profile that has a hook guard');
  }
  if (g.allowModels.length && !modelAllowed(spec.model, g.allowModels)) {
    throw new Error(`refused: model ${spec.model} is not in the allowed model list`);
  }
  if (Array.isArray(spec.instructions)) throw new Error('refused: this provider cannot select individual instruction files; use inherit or none');
  if (Array.isArray(c.skills)) throw new Error('refused: this provider cannot select individual skills; use none');
  if (c.settings && c.settings.length === 0) throw new Error('refused: settings sources cannot all be turned off here; use bare for that');
  if (spec.instructions === 'none' && c.settings?.includes('project')) throw new Error('refused: instructions none conflicts with the project settings source');

  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', spec.model, '--no-session-persistence'];
  if (c.bare) args.push('--bare');
  // Tools: an allow list from the guards wins over the profile list; with neither, the provider default applies.
  const tools = g.allowTools.length ? g.allowTools : c.tools;
  if (tools) args.push('--tools', tools.join(','));
  if (g.denyCommands.length) args.push('--disallowedTools', ...g.denyCommands);
  if (c.skills === 'none') args.push('--disable-slash-commands');
  // Measured: `--setting-sources user` drops the project instructions (CLAUDE.md) and the project settings.
  const sources = c.settings ?? (spec.instructions === 'none' ? ['user'] : undefined);
  if (sources) args.push('--setting-sources', sources.join(','));
  if (c.mcp === 'none') args.push('--strict-mcp-config', '--mcp-config', EMPTY_MCP);
  else if (c.mcp) args.push('--strict-mcp-config', '--mcp-config', c.mcp);
  if (c.systemAppend) args.push('--append-system-prompt-file', c.systemAppend);
  if (spec.effort) args.push('--effort', spec.effort);
  if (spec.resumeSessionId) args.push('--resume', spec.resumeSessionId);
  return args;
}

export function create(ctx: PluginContext): Provider {
  const options = ctx.options as ClaudeOptions;
  return {
    id: ctx.id,
    capabilities: manifest.capabilities,
    command(spec: RunSpec) {
      return { file: options.executable ?? 'claude', args: [...(options.prefixArgs ?? []), ...buildArgs(spec)], env: {}, stdin: spec.prompt };
    },
    parse: parseStream,
    classifyError: classify,
  };
}
