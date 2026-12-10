import { fileURLToPath } from 'node:url';
import type { ErrorClass, ParsedRun, PluginContext, Provider, ProviderPlugin, RunSpec } from '@kimbiseo/contracts';
import { extractJson, modelAllowed } from '@kimbiseo/contracts';

export const manifest: ProviderPlugin['manifest'] = {
  slot: 'provider',
  apiVersion: '1.0.0',
  capabilities: {
    // The answer is text; the core validates it against the schema and re-requests once.
    structuredOutput: 'validated',
    // One request is one run: there is no session to resume.
    sessionId: false,
    resume: false,
    reportsCostUsd: false,
    hooks: 'none',
    // The model the response reports is in `modelsUsed`, so the post-run model check works (also behind a proxy).
    enforces: { hooks: false, denyCommands: false, allowTools: false, allowModels: true },
    windows: [],
    // The API run reads no instructions, tools, skills or MCP servers, so `none` is always honoured.
    context: ['tools', 'skills', 'mcp', 'instructions'],
  },
};

export interface AnthropicApiOptions {
  /** Address of the API or of a proxy that exposes it. Defaults to the Anthropic API. */
  baseUrl?: string;
  /** Name of the environment variable that holds the key. Never the key itself. */
  keyEnv?: string;
  /** `x-api-key` (the Anthropic API) or `bearer` (`Authorization: Bearer`, used by some proxies). */
  authHeader?: 'x-api-key' | 'bearer';
  /** Extra request headers by reference: header name to the name of the environment variable that holds the value. */
  headers?: Record<string, string>;
  /** Model used when the profile says `default`. */
  defaultModel?: string;
  maxTokens?: number;
  anthropicVersion?: string;
  /** Allows `http://` to a host that is not on this machine. Off by default because the key would travel unencrypted. */
  allowInsecureHttp?: boolean;
  /** Runtime that runs the bundled runner. Defaults to the current Node. */
  executable?: string;
  /** Script of the runner. Defaults to the one bundled in this package. */
  runnerPath?: string;
}

const DEFAULT_BASE = 'https://api.anthropic.com';
const DEFAULT_KEY_ENV = 'ANTHROPIC_API_KEY';
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEADER_NAME = /^[A-Za-z0-9-]+$/;
const RESERVED_HEADERS = new Set(['x-api-key', 'authorization', 'anthropic-version', 'content-type', 'accept', 'host', 'content-length']);

interface Line {
  type?: string;
  text?: string;
  model?: string;
  status?: number;
  message?: string;
  stopReason?: string;
  usage?: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number };
}

export function parseLines(stdout: string, stderr: string, exitCode: number): ParsedRun {
  let text = '';
  let model: string | undefined;
  let usage: ParsedRun['usage'];
  let error: ParsedRun['error'];
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let e: Line;
    try {
      e = JSON.parse(line) as Line;
    } catch {
      continue;
    }
    if (e.type === 'start' && e.model) model = e.model;
    else if (e.type === 'text' && typeof e.text === 'string') text += e.text;
    else if (e.type === 'result') {
      if (e.model) model = e.model;
      const u = e.usage;
      if (u) usage = { input: (u.input ?? 0) + (u.cacheWrite ?? 0), cachedInput: u.cacheRead ?? 0, output: u.output ?? 0 };
      if (e.stopReason === 'max_tokens') error = { message: 'the answer was cut off at the token limit (max_tokens)' };
    } else if (e.type === 'error') error = { message: e.message ?? 'request failed', ...(e.status ? { status: e.status } : {}) };
  }
  const out: ParsedRun = { text, modelsUsed: model ? [model] : [] };
  if (usage) out.usage = usage;
  const structured = text ? extractJson(text) : undefined;
  if (structured !== undefined) out.structured = structured;
  if (error) out.error = error;
  else if (exitCode !== 0) out.error = { message: stderr.trim().split(/\r?\n/).pop() || `exit code ${exitCode}` };
  return out;
}

export function classify(p: ParsedRun, exitCode: number): { class: ErrorClass; retryAfterSec?: number } {
  const msg = p.error?.message ?? '';
  const status = p.error?.status;
  if (!p.error && exitCode === 0) return { class: 'none' };
  // A status, when present, decides first; the message only decides when there is no status.
  if (status === 429) return { class: 'rate', retryAfterSec: 60 };
  if (status === 401 || status === 403) return { class: 'auth' };
  if (status && status >= 500) return { class: 'api' };
  if (/credit balance|billing|quota|usage limit/i.test(msg)) return { class: 'quota' };
  if (/rate.?limit|too many requests/i.test(msg)) return { class: 'rate', retryAfterSec: 60 };
  if (/authenticat|invalid x-api-key|invalid api key|permission/i.test(msg)) return { class: 'auth' };
  if (/overloaded|request failed|stream failed|ended before/i.test(msg)) return { class: 'api' };
  return { class: 'crash' };
}

