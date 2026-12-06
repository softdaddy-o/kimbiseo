import { describe, expect, it } from 'vitest';
import type { PolicyPlugin, PolicyResult, TraceInput } from '@kimbiseo/contracts';
import { BUILTIN_IRREVERSIBLE, commandText, createPolicyEngine, matchIrreversible } from '@kimbiseo/policy';

const ctx = { actor: 'tester', taskId: 't1' };

function plugin(over: Partial<PolicyPlugin> & { check?: PolicyPlugin['check'] } = {}): PolicyPlugin {
  return {
    actions: ['command', 'tracker.write'],
    irreversible: ['command'],
    check: async () => ({ verdict: 'allow', reason: 'fine' }),
    ...over,
  };
}

function engine(plugins: PolicyPlugin[], timeoutMs = 200) {
  const events: TraceInput[] = [];
  const gate = createPolicyEngine({ plugins: () => plugins, timeoutMs, record: (t) => void events.push(t) });
  return { gate, events };
}

describe('built-in irreversible patterns (one row each)', () => {
  const blocked: Array<[string, string]> = [
    ['git-force-push', 'git push --force origin main'],
    ['git-force-push', 'git push -f origin main'],
    ['git-force-push', 'git push origin +main'],
    ['git-hard-reset', 'git reset --hard HEAD~3'],
    ['git-clean-force', 'git clean -fdx'],
    ['recursive-delete', 'rm -rf /tmp/work'],
    ['recursive-delete', 'rm -fr build'],
    ['recursive-delete', 'rm --recursive --force x'],
    ['windows-recursive-delete', 'rmdir /s /q C:\\work'],
    ['powershell-recursive-delete', 'Remove-Item -Recurse -Force .\\out'],
    ['sql-drop', 'psql -c "DROP TABLE tasks"'],
  ];
  for (const [id, text] of blocked) {
    it(`${id}: ${text}`, () => {
      expect(matchIrreversible(text)?.id).toBe(id);
    });
  }
  const passed = ['git push origin main', 'git push --force-with-lease origin main', 'git reset --soft HEAD~1', 'rm file.txt', 'ls -la', 'git clean -n', 'echo drop it'];
  for (const text of passed) {
    it(`passes: ${text}`, () => {
      expect(matchIrreversible(text)).toBeNull();
    });
  }
  it('every pattern id appears in the blocked table above', () => {
    const covered = new Set(['git-force-push', 'git-hard-reset', 'git-clean-force', 'recursive-delete', 'windows-recursive-delete', 'powershell-recursive-delete', 'sql-drop']);
    expect(new Set(BUILTIN_IRREVERSIBLE.map((p) => p.id))).toEqual(covered);
  });
  it('commandText reads a string or a command field', () => {
    expect(commandText('a b')).toBe('a b');
    expect(commandText({ command: 'x y' })).toBe('x y');
    expect(commandText({ other: 1 })).toBe('');
  });
});

describe('no plugin loaded', () => {
  it('a command that matches a built-in pattern is denied', async () => {
    const { gate } = engine([]);
    const d = await gate.decide({ kind: 'command', payload: { command: 'git push --force' } }, ctx);
    expect(d).toMatchObject({ verdict: 'deny', source: 'builtin', fallback: true });
    expect(d.reason).toContain('git-force-push');
  });
  it('any other command passes', async () => {
    const { gate } = engine([]);
    expect(await gate.decide({ kind: 'command', payload: { command: 'npm test' } }, ctx)).toMatchObject({ verdict: 'allow', source: 'none' });
  });
  it('a write goes out unchanged and a built-in pattern does not apply outside commands', async () => {
    const { gate } = engine([]);
    const payload = { text: 'rm -rf /' };
    const d = await gate.decide({ kind: 'tracker.write', payload }, ctx);
    expect(d.verdict).toBe('allow');
    expect(d.payload).toBe(payload);
  });
});

