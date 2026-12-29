import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openBackend } from '../src/backend.js';
import { openAsHost, kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim todo` on a real ledger (action-items.md 5.1, unit AI-4): list, show, answer, assign.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

async function seedAsk(h: TestHome): Promise<{ taskId: string; askId: string }> {
  const taskId = await seedTask(h, 'say hello');
  const opened = { backend: await openAsHost(h) };
  const be = opened.backend;
  try {
    await be.ledger.transition({ commandId: 'seed-start', taskId, event: 'run-start', rev: 1, actor: 'dispatcher', evidence: { runId: 'run-seed' } });
    const t = await be.ledger.get({ id: taskId });
    const r = await be.ledger.transition({ commandId: 'seed-ask', taskId, event: 'run-end:ask', rev: t!.rev, actor: 'dispatcher', evidence: { runId: 'run-seed', ask: { kind: 'direction', subject: 'which-way', question: 'Which way?', options: ['a', 'b'], recommend: 'b' } } });
    if (!r.ok) throw new Error(r.reason);
    return { taskId, askId: r.askId as string };
  } finally {
    await be.close();
  }
}

describe('kim todo on a real ledger', { timeout: 150_000 }, () => {
  it('a question nobody has read for is not in the list of the owner; `todo brief` gives what to read and stores the sentence (2198)', async () => {
    const h = makeHome();
    homes.push(h);
    // The question was open before the setting was turned on: a run that asks now gives its sentence itself.
    const { taskId, askId } = await seedAsk(h);
    writeFileSync(join(h.home, 'config', 'owner-questions.json'), JSON.stringify({ briefs: 'on' }));
    expect((await kim(h, ['todo'])).stdout).toMatch(/person:owner - 0 open/);
    const held = (await kim(h, ['todo', '--actor', 'person:coordinator'])).stdout;
    expect(held).toContain(`ask:${askId}`);
    expect(held).toContain('not put to the owner: nobody has read for an earlier answer yet');
    expect((await kim(h, ['show', taskId])).stdout).toContain(`question ${askId} is with the coordinator, not put to the owner`);
    const reading = JSON.parse((await kim(h, ['todo', 'brief', `ask:${askId}`, '--json'])).stdout) as { searched: unknown; ask: { options: string[] } };
    const file = join(h.home, 'brief.json');
    const brief = { state: 'ready', what: 'Shall it go left or right?', options: reading.ask.options.map((id) => ({ id, label: `Way ${id}`, effect: `It goes ${id}.` })), recommend: 'b', recommendWhy: 'It is shorter.' };
    writeFileSync(file, JSON.stringify(brief));
    const refused = await kim(h, ['todo', 'brief', `ask:${askId}`, '--file', file]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toContain('searched');
    writeFileSync(file, JSON.stringify({ ...brief, searched: reading.searched }));
    expect((await kim(h, ['todo', 'brief', `ask:${askId}`, '--file', file])).stdout).toContain('stored: ready');
    const shown = (await kim(h, ['todo', 'show', `ask:${askId}`])).stdout;
    expect(shown).toContain('To decide: Shall it go left or right?');
    expect(shown).toContain('Way a | then: It goes a.');
    expect(shown).toContain('Recommended: Way b: It is shorter.');
    expect((await kim(h, ['todo'])).stdout).toMatch(/person:owner - 1 open/);
  });

  it('the owner sees the number of ready tasks open to any person, and a task given to the owner by name as work', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'open to any person');
    expect((await kim(h, ['task', 'assign', id, 'session:*', 'person:*', '--reason', 'anyone'])).code).toBe(0);
    const mine = (await kim(h, ['todo'])).stdout;
    expect(mine).toContain('person:owner - 0 open');
    expect(mine).toContain('ready for anyone: 1 (kim todo --actor "person:*")');
    expect((await kim(h, ['todo', '--json'])).stdout.trim()).toBe('[]');
    expect((await kim(h, ['todo', '--kind', 'work'])).stdout).not.toContain('ready for anyone');
    expect((await kim(h, ['todo', '--actor', 'person:*'])).stdout).toContain('open to any person');
    expect((await kim(h, ['task', 'assign', id, 'person:owner', '--reason', 'by name'])).code).toBe(0);
    const named = (await kim(h, ['todo'])).stdout;
    expect(named).toContain('person:owner - 1 open');
    expect(named).not.toContain('ready for anyone');
  });

  it('lists, shows, answers and then shows nothing', async () => {
    const h = makeHome();
    homes.push(h);
    const { taskId, askId } = await seedAsk(h);
    const listed = await kim(h, ['todo']);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toMatch(/person:owner - 1 open/);
    expect(listed.stdout).toContain(`ask:${askId}`);
    const json = JSON.parse((await kim(h, ['todo', '--json'])).stdout) as Array<{ id: string; kind: string }>;
    expect(json.map((i) => i.id)).toEqual([`ask:${askId}`]);
    expect((await kim(h, ['todo', '--kind', 'submit', '--json'])).stdout.trim()).toBe('[]');
    expect((await kim(h, ['todo', '--task', taskId, '--first', '--json'])).stdout).toContain(askId);
    const all = await kim(h, ['todo', '--actor', 'all', '--json']);
    expect(all.stderr).toBe('');
    expect(JSON.parse(all.stdout)).toHaveLength(1); // the owner may read every actor's items
    expect((await kim(h, ['todo', '--project', 'no-such-project', '--json'])).stdout.trim()).toBe('[]'); // this item belongs to no project
    expect((await kim(h, ['todo', '--kind', 'nonsense'])).code).toBe(2);
    // The owner card (owner-card.md): `show` prints its rows and the commands, and `--full` prints the same card under each line of the list.
    const shown = (await kim(h, ['todo', 'show', `ask:${askId}`])).stdout;
    expect(shown).toContain('To decide: Which way?');
    expect(shown).toMatch(/Options:\n\s+- a \| then: The task becomes ready to run\.\n\s+- b \| then:/);
    expect(shown).toContain('Recommended: b');
    expect(shown).toContain(`b  kim todo answer ask:${askId} b   [button: b]`);
    const full = (await kim(h, ['todo', '--full'])).stdout;
    expect(full).toContain(`ask:${askId}`);
    expect(full).toContain('      To decide: Which way?');
    expect(full).toContain('      Answer with:');
    expect((await kim(h, ['todo'])).stdout).not.toContain('Answer with:');
    const bad = await kim(h, ['todo', 'answer', `ask:${askId}`, 'z']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toMatch(/invalid-choice/);
    const done = await kim(h, ['todo', 'answer', `ask:${askId}`, '--accept-recommended']);
    expect(done.code).toBe(0);
    expect(done.stdout).toMatch(/answered ask:/);
    expect((await kim(h, ['todo', '--json'])).stdout.trim()).toBe('[]');
    // The same command typed again is a repeat: it writes nothing more and says the same; another command id meets a question that is not open any more.
    const again = await kim(h, ['todo', 'answer', `ask:${askId}`, '--accept-recommended']);
    expect(again.code).toBe(0);
    expect((await kim(h, ['todo', 'answer', `ask:${askId}`, 'a', '--command-id', 'other'])).stderr).toMatch(/refused: not-open; your answer was not stored; stored answer: b \(by user\)/);
    expect((await kim(h, ['todo', 'ack', `ask:${askId}`])).stderr).toMatch(/not-a-notice/);
  });

  it('assign hands the question to a session, which then lists it and the owner no longer does', async () => {
    const h = makeHome();
    homes.push(h);
    const { askId } = await seedAsk(h);
    const to = 'session:7ffa0cb1-0000-4000-8000-000000000001';
    expect((await kim(h, ['todo', 'assign', `ask:${askId}`, 'nonsense'])).code).toBe(2);
    const r = await kim(h, ['todo', 'assign', `ask:${askId}`, to]);
    expect(r.code).toBe(0);
    expect((await kim(h, ['todo', '--json'])).stdout.trim()).toBe('[]');
    expect(JSON.parse((await kim(h, ['todo', '--actor', to, '--json'])).stdout)).toHaveLength(1);
  });

  it('ack closes a notice, and a repeat of the same command is the same answer', async () => {
    const h = makeHome();
    homes.push(h);
    const taskId = await seedTask(h, 'finished work');
    const opened = await openBackend({ home: h.home, env: h.env, graceMs: 3000 });
    if (!opened.ok) throw new Error(opened.reason);
    let noticeId = '';
    try {
      const r = await opened.backend.ledger.openNotice({ commandId: 'seed-notice', taskId, actor: 'user', key: 'k1', text: 'The report is ready' });
      if (!r.ok) throw new Error(r.reason);
      noticeId = r.askId;
    } finally {
      await opened.backend.close();
    }
    const listed = JSON.parse((await kim(h, ['todo', '--json'])).stdout) as Array<{ id: string; kind: string }>;
    expect(listed.map((i) => [i.id, i.kind])).toEqual([[`ask:${noticeId}`, 'read']]);
    const ack = await kim(h, ['todo', 'ack', `ask:${noticeId}`]);
    expect(ack.code, ack.stderr).toBe(0);
    expect((await kim(h, ['todo', '--json'])).stdout.trim()).toBe('[]');
    expect((await kim(h, ['todo', 'ack', `ask:${noticeId}`])).code).toBe(0); // the stable command id makes a repeat the same answer
  });
});
