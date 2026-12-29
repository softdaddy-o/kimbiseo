import { describe, expect, it } from 'vitest';
import { USER } from '@kimbiseo/contracts';
import { boot, mk } from './helpers.js';
import type { H } from './helpers.js';

// Words the web page sends that have no item to close: a comment, a new request, a new title (docs/architecture/web-requests.md). The ledger writes each command id once,
// also when both sendings reach it in the same moment. A new id is a new entry: the ledger cannot know that the same words were meant once.

type Case = { name: string; make: (h: H) => Promise<{ send: (commandId: string) => Promise<{ ok: boolean }>; written: () => Promise<number> }>; again: number };
const CASES: Case[] = [
  { name: 'a comment', again: 2, make: async (h) => {
    const t = await mk(h);
    return { send: (commandId) => h.as(USER).addThread({ commandId, taskId: t.id, by: 'user', kind: 'comment', text: 'same words', runId: null, ref: null } as never) as never, written: async () => (await h.c.thread({ taskId: t.id, limit: 100 } as never)).filter((r: { text: string }) => r.text === 'same words').length };
  } },
  { name: 'a new request', again: 2, make: async (h) => ({ send: (commandId) => h.as(USER).addInbox({ commandId, by: 'user', text: 'same words', channel: 'web' } as never) as never, written: async () => (await h.c.inbox({ limit: 50 } as never)).filter((r: { text: string }) => r.text === 'same words').length }) },
  { name: 'a new title', again: 1, make: async (h) => {
    const t = await mk(h);
    return { send: (commandId) => h.as(USER).setTitle({ commandId, taskId: t.id, actor: 'user', title: 'Same words' } as never) as never, written: async () => (await h.c.thread({ taskId: t.id, limit: 100 } as never)).filter((r: { text: string }) => r.text.includes('Same words')).length };
  } },
];

describe('words that are sent again', () => {
  it.each(CASES)('$name: one id is written once and gives the first result', async ({ make, again }) => {
    const h = await boot();
    const { send, written } = await make(h);
    const both = await Promise.all([send('web:1'), send('web:1')]);
    expect(both[0]).toMatchObject({ ok: true });
    expect(both[1]).toEqual(both[0]);
    expect(await send('web:1')).toEqual(both[0]);
    expect(await written()).toBe(1);
    expect(await send('web:2')).toMatchObject({ ok: true });
    expect(await written()).toBe(again);
  });
});
