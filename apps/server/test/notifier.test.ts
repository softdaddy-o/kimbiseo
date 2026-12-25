import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createNotifier, loadNotifySettings, makeTranslate } from '../src/notifier.js';

const settings = { enabled: true, webBase: 'http://example.invalid:1', maxPerPoll: 2, channel: { kind: 'telegram' as const, tokenEnv: 'A', chatIdEnv: 'B' } };
const log = { warn: () => {}, info: () => {} };

function fakeLedger(state: { asks: any[]; events: any[]; titles: Record<string, string>; ready?: any[] }) {
  return {
    asks: async (q: { audience?: string } = {}) => (q.audience === 'owner' ? state.asks.filter((a) => !a.held) : state.asks),
    events: async ({ afterSeq, limit }: { afterSeq: number; limit: number }) => state.events.filter((e) => e.seq > afterSeq).slice(0, limit),
    get: async ({ id }: { id: string }) => ({ id, title: state.titles[id] ?? id }),
    submitRequests: async () => state.ready ?? [],
  } as any;
}
function fakeChannel(ok = true) {
  const sent: any[] = [];
  return { sent, ch: { id: 'fake', send: async (m: any) => (ok ? (sent.push(m), { delivered: true }) : { delivered: false }) } as any };
}
const dir = () => mkdtempSync(join(tmpdir(), 'kim-notify-'));
const ask = (id: string, taskId: string, kind = 'question') => ({ id, taskId, kind, decision: kind === 'result_review' ? 'accept-result' : null, question: 'Which one?', status: 'open' });
const ev = (seq: number, rule: string, actor = 'system') => ({ seq, type: 'task.transitioned', taskId: '1', actor, payload: { rule, to: 'done' }, at: '' });

