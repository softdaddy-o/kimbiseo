import { describe, expect, it } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import type { RunSpec } from '@kimbiseo/contracts';
import { classify, create, manifest, parseStream } from '@kimbiseo/provider-gemini';

const spec: RunSpec = {
  prompt: 'say hello',
  cwd: '/work',
  model: 'flash',
  profile: 'worker-small',
  guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] },
  timeoutSec: 60,
  runId: 'r1',
};
const make = (options: Record<string, unknown> = {}) => create({ id: 'x', options, clock: systemClock, logger: nullLogger });

const ok = [
  JSON.stringify({ type: 'init', session_id: 'g-1', model: 'gemini-flash-x' }),
  JSON.stringify({ type: 'message', role: 'user', content: 'say hello' }),
  JSON.stringify({ type: 'message', role: 'assistant', content: 'Hel', delta: true }),
  JSON.stringify({ type: 'message', role: 'assistant', content: 'lo {"b":2}', delta: true }),
  JSON.stringify({ type: 'result', status: 'success', stats: { input_tokens: 300, output_tokens: 30, cached: 200, models: { 'gemini-flash-x': {} } } }),
].join('\n');

describe('provider-gemini', () => {
  it('declares validated output and the model check, and cannot change instructions', () => {
    expect(manifest.capabilities.structuredOutput).toBe('validated');
    expect(manifest.capabilities.enforces.allowModels).toBe(true);
    expect(manifest.capabilities.context).not.toContain('instructions');
  });

  it('builds a headless stream-json command with the prompt on stdin', () => {
    const c = make().command({ ...spec, context: { tools: [], skills: 'none', mcp: 'none' } });
    expect(c.file).toBe('gemini');
    expect(c.args).toEqual(expect.arrayContaining(['-o', 'stream-json', '--skip-trust', '--approval-mode', 'plan', '-m', 'flash', '-e', 'none', '--allowed-mcp-server-names', 'none']));
    expect(c.stdin).toBe('say hello');
    expect(make().command(spec).args).toEqual(expect.arrayContaining(['--approval-mode', 'auto_edit']));
    expect(make().command({ ...spec, resumeSessionId: 'abc' }).args).toEqual(expect.arrayContaining(['-r', 'abc']));
  });

  it('refuses what it cannot do instead of dropping it', () => {
    expect(() => make().command({ ...spec, instructions: 'none' })).toThrow(/instructions/);
    expect(() => make().command({ ...spec, guards: { ...spec.guards, hooks: ['h'] } })).toThrow(/cannot enforce/);
    expect(() => make().command({ ...spec, guards: { ...spec.guards, allowModels: ['pro'] } })).toThrow(/allowed model list/);
  });

  it('parses text from the assistant messages, the session, the models and the usage', () => {
    expect(parseStream(ok, '', 0)).toEqual({
      text: 'Hello {"b":2}',
      sessionId: 'g-1',
      modelsUsed: ['gemini-flash-x'],
      usage: { input: 100, cachedInput: 200, output: 30 },
      structured: { b: 2 },
    });
  });

  it('classifies failures, including the ineligible-account stop seen with the real CLI', () => {
    const err = JSON.stringify({ type: 'result', status: 'error', error: { message: 'quota exhausted for today' } });
    expect(classify(parseStream(err, '', 1), 1).class).toBe('quota');
    const stderr = 'IneligibleTierError: This client is no longer supported\n    at throwIneligible (file:///x.js:1:1)\n    at process.processTicksAndRejections (node:internal/process/task_queues:105:5)';
    expect(classify(parseStream('', stderr, 1), 1).class).toBe('auth');
    expect(classify(parseStream(ok, '', 0), 0).class).toBe('none');
  });
});
