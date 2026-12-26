import { describe, expect, it } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import type { RunSpec } from '@kimbiseo/contracts';
import { classify, create, manifest, parseEvents } from '@kimbiseo/provider-codex';

const spec: RunSpec = {
  prompt: 'say hello',
  cwd: '/work',
  model: 'default',
  profile: 'worker-small',
  guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] },
  timeoutSec: 60,
  runId: 'r1',
};
const make = (options: Record<string, unknown> = {}) => create({ id: 'x', options, clock: systemClock, logger: nullLogger });

const ok = [
  JSON.stringify({ type: 'thread.started', thread_id: 't-1' }),
  JSON.stringify({ type: 'turn.started' }),
  JSON.stringify({ type: 'item.completed', item: { id: 'i0', type: 'agent_message', text: 'Hello {"a":1}' } }),
  JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 12 } }),
].join('\n');

describe('provider-codex', () => {
  it('declares what it can do, and fewer context items without a lean home', () => {
    expect(manifest.capabilities.structuredOutput).toBe('validated');
    expect(manifest.capabilities.enforces).toEqual({ hooks: false, denyCommands: false, allowTools: false, allowModels: false });
    expect(make().capabilities.judgmentReadsFiles).toBe(true);
    expect(make().capabilities.context).toEqual(['tools', 'skills']);
    expect(make({ leanHome: '/lean' }).capabilities.context).toEqual(manifest.capabilities.context);
  });

  it('builds codex exec with the prompt on stdin, a sandbox from the role and tools, and no model flag for default', () => {
    const c = make().command(spec);
    expect(c.file).toBe('codex');
    expect(c.args).toEqual(['exec', '--json', '--skip-git-repo-check', '--sandbox', 'workspace-write', '-']);
    expect(c.stdin).toBe('say hello');
    expect(make().command({ ...spec, model: 'gpt-x', role: 'judgment' }).args).toEqual(expect.arrayContaining(['--sandbox', 'read-only', '--model', 'gpt-x']));
    expect(make().command({ ...spec, context: { tools: [] } }).args).toEqual(expect.arrayContaining(['--sandbox', 'read-only']));
    expect(make().command({ ...spec, resumeSessionId: 'abc' }).args.slice(0, 3)).toEqual(['exec', 'resume', 'abc']);
  });

  it('uses the dedicated CODEX_HOME for a lean start context, and refuses without one', () => {
    const lean = { ...spec, instructions: 'none' as const, context: { mcp: 'none' } };
    expect(() => make().command(lean)).toThrow(/leanHome/);
    const c = make({ leanHome: '/lean' }).command(lean);
    expect(c.env).toEqual({ CODEX_HOME: '/lean' });
    expect(c.args).toEqual(expect.arrayContaining(['-c', 'project_doc_max_bytes=0']));
  });

  it('refuses guards it cannot enforce instead of dropping them', () => {
    expect(() => make().command({ ...spec, guards: { ...spec.guards, denyCommands: ['rm *'] } })).toThrow(/cannot enforce guards/);
  });

  it('parses the answer, session, usage (cached kept apart) and a JSON object in the text', () => {
    expect(parseEvents(ok, '', 0)).toEqual({
      text: 'Hello {"a":1}',
      modelsUsed: [],
      sessionId: 't-1',
      usage: { input: 200, cachedInput: 800, output: 12 },
      structured: { a: 1 },
    });
  });

  it('classifies a 429 reconnect failure as rate and a usage limit as quota', () => {
    const rate = [
      JSON.stringify({ type: 'thread.started', thread_id: 't' }),
      JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5 (exceeded retry limit, last status: 429 Too Many Requests)' }),
    ].join('\n');
    const p = parseEvents(rate, '', 1);
    expect(p.error?.status).toBe(429);
    expect(classify(p, 1).class).toBe('rate');
    expect(classify(parseEvents(JSON.stringify({ type: 'turn.failed', error: { message: 'You have hit your usage limit' } }), '', 1), 1).class).toBe('quota');
    expect(classify(parseEvents('', 'boom', 3), 3).class).toBe('crash');
    expect(classify(parseEvents(ok, '', 0), 0).class).toBe('none');
  });
});
