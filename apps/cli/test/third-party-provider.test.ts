import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, fakeCli, runToEnd } from './helpers.js';
import type { TestHome } from './helpers.js';

// A provider written by someone else: one folder in the drop-in folder, plain JavaScript, no import of this repository.
// It must pass `kim plugin test`, and then take part in candidate selection with no code change.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

/** A provider plugin that runs the scripted stand-in CLI. `drops` makes it silently ignore guards, which the contract tests must catch. */
function dropInProvider(home: TestHome, folder: string, o: { drops?: boolean } = {}): void {
  const dir = join(home.home, 'plugins', folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: folder, version: '1.0.0', type: 'module', kimbiseo: { slot: 'provider', apiVersion: '1.0.0', entry: './index.mjs' } }));
  writeFileSync(
    join(dir, 'index.mjs'),
    `const caps = {
  structuredOutput: 'validated', sessionId: true, resume: false, reportsCostUsd: true, hooks: 'none',
  enforces: { hooks: false, denyCommands: false, allowTools: false, allowModels: false },
  windows: [], context: [],
};
export const manifest = { slot: 'provider', apiVersion: '1.0.0', capabilities: caps };
export function create(ctx) {
  return {
    id: ctx.id,
    capabilities: caps,
    command(spec) {
      const g = spec.guards;
      if (${o.drops ? 'false' : 'g.hooks.length || g.allowTools.length || g.denyCommands.length || g.allowModels.length'}) throw new Error('cannot enforce guards');
      if (spec.context && Object.keys(spec.context).length) throw new Error('cannot change the start context');
      if (spec.instructions && spec.instructions !== 'inherit') throw new Error('cannot change instructions');
      return { file: process.execPath, args: [${JSON.stringify(fakeCli)}, '--model', spec.model], env: {}, stdin: spec.prompt };
    },
    parse(stdout, stderr, code) {
      let text = '', sessionId, usage, error;
      for (const l of stdout.split('\\n')) {
        if (!l.startsWith('{')) continue;
        let o; try { o = JSON.parse(l); } catch { continue; }
        if (o.session_id) sessionId = o.session_id;
        if (o.type === 'result') {
          text = typeof o.result === 'string' ? o.result : '';
          if (o.usage) usage = { input: o.usage.input_tokens ?? 0, cachedInput: o.usage.cache_read_input_tokens ?? 0, output: o.usage.output_tokens ?? 0 };
          if (o.is_error) error = { message: text || 'failed' };
        }
      }
      if (!error && code !== 0) error = { message: stderr.trim().split('\\n').pop() || 'exit ' + code };
      return { text, modelsUsed: [], ...(sessionId ? { sessionId } : {}), ...(usage ? { usage } : {}), ...(error ? { error } : {}) };
    },
    classifyError(p, code) { return !p.error && code === 0 ? { class: 'none' } : { class: 'crash' }; },
  };
}
`,
  );
}

describe('a third-party provider in the drop-in folder', () => {
  it('passes kim plugin test, and is chosen from its capabilities and the preference list with no code change', async () => {
    const home = makeHome();
    homes.push(home);
    dropInProvider(home, 'third');

    const list = await kim(home, ['plugin', 'list']);
    expect(list.stdout).toMatch(/third\s+provider\s+drop-in\s+off\s+loaded/);
    const test = await kim(home, ['plugin', 'test', 'third']);
    expect(test.code, test.stdout + test.stderr).toBe(0);
    expect(test.stdout).toMatch(/pass\s+provider: command: refuses every guard it does not declare as enforced/);
    expect(test.stdout).toMatch(/0 failed/);

    // The profile prefers the new plugin and needs validated output, which the shipped fake-llm (none) cannot give.
    writeFileSync(join(home.home, 'config', 'profiles', 'worker-small.json'), JSON.stringify({ model: 'test-model', timeoutSec: 60, prefer: ['third', 'fake-llm'], requires: { structuredOutput: ['validated'] }, estimateTokens: 100 }));
    const r = await runToEnd(home, 'say hello');
    expect(r.code, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain('state:  done');
    expect(r.stdout).toMatch(/ended \/ result \(attempt 1, third test-model\)/);
  });

  it('fails the contract tests when the plugin silently drops a guard', async () => {
    const home = makeHome();
    homes.push(home);
    dropInProvider(home, 'sloppy', { drops: true });
    const test = await kim(home, ['plugin', 'test', 'sloppy']);
    expect(test.code).toBe(1);
    expect(test.stdout).toMatch(/fail\s+provider: command: refuses every guard it does not declare as enforced/);
    expect(test.stdout).toMatch(/does not declare hooks yet builds a command that drops it/);
  });
});

