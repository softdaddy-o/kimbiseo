import { describe, expect, it } from 'vitest';
import { FEEDBACK_LOGIC_SCRIPT } from '../src/web/feedback-logic.js';

// What the owner types on a feedback request (docs/architecture/feedback-requests.md 6): the table of a field, with a fake ledger, fake timers and a fake storage.

type Any = any;
const make = new Function(`${FEEDBACK_LOGIC_SCRIPT}; return makeFeedback;`)() as (env: Any) => Any;
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function world(items: Any[] = [{}, {}], store = new Map<string, string>()) {
  const server = { state: 'open', items: items.map((o, n): Any => ({ id: String(n + 1), draft: null, draftAt: null, rev: 0, texts: [], ...o })) };
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const calls: Any[] = [];
  const w = { store, server, calls, timers, mode: 'ok' as 'ok' | 'down' | 'lost' | 'silent', full: false, reads: 0, hold: null as Promise<void> | null, fb: null as Any };
  let n = 0;
  /** The rules of the ledger that matter here (packages/core/ledger/src/feedback.ts). */
  const ledger = (op: string, body: Any): Any => {
    if (server.state !== 'open') return { ok: false, reason: 'not-open' };
    if (op === 'closeFeedback') { server.state = 'closed'; return { ok: true }; }
    const rows = op === 'draftFeedback' ? [body] : body.items;
    for (const r of rows) if (server.items.find((i) => i.id === r.item).rev !== r.rev) return { ok: false, reason: 'stale' };
    const revs: Any = {};
    for (const r of rows) {
      const i = server.items.find((x) => x.id === r.item);
      i.rev++; revs[i.id] = i.rev;
      if (op === 'draftFeedback') i.draft = r.text.trim() === '' ? null : r.text; else { i.draft = null; i.texts = [...i.texts, { text: r.text, at: 't' }]; }
    }
    return op === 'draftFeedback' ? { ok: true, rev: server.items.find((i) => i.id === body.item).rev, at: 't' } : { ok: true, revs };
  };
  const env = {
    call: async (op: string, body: Any) => {
      calls.push({ op, ...body });
      if (w.mode === 'down') throw new Error('down');
      const res = ledger(op, body);
      if (w.hold) await w.hold;
      if (w.mode === 'lost') throw new Error('lost');
      if (w.mode === 'silent') return new Promise(() => {});
      return res;
    },
    newId: () => `c${++n}`,
    later: (fn: () => void, ms: number) => { timers.set(++n, { fn, ms }); return n; },
    cancel: (t: number) => { timers.delete(t); },
    storage: { get: (k: string) => store.get(k) ?? null, set: (k: string, v: string) => { if (w.full) throw new Error('full'); store.set(k, v); }, del: (k: string) => { store.delete(k); } },
    changed: () => {},
    refresh: () => { w.reads++; },
  };
  w.fb = make(env);
  return Object.assign(w, {
    read: () => w.fb.load({ id: 'r', request: JSON.parse(JSON.stringify(server)) }),
    fire: async (ms: number) => { for (const [k, t] of [...timers]) if (t.ms === ms) { timers.delete(k); t.fn(); } await settle(); },
    cell: (id = '1') => w.fb.cell(id),
  });
}
const SAVE = 1500, SILENCE = 20000;

