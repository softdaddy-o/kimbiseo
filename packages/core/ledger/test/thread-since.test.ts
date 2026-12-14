import { describe, expect, it } from 'vitest';
import { boot, mk, ok, HOUR } from './helpers.js';

// ledger.threadSince (MG5 O2): the thread entries of every task at or after a time, in sequence order. A post writes no ledger event, so this is
// the only way to find the tasks that only received a post.

describe('ledger.threadSince', () => {
  it('lists the entries of every task since the time, pages by sequence, and sees a task that has no event since', async () => {
    const h = await boot();
    const a = await mk(h);
    const b = await mk(h);
    await ok(h.c.addThread({ commandId: h.cid(), taskId: a.id, by: 'user', kind: 'comment', text: 'old a' }));
    h.clock.advance(2 * HOUR);
    const since = h.iso();
    await ok(h.c.addThread({ commandId: h.cid(), taskId: b.id, by: 'user', kind: 'comment', text: 'new b' }));
    await ok(h.c.addThread({ commandId: h.cid(), taskId: a.id, by: 'user', kind: 'comment', text: 'new a' }));
    const all = await h.c.threadSince({ since, limit: 200 });
    expect(all.map((e) => e.text)).toEqual(['new b', 'new a']);
    expect(new Set(all.map((e) => e.taskId))).toEqual(new Set([a.id, b.id]));
    const rest = await h.c.threadSince({ since, afterSeq: all[0]!.seq, limit: 200 });
    expect(rest.map((e) => e.text)).toEqual(['new a']);
    expect((await h.c.threadSince({ since: h.iso(HOUR), limit: 200 })).length).toBe(0);
    // the post wrote no event after `since`
    const events = await h.c.events({ afterSeq: 0, limit: 1000 });
    expect(events.filter((e) => e.at >= since)).toEqual([]);
  });
});
