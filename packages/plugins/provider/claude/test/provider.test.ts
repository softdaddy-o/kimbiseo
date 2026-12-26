import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import type { RunSpec } from '@kimbiseo/contracts';
import { classify, create, manifest, parseStream } from '@kimbiseo/provider-claude';

const spec: RunSpec = {
  prompt: 'say hello',
  cwd: '/work',
  model: 'haiku',
  profile: 'worker-small',
  guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] },
  timeoutSec: 60,
  runId: 'r1',
};

const success = [
  JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-haiku-x', session_id: 's-1' }),
  JSON.stringify({ type: 'assistant', message: { model: 'claude-haiku-x', content: [] }, session_id: 's-1' }),
  JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, result: 'Hello.', session_id: 's-1', total_cost_usd: 0.01,
    usage: { input_tokens: 4, output_tokens: 6, cache_read_input_tokens: 100, cache_creation_input_tokens: 7 },
    modelUsage: { 'claude-haiku-x': {} },
  }),
].join('\n');

describe('provider-claude', () => {
  it('declares its capabilities honestly', () => {
    expect(manifest.slot).toBe('provider');
    expect(manifest.capabilities.structuredOutput).toBe('none');
    expect(manifest.capabilities.enforces).toEqual({ hooks: true, denyCommands: true, allowTools: true, allowModels: true });
  });

  it('builds a hidden-friendly headless command with the prompt on stdin', () => {
    const p = create({ id: 'x', options: {}, clock: systemClock, logger: nullLogger });
    const c = p.command(spec);
    expect(c.file).toBe('claude');
    expect(c.stdin).toBe('say hello');
    expect(c.args).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--no-session-persistence']));
    expect(c.args.join(' ')).not.toContain('say hello');
    expect(c.args.join(' ')).not.toContain('--bare');
  });

  it('accepts an executable and prefix arguments from options (used to run a fake CLI)', () => {
    const p = create({ id: 'x', options: { executable: 'node', prefixArgs: ['fake.mjs'] }, clock: systemClock, logger: nullLogger });
    const c = p.command(spec);
    expect([c.file, c.args[0]]).toEqual(['node', 'fake.mjs']);
  });

  it('a program that does not know --restricted fails a judgment with its own reason, never as a crash', () => {
    const p = parseStream('', "error: unknown option '--restricted'\n(Did you mean --resume?)\n", 1);
    expect(p.error?.message).toMatch(/^confinement-unavailable: .*--restricted/);
    expect(p.error?.reason).toBe('confinement');
    expect(classify(p, 1)).toEqual({ class: 'confinement' });
    // The named reason decides, not the words of the message.
    expect(classify({ text: '', modelsUsed: [], error: { message: 'anything', reason: 'confinement' } }, 1)).toEqual({ class: 'confinement' });
    expect(classify({ text: '', modelsUsed: [], error: { message: p.error!.message } }, 1).class).toBe('crash');
    // Another unknown option is what it was.
    expect(classify(parseStream('', "error: unknown option '--other'", 1), 1).class).toBe('crash');
    // The words in an answer are no refusal.
    expect(classify(parseStream(success, "unknown option '--restricted'", 0), 0).class).toBe('none');
  });

  it('interprets the profile context as arguments', () => {
    const p = create({ id: 'x', options: {}, clock: systemClock, logger: nullLogger });
    const small = p.command({ ...spec, instructions: 'inherit', context: { tools: [], skills: 'none', mcp: 'none' } }).args;
    expect(small).toEqual(expect.arrayContaining(['--tools', '', '--disable-slash-commands', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']));
    expect(small).not.toContain('--setting-sources');
    // Measured: user settings only drops the project instructions.
    expect(p.command({ ...spec, instructions: 'none' }).args).toEqual(expect.arrayContaining(['--setting-sources', 'user']));
    // A judgment reads what others wrote: its file tools stay in its own folder. A worker is not restricted.
    expect(p.command({ ...spec, instructions: 'none', role: 'judgment' }).args).toContain('--restricted');
    expect(small).not.toContain('--restricted');
    // No context: the provider default tools, nothing removed.
    expect(p.command(spec).args).not.toContain('--tools');
    const ruled = p.command({ ...spec, guards: { hooks: [], allowTools: ['Read', 'Edit', 'Bash', 'Bash(git add:*)', 'Bash(git commit:*)'], denyCommands: [], allowModels: [] } }).args;
    expect(ruled.slice(ruled.indexOf('--tools'), ruled.indexOf('--tools') + 2)).toEqual(['--tools', 'Read,Edit,Bash']);
    expect(ruled).toEqual(expect.arrayContaining(['--permission-mode', 'acceptEdits', '--allowedTools', 'Bash(git add:*)', 'Bash(git commit:*)']));
    expect(p.command(spec).args).not.toContain('--permission-mode');
    const guarded = p.command({ ...spec, guards: { hooks: ['h'], allowTools: ['Read', 'Grep'], denyCommands: ['Bash(rm:*)'], allowModels: ['haiku'] } }).args;
    expect(guarded).toEqual(expect.arrayContaining(['--tools', 'Read,Grep', '--disallowedTools', 'Bash(rm:*)']));
  });

  it('loads the confinement hook for every run that can reach a shell, with the run folder as the root', () => {
    const p = create({ id: 'x', options: {}, clock: systemClock, logger: nullLogger });
    const c = p.command(spec);
    const at = c.args.indexOf('--settings');
    expect(at).toBeGreaterThan(-1);
    const settings = JSON.parse(c.args[at + 1] as string);
    expect(settings.hooks.PreToolUse[0].matcher).toBe('Bash|PowerShell|Monitor');
    expect(settings.hooks.PreToolUse[0].hooks[0].command).toMatch(/guard-main\.js"$/);
    expect(JSON.parse(c.env.KIM_GUARD_ROOTS as string)[0]).toBe('/work');
    // With Bash only through a permission rule the shell is still reachable, so the hook stays.
    expect(p.command({ ...spec, guards: { ...spec.guards, allowTools: ['Read', 'Bash', 'Bash(git add:*)'] } }).args).toContain('--settings');
    // No shell tool: no hook needed.
    expect(p.command({ ...spec, context: { tools: ['Read', 'Grep'] } }).args).not.toContain('--settings');
    expect(p.command({ ...spec, guards: { ...spec.guards, allowTools: ['Read'] } }).args).not.toContain('--settings');
  });

  it('refuses --bare for a profile that has a hook guard, and a model outside the allowed list', () => {
    const p = create({ id: 'x', options: {}, clock: systemClock, logger: nullLogger });
    expect(() => p.command({ ...spec, context: { bare: true }, guards: { ...spec.guards, hooks: ['deny-rm'] } })).toThrow(/--bare reads no hooks/);
    expect(p.command({ ...spec, context: { bare: true, tools: ['Read'] } }).args).toContain('--bare');
    // The guard hook is advisory: a --bare run with a shell tool starts without it rather than being refused.
    const bare = p.command({ ...spec, context: { bare: true } }).args;
    expect(bare).toContain('--bare');
    expect(bare).not.toContain('--settings');
    expect(() => p.command({ ...spec, guards: { ...spec.guards, allowModels: ['sonnet'] } })).toThrow(/not in the allowed model list/);
    expect(() => p.command({ ...spec, instructions: ['a.md'] })).toThrow(/individual instruction files/);
  });

  it('reports the hooks, tools and MCP servers the run loaded', () => {
    const out = [
      JSON.stringify({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup', session_id: 's' }),
      JSON.stringify({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart:startup', session_id: 's' }),
      JSON.stringify({ type: 'system', subtype: 'init', model: 'm', tools: ['Read'], mcp_servers: [{ name: 'one' }], session_id: 's' }),
      JSON.stringify({ type: 'result', subtype: 'success', result: 'ok' }),
    ].join('\n');
    expect(parseStream(out, '', 0).loaded).toEqual({ hooks: ['SessionStart:startup'], tools: ['Read'], mcp: ['one'] });
    expect(parseStream(success, '', 0).loaded).toBeUndefined();
  });

  it('parses text, session id, models and usage from the stream', () => {
    expect(parseStream(success, '', 0)).toEqual({
      text: 'Hello.',
      sessionId: 's-1',
      modelsUsed: ['claude-haiku-x'],
      usage: { input: 11, cachedInput: 100, output: 6, costUsd: 0.01 },
    });
  });

  it('turns an error result into an error and classifies it', () => {
    const rate = JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'rate limit exceeded', api_error_status: 429 });
    const p = parseStream(rate, '', 1);
    expect(p.error?.message).toMatch(/rate limit/);
    expect(classify(p, 1).class).toBe('rate');
    expect(classify(parseStream(JSON.stringify({ type: 'result', is_error: true, result: 'Please run /login' }), '', 1), 1).class).toBe('auth');
    expect(classify(parseStream('', 'boom', 3), 3).class).toBe('crash');
    expect(classify(parseStream(success, '', 0), 0).class).toBe('none');
  });

  it('ignores lines that are not JSON', () => {
    expect(parseStream('not json\n' + success + '\n{broken', '', 0).text).toBe('Hello.');
  });
});

describe('provider-claude on a linked machine (machine-transport.md, 3)', () => {
  const target = { os: 'linux', home: '/srv/t', tmp: '/tmp/t', nodePath: '/opt/node/bin/node', runDir: '/srv/t/runs/r1' };
  const remote = { ...spec, cwd: '/srv/t/work', target };
  const create1 = (options: Record<string, unknown> = {}) => create({ id: 'x', options, clock: systemClock, logger: nullLogger });

  it('declares itself remote', () => {
    expect(create1().capabilities.remote).toBe(true);
  });

  it('names no path or program of the server: the hook runs the target node on the bundled hook, and the roots come from the target', () => {
    const c = create1().command(remote);
    const at = c.args.indexOf('--settings');
    const hook = JSON.parse(c.args[at + 1] as string).hooks.PreToolUse[0].hooks[0].command as string;
    expect(hook).toBe('"/opt/node/bin/node" "/srv/t/runs/r1/bundle/guard-main.cjs"');
    expect(JSON.parse(c.env.KIM_GUARD_ROOTS as string)).toEqual(['/srv/t/work', '/tmp/t']);
    expect(c.file).toBe('claude');
    // A local run's text never leaks into a remote command.
    const text = JSON.stringify(c);
    expect(text).not.toContain(process.execPath.replace(/\\/g, '/'));
    expect(text).not.toContain(tmpdir().replace(/\\/g, '/'));
  });

  it('lists the hook as a run file, and a profile MCP file and system file as run files with their bundle paths', () => {
    const c = create1().command({ ...remote, context: { mcp: '/server-only/mcp.json', systemAppend: '/server-only/extra.md' } });
    expect(c.runFiles?.map((f) => f.name).sort()).toEqual(['guard-main.cjs', 'mcp.json', 'system-append.txt']);
    expect(c.runFiles?.find((f) => f.name === 'mcp.json')?.source).toBe('/server-only/mcp.json');
    expect(c.args).toEqual(expect.arrayContaining(['--mcp-config', '/srv/t/runs/r1/bundle/mcp.json', '--append-system-prompt-file', '/srv/t/runs/r1/bundle/system-append.txt']));
    expect(c.args.join(' ')).not.toContain('/server-only/');
    expect(c.runFiles?.find((f) => f.name === 'guard-main.cjs')?.source).toMatch(/bundle[\\/]guard-main\.cjs$/);
  });

  it('the empty MCP configuration is inline and needs no file; a run without a shell tool or with --bare has no hook file', () => {
    const none = create1().command({ ...remote, context: { mcp: 'none', tools: ['Read'] } });
    expect(none.runFiles).toEqual([]);
    expect(none.args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']));
    expect(create1().command({ ...remote, context: { bare: true, tools: ['Read'] } }).runFiles).toEqual([]);
  });

  it('a local run is unchanged: no run files, and the paths of this process', () => {
    const c = create1().command(spec);
    expect(c.runFiles).toBeUndefined();
    const at = c.args.indexOf('--settings');
    expect(JSON.parse(c.args[at + 1] as string).hooks.PreToolUse[0].hooks[0].command).toContain(process.execPath.replace(/\\/g, '/'));
  });
});