describe('typing', () => {
  it('is on this device at once and in the ledger a moment later; then the device keeps no copy', async () => {
    const w = world(); w.read();
    w.fb.type('1', 'a'); w.fb.type('1', 'ab');
    expect([...w.store.values()].map((v) => JSON.parse(v))).toEqual([{ text: 'ab', rev: 0 }]);
    expect(w.cell().state).toBe('waiting');
    await w.fire(SAVE);
    expect(w.calls).toHaveLength(1);
    expect(w.server.items[0]).toMatchObject({ draft: 'ab', rev: 1 });
    expect(w.cell()).toMatchObject({ state: 'clean', base: 1 });
    expect(w.store.size).toBe(0);
  });
  it('that goes on during a save is saved after it, on the new rev', async () => {
    const w = world(); w.read();
    let free = (): void => {}; w.hold = new Promise((r) => { free = r; });
    w.fb.type('1', 'a'); await w.fire(SAVE);
    w.fb.type('1', 'ab'); w.hold = null; free(); await settle();
    expect(w.cell()).toMatchObject({ state: 'waiting', base: 1, text: 'ab' });
    await w.fire(SAVE);
    expect(w.server.items[0]).toMatchObject({ draft: 'ab', rev: 2 });
  });
  it('without a connection stays on the device, is saved after the next read that works, and comes back after a restart', async () => {
    const w = world(); w.read(); w.mode = 'down';
    w.fb.type('1', 'words'); await w.fire(SAVE);
    expect(w.cell()).toMatchObject({ state: 'failed', kept: true, text: 'words' });
    const again = world([{}, {}], w.store); again.read();
    expect(again.cell()).toMatchObject({ text: 'words', state: 'waiting' });
    await again.fire(SAVE);
    expect(again.server.items[0].draft).toBe('words');
    w.mode = 'ok'; w.read(); await w.fire(SAVE);
    expect(w.server.items[0].draft).toBe('words');
  });
  it('an answer that never comes ends as a failure; the next read tells that the text was stored', async () => {
    const w = world(); w.read(); w.mode = 'silent';
    w.fb.type('1', 'words'); await w.fire(SAVE); await w.fire(SILENCE);
    expect(w.cell().state).toBe('failed');
    w.read();
    expect(w.cell()).toMatchObject({ state: 'clean', base: 1, text: 'words' });
    expect(w.store.size).toBe(0);
  });
  it('is said to be unkept when the browser refuses it, until the ledger has it', async () => {
    const w = world(); w.read(); w.full = true;
    w.fb.type('1', 'words');
    expect(w.fb.unkept()).toBe(true);
    await w.fire(SAVE);
    expect(w.fb.unkept()).toBe(false);
  });
  it('a text that is too long is neither saved nor sent, and nothing of it is cut', async () => {
    const w = world(); w.read();
    w.fb.type('1', 'x'.repeat(w.fb.MAX + 1)); await w.fire(SAVE); await w.fb.send(['1']);
    expect(w.calls).toEqual([]);
    expect(w.cell().text).toHaveLength(w.fb.MAX + 1);
  });
  it('that was all deleted is saved as no draft', async () => {
    const w = world([{ draft: 'old', rev: 1 }]); w.read();
    w.fb.type('1', ''); await w.fire(SAVE);
    expect(w.server.items[0]).toMatchObject({ draft: null, rev: 2 });
    expect(w.cell().state).toBe('clean');
  });
});

describe('a text typed on another page before the request', () => {
  it('stands in the field, is saved as the draft, and never comes back after the owner deleted it', async () => {
    const w = world([{ typedBefore: 'from before' }]);
    w.read();
    expect(w.cell()).toMatchObject({ text: 'from before', state: 'waiting' });
    await w.fire(SAVE);
    expect(w.server.items[0]).toMatchObject({ draft: 'from before', rev: 1 });
    w.fb.type('1', '');
    await w.fire(SAVE);
    const again = world([{ typedBefore: 'from before', rev: 2 }]);
    again.read();
    expect([again.cell().text, again.cell().state]).toEqual(['', 'clean']);
  });

  it('gives way to what is on this device, and is not taken on a closed request', () => {
    const w = world([{ typedBefore: 'from before' }], new Map([['kim.feedback:r:1', JSON.stringify({ text: 'newer words', rev: 0 })]]));
    w.read();
    expect(w.cell().text).toBe('newer words');
    const closed = world([{ typedBefore: 'from before' }]);
    closed.server.state = 'closed';
    closed.read();
    expect(closed.cell().text).toBe('');
  });
});

