import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain script without types
import { run } from '../rollback-check.mjs';

function world(o: { inbox?: Array<{ id: string; state: string }>; wait?: boolean; words?: boolean; draft?: boolean; busyRounds?: number } = {}) {
  let t = 0;
  let rounds = 0;
  const did: string[] = [];
  const said: string[] = [];
  const inbox = o.inbox ?? [];
  const backend = {
    server: { info: async () => ({ rounds }), wake: async () => void rounds++ },
    sessions: { active: async () => (rounds < (o.busyRounds ?? 0) ? [{ id: 'j' }] : []) },
    trace: { pull: async () => void did.push(`pull@${rounds}`) },
    ledger: {
      inbox: async () => inbox,
      judgmentMarks: async ({ keys }: { keys: string[] }) => keys.map((k) => ({ key: k, state: inbox.find((r) => k === `inbox:${r.id}`)!.state })),
      waits: async () => (o.wait ? [{ id: 'w1', taskId: '7', kind: 'judgment' }] : []),
      thread: async ({ afterSeq }: { afterSeq: number }) => Array.from({ length: afterSeq === 0 ? 200 : 1 }, (_, i) => ({ seq: afterSeq + i + 1, ref: o.words && afterSeq > 0 ? { waitId: 'w1' } : null })),
      specDrafts: async () => [{ ownerId: 'm1', ownerWords: o.draft ? { askId: 'a' } : null }],
    },
  };
  const go = (allowUnread = false) => run({ backend, allowUnread, upgrade: () => void did.push('upgrade'), out: (l: string) => void said.push(l), sleep: async (ms: number) => void (t += ms), now: () => t });
  return { go, did, said };
}

describe('rollback-check', () => {
  it('nothing open: hands the traces on, then upgrades', async () => {
    const w = world({ inbox: [{ id: 'a', state: 'open' }], wait: true });
    expect(await w.go()).toBe(0);
    expect(w.did.map((d) => d.split('@')[0])).toEqual(['pull', 'upgrade']);
  });

  it.each([
    ['a used-up inbox entry', { inbox: [{ id: 'a', state: 'given-up' }] }, 'inbox entry a'],
    ['words on a wait, on the second page of the thread', { wait: true, words: true }, 'task 7'],
    ['words on a specification', { draft: true }, 'milestone m1'],
  ])('%s stops it, unless --allow-unread is given', async (_what, o, line) => {
    const w = world(o);
    expect(await w.go()).toBe(1);
    expect(w.said.join('\n')).toContain(line);
    expect(w.did).not.toContain('upgrade');
    expect(await w.go(true)).toBe(0);
    expect(w.did).toContain('upgrade');
  });

  it('waits for the judgment runs to end, and stops when they do not', async () => {
    const w = world({ busyRounds: 9 });
    expect(await w.go()).toBe(0);
    expect(Number(w.did[0]!.split('@')[1])).toBeGreaterThan(9);
    const never = world({ busyRounds: Infinity });
    expect(await never.go()).toBe(1);
    expect(never.did).toEqual([]);
  });
});
