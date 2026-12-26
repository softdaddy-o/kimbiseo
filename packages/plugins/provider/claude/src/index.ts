import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import type { ErrorClass, ParsedRun, PluginContext, Provider, ProviderPlugin, RunFile, RunSpec } from '@kimbiseo/contracts';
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
    // The command names no server path or secret once `spec.target` is given: the hook, the MCP file and the system file travel as run files.
    remote: true,
  },
};

export interface ClaudeOptions {
  /** Executable to run. Defaults to the Claude Code CLI on PATH. */
  executable?: string;
  /** Arguments placed before the provider arguments (lets tests run a script through a runtime). */
  prefixArgs?: string[];
}

/** The environment variable that tells the guard hook which folders the run may work in. */
export const GUARD_ROOTS_ENV = 'KIM_GUARD_ROOTS';

/** The Claude Code tools that run shell text; the guard hook sees every call of these. */
export const SHELL_TOOLS: readonly string[] = ['Bash', 'PowerShell', 'Monitor'];

/** Whether the run can reach a shell tool (no tool list means the CLI default, which has one). */
function mayUseShell(spec: RunSpec): boolean {
  const names = spec.guards.allowTools.filter((t) => !t.includes('('));
  const tools = names.length ? names : spec.context?.tools;
  return !tools || tools.some((t) => SHELL_TOOLS.includes(t));
}

/** The settings that load the guard hook for every shell call: passed with `--settings`, merged with the user's own. */
export function guardSettings(hookCommand: string): string {
  return JSON.stringify({ hooks: { PreToolUse: [{ matcher: SHELL_TOOLS.join('|'), hooks: [{ type: 'command', command: hookCommand }] }] } });
}

interface StreamLine {
  type?: string;
  subtype?: string;
  model?: string;
  session_id?: string;
  hook_name?: string;
  tools?: string[];
  mcp_servers?: Array<{ name?: string }>;
  message?: { model?: string };
  result?: string;
  is_error?: boolean;
  api_error_status?: number | null;
  total_cost_usd?: number;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  modelUsage?: Record<string, unknown>;
}

/** What the program says when it does not know the flag that keeps a judgment inside its limits. */
const UNKNOWN_RESTRICTED = /unknown option '?--restricted/;

export function parseStream(stdout: string, stderr: string, exitCode: number): ParsedRun {
  let sessionId: string | undefined;
  const models = new Set<string>();
  const hooks = new Set<string>();
  let tools: string[] | undefined;
  let mcp: string[] | undefined;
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
    if (obj.type === 'system' && obj.subtype === 'init') {
      if (Array.isArray(obj.tools)) tools = obj.tools;
      if (Array.isArray(obj.mcp_servers)) mcp = obj.mcp_servers.map((m) => m.name ?? '').filter(Boolean);
    }
    if (obj.type === 'system' && obj.subtype === 'hook_started' && obj.hook_name) hooks.add(obj.hook_name);
    if (obj.type === 'assistant' && obj.message?.model) models.add(obj.message.model);
    if (obj.type === 'result') result = obj;
  }
  if (result?.modelUsage) for (const m of Object.keys(result.modelUsage)) models.add(m);
  const out: ParsedRun = { text: '', modelsUsed: [...models], ...(sessionId ? { sessionId } : {}) };
  // The init event is only reported by a run that got as far as starting; without it nothing is claimed about what loaded.
  if (tools || mcp) out.loaded = { hooks: [...hooks], tools: tools ?? [], mcp: mcp ?? [] };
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
    const said = stderr.trim();
    const last = said.split(/\r?\n/).pop() || `exit code ${exitCode}`;
    // The program checks its arguments before anything else, so one that does not know the flag has started nothing.
    out.error = UNKNOWN_RESTRICTED.test(said)
      ? { reason: 'confinement', message: `confinement-unavailable: this Claude program does not know --restricted, so it did not start the judgment; update it (${last})` }
      : { message: last };
  }
  return out;
}

export function classify(p: ParsedRun, exitCode: number): { class: ErrorClass; retryAfterSec?: number } {
  const msg = p.error?.message ?? '';
  const status = p.error?.status;
  if (p.error?.reason) return { class: p.error.reason };
  if (!p.error && exitCode === 0) return { class: 'none' };
  if (/usage limit|quota|credit balance|billing/i.test(msg)) return { class: 'quota' };
  if (status === 429 || /rate.?limit|too many requests/i.test(msg)) return { class: 'rate', retryAfterSec: 60 };
  if (status === 401 || status === 403 || /not logged in|please run \/login|authenticat|invalid api key|oauth/i.test(msg)) return { class: 'auth' };
  if ((status && status >= 500) || /overloaded|temporarily unavailable|internal server error/i.test(msg)) return { class: 'api' };
  return { class: 'crash' };
}

const EMPTY_MCP = '{"mcpServers":{}}';

