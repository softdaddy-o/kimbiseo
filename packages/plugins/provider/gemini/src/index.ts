import type { ErrorClass, ParsedRun, PluginContext, Provider, ProviderPlugin, RunSpec } from '@kimbiseo/contracts';
import { extractJson, modelAllowed } from '@kimbiseo/contracts';

export const manifest: ProviderPlugin['manifest'] = {
  slot: 'provider',
  apiVersion: '1.0.0',
  capabilities: {
    // `stream-json` gives text and statistics; the core validates the answer against the schema and re-requests once.
    structuredOutput: 'validated',
    // The session id appears only in the `init` event of `stream-json`, not in `-o json`.
    sessionId: true,
    resume: true,
    reportsCostUsd: false,
    // The CLI has command hooks, but this plugin does not inject or verify them.
    hooks: 'none',
    // The models that ran are reported in the final statistics, so the post-run model check works.
    enforces: { hooks: false, denyCommands: false, allowTools: false, allowModels: true },
    windows: ['daily'],
    // `-e none` turns extensions (and with them skills) off, and an empty MCP allow list turns MCP servers off.
    context: ['tools', 'skills', 'mcp'],
  },
};

export interface GeminiOptions {
  /** Executable to run. Defaults to `gemini` on PATH. On Windows an npm install is a batch file, so give `node` here. */
  executable?: string;
  /** Arguments placed before the provider arguments (for example the path of the CLI script when `executable` is `node`). */
  prefixArgs?: string[];
}

interface Event {
  type?: string;
  session_id?: string;
  model?: string;
  role?: string;
  content?: string;
  status?: string;
  message?: string;
  error?: { type?: string; message?: string };
  stats?: {
    input_tokens?: number;
    output_tokens?: number;
    cached?: number;
    models?: Record<string, unknown>;
  };
}

/** A stack trace ends in frames; the line that names the failure is the last non-frame line that mentions an error. */
function errorLine(stderr: string): string {
  const lines = stderr.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('at '));
  return [...lines].reverse().find((l) => /error/i.test(l)) ?? lines.at(-1) ?? '';
}

export function parseStream(stdout: string, stderr: string, exitCode: number): ParsedRun {
  let sessionId: string | undefined;
  let text = '';
  let usage: ParsedRun['usage'];
  let error: ParsedRun['error'];
  const models = new Set<string>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let e: Event;
    try {
      e = JSON.parse(line) as Event;
    } catch {
      continue;
    }
    if (e.type === 'init') {
      if (e.session_id) sessionId = e.session_id;
      if (e.model) models.add(e.model);
    } else if (e.type === 'message' && e.role === 'assistant' && typeof e.content === 'string') text += e.content;
    else if (e.type === 'result') {
      const s = e.stats;
      if (s) {
        const cached = s.cached ?? 0;
        // input_tokens counts the cached part too; KimBiseo keeps them apart.
        usage = { input: Math.max(0, (s.input_tokens ?? 0) - cached), cachedInput: cached, output: s.output_tokens ?? 0 };
        for (const m of Object.keys(s.models ?? {})) models.add(m);
      }
      if (e.status && e.status !== 'success') error = { message: e.error?.message ?? `run ended with ${e.status}` };
    } else if (e.type === 'error' && !error && e.message) error = { message: e.message };
  }
  const out: ParsedRun = { text, modelsUsed: [...models], ...(sessionId ? { sessionId } : {}), ...(usage ? { usage } : {}) };
  const structured = text ? extractJson(text) : undefined;
  if (structured !== undefined) out.structured = structured;
  if (error) {
    const status = /\b(4\d\d|5\d\d)\b/.exec(error.message)?.[1];
    out.error = { message: error.message, ...(status ? { status: Number(status) } : {}) };
  } else if (exitCode !== 0) out.error = { message: errorLine(stderr) || `exit code ${exitCode}` };
  return out;
}

export function classify(p: ParsedRun, exitCode: number): { class: ErrorClass; retryAfterSec?: number } {
  const msg = p.error?.message ?? '';
  if (!p.error && exitCode === 0) return { class: 'none' };
  if (/quota|resource.?exhausted|usage limit/i.test(msg)) return { class: 'quota' };
  if (p.error?.status === 429 || /rate.?limit|too many requests/i.test(msg)) return { class: 'rate', retryAfterSec: 60 };
  if (p.error?.status === 401 || p.error?.status === 403 || /not logged in|unauthorized|authenticat|ineligible|no longer supported/i.test(msg)) return { class: 'auth' };
  if ((p.error?.status && p.error.status >= 500) || /overloaded|unavailable|internal error/i.test(msg)) return { class: 'api' };
  return { class: 'crash' };
}

/** Converts a run spec into Gemini arguments. Refuses (throws) when a profile item cannot be honoured. */
export function buildArgs(spec: RunSpec): string[] {
  const c = spec.context ?? {};
  const g = spec.guards;
  if (g.hooks.length || g.allowTools.length || g.denyCommands.length) throw new Error('refused: this provider cannot enforce those guards');
  if (g.allowModels.length && !modelAllowed(spec.model, g.allowModels)) throw new Error(`refused: model ${spec.model} is not in the allowed model list`);
  if (spec.instructions !== undefined && spec.instructions !== 'inherit') throw new Error('refused: this provider cannot change the instructions it reads');
  if (c.bare || c.systemAppend || c.settings) throw new Error('refused: this provider cannot change that start-context item');
  if (Array.isArray(c.skills)) throw new Error('refused: this provider cannot select individual skills; use none');
  const readOnly = spec.role === 'judgment' || (c.tools !== undefined && c.tools.length === 0);
  // `-p` makes the run headless; the real prompt is on stdin. `--skip-trust` stops the folder-trust question in automation.
  const args = ['-o', 'stream-json', '--skip-trust', '--approval-mode', readOnly ? 'plan' : 'auto_edit', '-p', 'Follow the instructions on stdin.'];
  if (spec.model && spec.model !== 'default') args.push('-m', spec.model);
  if (c.skills === 'none') args.push('-e', 'none');
  if (c.mcp === 'none') args.push('--allowed-mcp-server-names', 'none');
  if (spec.resumeSessionId) args.push('-r', spec.resumeSessionId);
  return args;
}

export function create(ctx: PluginContext): Provider {
  const options = ctx.options as GeminiOptions;
  return {
    id: ctx.id,
    capabilities: manifest.capabilities,
    command(spec: RunSpec) {
      return { file: options.executable ?? 'gemini', args: [...(options.prefixArgs ?? []), ...buildArgs(spec)], env: {}, stdin: spec.prompt };
    },
    parse: parseStream,
    classifyError: classify,
  };
}
