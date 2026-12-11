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
  it('lists open tasks with the end of the id and the open question count; --state, --project and --json narrow it; show takes the printed id', async () => {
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
    expect(human.stdout).toMatch(new RegExp(`${a.slice(-8)} .*first task`));
    expect(human.stdout).toMatch(new RegExp(`${b.slice(-8)} +review .*\\?1 +second task`));

    const json = JSON.parse((await kim(h, ['ls', '--json'])).stdout);
    expect(json.tasks.map((x: { id: string }) => x.id).sort()).toEqual([a, b].sort());
    expect(json.tasks.find((x: { id: string }) => x.id === b)).toMatchObject({ state: 'running', shown: 'review', openQuestions: 1 });

    const onlyDone = await kim(h, ['task', 'list', '--state', 'done']);
    expect(onlyDone.stdout).toMatch(/no tasks/);
    const bad = await kim(h, ['ls', '--state', 'nonsense']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toMatch(/unknown state/);

    const shown = await kim(h, ['show', b.slice(-8)]);
    expect(shown.stdout).toContain(`task ${b}`);
    expect(shown.stdout).toMatch(/open question .*\(result_review\).*\[approve \/ changes\]/);
    expect(shown.stdout).toMatch(/waiting for your acceptance/);
  });
});