describe('notifier', () => {
  it('first poll tells only a count, then each new question once', async () => {
    const st = { asks: [ask('a1', '1')], events: [ev(1, 'V6')], titles: { '1': 'Task one' } };
    const { sent, ch } = fakeChannel();
    const stateFile = join(dir(), 's.json');
    const n = createNotifier({ ledger: fakeLedger(st), channel: ch, stateFile, settings, t: makeTranslate({}), logger: log });
    expect(await n.poll()).toBe(1);
    expect(sent).toHaveLength(1);
    expect(await n.poll()).toBe(0);
    st.asks.push(ask('a2', '1', 'result_review'));
    expect(await n.poll()).toBe(1);
    expect(sent[1].title).toContain('Result waiting for your review: #1 Task one');
    expect(sent[1].body).toContain('#/item/1');
    expect(await n.poll()).toBe(0);
  });
  it('tells finished and stuck tasks, skips the user own actions, caps per poll', async () => {
    const st: any = { asks: [], events: [], titles: { '1': 'T' } };
    const { sent, ch } = fakeChannel();
    const n = createNotifier({ ledger: fakeLedger(st), channel: ch, stateFile: join(dir(), 's.json'), settings, t: makeTranslate({}), logger: log });
    await n.poll();
    st.events.push(ev(1, 'V6'), ev(2, 'V6', 'user'), ev(3, 'V11'), ev(4, 'V6'), ev(5, 'V6'));
    expect(await n.poll()).toBe(3);
    expect(sent.map((m) => m.title.split(':')[0])).toEqual(['Finished', 'Needs your decision', '2 more update(s)']);
  });
  it('a question that is with the coordinator is told when the owner is asked, with its sentence, and not as a stuck task', async () => {
    const st: any = { asks: [], events: [], titles: { '1': 'T' } };
    const { sent, ch } = fakeChannel();
    const n = createNotifier({ ledger: fakeLedger(st), channel: ch, stateFile: join(dir(), 's.json'), settings, t: makeTranslate({}), logger: log });
    await n.poll();
    st.asks.push({ ...ask('a1', '1'), held: true });
    st.events.push(ev(1, 'V11'));
    expect(await n.poll()).toBe(0);
    st.asks[0] = { ...ask('a1', '1'), brief: { state: 'ready', what: 'Shall it go on?' } };
    expect(await n.poll()).toBe(1);
    expect(sent[0].body).toContain('Shall it go on?');
    // It is read for again and comes back: not told twice.
    st.asks[0].held = true;
    expect(await n.poll()).toBe(0);
    st.asks[0].held = false;
    expect(await n.poll()).toBe(0);
  });
  it('a failed send keeps the item for the next poll', async () => {
    const st: any = { asks: [], events: [], titles: {} };
    const bad = fakeChannel(false);
    const stateFile = join(dir(), 's.json');
    await createNotifier({ ledger: fakeLedger(st), channel: bad.ch, stateFile, settings, t: makeTranslate({}), logger: log }).poll();
    st.asks.push(ask('a1', '1'));
    expect(await createNotifier({ ledger: fakeLedger(st), channel: bad.ch, stateFile, settings, t: makeTranslate({}), logger: log }).poll()).toBe(0);
    const good = fakeChannel();
    expect(await createNotifier({ ledger: fakeLedger(st), channel: good.ch, stateFile, settings, t: makeTranslate({}), logger: log }).poll()).toBe(1);
  });
  it('does not repeat an event after a later send failed', async () => {
    const st: any = { asks: [], events: [], titles: { '1': 'T' } };
    const sent: any[] = [];
    let fail = false;
    const ch: any = { id: 'f', send: async (m: any) => (fail && sent.length >= 1 ? { delivered: false } : (sent.push(m), { delivered: true })) };
    const stateFile = join(dir(), 's.json');
    const mk = () => createNotifier({ ledger: fakeLedger(st), channel: ch, stateFile, settings, t: makeTranslate({}), logger: log });
    await mk().poll();
    st.events.push(ev(1, 'V6'), ev(2, 'V6'));
    sent.length = 0;
    fail = true;
    await mk().poll();
    expect(sent).toHaveLength(1);
    fail = false;
    await mk().poll();
    expect(sent.map((m) => m.title)).toEqual(['Finished: #1 T', 'Finished: #1 T']);
  });
  it('keeps no event keys after a successful poll', async () => {
    const st: any = { asks: [], events: [], titles: { '1': 'T' } };
    const { ch } = fakeChannel();
    const stateFile = join(dir(), 's.json');
    const n = createNotifier({ ledger: fakeLedger(st), channel: ch, stateFile, settings, t: makeTranslate({}), logger: log });
    await n.poll();
    st.events.push(ev(1, 'V6'), ev(2, 'V11'));
    await n.poll();
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
    expect(saved.told).toEqual([]);
    expect(saved.afterSeq).toBe(2);
  });
  it('tells a change list only when the ledger lists it as ready to hand in', async () => {
    const st: any = { asks: [], events: [], titles: { '1': 'T' }, ready: [] };
    const { sent, ch } = fakeChannel();
    const n = createNotifier({ ledger: fakeLedger(st), channel: ch, stateFile: join(dir(), 's.json'), settings, t: makeTranslate({}), logger: log });
    await n.poll();
    st.events.push({ seq: 1, type: 'artifact.registered', taskId: '1', actor: 'ledger', payload: { artifactId: 'x', kind: 'change' }, at: '' });
    await n.poll();
    expect(sent).toHaveLength(0);
    st.ready = [{ ref: '123', artifactId: 'y' }];
    st.events.push({ seq: 2, type: 'artifact.registered', taskId: '1', actor: 'ledger', payload: { artifactId: 'y', kind: 'change' }, at: '' });
    await n.poll();
    expect(sent.map((m) => m.title)).toEqual(['Ready to hand in: Change list 123']);
  });
  it('translates through the string map', async () => {
    const st: any = { asks: [], events: [], titles: { '1': 'T' } };
    const { sent, ch } = fakeChannel();
    const n = createNotifier({ ledger: fakeLedger(st), channel: ch, stateFile: join(dir(), 's.json'), settings, t: makeTranslate({ Finished: 'Done!' }), logger: log });
    await n.poll();
    st.events.push(ev(1, 'V6'));
    await n.poll();
    expect(sent[0].title).toBe('Done!: #1 T');
  });
  it('settings need enabled and a telegram channel', () => {
    const d = dir();
    const f = join(d, 'notify.json');
    expect(loadNotifySettings(f)).toBeUndefined();
    writeFileSync(f, JSON.stringify({ enabled: true, channel: { kind: 'telegram', tokenEnv: 'X', chatIdEnv: 'Y' } }));
    expect(loadNotifySettings(f)?.maxPerPoll).toBe(5);
    writeFileSync(f, JSON.stringify({ enabled: false, channel: { kind: 'telegram', tokenEnv: 'X', chatIdEnv: 'Y' } }));
    expect(loadNotifySettings(f)).toBeUndefined();
  });
});
