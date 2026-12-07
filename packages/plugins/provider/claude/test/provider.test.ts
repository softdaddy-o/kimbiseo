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

  it('interprets the profile context as arguments', () => {
    const p = create({ id: 'x', options: {}, clock: systemClock, logger: nullLogger });
    const small = p.command({ ...spec, instructions: 'inherit', context: { tools: [], skills: 'none', mcp: 'none' } }).args;
    expect(small).toEqual(expect.arrayContaining(['--tools', '', '--disable-slash-commands', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}']));
    expect(small).not.toContain('--setting-sources');
    // Measured: user settings only drops the project instructions.
    expect(p.command({ ...spec, instructions: 'none' }).args).toEqual(expect.arrayContaining(['--setting-sources', 'user']));
    // No context: the provider default tools, nothing removed.
    expect(p.command(spec).args).not.toContain('--tools');
    const guarded = p.command({ ...spec, guards: { hooks: ['h'], allowTools: ['Read', 'Grep'], denyCommands: ['Bash(rm:*)'], allowModels: ['haiku'] } }).args;
    expect(guarded).toEqual(expect.arrayContaining(['--tools', 'Read,Grep', '--disallowedTools', 'Bash(rm:*)']));
  });

  it('refuses --bare for a profile that has a hook guard, and a model outside the allowed list', () => {
    const p = create({ id: 'x', options: {}, clock: systemClock, logger: nullLogger });
    expect(() => p.command({ ...spec, context: { bare: true }, guards: { ...spec.guards, hooks: ['deny-rm'] } })).toThrow(/--bare reads no hooks/);
    expect(p.command({ ...spec, context: { bare: true } }).args).toContain('--bare');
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

  describe('result field holding a tool-call fragment', () => {
    // Event order and shapes follow the stream-json output: one assistant event per content block.
    const ev = (o: object) => JSON.stringify(o);
    const text = (t: string) => ev({ type: 'assistant', message: { model: 'm', content: [{ type: 'text', text: t }] } });
    const tool = ev({ type: 'assistant', message: { model: 'm', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: {} }] } });
    const res = (r: string) => ev({ type: 'result', subtype: 'success', is_error: false, result: r, session_id: 's-2' });
    const run = (...lines: string[]) => parseStream(lines.join('\n'), '', 0).text;

    it('takes the answer that came after the last tool call', () => {
      expect(run(text('I will check.'), tool, text('Hello there.'), res('<invoke:Bash>'))).toBe('Hello there.');
    });
    it('keeps the fragment when the only later text is the fragment itself', () => {
      expect(run(text('Done: 3 files.'), tool, text('<invoke:Bash>'), res('<invoke:Bash>'))).toBe('<invoke:Bash>');
    });
    it('does not replace an empty result with a preamble sent before a tool call', () => {
      expect(run(text('I will run the command now.'), tool, res(''))).toBe('');
    });
    it('keeps a real answer that mentions a tool tag', () => {
      expect(run(text('x'), res('<invoke name="Bash"> is how the call looks, explained below.'))).toBe('<invoke name="Bash"> is how the call looks, explained below.');
    });
    it('keeps a plain result', () => {
      expect(run(text('draft'), res('Real answer.'))).toBe('Real answer.');
    });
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
