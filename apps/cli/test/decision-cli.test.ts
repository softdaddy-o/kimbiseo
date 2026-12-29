import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { USER } from '@kimbiseo/contracts';
import { createHost, openCredentialStore } from '@kimbiseo/host';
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
    // a closed decision says what stands, whatever is answered, and stays as it is
    const late = await kim(home, ['decision', 'decide', id, 'A', '--note', 'no']);
    expect([late.code, late.stdout]).toEqual([2, '']);
    expect(late.stderr.trim()).toBe('refused: not-open (the decision is already closed: kim decision show <id> says how); your answer was not stored; stored answer: B: ok (by user)');
    expect((await kim(home, ['decision', 'decide', id, '--accept-recommended', '--note', 'ok'])).stderr).toContain('refused: not-open');
    expect(JSON.parse((await kim(home, ['decision', 'decide', id, 'A', '--json'])).stdout)).toMatchObject({ ok: false, reason: 'not-open', stands: { status: 'answered', answer: { choice: 'B', text: 'ok' }, by: 'user' } });
    expect((await kim(home, ['decision', 'show', id])).stdout).toContain('decided: B by user');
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
    expect((await kim(home, ['decision', 'decide', id, '--text', ''])).stderr).toContain('refused: answer-empty');
    expect((await kim(home, ['decision', 'decide', id, ''])).stderr).toContain('refused: invalid-choice');
    expect((await kim(home, ['decision', 'decide', id, 'A', '--text', 'x'])).stderr).toContain('refused: answer-shape');
    expect((await kim(home, ['decision', 'decide', id, '--text', 'x', '--note', 'y'])).stderr).toContain('refused: answer-shape');
    expect((await kim(home, ['decision', 'decide', id, 'A', '--note', 'n'.repeat(401)])).stderr).toContain('refused: text-too-long');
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
    expect((await kim(home, ['decision', 'decide', id, '--text', 'again'])).stderr).toContain(`stored answer: ${words} (by user)`);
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
    expect((await kim(home, ['decision', 'decide', id2, 'A'])).stderr).toContain('; your answer was not stored; it was closed without an answer');
    expect((await kim(home, ['decision', 'decide', 'nope', 'A'])).stderr).toContain('refused: unknown');
    expect((await kim(home, ['decision', 'show', 'nope'])).stderr).toContain('refused: unknown');
    writeFileSync(file, JSON.stringify({ ...body, options: [body.options[0]] }));
    expect((await kim(home, ['decision', 'file', '--task', task, '--from', file])).stderr).toContain('refused: evidence-invalid:decision');
    expect((await kim(home, ['decision', 'file', '--task', task, '--from', join(dir, 'missing.json')])).code).toBe(2);
  });

  it('only the owner decides: a session, a coordinator and a caller nobody knows are refused, on an open and on a closed decision, and learn nothing of the answer', async () => {
    const home = makeHome();
    homes.push(home);
    const dir = mkdtempSync(join(tmpdir(), 'kb-dec-'));
    folders.push(dir);
    const file = join(dir, 'd.json');
    writeFileSync(file, JSON.stringify(body));
    const id = (JSON.parse((await kim(home, ['decision', 'file', '--task', await seedTask(home, 'work'), '--from', file, '--json'])).stdout) as { id: string }).id;
    const coordinator = openCredentialStore(home.home).issue(USER, 'user', { kind: 'coordinator', subject: '1f8fad5b-d9cb-469f-a165-70867728950e' });
    if (!('token' in coordinator)) throw new Error(coordinator.refusal);
    const callers: Array<[string, Record<string, string>]> = [
      ['a session', { KIM_SESSION_ID: '0f8fad5b-d9cb-469f-a165-70867728950e' }],
      ['a coordinator', { KIM_TOKEN: coordinator.token }],
      ['a caller without a name', {}], // the home has a credential now, so nobody is taken for the owner
    ];
    const answers = [['A'], ['--accept-recommended', '--note', 'ok'], ['--text', '']];
    const refusedAll = async () => {
      for (const [who, env] of callers)
        for (const a of answers) {
          const r = await kim({ ...home, env: { ...home.env, ...env } }, ['decision', 'decide', id, ...a]);
          expect([who, a, r.code, r.stdout, r.stderr.trim()]).toEqual([who, a, 2, '', 'refused: not-owner (only the owner decides; a decision is withdrawn by its requester or the owner)']);
        }
    };
    await refusedAll();
    expect((await kim(home, ['decision', 'list', '--state', 'open'])).stdout).toContain(id);
    const host = await createHost({ home: home.home, env: home.env });
    try { expect(await host.ledger.decideDecision({ commandId: 'owner', id, by: 'user', choice: 'A', note: 'a secret' })).toMatchObject({ ok: true }); } finally { await host.close(); }
    await refusedAll();
  });
});
