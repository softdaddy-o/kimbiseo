import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim close`: the ledger requires a reason in the close evidence (V17); the command must send one.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

describe('kim close', () => {
  it('ends a task with the default reason, and with --reason', async () => {
    const h = makeHome();
    homes.push(h);
    const a = await seedTask(h, 'close me');
    const b = await seedTask(h, 'close me too');

    const r1 = await kim(h, ['close', a, '--json']);
    expect(r1.code).toBe(0);
    expect(JSON.parse(r1.stdout)).toMatchObject({ ok: true, state: 'done' });

    const r2 = await kim(h, ['close', b, '--reason', 'test task', '--json']);
    expect(r2.code).toBe(0);
    expect(JSON.parse(r2.stdout)).toMatchObject({ ok: true, state: 'done' });

    const show = JSON.parse((await kim(h, ['show', b, '--json'])).stdout);
    expect(show.task.state).toBe('done');
  });
});
