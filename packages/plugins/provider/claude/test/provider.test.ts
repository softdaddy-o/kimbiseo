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
    expect(Object.values(manifest.capabilities.enforces).every((v) => v === false)).toBe(true);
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

  it('refuses to run a profile whose guards it cannot enforce', () => {
    const p = create({ id: 'x', options: {}, clock: systemClock, logger: nullLogger });
    expect(() => p.command({ ...spec, guards: { ...spec.guards, hooks: ['deny-rm'] } })).toThrow(/cannot enforce/);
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
