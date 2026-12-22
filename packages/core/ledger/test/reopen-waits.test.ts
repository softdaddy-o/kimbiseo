import { describe, expect, it } from 'vitest';
import { boot, get, mk, ok, start, tr } from './helpers.js';

describe('owner words and internal waits', () => {
  it('an owner comment on a finished task reopens it with the words as the next step; another caller does not', async () => {
    const h = await boot();
    const t = await mk(h);
    await ok(tr(h, t.id, 'close', 'user', { reason: 'r' }));
    await h.c.addThread({ commandId: 'c-s', taskId: t.id, by: 'coordinator:x', kind: 'comment', text: 'note' });
    expect((await get(h, t.id)).state).toBe('done');
    await h.c.addThread({ commandId: 'c-u', taskId: t.id, by: 'user', kind: 'comment', text: 'go on' });
    const after = await get(h, t.id);
    expect(after.state).toBe('ready');
    expect(after.nextStep).toMatchObject({ text: 'go on', by: 'user' });
  });

  it('a wait on another task never asks the owner when its limit passes', async () => {
    const h = await boot();
    const blocker = await mk(h);
    const t = await mk(h, { blockedBy: [blocker.id] });
    const runId = await start(h, t.id);
    await ok(tr(h, t.id, 'run-end:wait', 'dispatcher', { runId, wait: { kind: 'task', on: { mode: 'all' }, until: h.iso(60_000), label: '' } }));
    let w = (await h.c.waits({ taskId: t.id, open: true }))[0]!;
    h.clock.advance(100 * 24 * 3_600_000);
    await ok(tr(h, t.id, 'wait-expired', 'dispatcher', { waitId: w.id }));
    w = (await h.c.waits({ taskId: t.id, open: true }))[0]!;
    await ok(tr(h, t.id, 'wait-expired', 'dispatcher', { waitId: w.id })).catch(() => {});
    expect((await get(h, t.id)).state).toBe('waiting');
    expect(await h.c.asks({ taskId: t.id, status: 'open' })).toHaveLength(0);
  });
});
