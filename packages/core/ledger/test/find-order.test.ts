import { describe, expect, it } from 'vitest';
import { HOUR, boot, mk } from './helpers.js';

// `find` cuts its limit in an order: oldest created first by default; `updated_desc` gives the most recently changed first.

describe('find order', () => {
  it('created_asc is the default; updated_desc returns the most recently changed task first', async () => {
    const h = await boot();
    const a = await mk(h, { title: 'a' });
    h.clock.advance(HOUR);
    const b = await mk(h, { title: 'b' });
    h.clock.advance(HOUR);
    const c = await mk(h, { title: 'c' });
    h.clock.advance(HOUR);
    // a changes last: it is the oldest created and the newest changed
    const r = await h.c.transition({ commandId: h.cid(), taskId: a.id, event: 'demote', rev: a.rev, actor: 'user' });
    expect(r.ok).toBe(true);

    expect((await h.c.find({})).map((t) => t.id)).toEqual([a.id, b.id, c.id]);
    expect((await h.c.find({ order: 'created_asc', limit: 1 })).map((t) => t.id)).toEqual([a.id]);
    expect((await h.c.find({ order: 'updated_desc', limit: 2 })).map((t) => t.id)).toEqual([a.id, c.id]);
  });
});
