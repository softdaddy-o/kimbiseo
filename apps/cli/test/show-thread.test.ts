import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, openAsHost, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim show` of a thread that is longer than one answer (#2155 lost its newest entries): the newest are shown, the rest is counted and can be paged.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

describe('kim show on a long thread', { timeout: 300_000 }, () => {
  it.each([1001, 2500])('%i entries: the newest is there, the cut is named, --before goes back', async (n) => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'say hello', { state: 'backlog' });
    const host = await openAsHost(h);
    try {
      for (let i = 1; i <= n; i++) await host.ledger.addThread({ commandId: `fill-${i}`, taskId: id, by: 'user', kind: 'comment', text: `comment ${i}` });
    } finally {
      await host.close();
    }
    const json = JSON.parse((await kim(h, ['show', id, '--json'])).stdout);
    const extra = json.threadCut.total - n; // lines the ledger wrote itself
    expect(json.thread).toHaveLength(1000);
    expect(json.thread.at(-1).text).toBe(`comment ${n}`);
    expect(json.threadCut).toEqual({ total: n + extra, older: n + extra - 1000, newer: 0 });

    const text = (await kim(h, ['show', id])).stdout;
    expect(text).toContain(`comment ${n}`);
    expect(text).toContain(`thread (1000 of ${n + extra}; ${n + extra - 1000} older not shown: kim show ${id} --before ${json.thread[0].seq}):`);

    const back = (await kim(h, ['show', id, '--before', String(json.thread[0].seq)])).stdout;
    expect(back).toContain('1000 newer not shown: kim show');
    expect(back).toContain(`comment ${n - 1000}\n`);
    expect(back).not.toContain(`comment ${n}\n`);
    expect((await kim(h, ['show', id, '--before', 'x'])).code).toBe(2);
  });
});
