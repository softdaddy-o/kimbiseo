import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim hold <id> --reason --decider` and `kim resume <id>` (ledger V15 and V16, held-and-waiting.md): `kim show` and `kim ls` print the one wording.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

describe('kim hold and kim resume', () => {
  it('holds with a reason and a decider, shows them, refuses a bad decider, and resumes', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'precompile shaders');
    const bad = await kim(h, ['hold', id, '--reason', 'r', '--decider', 'nobody']);
    expect(bad.code).not.toBe(0);
    const held = await kim(h, ['hold', id, '--reason', 'waits for the art review', '--decider', 'person:mina']);
    expect(held.code).toBe(0);
    expect((await kim(h, ['show', id])).stdout).toContain('status: held — decider: mina — waits for the art review');
    expect((await kim(h, ['ls', '--state', 'held'])).stdout).toContain('[held — decider: mina — waits for the art review]');
    const listed = JSON.parse((await kim(h, ['ls', '--state', 'held', '--json'])).stdout) as { tasks: Array<{ id: string; status?: string }> };
    expect(listed.tasks.find((t) => t.id === id)?.status).toBe('held — decider: mina — waits for the art review');
    expect((await kim(h, ['resume', id])).code).toBe(0);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task).toMatchObject({ state: 'ready' });
  });

  it('a hold without options is the owner\'s, with a default reason', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'x');
    expect((await kim(h, ['hold', id])).code).toBe(0);
    expect((await kim(h, ['show', id])).stdout).toContain('status: held — decider: owner — held by the owner');
  });
});
