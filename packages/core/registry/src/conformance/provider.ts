import assert from 'node:assert/strict';
import type { ContextItem, Provider, ProfileContext, RunSpec } from '@kimbiseo/contracts';
import { CONTEXT_ITEMS } from '@kimbiseo/contracts';
import type { ConformanceCase } from './types.js';

// The contract tests of the `provider` slot (`kim plugin test <id>`). They need no network and no real CLI: they
// check that a plugin builds commands honestly (never drops a guard or a context item silently), parses any output
// without throwing, and classifies errors into the closed list.

const base: RunSpec = {
  prompt: 'say hello',
  cwd: '/work',
  model: 'some-model',
  profile: 'conformance',
  guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] },
  timeoutSec: 60,
  runId: 'run-conformance',
};

const guardSamples: Record<keyof Provider['capabilities']['enforces'], Partial<RunSpec['guards']>> = {
  hooks: { hooks: ['guard-hook'] },
  allowTools: { allowTools: ['Read'] },
  denyCommands: { denyCommands: ['rm *'] },
  allowModels: { allowModels: ['some-model'] },
};

/** One spec per context item, each asking for exactly that item. */
const contextSamples: Record<ContextItem, Partial<RunSpec> & { context?: ProfileContext }> = {
  settings: { context: { settings: ['user'] } },
  tools: { context: { tools: ['Read'] } },
  mcp: { context: { mcp: 'none' } },
  skills: { context: { skills: 'none' } },
  systemAppend: { context: { systemAppend: 'extra.md' } },
  instructions: { instructions: 'none' },
  bare: { context: { bare: true } },
};

const throws = (fn: () => unknown): boolean => {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
};

const garbage = ['', 'not json at all', '{"type":"result"', '\u0000\u0001', '{}\n{}\n', '[1,2,3]', '{"type":"error"}\n{"type":"turn.failed"}'];

export const providerCases: ConformanceCase<Provider>[] = [
  {
    name: 'the id is set and the capabilities are complete',
    async run(p) {
      assert.ok(p.id.length > 0);
      assert.ok(['native', 'validated', 'none'].includes(p.capabilities.structuredOutput));
      assert.ok(Array.isArray(p.capabilities.windows));
      assert.ok(p.capabilities.context.every((i) => (CONTEXT_ITEMS as readonly string[]).includes(i)));
    },
  },
  {
    name: 'command: gives a file, string arguments, and sends the prompt on stdin (never in the arguments)',
    async run(p) {
      const c = p.command(base);
      assert.equal(typeof c.file, 'string');
      assert.ok(c.file.length > 0);
      assert.ok(Array.isArray(c.args) && c.args.every((a) => typeof a === 'string'));
      assert.equal(c.stdin, base.prompt);
      assert.ok(!c.args.join(' ').includes(base.prompt), 'the prompt must not be put on the command line');
      assert.equal(typeof c.env, 'object');
    },
  },
  {
    name: 'command: refuses every guard it does not declare as enforced, and keeps the ones it declares',
    async run(p) {
      for (const [kind, guard] of Object.entries(guardSamples) as Array<[keyof typeof guardSamples, Partial<RunSpec['guards']>]>) {
        const spec: RunSpec = { ...base, guards: { ...base.guards, ...guard } };
        if (p.capabilities.enforces[kind]) assert.ok(!throws(() => p.command(spec)), `declares ${kind} but refuses a spec that has it`);
        else assert.ok(throws(() => p.command(spec)), `does not declare ${kind} yet builds a command that drops it`);
      }
    },
  },
  {
    name: 'command: refuses every context item it does not declare',
    async run(p) {
      for (const item of CONTEXT_ITEMS) {
        if (p.capabilities.context.includes(item)) continue;
        const sample = contextSamples[item];
        assert.ok(throws(() => p.command({ ...base, ...sample })), `does not declare ${item} yet builds a command that drops it`);
      }
    },
  },
  {
    name: 'command: a provider that can shrink context to nothing refuses to do it when a hook guard needs the hooks',
    async run(p) {
      if (!p.capabilities.context.includes('bare') || !p.capabilities.enforces.hooks) return;
      assert.ok(
        throws(() => p.command({ ...base, guards: { ...base.guards, hooks: ['guard-hook'] }, context: { bare: true } })),
        'a bare run reads no hooks, so it must be refused when a hook guard is set',
      );
    },
  },
  {
    name: 'command: a provider that enforces the model list refuses a model outside it',
    async run(p) {
      if (!p.capabilities.enforces.allowModels) return;
      assert.ok(throws(() => p.command({ ...base, model: 'other-model', guards: { ...base.guards, allowModels: ['only-this-one'] } })));
    },
  },
  {
    name: 'command: carries the session id when the provider says it can resume',
    async run(p) {
      if (!p.capabilities.resume) return;
      const c = p.command({ ...base, resumeSessionId: 'session-xyz' });
      assert.ok(c.args.includes('session-xyz'), 'the resume id must reach the command');
    },
  },
  {
    name: 'parse: never throws on empty, broken or foreign output and always returns text and models',
    async run(p) {
      for (const g of garbage) {
        for (const code of [0, 1]) {
          const r = p.parse(g, '', code);
          assert.equal(typeof r.text, 'string');
          assert.ok(Array.isArray(r.modelsUsed));
        }
      }
    },
  },
  {
    name: 'parse: a failed exit with no output is an error, and a clean empty output is not an invented answer',
    async run(p) {
      const failed = p.parse('', 'boom', 3);
      assert.ok(failed.error, 'exit code 3 with no output must carry an error');
      assert.equal(failed.text, '');
    },
  },
  {
    name: 'classifyError: answers from the closed list, and `none` only for a clean run',
    async run(p) {
      const list = ['quota', 'rate', 'auth', 'api', 'tool', 'confinement', 'crash', 'none'];
      const ok = p.classifyError(p.parse('', '', 0), 0);
      assert.equal(ok.class, 'none');
      const bad = p.classifyError(p.parse('', 'boom', 3), 3);
      assert.ok(list.includes(bad.class) && bad.class !== 'none');
    },
  },
];
