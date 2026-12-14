// The tracker flow on the real database engine (integration level); tracker.test.ts runs the flows on memory.
import { afterEach, describe, expect, it } from 'vitest';
import { MIN, boot, closeOpen, links, task, taken } from './tracker-helpers.js';

afterEach(closeOpen);

describe('stored data on the database', () => {
  it('the same flow works on the database storage: assign, push, pull, conflict count', async () => {
    const h = await boot({ database: true });
    const { ext, taskId } = await taken(h);
    await h.sync();
    h.world.edit(ext, { title: 'on the database' });
    h.clock.advance(3 * MIN);
    await h.sync();
    expect((await task(h, taskId)).title).toBe('on the database');
    expect(h.world.issues.get(ext)?.state).toBe('ready');
    expect((await links(h))[0]).toMatchObject({ syncState: 'ok', conflictCount: 0 });
  });
});
