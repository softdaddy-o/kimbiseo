import { describe, expect, it } from 'vitest';
import { runProgram } from '@kimbiseo/contracts';

// Integration level: it needs a process of its own (probe.test.ts holds the rest).
describe('probe: a check of a single command', () => {
  it('a command without a server lives until its check has failed, also when the call keeps nothing open', async () => {
    const probe = new URL('../dist/probe.js', import.meta.url).href;
    const script = `const { createProbe } = await import(${JSON.stringify(probe)});
      const p = createProbe({ nowMs: Date.now, inline: true, timeoutMs: 100 });
      await p.ask({ key: 'm', name: 'm', run: () => new Promise(() => undefined) });
      console.log(p.read('m', { maxAgeMs: 1000 }).state);`;
    const r = await runProgram(process.execPath, ['--input-type=module', '-e', script], { timeoutMs: 20_000 });
    expect(r.stdout.trim()).toBe('failed');
  });
});