describe('two devices', () => {
  it('a field that nobody touches here takes the text of the other device', () => {
    const w = world(); w.read();
    Object.assign(w.server.items[0], { draft: 'phone', rev: 1 }); w.read();
    expect(w.cell()).toMatchObject({ text: 'phone', state: 'clean', base: 1 });
  });
  it('two texts stand side by side until one is chosen; nothing is saved or sent meanwhile', async () => {
    for (const choice of ['keepMine', 'takeOther']) {
      const w = world(); w.read();
      w.fb.type('1', 'desk');
      Object.assign(w.server.items[0], { draft: 'phone', rev: 1 });
      await w.fire(SAVE);
      expect(w.cell()).toMatchObject({ state: 'failed', text: 'desk' });
      expect(w.reads).toBe(1);
      w.read();
      expect(w.cell()).toMatchObject({ state: 'conflict', text: 'desk', other: { text: 'phone' } });
      await w.fb.send(['1']);
      expect(w.calls).toHaveLength(1);
      w.fb[choice]('1'); await settle();
      const text = choice === 'keepMine' ? 'desk' : 'phone';
      expect(w.cell()).toMatchObject({ state: 'clean', text });
      expect(w.server.items[0].draft).toBe(text);
    }
  });
  it('a text that was sent from the other device makes no conflict with what is typed here', async () => {
    const w = world(); w.read();
    w.fb.type('1', 'desk');
    Object.assign(w.server.items[0], { draft: null, texts: [{ text: 'phone', at: 't' }], rev: 2 }); w.read();
    await w.fire(SAVE);
    expect(w.server.items[0]).toMatchObject({ draft: 'desk', rev: 3 });
  });
  it('a read that is older than the last save changes nothing', async () => {
    const w = world(); w.read();
    const old = JSON.parse(JSON.stringify(w.server));
    w.fb.type('1', 'new'); await w.fire(SAVE);
    w.fb.load({ id: 'r', request: old });
    expect(w.cell()).toMatchObject({ text: 'new', base: 1 });
  });
});

describe('sending', () => {
  it('sends the words on the screen, saved or not, and empties the field', async () => {
    const w = world(); w.read();
    w.fb.type('1', 'one'); w.fb.type('2', 'two');
    await w.fb.send(w.fb.readyIds());
    expect(w.calls).toMatchObject([{ op: 'sendFeedback', items: [{ item: '1', text: 'one', rev: 0 }, { item: '2', text: 'two', rev: 0 }] }]);
    expect(w.fb.said()).toEqual({ sent: 2 });
    expect(w.cell()).toMatchObject({ text: '', state: 'clean', base: 1 });
    await w.fire(SAVE);
    expect(w.calls).toHaveLength(1);
    expect(w.store.size).toBe(0);
  });
  it('waits for a save that is on its way and names the rev it gave', async () => {
    const w = world(); w.read();
    let free = (): void => {}; w.hold = new Promise((r) => { free = r; });
    w.fb.type('1', 'one'); await w.fire(SAVE);
    const sent = w.fb.send(['1']); w.hold = null; free(); await sent;
    expect(w.calls[1]).toMatchObject({ op: 'sendFeedback', items: [{ rev: 1 }] });
    expect(w.server.items[0].texts).toHaveLength(1);
  });
  it('a lost answer: the words stay until the next read, which tells whether they were sent; they are never sent twice', async () => {
    const w = world(); w.read(); w.mode = 'lost';
    w.fb.type('1', 'one'); await w.fb.send(['1']);
    expect(w.cell()).toMatchObject({ text: 'one', state: 'failed' });
    expect(w.fb.said()).toMatchObject({ bad: true, reason: 'no-answer' });
    w.mode = 'ok'; w.read();
    expect(w.cell()).toMatchObject({ text: '', state: 'clean', base: 1 });
    w.mode = 'down'; w.fb.type('1', 'more'); await w.fb.send(['1']); w.mode = 'ok'; w.read(); await w.fire(SAVE);
    expect(w.server.items[0]).toMatchObject({ draft: 'more', texts: [{ text: 'one' }] });
  });
  it('a refusal keeps the words and says why', async () => {
    const w = world(); w.read(); w.server.state = 'closed';
    w.fb.type('1', 'one'); await w.fb.send(['1']);
    expect(w.fb.said()).toEqual({ bad: true, reason: 'not-open' });
    w.read();
    expect(w.cell()).toMatchObject({ text: 'one' });
    expect(JSON.parse([...w.store.values()][0]!)).toMatchObject({ text: 'one' });
  });
  it('nothing to send makes no call; another request on the page starts with its own fields', async () => {
    const w = world(); w.read();
    w.fb.type('1', '  '); await w.fb.send(['1', '2']);
    expect(w.calls).toEqual([]);
    w.fb.type('1', 'one');
    w.fb.load({ id: 'other', request: { state: 'open', items: [{ id: '1', draft: null, rev: 0, texts: [] }] } });
    expect(w.cell()).toMatchObject({ text: '' });
    w.read();
    expect(w.cell()).toMatchObject({ text: 'one' });
  });
});
