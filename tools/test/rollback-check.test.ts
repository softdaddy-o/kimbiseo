import { describe, expect, it } from 'vitest';
// @ts-expect-error a plain script without types
import { run } from '../rollback-check.mjs';

interface Answer { taskId: string | null; milestoneId: string | null; commentSeq: number | null; read: boolean }
function world(o: { inbox?: Array<{ id: string; state: string }>; answers?: Answer[]; busyRounds?: number } = {}) {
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
      typedAnswers: async () => o.answers ?? [],
    },
    dispatcher: { judgmentPositions: async () => [{ taskId: '7', seq: 50 }] },
  };
  const go = (allowUnread = false) => run({ backend, allowUnread, upgrade: () => void did.push('upgrade'), out: (l: string) => void said.push(l), sleep: async (ms: number) => void (t += ms), now: () => t });
  return { go, did, said };
}

describe('rollback-check', () => {
  it('nothing open: hands the traces on, then upgrades', async () => {
    const w = world({ inbox: [{ id: 'a', state: 'open' }], answers: [{ taskId: '7', milestoneId: null, commentSeq: 50, read: true }] });
    expect(await w.go()).toBe(0);
    expect(w.did.map((d) => d.split('@')[0])).toEqual(['pull', 'upgrade']);
  });

  it.each([
    ['a used-up inbox entry', { inbox: [{ id: 'a', state: 'given-up' }] }, 'inbox entry a'],
    ['an unread answer on a wait', { answers: [{ taskId: '7', milestoneId: null, commentSeq: 40, read: false }] }, 'task 7: a typed answer is not read yet'],
    ['an unread answer on a specification', { answers: [{ taskId: null, milestoneId: 'm1', commentSeq: null, read: false }] }, 'milestone m1: a typed answer is not read yet'],
    ['an answer that was read but lies after the read position', { answers: [{ taskId: '7', milestoneId: null, commentSeq: 51, read: true }] }, 'task 7: a typed answer was read already'],
    ['the same on a task whose thread was never scanned', { answers: [{ taskId: '8', milestoneId: null, commentSeq: 1, read: true }] }, 'task 8: a typed answer was read already'],
  ])('%s stops it, unless --allow-unread is given', async (_what, o, line) => {
    const w = world(o);
    expect(await w.go()).toBe(1);
    expect(w.said.join('\n')).toContain(line);
    expect(w.did).toEqual([]); // it says that nothing was changed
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