describe('plugins decide', () => {
  it('deny blocks and leaves a policy event', async () => {
    const { gate, events } = engine([plugin({ check: async () => ({ verdict: 'deny', reason: 'out of scope' }) })]);
    const d = await gate.decide({ kind: 'command', payload: { command: 'vcs submit' } }, ctx);
    expect(d).toMatchObject({ verdict: 'deny', reason: 'out of scope', source: 'plugin', fallback: false });
    expect(events.map((e) => e.name)).toEqual(['policy.verdict']);
    expect(events[0]).toMatchObject({ component: 'policy', outcome: 'deny', taskId: 't1' });
  });
  it('ask carries the key', async () => {
    const { gate } = engine([plugin({ check: async () => ({ verdict: 'ask', reason: 'needs review', key: 'merge:42' }) })]);
    expect(await gate.decide({ kind: 'command', payload: { command: 'git merge x' } }, ctx)).toMatchObject({ verdict: 'ask', key: 'merge:42' });
  });
  it('the strictest verdict wins: deny over ask over allow', async () => {
    const mk = (verdict: PolicyResult['verdict']) => plugin({ check: async () => ({ verdict, reason: verdict }) });
    for (const [verdicts, want] of [
      [['allow', 'ask', 'deny'], 'deny'],
      [['allow', 'ask'], 'ask'],
      [['ask', 'allow'], 'ask'],
      [['allow', 'allow'], 'allow'],
      [['deny', 'allow'], 'deny'],
    ] as Array<[PolicyResult['verdict'][], string]>) {
      const { gate } = engine(verdicts.map(mk));
      expect((await gate.decide({ kind: 'command', payload: 'x' }, ctx)).verdict).toBe(want);
    }
  });
  it('a plugin that does not handle the action kind is not asked', async () => {
    let asked = 0;
    const { gate } = engine([plugin({ actions: ['artifact.publish'], irreversible: [], check: async () => (asked++, { verdict: 'deny', reason: 'no' }) })]);
    expect((await gate.decide({ kind: 'command', payload: 'x' }, ctx)).verdict).toBe('allow');
    expect(asked).toBe(0);
  });
  it('rewrite applies in order for a write, each plugin seeing the result of the one before', async () => {
    const seen: unknown[] = [];
    const a = plugin({ actions: ['tracker.write'], irreversible: [], check: async (a) => (seen.push(a.payload), { verdict: 'allow', reason: 'mask', rewrite: { text: 'a' } }) });
    const b = plugin({ actions: ['tracker.write'], irreversible: [], check: async (a) => (seen.push(a.payload), { verdict: 'allow', reason: 'mask', rewrite: { text: `${(a.payload as { text: string }).text}b` } }) });
    const { gate } = engine([a, b]);
    const d = await gate.decide({ kind: 'tracker.write', payload: { text: 'orig' } }, ctx);
    expect(d.payload).toEqual({ text: 'ab' });
    expect(seen).toEqual([{ text: 'orig' }, { text: 'a' }]);
  });
  it('a rewrite leaves one event with the hash of the original and of the changed content, never the content', async () => {
    const a = plugin({ actions: ['tracker.write'], irreversible: [], check: async () => ({ verdict: 'allow', reason: 'mask', rewrite: { text: 'masked' } }) });
    const { gate, events } = engine([a]);
    await gate.decide({ kind: 'tracker.write', payload: { text: 'secret-original' } }, ctx);
    const e = events.find((x) => x.name === 'policy.rewrite');
    expect(e).toBeDefined();
    const inputs = e?.inputs as { originalHash: string; changedHash: string };
    expect(inputs.originalHash).not.toBe(inputs.changedHash);
    expect(JSON.stringify(e)).not.toMatch(/secret-original|masked/);
  });
  it('a command is never rewritten behind the scenes', async () => {
    const { gate } = engine([plugin({ check: async () => ({ verdict: 'allow', reason: 'x', rewrite: { command: 'changed' } }) })]);
    const payload = { command: 'orig' };
    expect((await gate.decide({ kind: 'command', payload }, ctx)).payload).toBe(payload);
  });
  it('a plugin allow does not override a built-in pattern when the plugin is healthy', async () => {
    // The plugin decides; built-in patterns are the fallback only. A healthy allow stands.
    const { gate } = engine([plugin()]);
    expect((await gate.decide({ kind: 'command', payload: { command: 'git push --force' } }, ctx)).verdict).toBe('allow');
  });
  it('a malformed result counts as a plugin failure', async () => {
    const bad = plugin({ check: async () => ({ verdict: 'deny', reason: 'x', rewrite: 1 }) as PolicyResult });
    const { gate, events } = engine([bad]);
    const d = await gate.decide({ kind: 'command', payload: { command: 'ls' } }, ctx);
    expect(d.verdict).toBe('ask');
    expect(events.some((e) => e.name === 'policy.fallback')).toBe(true);
  });
});

