import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FeedbackInput, newFeedbackMeta } from '@kimbiseo/contracts';
import { feedbackAnswers, renderFeedback } from '../src/feedback-view.js';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim feedback file|show|answers|list|close|withdraw` (feedback-requests.md 5) and the feedback item of `kim todo`.

const homes: TestHome[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
  for (const f of folders.splice(0)) await removeDirPatiently(f);
});

describe('the answers a requester works with', () => {
  it('name the turn of the ledger, which knows of drafts the requester is not shown, and hold the texts from before the request', () => {
    const meta = newFeedbackMeta(FeedbackInput.parse({ title: 'Design documents', items: [{ title: 'Combat', sentBefore: { text: 'Too long.', at: '2029-06-01T08:00:00.000Z' } }] }), 'session:x');
    const row = { id: 'f', taskId: '7', at: '2029-06-02T08:00:00.000Z', turn: 'owner' as const, request: meta };
    expect(feedbackAnswers(row)).toMatchObject({ turn: 'owner', written: 1, answers: [{ texts: [{ text: 'Too long.' }] }] });
    expect(renderFeedback(row).join('\n')).toContain("open, the owner's turn");
    expect(renderFeedback(row).join('\n')).toContain('Too long.');
  });
});

describe('kim feedback', () => {
  it('files a list, shows it, gives the answers, and ends it; a refusal names its next step; the open request is a todo item', async () => {
    const home = makeHome();
    homes.push(home);
    const dir = mkdtempSync(join(tmpdir(), 'kb-fb-'));
    folders.push(dir);
    const file = join(dir, 'f.json');
    writeFileSync(file, '\uFEFF' + JSON.stringify({ title: 'Design documents', items: [{ title: 'Combat', link: 'https://docs.example/1', questions: ['Too long?'] }, { title: 'Growth' }] }));
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ title: 'x', items: [{ title: 'A', link: 'a/b' }] }));
    const task = await seedTask(home, 'work');

    const wrong = await kim(home, ['feedback', 'file', '--task', task, '--from', bad]);
    expect([wrong.code, wrong.stderr.trim().split('\n').pop()]).toEqual([2, '  items.0.link: a full web address']);
    const filed = await kim(home, ['feedback', 'file', '--task', task, '--from', file, '--json']);
    expect(filed.code, filed.stderr).toBe(0);
    const id = (JSON.parse(filed.stdout) as { id: string }).id;
    const twice = await kim(home, ['feedback', 'file', '--task', task, '--from', file]);
    expect(twice.code).toBe(2);
    expect(twice.stderr).toContain(`refused: open-feedback-exists (one request is open on this task`);
    expect(twice.stderr).toContain(`existing: ${id}`);
    const shown = (await kim(home, ['feedback', 'show', id])).stdout;
    for (const x of ["open, the owner's turn  Design documents", 'written: 0 of 2', '1. Combat  (not yet)', '? Too long?', `link: #/feedback/${id}`]) expect(shown).toContain(x);
    expect((await kim(home, ['feedback', 'list', '--state', 'open'])).stdout).toContain(`${id}  open, the owner's turn  0 of 2 written`);
    expect((await kim(home, ['todo'])).stdout).toContain(`feedback:${id}`);
    expect(JSON.parse((await kim(home, ['feedback', 'answers', id, '--json'])).stdout)).toMatchObject({ id, turn: 'owner', written: 0, items: 2, answers: [{ id: '1', title: 'Combat', texts: [] }, { id: '2', texts: [] }] });
    expect((await kim(home, ['feedback', 'show', 'nope'])).stderr).toContain('refused: unknown');

    expect((await kim(home, ['feedback', 'withdraw', id, '--reason', 'wrong list'])).stdout.trim()).toBe(`withdrew feedback request ${id}`);
    expect((await kim(home, ['feedback', 'show', id])).stdout).toMatch(/withdrawn at .* by user: wrong list/);
    const late = await kim(home, ['feedback', 'close', id]);
    expect([late.code, late.stderr.trim()]).toEqual([2, 'refused: not-open (the request is already closed: kim feedback show <id> says how)']);
    expect((await kim(home, ['todo'])).stdout).not.toContain(`feedback:${id}`);
  });
});