function isLocalHost(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
}

/** Checks the options and builds the runner arguments. Refuses (throws) when something cannot be honoured or is unsafe. */
export function buildArgs(spec: RunSpec, options: AnthropicApiOptions, env: Record<string, string | undefined>): string[] {
  const g = spec.guards;
  const c = spec.context ?? {};
  const baseUrl = options.baseUrl ?? DEFAULT_BASE;
  const keyEnv = options.keyEnv ?? DEFAULT_KEY_ENV;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`refused: baseUrl is not a valid address`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (isLocalHost(url.hostname) || options.allowInsecureHttp))) {
    throw new Error('refused: the key would be sent without encryption; use https or set allowInsecureHttp for a trusted network');
  }
  if (url.search || url.hash) throw new Error('refused: baseUrl must not carry a query or a fragment; keys and options do not belong in the address');
  if (url.username || url.password) throw new Error('refused: baseUrl must not carry credentials; the key comes from an environment variable');
  if (options.maxTokens !== undefined && !(Number.isInteger(options.maxTokens) && options.maxTokens > 0)) throw new Error('refused: maxTokens must be a positive integer');
  if (!ENV_NAME.test(keyEnv)) throw new Error('refused: keyEnv must be the name of an environment variable, not a key');
  // The refusals never print the reference text: a key given by mistake in place of a variable name must not reach a log.
  if (!env[keyEnv]) throw new Error('refused: the environment variable named in keyEnv is not set');
  const extra = Object.entries(options.headers ?? {});
  for (const [name, ref] of extra) {
    if (!HEADER_NAME.test(name) || RESERVED_HEADERS.has(name.toLowerCase())) throw new Error('refused: an extra header name is not valid or is one the provider sets itself');
    if (!ENV_NAME.test(ref)) throw new Error(`refused: header ${name} must name an environment variable, not a value`);
    if (!env[ref]) throw new Error(`refused: the environment variable named for header ${name} is not set`);
  }
  if (g.hooks.length || g.allowTools.length || g.denyCommands.length) throw new Error('refused: this provider cannot enforce those guards');
  const model = spec.model && spec.model !== 'default' ? spec.model : options.defaultModel;
  if (!model) throw new Error('refused: the profile names no model and the plugin has no defaultModel');
  if (g.allowModels.length && !modelAllowed(model, g.allowModels)) throw new Error(`refused: model ${model} is not in the allowed model list`);
  if (spec.resumeSessionId) throw new Error('refused: this provider cannot resume a session');
  if (Array.isArray(spec.instructions)) throw new Error('refused: this provider cannot select individual instruction files; use inherit or none');
  if (c.bare || c.systemAppend || c.settings) throw new Error('refused: this provider cannot change that start-context item');
  if (Array.isArray(c.skills)) throw new Error('refused: this provider cannot select individual skills; use none');
  if (c.tools && c.tools.length > 0) throw new Error('refused: this provider has no tools to allow');
  if (c.mcp !== undefined && c.mcp !== 'none') throw new Error('refused: this provider has no MCP servers');
  const args = ['--base-url', baseUrl, '--model', model, '--key-env', keyEnv, '--max-tokens', String(options.maxTokens ?? 8192), '--timeout-sec', String(spec.timeoutSec + 10)];
  if (options.authHeader === 'bearer') args.push('--auth-header', 'bearer');
  if (options.anthropicVersion) args.push('--anthropic-version', options.anthropicVersion);
  for (const [name, ref] of extra) args.push('--header', `${name}=${ref}`);
  return args;
}

export function create(ctx: PluginContext): Provider {
  const options = ctx.options as AnthropicApiOptions;
  const runner = options.runnerPath ?? fileURLToPath(new URL('./runner-main.js', import.meta.url));
  return {
    id: ctx.id,
    capabilities: manifest.capabilities,
    command(spec: RunSpec) {
      // The key is not put into `env`: the run folder keeps the command, and the runner inherits the environment instead.
      return { file: options.executable ?? process.execPath, args: [runner, ...buildArgs(spec, options, process.env)], env: {}, stdin: spec.prompt };
    },
    parse: parseLines,
    classifyError: classify,
  };
}
