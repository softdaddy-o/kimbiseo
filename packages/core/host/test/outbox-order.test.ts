import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { enqueue, flushOutbox, listOutbox, outboxDir, queuedBy } from '@kimbiseo/host';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const item = (n: number) => ({ commandId: `c${n}`, kind: 'transition' as const, taskId: 't1', event: 'hold' as const, actor: 'user', evidence: {} });

describe('outbox order', () => {
  it('an item that cannot be read stops the flush: the items after it are not sent ahead of it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'kb-ob-'));
    dirs.push(home);
    enqueue(home, item(1), new Date(Date.UTC(2030, 0, 1, 0, 0, 0)));
    mkdirSync(outboxDir(home), { recursive: true });
    writeFileSync(join(outboxDir(home), '2030-01-01T00-00-01-000Z-broken.json'), '{ not json');
    enqueue(home, item(3), new Date(Date.UTC(2030, 0, 1, 0, 0, 2)));
    const sent: string[] = [];
    const r = await flushOutbox(home, 'user', async (i) => {
      sent.push(i.commandId);
      return null;
    });
    expect(sent).toEqual(['c1']);
    expect(r.sent).toBe(1);
    expect(r.left).toBe(2);
    expect(r.warnings[0]).toMatch(/broken/);
    expect(readdirSync(outboxDir(home))).toHaveLength(2);
  });

  it('an item is sent by the principal that queued it and by no other; a later item of the same task waits, one of another task does not', async () => {
    const home = mkdtempSync(join(tmpdir(), 'kb-ob-'));
    dirs.push(home);
    const at = (s: number) => new Date(Date.UTC(2030, 0, 1, 0, 0, s));
    enqueue(home, { ...item(1), actor: 'session:s' }, at(1));
    enqueue(home, item(2), at(2));
    enqueue(home, { ...item(3), taskId: 't2' }, at(3));
    const run = async (as: string) => {
      const sent: string[] = [];
      const r = await flushOutbox(home, as, async (i) => {
        sent.push(i.commandId);
        return null;
      });
      return { sent, left: r.left, refused: r.refused, warned: r.warnings.length };
    };
    expect(await run('session:other')).toEqual({ sent: [], left: 3, refused: [], warned: 0 });
    // The owner is told that their command on t1 waits, and for whom.
    expect(await run('user')).toEqual({ sent: ['c3'], left: 2, refused: [], warned: 1 });
    expect(await run('session:s')).toEqual({ sent: ['c1'], left: 1, refused: [], warned: 0 });
    expect(await run('user')).toEqual({ sent: ['c2'], left: 0, refused: [], warned: 0 });
  });

  it('an item of version 1 does not say who queued it (it always said the owner), so nobody sends it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'kb-ob-'));
    dirs.push(home);
    mkdirSync(outboxDir(home), { recursive: true });
    writeFileSync(join(outboxDir(home), '2030-01-01T00-00-01-000Z-c1.json'), JSON.stringify({ formatVersion: 1, ...item(1), queuedAt: '2030-01-01T00:00:01.000Z' }));
    const r = await flushOutbox(home, 'user', async () => null);
    expect(r).toMatchObject({ sent: 0, left: 1 });
    expect(listOutbox(home).map((e) => [e.status, queuedBy(e.item!)])).toEqual([['ready', null]]);
  });
});