/** Converts a run spec into Claude Code arguments. Refuses (throws) when a guard would be dropped by a shrinking item. */
export function buildArgs(spec: RunSpec, guardHookCommand?: string): string[] {
  const g = spec.guards;
  const c = spec.context ?? {};
  if (c.bare && g.hooks.length) {
    throw new Error('refused: --bare reads no hooks, so it cannot be used with a profile that has a hook guard');
  }
  // A run that can reach a shell loads the advisory guard hook. --bare reads no hooks, so such a run goes without it: the boundary
  // is the run's workspace, not this hook.
  const guarded = guardHookCommand !== undefined && mayUseShell(spec) && !c.bare;
  if (g.allowModels.length && !modelAllowed(spec.model, g.allowModels)) {
    throw new Error(`refused: model ${spec.model} is not in the allowed model list`);
  }
  if (Array.isArray(spec.instructions)) throw new Error('refused: this provider cannot select individual instruction files; use inherit or none');
  if (Array.isArray(c.skills)) throw new Error('refused: this provider cannot select individual skills; use none');
  if (c.settings && c.settings.length === 0) throw new Error('refused: settings sources cannot all be turned off here; use bare for that');
  if (spec.instructions === 'none' && c.settings?.includes('project')) throw new Error('refused: instructions none conflicts with the project settings source');

  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', spec.model, '--no-session-persistence'];
  if (c.bare) args.push('--bare');
  // A judgment reads words written by others. Its file tools see only the folder it starts in, and the settings and instructions of the user are not loaded: they could open more, and
  // `instructions: none` means none. Measured: without this flag it could read any file of this machine (#2168).
  if (spec.role === 'judgment') args.push('--restricted');
  // Tools: an allow list from the guards wins over the profile list; with neither, the provider default applies.
  // An entry with a command pattern, e.g. `Bash(git add:*)`, is a permission rule, not a tool name: it goes to `--allowedTools`
  // and the run uses `acceptEdits`, so anything not allowed (a command outside the list, an edit outside the folder) is refused
  // instead of being approved by the user's own default mode.
  const names = g.allowTools.filter((t) => !t.includes('('));
  const rules = g.allowTools.filter((t) => t.includes('('));
  const tools = names.length ? names : c.tools;
  if (tools) args.push('--tools', tools.join(','));
  if (rules.length) args.push('--permission-mode', 'acceptEdits', '--allowedTools', ...rules);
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
  if (guarded) args.push('--settings', guardSettings(guardHookCommand as string));
  return args;
}

const slash = (p: string): string => p.replace(/\\/g, '/');

/** Names of the run files inside the run's `bundle` folder. */
const BUNDLE_GUARD = 'guard-main.cjs';
const BUNDLE_MCP = 'mcp.json';
const BUNDLE_SYSTEM = 'system-append.txt';

/** Whether the command loads the guard hook (the same test `buildArgs` applies). */
const loadsGuard = (spec: RunSpec): boolean => mayUseShell(spec) && !spec.context?.bare;

/**
 * The command of a run on another machine. Nothing in it names a path or a program of the server: the hook command runs the target's own
 * `node` on the bundled hook, the folders the hook allows come from the spec's folder and the target's temp folder, and every file the
 * arguments name (the hook, a profile's MCP file and system-append file) is a run file that staging copies into `<runDir>/bundle/`.
 */
function remoteCommand(spec: RunSpec, target: NonNullable<RunSpec['target']>, guardBundle: string, options: ClaudeOptions = {}): ReturnType<Provider['command']> {
  const bundle = `${slash(target.runDir)}/bundle`;
  const runFiles: RunFile[] = [];
  const c = spec.context ?? {};
  let context = c;
  if (c.mcp && c.mcp !== 'none') {
    runFiles.push({ source: c.mcp, name: BUNDLE_MCP });
    context = { ...context, mcp: `${bundle}/${BUNDLE_MCP}` };
  }
  if (c.systemAppend) {
    runFiles.push({ source: c.systemAppend, name: BUNDLE_SYSTEM });
    context = { ...context, systemAppend: `${bundle}/${BUNDLE_SYSTEM}` };
  }
  const guarded = loadsGuard(spec);
  if (guarded) runFiles.push({ source: guardBundle, name: BUNDLE_GUARD });
  const hookCommand = `"${slash(target.nodePath)}" "${bundle}/${BUNDLE_GUARD}"`;
  const env = { [GUARD_ROOTS_ENV]: JSON.stringify([slash(spec.cwd), slash(target.tmp)]) };
  // `options.executable` and `prefixArgs` are the server's own settings and go to the target unchanged: a name such as `claude` is looked up there by the
  // wrapper (`resolveFile`). A target where that name does not resolve needs the per-machine override `providers.<plugin id>.executable` of machines.json
  // (machine-transport.md, 4.1), which replaces `file` for that machine when the run is started.
  const { target: _target, ...local } = spec;
  return { file: options.executable ?? 'claude', args: [...(options.prefixArgs ?? []), ...buildArgs({ ...local, context }, hookCommand)], env, stdin: spec.prompt, runFiles };
}

export function create(ctx: PluginContext): Provider {
  const options = ctx.options as ClaudeOptions;
  const guardScript = fileURLToPath(new URL('./guard-main.js', import.meta.url));
  const hookCommand = `"${slash(process.execPath)}" "${slash(guardScript)}"`;
  // The guard hook as one file that needs nothing else on a target (built at package build time, `tools/build-bundles.mjs`).
  const guardBundle = fileURLToPath(new URL('./bundle/guard-main.cjs', import.meta.url));
  return {
    id: ctx.id,
    capabilities: manifest.capabilities,
    command(spec: RunSpec) {
      if (spec.target) return remoteCommand(spec, spec.target, guardBundle, options);
      // The run may work in its own folder and in the temp folder; the hook reads this list from the environment.
      const env = { [GUARD_ROOTS_ENV]: JSON.stringify([slash(spec.cwd), slash(tmpdir())]) };
      return { file: options.executable ?? 'claude', args: [...(options.prefixArgs ?? []), ...buildArgs(spec, hookCommand)], env, stdin: spec.prompt };
    },
    parse: parseStream,
    classifyError: classify,
  };
}
