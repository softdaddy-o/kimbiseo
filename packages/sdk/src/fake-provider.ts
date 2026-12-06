import type { ErrorClass, ParsedRun, Provider, ProviderCapabilities, RunSpec } from '@kimbiseo/contracts';
import { fakeProviderCliPath } from './fake-cli.js';

export interface FakeProviderOptions {
  id?: string;
  /** Program that runs the scripted CLI. Defaults to the current Node runtime. */
  executable?: string;
}

const capabilities: ProviderCapabilities = {
  structuredOutput: 'none',
  sessionId: true,
  resume: false,
  reportsCostUsd: true,
  hooks: 'none',
  enforces: { hooks: false, denyCommands: false, allowTools: false, allowModels: false },
  windows: [],
  context: [],
};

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
 * A provider that runs the scripted stand-in CLI (see fake-provider-cli.mjs for the prompt markers).
 * Core tests use this instead of a real provider plugin.
 */
export function createFakeProvider(options: FakeProviderOptions = {}): Provider {
  return {
    id: options.id ?? 'fake',
    capabilities,
    command(spec: RunSpec) {
      return { file: options.executable ?? process.execPath, args: [fakeProviderCliPath, '--model', spec.model], env: {}, stdin: spec.prompt };
    },
    parse,
    classifyError,
  };
}
