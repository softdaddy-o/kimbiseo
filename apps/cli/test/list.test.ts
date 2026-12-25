import { afterEach, describe, expect, it } from 'vitest';
import { openBackend } from '../src/backend.js';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim list`: the open tasks, one line each; a running task that only waits for the user's word on its result shows as review.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

describe('kim list', () => {
  it('lists open tasks as #<number> with the open question count; --state, --project and --json narrow it; show takes the printed number', async () => {
    const h = makeHome();
    homes.push(h);
    const a = await seedTask(h, 'first task');
    let b = '';
    const opened = await openBackend({ home: h.home, env: h.env, graceMs: 3000 });
    if (!opened.ok) throw new Error(opened.reason);
    try {
      const created = await opened.backend.ledger.create({ commandId: 'ls-create', title: 'second task', body: { prompt: 'second task' }, lane: 'fast', actor: 'user', ack: 'user' });
      if (!created.ok) throw new Error('create refused: ' + created.reason);
      b = created.id;
      const t = await opened.backend.ledger.get({ id: b });
      // a running task with a result question: V5 (result with ack=user) keeps it running and opens the question
      const started = await opened.backend.ledger.transition({ commandId: 'ls-start', taskId: b, event: 'run-start', rev: t!.rev, actor: 'dispatcher', evidence: { runId: 'run-ls' } });
      if (!started.ok) throw new Error(`run-start refused: ${started.reason}`);
      const t2 = await opened.backend.ledger.get({ id: b });
      const art = await opened.backend.ledger.registerArtifact({ commandId: 'ls-art', taskId: b, kind: 'result', path: 'out/result.md', meta: {} });
      if (!art.ok) throw new Error('artifact refused: ' + art.reason);
      const ended = await opened.backend.ledger.transition({ commandId: 'ls-end', taskId: b, event: 'run-end:result', rev: t2!.rev, actor: 'dispatcher', evidence: { runId: 'run-ls', artifactId: art.id } });
      if (!ended.ok) throw new Error(`run-end refused: ${ended.reason}`);
    } finally {
      await opened.backend.close();
    }

    const human = await kim(h, ['task', 'list']);
    expect(human.code).toBe(0);
    expect(human.stdout).toMatch(new RegExp(`#${a} .*first task`));
    expect(human.stdout).toMatch(new RegExp(`#${b} +review .*\\?1 +second task`));

    const json = JSON.parse((await kim(h, ['ls', '--json'])).stdout);
    expect(json.tasks.map((x: { id: string }) => x.id).sort()).toEqual([a, b].sort());
    expect(json.tasks.find((x: { id: string }) => x.id === b)).toMatchObject({ state: 'running', shown: 'review', openQuestions: 1 });

    // --asked: the tasks that wait for the user (an open question or a result to check): what the web board calls "For you"
    expect(JSON.parse((await kim(h, ['ls', '--json', '--asked'])).stdout).tasks.map((x: { id: string }) => x.id)).toEqual([b]);

    const onlyDone = await kim(h, ['task', 'list', '--state', 'done']);
    expect(onlyDone.stdout).toMatch(/no tasks/);
    const bad = await kim(h, ['ls', '--state', 'nonsense']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toMatch(/unknown state/);

    const shown = await kim(h, ['show', b]);
    expect(shown.stdout).toContain(`task #${b}`);
    expect((await kim(h, ['show', `#${b}`])).stdout).toContain(`task #${b}`);
    // The number is parsed exactly: no prefix or suffix match, no leading zero, no old id.
    for (const bad of [`0${b}`, `${b}0`, 'task-0001', '01HZZ00000000000000000AAAA']) {
      const none = await kim(h, ['show', bad]);
      expect(none.code, bad).toBe(1);
      expect(none.stdout, bad).toContain('no such task');
    }
    // `--limit` cuts the most recently changed first.
    const newest = JSON.parse((await kim(h, ['ls', '--json', '--limit', '1'])).stdout);
    expect(newest.tasks.map((x: { id: string }) => x.id)).toEqual([b]);
    expect(shown.stdout).toMatch(/your decision \(question \w+\):/);
    // The owner card (owner-card.md): the words of each option come from the workflow, the card adds the result rows and the commands.
    expect(shown.stdout).toMatch(/Missing: (result|conclusion)/); // the seeded run has no report text
    expect(shown.stdout).toMatch(/approve\. Finish as is \| then: The task becomes done\./);
    expect(shown.stdout).toMatch(/changes\. Give feedback \| then: The task becomes ready to run\./);
    expect(shown.stdout).toContain('Recommended: approve');
    expect(shown.stdout).toMatch(/approve {2}kim todo answer ask:\w+ approve {3}\[button: Finish as is\]/);
  });
});

describe('kim ls: search, priority, order and the asked filter', () => {
  it('narrows and orders like the board of the web does (same rules, same fixture)', async () => {
    const h = makeHome();
    homes.push(h);
    const ids: Record<string, string> = {};
    const opened = await openBackend({ home: h.home, env: h.env, graceMs: 3000 });
    if (!opened.ok) throw new Error(opened.reason);
    try {
      for (const [key, title, project, priority] of [['a', 'Fix login page', 'web', 5], ['b', 'Write the Docs', 'docs', 9], ['c', 'Deploy server', 'web', 5], ['d', 'Loose idea', null, 0]] as const) {
        const r = await opened.backend.ledger.create({ commandId: `ls-${key}`, title, body: { prompt: title }, lane: 'fast', actor: 'user', ack: 'user', priority, project });
        if (!r.ok) throw new Error(r.reason);
        ids[key] = r.id;
      }
    } finally {
      await opened.backend.close();
    }
    const list = async (...args: string[]) => (JSON.parse((await kim(h, ['ls', '--json', ...args])).stdout).tasks as Array<{ id: string; priority: number }>).map((t) => t.id);
    const { a, b, c, d } = ids as Record<'a' | 'b' | 'c' | 'd', string>;
    expect((await list('--search', 'LOGIN')).sort()).toEqual([a]);
    expect((await list('--search', 'web deploy')).sort()).toEqual([c]);
    expect((await list('--search', `#${b}`)).sort()).toEqual([b]);
    expect((await list('--search', 'docs')).sort()).toEqual([b]);
    expect((await list('--min-priority', '5')).sort()).toEqual([a, b, c].sort());
    expect(await list('--sort', 'priority')).toEqual([b, a, c, d]);
    expect(await list('--sort', 'priority', '--asc')).toEqual([d, a, c, b]);
    expect(await list('--sort', 'id', '--asc')).toEqual([a, b, c, d]);
    expect(await list('--sort', 'title', '--asc')).toEqual([c, a, d, b]);
    expect(await list('--asked')).toEqual([]);
    expect(JSON.parse((await kim(h, ['ls', '--json'])).stdout).tasks[0]).toHaveProperty('priority');
    expect((await kim(h, ['ls', '--sort', 'luck'])).code).toBe(2);
    expect((await kim(h, ['ls', '--min-priority', 'x'])).code).toBe(2);
  });
});
