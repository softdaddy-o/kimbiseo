import { describe, expect, it } from 'vitest';
import { boot, mk, ok, toAsking } from './helpers.js';
import type { H } from './helpers.js';

// A thread longer than one answer can hold: who asks for its present gets the newest entries, and every cut is counted.

/** `n` entries on the task: comment 1 ... comment n. */
async function fill(h: H, taskId: string, n: number): Promise<void> {
  for (let i = 1; i <= n; i++) await ok(h.c.addThread({ commandId: h.cid(), taskId, by: 'user', kind: 'comment', text: `comment ${i}` }));
}
const texts = (rows: Array<{ text: string }>) => rows.map((r) => r.text);

describe.each([1001, 2500])('a thread of %i entries', (n) => {
  it('gives its newest page with what is left out, and page by page all of it, without a gap or a repeat', async () => {
    const h = await boot();
    const other = await mk(h);
    const { id: taskId } = await mk(h);
    await ok(h.c.addThread({ commandId: h.cid(), taskId: other.id, by: 'user', kind: 'comment', text: 'of another task' }));
    await fill(h, taskId, n);

    const last = await h.c.threadPage({ taskId, limit: 1000 });
    expect(last).toMatchObject({ total: n, older: n - 1000, newer: 0 });
    expect(last.rows).toHaveLength(1000);
    expect(last.rows.at(-1)!.text).toBe(`comment ${n}`);

    const seen: string[] = [];
    for (let page = last; ; page = await h.c.threadPage({ taskId, limit: 1000, beforeSeq: page.rows[0]!.seq })) {
      expect(page.older + page.rows.length + page.newer).toBe(n);
      expect(page.newer).toBe(seen.length);
      seen.unshift(...texts(page.rows));
      if (page.older === 0) break;
    }
    expect(seen).toEqual(Array.from({ length: n }, (_x, i) => `comment ${i + 1}`));
  });

  it('the reading before a question goes to the owner has the newest entries and the count of the older ones', async () => {
    const h = await boot();
    const a = await toAsking(h, { title: 'asks' });
    const before = (await h.c.threadPage({ taskId: a.id, limit: 1 })).total;
    await fill(h, a.id, n);
    const r = (await h.c.briefReading({ askId: a.askId }))!;
    expect(texts(r.lastThread)).toEqual(Array.from({ length: 10 }, (_x, i) => `comment ${n - 9 + i}`));
    expect(r.olderThread).toBe(before + n - 10);
  });
});

it('rows of a newer version are not counted, and a walk goes on behind them', async () => {
  const h = await boot();
  const { id: taskId } = await mk(h);
  const at = h.iso();
  await h.storage.namespace('ledger').transaction(async (tx) => {
    for (let i = 1; i <= 30; i++) await tx.append('thread', { v: i > 2 && i <= 25 ? 99 : 1, taskId, at, by: 'user', kind: 'comment', text: `row ${i}`, runId: null, ref: null });
  });
  const first = await h.c.thread({ taskId, afterSeq: 0, limit: 5 });
  expect(texts(first)).toEqual(['row 1', 'row 2', 'row 26', 'row 27', 'row 28']);
  expect(texts(await h.c.thread({ taskId, afterSeq: first[1]!.seq, limit: 5 }))).toEqual(['row 26', 'row 27', 'row 28', 'row 29', 'row 30']);
  expect(texts(await h.c.thread({ taskId, order: 'desc', limit: 6 }))).toEqual(['row 30', 'row 29', 'row 28', 'row 27', 'row 26', 'row 2']);
  expect(await h.c.threadPage({ taskId, limit: 6 })).toMatchObject({ total: 7, older: 1, newer: 0, rows: [{ text: 'row 2' }, {}, {}, {}, {}, { text: 'row 30' }] });
});

it('an empty thread and a page before the first entry are empty pages, not an error', async () => {
  const h = await boot();
  const { id: taskId } = await mk(h);
  expect(await h.c.threadPage({ taskId })).toEqual({ rows: [], total: 0, older: 0, newer: 0 });
  await fill(h, taskId, 2);
  const [first] = (await h.c.threadPage({ taskId })).rows;
  expect(await h.c.threadPage({ taskId, beforeSeq: first!.seq })).toEqual({ rows: [], total: 2, older: 0, newer: 2 });
});