describe('a plugin fails or times out', () => {
  const boom = async (): Promise<PolicyResult> => {
    throw new Error('boom');
  };
  const slow = (): Promise<PolicyResult> => new Promise(() => {});

  it('an irreversible action takes the ask path', async () => {
    const { gate, events } = engine([plugin({ check: boom })]);
    const d = await gate.decide({ kind: 'command', payload: { command: 'ls' } }, ctx);
    expect(d).toMatchObject({ verdict: 'ask', fallback: true });
    expect(events.map((e) => e.name)).toContain('policy.fallback');
    expect(events.find((e) => e.name === 'policy.fallback')).toMatchObject({ outcome: 'ask', reason: 'plugin-error' });
  });
  it('a built-in pattern hit denies even when the failed plugin would only have asked', async () => {
    const { gate } = engine([plugin({ check: boom })]);
    expect(await gate.decide({ kind: 'command', payload: { command: 'git push --force origin main' } }, ctx)).toMatchObject({ verdict: 'deny', source: 'builtin' });
  });
  it('a timeout is a failure too', async () => {
    const { gate } = engine([plugin({ check: slow })], 30);
    expect((await gate.decide({ kind: 'command', payload: { command: 'ls' } }, ctx)).verdict).toBe('ask');
  });
  it('a non-irreversible action passes, with only built-in patterns blocked', async () => {
    const p = plugin({ irreversible: [], check: boom });
    const { gate, events } = engine([p]);
    expect(await gate.decide({ kind: 'command', payload: { command: 'npm test' } }, ctx)).toMatchObject({ verdict: 'allow', fallback: true });
    expect(await gate.decide({ kind: 'command', payload: { command: 'rm -rf /' } }, ctx)).toMatchObject({ verdict: 'deny', source: 'builtin' });
    expect(events.filter((e) => e.name === 'policy.fallback')).toHaveLength(2);
  });
  it('a write whose plugin failed on a non-irreversible action passes unchanged', async () => {
    const { gate } = engine([plugin({ irreversible: [], check: boom })]);
    const payload = { text: 'x' };
    const d = await gate.decide({ kind: 'tracker.write', payload }, ctx);
    expect(d).toMatchObject({ verdict: 'allow', fallback: true });
    expect(d.payload).toBe(payload);
  });
  it('a failing plugin does not hide the verdict of a healthy one', async () => {
    const { gate } = engine([plugin({ irreversible: [], check: boom }), plugin({ check: async () => ({ verdict: 'deny', reason: 'no' }) })]);
    expect((await gate.decide({ kind: 'command', payload: { command: 'ls' } }, ctx)).verdict).toBe('deny');
  });
  it('a failure of the event recorder never stops a decision', async () => {
    const gate = createPolicyEngine({ plugins: () => [plugin({ check: boom })], timeoutMs: 100, record: () => Promise.reject(new Error('disk full')) });
    expect((await gate.decide({ kind: 'command', payload: { command: 'ls' } }, ctx)).verdict).toBe('ask');
  });
});
