import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { enqueue, flushOutbox, outboxDir } from '@kimbiseo/host';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const item = (n: number) => ({ commandId: `c${n}`, kind: 'transition' as const, taskId: 't1', event: 'hold' as const, actor: 'cli', evidence: {} });

describe('outbox order', () => {
  it('an item that cannot be read stops the flush: the items after it are not sent ahead of it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'kb-ob-'));
    dirs.push(home);
    enqueue(home, item(1), new Date(Date.UTC(2030, 0, 1, 0, 0, 0)));
    mkdirSync(outboxDir(home), { recursive: true });
    writeFileSync(join(outboxDir(home), '2030-01-01T00-00-01-000Z-broken.json'), '{ not json');
    enqueue(home, item(3), new Date(Date.UTC(2030, 0, 1, 0, 0, 2)));
    const sent: string[] = [];
    const r = await flushOutbox(home, async (i) => {
      sent.push(i.commandId);
      return null;
    });
    expect(sent).toEqual(['c1']);
    expect(r.sent).toBe(1);
    expect(r.left).toBe(2);
    expect(r.warnings[0]).toMatch(/broken/);
    expect(readdirSync(outboxDir(home))).toHaveLength(2);
  });
});
