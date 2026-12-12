import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim task executor <id> kim|session|inherit` (ledger V25 through dispatcher.setExecutor): prints the value, a refusal prints its name and exits 2.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

describe('kim task executor', () => {
  it('sets session, then clears it, leaving one note per change on the thread', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'own fix');
    const r = await kim(h, ['task', 'executor', id, 'session', '--reason', 'my own fix']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(`executor of #${id}: session`);
    const shown = JSON.parse((await kim(h, ['show', id, '--json'])).stdout) as { task: { executor: string | null }; thread: Array<{ text: string }> };
    expect(shown.task.executor).toBe('session');
    expect(shown.thread.map((e) => e.text)).toEqual(['executor inherit -> session: my own fix']);
    expect((await kim(h, ['task', 'executor', `#${id}`, 'inherit'])).code).toBe(0);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.executor).toBeNull();
  });

  it('a bad value or a missing task exits 2 and changes nothing', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'own fix');
    const bad = await kim(h, ['task', 'executor', id, 'robot']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toMatch(/kim, session or inherit/);
    const none = await kim(h, ['task', 'executor', 'no-such-task', 'session']);
    expect(none.code).toBe(2);
    expect(none.stderr).toMatch(/refused/);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.executor).toBeNull();
  });
});
