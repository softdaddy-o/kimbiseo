import type { ContextItem, ErrorClass, ParsedRun, PluginContext, Provider, ProviderCapabilities, ProviderPlugin, RunSpec } from '@kimbiseo/contracts';
import { extractJson } from '@kimbiseo/contracts';

/** The most this plugin can do. An instance without a lean home declares fewer context items (see `create`). */
export const manifest: ProviderPlugin['manifest'] = {
  slot: 'provider',
  apiVersion: '1.0.0',
  capabilities: {
    // The answer is checked by the core against the schema, with one re-request (the provider's own schema flag needs a file).
    structuredOutput: 'validated',
    sessionId: true,
    resume: true,
    reportsCostUsd: false,
    // The CLI has a hook feature, but this plugin does not inject or verify hooks.
    hooks: 'none',
    // Forbidden commands and tool lists are only approximated by the sandbox, so they are not declared as enforced.
    enforces: { hooks: false, denyCommands: false, allowTools: false, allowModels: false },
    windows: ['5h', 'weekly'],
    context: ['settings', 'tools', 'skills', 'mcp', 'instructions'],
    // The read-only sandbox of a judgment run stops writing; the shell in it can still read files.
    judgmentReadsFiles: true,
  },
};

export interface CodexOptions {
  /** Executable to run. Defaults to `codex` on PATH. On Windows an npm install is a batch file, so give `node` here. */
  executable?: string;
  /** Arguments placed before the provider arguments (for example the path of the CLI script when `executable` is `node`). */
  prefixArgs?: string[];
  /**
   * A dedicated CODEX_HOME holding the login and a lean configuration (no MCP servers, no user instructions, no skills).
   * Without it this plugin cannot shrink the start context, and it says so in its capabilities.
   */
  leanHome?: string;
}

interface Event {
  type?: string;
  thread_id?: string;
  message?: string;
  error?: { message?: string };
  item?: { type?: string; text?: string; message?: string };
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
}

export function parseEvents(stdout: string, stderr: string, exitCode: number): ParsedRun {
  let sessionId: string | undefined;
  let text = '';
  let usage: ParsedRun['usage'];
  let error: ParsedRun['error'];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let e: Event;
    try {
      e = JSON.parse(line) as Event;
    } catch {
      continue;
    }
    if (e.type === 'thread.started' && e.thread_id) sessionId = e.thread_id;
    else if (e.type === 'item.completed' && e.item?.type === 'agent_message' && typeof e.item.text === 'string') text = e.item.text;
    else if (e.type === 'turn.completed' && e.usage) {
      const cached = e.usage.cached_input_tokens ?? 0;
      // The CLI counts cached tokens inside input_tokens; KimBiseo keeps them apart.
      usage = { input: Math.max(0, (e.usage.input_tokens ?? 0) - cached), cachedInput: cached, output: e.usage.output_tokens ?? 0 };
    } else if (e.type === 'turn.failed') error = { message: e.error?.message ?? 'turn failed' };
    else if (e.type === 'error' && !error) error = { message: e.message ?? 'error' };
  }
  const out: ParsedRun = { text, modelsUsed: [], ...(sessionId ? { sessionId } : {}), ...(usage ? { usage } : {}) };
  const structured = text ? extractJson(text) : undefined;
  if (structured !== undefined) out.structured = structured;
  if (error) {
    const status = /\b(4\d\d|5\d\d)\b/.exec(error.message)?.[1];
    out.error = { message: error.message, ...(status ? { status: Number(status) } : {}) };
  } else if (exitCode !== 0) out.error = { message: stderr.trim().split(/\r?\n/).pop() || `exit code ${exitCode}` };
  return out;
}

export function classify(p: ParsedRun, exitCode: number): { class: ErrorClass; retryAfterSec?: number } {
  const msg = p.error?.message ?? '';
  if (!p.error && exitCode === 0) return { class: 'none' };
  if (/usage limit|quota|credits?|billing/i.test(msg)) return { class: 'quota' };
  if (p.error?.status === 429 || /rate.?limit|too many requests/i.test(msg)) return { class: 'rate', retryAfterSec: 60 };
  if (p.error?.status === 401 || /not logged in|unauthorized|authenticat|login/i.test(msg)) return { class: 'auth' };
  if ((p.error?.status && p.error.status >= 500) || /overloaded|unavailable|internal server error/i.test(msg)) return { class: 'api' };
  return { class: 'crash' };
}

const LEAN_ITEMS: ContextItem[] = ['settings', 'mcp', 'instructions'];

/** Converts a run spec into Codex arguments and environment. Refuses (throws) when a profile item cannot be honoured. */
export function buildCommand(spec: RunSpec, options: CodexOptions): { args: string[]; env: Record<string, string> } {
  const c = spec.context ?? {};
  const g = spec.guards;
  if (g.hooks.length || g.allowTools.length || g.denyCommands.length || g.allowModels.length) {
    throw new Error('refused: this provider cannot enforce guards; it only approximates them with the sandbox');
  }
  if (Array.isArray(spec.instructions)) throw new Error('refused: this provider cannot select individual instruction files');
  if (c.bare || c.systemAppend) throw new Error('refused: this provider cannot change that start-context item');
  const needsLean = c.mcp === 'none' || c.settings !== undefined || spec.instructions === 'none';
  if (needsLean && !options.leanHome) throw new Error('refused: a lean start context needs the leanHome option (a dedicated CODEX_HOME)');

  const readOnly = spec.role === 'judgment' || (c.tools !== undefined && c.tools.length === 0);
  const sub = spec.resumeSessionId ? ['exec', 'resume', spec.resumeSessionId] : ['exec'];
  const args = [...sub, '--json', '--skip-git-repo-check', '--sandbox', readOnly ? 'read-only' : 'workspace-write'];
  if (spec.model && spec.model !== 'default') args.push('--model', spec.model);
  if (spec.effort && !/^[A-Za-z0-9_-]+$/.test(spec.effort)) throw new Error(`effort ${spec.effort} is not a plain word`);
  if (spec.effort) args.push('-c', `model_reasoning_effort="${spec.effort}"`);
  if (spec.instructions === 'none') args.push('-c', 'project_doc_max_bytes=0');
  args.push('-');
  return { args, env: needsLean && options.leanHome ? { CODEX_HOME: options.leanHome } : {} };
}

export function create(ctx: PluginContext): Provider {
  const options = ctx.options as CodexOptions;
  const capabilities: ProviderCapabilities = {
    ...manifest.capabilities,
    context: manifest.capabilities.context.filter((i) => options.leanHome || !LEAN_ITEMS.includes(i)),
  };
  return {
    id: ctx.id,
    capabilities,
    command(spec: RunSpec) {
      const { args, env } = buildCommand(spec, options);
      return { file: options.executable ?? 'codex', args: [...(options.prefixArgs ?? []), ...args], env, stdin: spec.prompt };
    },
    parse: parseEvents,
    classifyError: classify,
  };
}
