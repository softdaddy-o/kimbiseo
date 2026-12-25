import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim decision file|show|list|decide|withdraw` (decision-requests.md 6) and the decision item of `kim todo`.

const homes: TestHome[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
  for (const f of folders.splice(0)) await removeDirPatiently(f);
});

const body = { question: 'Which settings?', context: 'The bake looks soft.', options: [{ label: 'Keep', pros: ['fast'], cons: ['soft'], effect: 'Keeps it.' }, { label: 'Change', pros: ['sharp'], cons: ['slow'], effect: 'Rebakes it.' }], recommend: 'B', recommendWhy: 'Sharper', reversible: true, whyNow: 'The bake blocks the next build.', waitCost: 'The build stays idle.', undo: 'Change the setting back and rebake.', evidence: [{ label: 'bake report', ref: 'report:r1' }], noImages: 'nothing to compare' };

describe('kim decision', () => {
  it('files, lists, shows, decides and withdraws; a refusal names its next step; the open decision is a todo item', async () => {
    const home = makeHome();
    homes.push(home);
    const dir = mkdtempSync(join(tmpdir(), 'kb-dec-'));
    folders.push(dir);
    const file = join(dir, 'd.json');
    writeFileSync(file, JSON.stringify(body));
    const task = await seedTask(home, 'work');

    const filed = await kim(home, ['decision', 'file', '--task', task, '--from', file, '--json']);
    expect(filed.code, filed.stderr).toBe(0);
    const id = (JSON.parse(filed.stdout) as { id: string }).id;
    const text = await kim(home, ['decision', 'file', '--task', task, '--from', file]);
    expect(text.code).toBe(2);
    expect(text.stderr).toContain('refused: open-decision-exists (one decision is open on this task');
    expect((await kim(home, ['decision', 'list', '--state', 'open'])).stdout).toContain(id);
    const shown = (await kim(home, ['decision', 'show', id])).stdout;
    expect(shown).toContain('  - B. Change | then: Rebakes it.');
    expect(shown).toContain('B  kim decision decide ');
    expect(shown).toContain(`link: #/decision/${id}`);
    expect((await kim(home, ['todo'])).stdout).toContain(`decision:${id}`);

    expect((await kim(home, ['decision', 'decide', id])).code).toBe(2);
    expect((await kim(home, ['decision', 'decide', id, 'Z'])).stderr).toContain('refused: invalid-choice');
    const decided = await kim(home, ['decision', 'decide', id, '--accept-recommended', '--note', 'ok']);
    expect(decided.stdout.trim()).toBe(`decided ${id}`);
    expect((await kim(home, ['decision', 'show', id])).stdout).toContain('decided: B by user');
    expect((await kim(home, ['todo'])).stdout).not.toContain(`decision:${id}`);
    const again = await kim(home, ['decision', 'withdraw', id]);
    expect(again.code).toBe(2);
    expect(again.stderr).toContain('refused: not-open');
    expect((await kim(home, ['decision', 'list', '--state', 'decided'])).stdout).toContain(id);
    expect((await kim(home, ['decision', 'list', '--state', 'all'])).stdout).toContain(id);
    expect((await kim(home, ['decision', 'list', '--state', 'open'])).stdout).not.toContain(id);
    expect((await kim(home, ['decision', 'list', '--state', 'nope'])).stderr).toContain('open, decided, withdrawn, all');
    // the link prefix is the webBase of notify.json, the one the notifier uses
    mkdirSync(join(home.home, 'config'), { recursive: true });
    writeFileSync(join(home.home, 'config', 'notify.json'), JSON.stringify({ webBase: 'http://example.test:1/' }));
    expect((await kim(home, ['decision', 'show', id])).stdout).not.toContain('link:'); // decided: no link line
    const next = (JSON.parse((await kim(home, ['decision', 'file', '--task', task, '--from', file, '--json'])).stdout) as { id: string }).id;
    expect((await kim(home, ['decision', 'file', '--task', task, '--from', file])).stderr).toContain('open-decision-exists');
    expect((await kim(home, ['decision', 'show', next])).stdout).toContain(`link: http://example.test:1/#/decision/${next}`);
  });

  it('takes an answer in own words, from an argument and from a file, and show, list and --json print it as typed', async () => {
    const home = makeHome();
    homes.push(home);
    const dir = mkdtempSync(join(tmpdir(), 'kb-dec-'));
    folders.push(dir);
    const file = join(dir, 'd.json');
    writeFileSync(file, JSON.stringify(body));
    const task = await seedTask(home, 'work');
    const fileOne = async () => (JSON.parse((await kim(home, ['decision', 'file', '--task', task, '--from', file, '--json'])).stdout) as { id: string }).id;
    const id = await fileOne();
    expect((await kim(home, ['decision', 'decide', id, '--text', '  '])).stderr).toContain('refused: answer-empty');
    expect((await kim(home, ['decision', 'decide', id, 'A', '--text', 'x'])).stderr).toContain('refused: answer-shape');
    const words = '\uB458 \uB2E4 \uC544\uB2C8\uB2E4.\n  C\uB85C \uD55C\uB2E4. `x` $(y)';
    writeFileSync(join(dir, 'a.txt'), words);
    const done = await kim(home, ['decision', 'decide', id, '--text-file', join(dir, 'a.txt')]);
    expect(done.code, done.stderr).toBe(0);
    const shown = (await kim(home, ['decision', 'show', id])).stdout;
    expect(shown).toContain('decided in own words by user at ');
    expect(shown).toContain(words.split('\n').map((l) => `  ${l}`).join('\n'));
    expect((JSON.parse((await kim(home, ['decision', 'show', id, '--json'])).stdout) as { meta: { answer: string; chosen: null } }).meta).toMatchObject({ answer: words, chosen: null });
    expect((await kim(home, ['decision', 'list', '--state', 'decided'])).stdout).toContain('decided (own words) ');
    expect((await kim(home, ['show', task])).stdout).toContain(words.split('\n')[0]);
    expect((await kim(home, ['decision', 'decide', id, '--text', 'again'])).stderr).toContain('refused: not-open');
    const id2 = await fileOne();
    const answered = await kim(home, ['todo', 'answer', `decision:${id2}`, '--text', 'my words']);
    expect(answered.code, answered.stderr).toBe(0);
    expect((await kim(home, ['decision', 'show', id2])).stdout).toContain('  my words');
  });

  it('answers through kim todo answer decision:<id>, withdraws an open one, and refuses an unknown id and a bad file', async () => {
    const home = makeHome();
    homes.push(home);
    const dir = mkdtempSync(join(tmpdir(), 'kb-dec-'));
    folders.push(dir);
    const file = join(dir, 'd.json');
    writeFileSync(file, JSON.stringify(body));
    const task = await seedTask(home, 'work');
    const id = (JSON.parse((await kim(home, ['decision', 'file', '--task', task, '--from', file, '--json'])).stdout) as { id: string }).id;
    const answered = await kim(home, ['todo', 'answer', `decision:${id}`, 'A']);
    expect(answered.code, answered.stderr).toBe(0);
    expect((await kim(home, ['decision', 'show', id])).stdout).toContain('decided: A by user');

    const id2 = (JSON.parse((await kim(home, ['decision', 'file', '--task', task, '--from', file, '--json'])).stdout) as { id: string }).id;
    expect((await kim(home, ['decision', 'withdraw', id2])).stdout.trim()).toBe(`withdrew decision ${id2}`);
    expect((await kim(home, ['decision', 'show', 'nope'])).stderr).toContain('refused: unknown');
    writeFileSync(file, JSON.stringify({ ...body, options: [body.options[0]] }));
    expect((await kim(home, ['decision', 'file', '--task', task, '--from', file])).stderr).toContain('refused: evidence-invalid:decision');
    expect((await kim(home, ['decision', 'file', '--task', task, '--from', join(dir, 'missing.json')])).code).toBe(2);
  });
});
