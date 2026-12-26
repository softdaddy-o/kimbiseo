import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DecisionInput, decisionFieldsMissing } from '@kimbiseo/contracts';
import { addPack, loadPackLayer } from '@kimbiseo/packs';
import { ops, tmp, write } from './helpers.js';

const pack = fileURLToPath(new URL('../../../../packs/instruction-care', import.meta.url));

describe('the shipped instruction-care pack', () => {
  it('shows a decision file in its rules that the ledger would take', () => {
    const shape = DecisionInput.parse(JSON.parse(/```json\n([\s\S]*?)```/.exec(readFileSync(join(pack, 'learn.md'), 'utf8').replace(/\r/g, ''))![1]!));
    expect(decisionFieldsMissing(shape)).toEqual([]);
  });

  it('gives one weekly schedule without a command step, and its facts command', async () => {
    const { o } = ops();
    // The shipped pack asks for the program's own version line; the helper's 0.0.0 is for made-up packs.
    await addPack({ ...o, coreVersion: '0.1.0' }, pack);
    const layer = loadPackLayer(o.paths);
    expect(layer.failures).toEqual([]);
    expect(layer.warnings).toEqual([]);
    expect(layer.schedules.map((s) => [s.key, s.cron])).toEqual([['instruction-care/weekly', '0 9 * * 1']]);
    expect(layer.commands.map((c) => c.name)).toEqual(['facts']);
  });

  it('shows what the ledger names as the words of the owner, the decisions of the window, and what could not be read', () => {
    const now = new Date().toISOString();
    const words = { entries: [{ taskId: '7', seq: 3, at: now, words: ['ask me less often'] }], cut: 2 };
    const decisions = [
      { taskId: '7', meta: { state: 'decided', recommend: 'A', chosen: 'B', question: 'which way', decidedAt: now } },
      { taskId: '10', meta: { state: 'decided', recommend: 'A', chosen: null, answer: 'neither, keep it', question: 'and this', decidedAt: now } },
      { taskId: '9', meta: { state: 'withdrawn', recommend: 'A', question: 'taken back by its writer', closedAt: now } },
      { taskId: '8', meta: { state: 'decided', recommend: 'A', chosen: 'A', question: 'long ago', decidedAt: '2000-01-01T00:00:00.000Z' } },
    ];
    const dir = tmp('fake-kim');
    write(dir, {
      'kim.mjs': `const a = process.argv.slice(2);
if (a[0] === 'report') console.log(${JSON.stringify(JSON.stringify(words))});
else if (a[0] === 'decision' && a.includes('--server')) console.log(${JSON.stringify(JSON.stringify(decisions))});
else { console.error('no list here'); process.exit(1); }
`,
    });
    const out = execFileSync(process.execPath, [join(pack, 'scripts', 'facts.mjs')], { encoding: 'utf8', env: { ...process.env, KIM_CLI: join(dir, 'kim.mjs') } });
    expect(out).toContain('At most 3 proposals');
    expect(out).toContain('Counts: 1 owner words, 2 decisions, 1 unreadable');
    const facts = out.slice(out.indexOf('# Facts since'));
    expect(facts).toContain('#7: ask me less often');
    expect(facts).toContain('recommended A, chosen B: which way');
    expect(facts).toContain('answered in their own words "neither, keep it": and this');
    expect(facts).toContain('2 older entries of the owner did not fit');
    expect(facts).not.toMatch(/long ago|taken back/);
  });
});
