import { describe, expect, it } from 'vitest';
import { threadHeading, threadTail } from '../src/thread-tail.js';

// A command line can be newer than the server it talks to: it then reads with the query that server has, and says that it cannot count.
const entry = (seq: number) => ({ seq, taskId: '1', at: '2030-01-01T00:00:00.000Z', by: 'user', kind: 'comment', text: `t${seq}`, runId: null, ref: null });
const older = (n: number, message = 'ledger.threadPage is not in the contract') => {
  const all = Array.from({ length: n }, (_x, i) => entry(i + 1));
  return {
    threadPage: async () => { throw new Error(message); },
    thread: async ({ limit }: { limit: number }) => [...all].reverse().slice(0, limit),
  } as never;
};

describe('the newest entries on an older server', () => {
  it.each([0, 3, 999, 1000, 1001, 1200])('of %i are the newest, oldest first; the count is not known, and nothing is guessed', async (n) => {
    const r = await threadTail(older(n), { taskId: '1', limit: 1000 });
    const shown = Math.min(n, 1000);
    expect(r.rows.map((e) => e.seq)).toEqual(Array.from({ length: shown }, (_x, i) => n - shown + 1 + i));
    expect(r.cut).toEqual({ total: null, older: null, newer: 0 });
    expect(threadHeading('1', r.rows, r.cut)).toBe(`thread (${shown} shown; this server cannot count: older entries may exist):`);
  });

  it('a page further back is refused with the reason; another error is not taken for an older server', async () => {
    await expect(threadTail(older(20), { taskId: '1', limit: 5, beforeSeq: 9 })).rejects.toThrow('older than this command');
    await expect(threadTail(older(20, 'unknown column'), { taskId: '1', limit: 5 })).rejects.toThrow('unknown column');
  });
});
