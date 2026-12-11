import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim task priority <id> <0-1000> --reason "<text>"` (ledger V24): sets the priority, prints old -> new, and a refusal prints its name and exits 2.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

describe('kim task priority', () => {
  it('sets the priority, prints old -> new, leaves a note on the thread and takes the short id', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'rank me');
    const r = await kim(h, ['task', 'priority', id, '900', '--reason', 'customer is waiting']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(`priority of ${id}: 500 -> 900`);
    const short = await kim(h, ['task', 'priority', id.slice(-8), '100', '--reason', 'less urgent', '--json']);
    expect(short.code).toBe(0);
    expect(JSON.parse(short.stdout)).toMatchObject({ ok: true, taskId: id, priority: { from: 900, to: 100 } });
    const shown = await kim(h, ['show', id, '--json']);
    const body = JSON.parse(shown.stdout) as { task: { priority: number }; thread: Array<{ text: string; kind: string }> };
    expect(body.task.priority).toBe(100);
    expect(body.thread.map((e) => e.text)).toEqual(['priority 500 -> 900: customer is waiting', 'priority 900 -> 100: less urgent']);
    // the same value again answers ok and adds nothing
    const again = await kim(h, ['task', 'priority', id, '100', '--reason', 'same']);
    expect(again.code).toBe(0);
    expect(again.stdout.trim()).toBe(`priority of ${id}: 100 -> 100`);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).thread).toHaveLength(2);
  });

  it('a refusal prints its name and exits 2; a bad value or reason exits 2 before anything is sent', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'rank me');
    const none = await kim(h, ['task', 'priority', 'no-such-task', '10', '--reason', 'r']);
    expect(none.code).toBe(2);
    expect(none.stderr).toMatch(/refused: no-such-task/);
    const high = await kim(h, ['task', 'priority', id, '1001', '--reason', 'r']);
    expect(high.code).toBe(2);
    expect(high.stderr).toMatch(/0 to 1000/);
    expect((await kim(h, ['task', 'priority', id, 'high', '--reason', 'r'])).code).toBe(2);
    expect((await kim(h, ['task', 'priority', id, '-5', '--reason', 'r'])).code).toBe(2);
    const empty = await kim(h, ['task', 'priority', id, '10', '--reason', '   ']);
    expect(empty.code).toBe(2);
    expect(empty.stderr).toMatch(/--reason/);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.priority).toBe(500);
  });

  it('with --http it needs the owner token and never prints it', async () => {
    const h = makeHome();
    homes.push(h);
    const secret = 'owner-token-that-must-not-appear-0123456789';
    delete h.env.KIM_HTTP_TOKEN;
    const missing = await kim(h, ['task', 'priority', 'x', '10', '--reason', 'r', '--http', 'http://127.0.0.1:9']);
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toMatch(/KIM_HTTP_TOKEN/);
    h.env.KIM_HTTP_TOKEN = secret;
    try {
      const down = await kim(h, ['task', 'priority', 'x', '10', '--reason', 'r', '--http', 'http://127.0.0.1:9']);
      expect(down.code).not.toBe(0);
      expect(down.stdout + down.stderr).not.toContain(secret);
    } finally {
      delete h.env.KIM_HTTP_TOKEN;
    }
  });
});
