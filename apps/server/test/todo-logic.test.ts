import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { ACTION_KIND_NAMES } from '@kimbiseo/contracts';
import { TODO_LOGIC_SCRIPT } from '../src/web/todo-logic.js';

// AI-5a (action-items-web.md): the todo page as a pure model, row by row of its state table. No DOM.

const ctx: Record<string, any> = {};
runInNewContext(TODO_LOGIC_SCRIPT, { window: ctx, globalThis: ctx });
const T = ctx.KimTodo;
const NOW = Date.parse('2030-01-02T00:00:00.000Z');

const item = (over: Record<string, unknown> = {}) => ({
  id: 'ask:1', kind: 'decide', actors: ['person:owner'], taskId: '7', title: 't', targets: [], since: '2030-01-01T00:00:00.000Z', priority: 0,
  input: { type: 'choice', options: [{ id: 'a', recommended: false }, { id: 'b', recommended: true }] },
  origin: { source: 'ask', askId: '1', askKind: 'direction', ownerKind: 'task', ownerId: '7', question: 'q', options: ['a', 'b'] },
  dueAt: null, onDue: null, defaultOption: null, reversible: true, ...over,
});

describe('groups and header', () => {
  it('orders kinds as the kind table, and puts overdue items first inside a kind', () => {
    const items = [item({ id: 'ask:3', kind: 'review' }), item({ id: 'ask:1' }), item({ id: 'ask:2', dueAt: '2030-01-01T12:00:00.000Z', onDue: 'escalate' })];
    const g = T.groups(items, NOW);
    expect(g.map((x: any) => x.kind)).toEqual(['decide', 'review']);
    expect(g[0].rows.map((r: any) => r.id)).toEqual(['ask:2', 'ask:1']);
    expect(g[0].label).toBe('Decision');
    expect(T.summary(items, NOW)).toEqual({ open: 3, overdue: 1 });
    expect(T.groups([], NOW)).toEqual([]);
  });
  it('knows every kind of the contract, in its order', () => {
    expect([...T.KIND_ORDER]).toEqual([...ACTION_KIND_NAMES]);
  });
});

describe('address and the CLI line', () => {
  it('parses the list and one item, and makes them back', () => {
    expect(T.parseRoute('#/todo')).toEqual({ itemId: null });
    expect(T.parseRoute('#/todo/ask%3Aab')).toEqual({ itemId: 'ask:ab' });
    expect(T.parseRoute('#/roadmap')).toBeNull();
    expect(T.routeOf('ask:ab')).toBe('#/todo/ask%3Aab');
    expect(T.routeOf(null)).toBe('#/todo');
    expect(T.cli({ itemId: null })).toEqual(['kim todo']);
    expect(T.cli({ itemId: 'ask:ab' })).toEqual(['kim todo show ask:ab']);
  });
});

describe('what an item allows (from its data)', () => {
  it('a choice has its options and accept-recommended only when one is recommended', () => {
    expect(T.controls(item())).toMatchObject({ kind: 'choice', accept: true, options: [{ id: 'a', recommended: false }, { id: 'b', recommended: true }] });
    expect(T.controls(item({ input: { type: 'choice', options: [{ id: 'a', recommended: false }] } }))).toMatchObject({ kind: 'choice', accept: false });
  });
  it('a value question has fields and accept; a change list and work have no button; a read item has seen', () => {
    expect(T.controls(item({ kind: 'answer', input: { type: 'value' } }))).toMatchObject({ kind: 'value', accept: true });
    expect(T.controls(item({ kind: 'submit', input: { type: 'none' }, origin: { source: 'change', ref: '9', description: '', registeredAt: '' } }))).toMatchObject({ kind: 'none', accept: false, ack: false });
    expect(T.controls(item({ kind: 'read', input: { type: 'none' } }))).toMatchObject({ kind: 'none', ack: true });
  });
});

describe('requests: one answer per item', () => {
  it('makes the command id from the item and sends exactly one kind of answer', () => {
    const i = item();
    expect(T.answerRequest(i, { choice: 'a' })).toEqual({ commandId: 'todo-answer:ask:1', itemId: 'ask:1', choice: 'a' });
    expect(T.answerRequest(i, { acceptRecommended: true })).toEqual({ commandId: 'todo-answer:ask:1', itemId: 'ask:1', acceptRecommended: true });
    expect(T.answerRequest(i, { values: { x: 1 } })).toEqual({ commandId: 'todo-answer:ask:1', itemId: 'ask:1', values: { x: 1 } });
    expect(T.answerRequest(i, { ack: true })).toEqual({ commandId: 'todo-ack:ask:1', itemId: 'ask:1', ack: true });
    expect(T.assignRequest(i, 'person:lead')).toEqual({ commandId: 'todo-assign:ask:1:person:lead', itemId: 'ask:1', to: 'person:lead' });
  });
  it('words a known refusal and shows an unknown one as it is', () => {
    expect(T.reasonText('not-open')).toMatch(/not open/);
    expect(T.reasonText('weird-reason')).toBe('weird-reason');
  });
});

describe('the state table, row by row', () => {
  const ready = () => T.step(T.step(T.initial(), { type: 'read' }, NOW).state, { type: 'response' }, NOW).state;

  it('open: loading, one read; a refresh with a list keeps showing it', () => {
    const r = T.step(T.initial(), { type: 'read' }, NOW);
    expect(r).toMatchObject({ state: { name: 'loading' }, effect: { call: 'todo' } });
    expect(T.step(ready(), { type: 'read' }, NOW)).toMatchObject({ state: { name: 'ready' }, effect: { call: 'todo' } });
  });
  it('response: ready', () => {
    expect(ready()).toMatchObject({ name: 'ready', hasList: true });
  });
  it('press on a reversible item: answering, one answer call', () => {
    const r = T.step(ready(), { type: 'press', item: item(), what: 'a', input: { choice: 'a' } }, NOW);
    expect(r.state).toMatchObject({ name: 'answering', itemId: 'ask:1' });
    expect(r.effect).toEqual({ call: 'answerTodo', req: { commandId: 'todo-answer:ask:1', itemId: 'ask:1', choice: 'a' } });
  });
  it('press while an answer is in flight does nothing', () => {
    const busy = T.step(ready(), { type: 'press', item: item(), what: 'a', input: { choice: 'a' } }, NOW).state;
    expect(T.step(busy, { type: 'press', item: item({ id: 'ask:2' }), what: 'b', input: { choice: 'b' } }, NOW)).toEqual({ state: busy, effect: null });
  });
  it('press on an irreversible item: the first tap arms, the second within 5 s sends, a late or other second tap arms again', () => {
    const hard = item({ reversible: false });
    const press = (s: any, now: number, what = 'a', i = hard) => T.step(s, { type: 'press', item: i, what, input: { choice: what } }, now);
    const first = press(ready(), NOW);
    expect(first.effect).toBeNull();
    expect(first.state.armed).toMatchObject({ itemId: 'ask:1', what: 'a' });
    expect(press(first.state, NOW + 1000).effect).toMatchObject({ call: 'answerTodo' });
    expect(press(first.state, NOW + 6000).effect).toBeNull();
    expect(press(first.state, NOW + 1000, 'b').effect).toBeNull();
    expect(press(first.state, NOW + 1000, 'a', item({ id: 'ask:2', reversible: false })).effect).toBeNull();
  });
  it('ok: ready again and one read; refused: the reason stays on the item and no call is made', () => {
    const busy = T.step(ready(), { type: 'press', item: item(), what: 'a', input: { choice: 'a' } }, NOW).state;
    expect(T.step(busy, { type: 'ok' }, NOW)).toMatchObject({ state: { name: 'ready', itemId: null }, effect: { call: 'todo' } });
    const refused = T.step(busy, { type: 'refused', itemId: 'ask:1', reason: 'not-open' }, NOW);
    expect(refused).toMatchObject({ state: { name: 'refused', itemId: 'ask:1', reason: 'not-open' }, effect: null });
    // the next read ends the refusal (section 3); another press also leaves it
    expect(T.step(refused.state, { type: 'response' }, NOW).state).toMatchObject({ name: 'ready', itemId: null, reason: null });
    expect(T.step(refused.state, { type: 'press', item: item(), what: 'a', input: { choice: 'a' } }, NOW).state).toMatchObject({ name: 'answering', reason: null });
  });
  it('a failed read: failed with the reason; the next response is ready again', () => {
    const failed = T.step(ready(), { type: 'read-failed', reason: 'down' }, NOW).state;
    expect(failed).toMatchObject({ name: 'failed', reason: 'down', hasList: true });
    expect(T.step(failed, { type: 'response' }, NOW).state.name).toBe('ready');
  });
  it('press is legal only in ready and refused: in loading, failed and answering it changes nothing and calls nothing', () => {
    const press = { type: 'press', item: item(), what: 'a', input: { choice: 'a' } };
    const loading = T.step(T.initial(), { type: 'read' }, NOW).state;
    const failed = T.step(ready(), { type: 'read-failed', reason: 'down' }, NOW).state;
    const busy = T.step(ready(), press, NOW).state;
    for (const s of [loading, failed, busy]) expect(T.step(s, press, NOW)).toEqual({ state: s, effect: null });
    const first = loading; // an initial read failing leaves a failed page with no list
    expect(T.step(T.step(first, { type: 'read-failed' }, NOW).state, press, NOW).effect).toBeNull();
  });
  it('ok and refused are legal only while an answer is in flight', () => {
    const s = ready();
    expect(T.step(s, { type: 'ok' }, NOW)).toEqual({ state: s, effect: null });
    expect(T.step(s, { type: 'refused', itemId: 'ask:1', reason: 'x' }, NOW)).toEqual({ state: s, effect: null });
  });
  it('disarm: the second-tap window ending drops the arm; inside the window it stays', () => {
    const armed = T.step(ready(), { type: 'press', item: item({ reversible: false }), what: 'a', input: { choice: 'a' } }, NOW).state;
    expect(armed.armed).not.toBeNull();
    expect(T.step(armed, { type: 'disarm' }, NOW + 1000).state.armed).not.toBeNull();
    expect(T.step(armed, { type: 'disarm' }, NOW + T.ARM_MS + 1).state.armed).toBeNull();
  });
  it('leave: ends the arm and a shown refusal in every state, and keeps a call in flight', () => {
    const armed = T.step(ready(), { type: 'press', item: item({ reversible: false }), what: 'a', input: { choice: 'a' } }, NOW).state;
    expect(T.step(armed, { type: 'leave' }, NOW).state).toMatchObject({ name: 'ready', armed: null });
    const busy = T.step(ready(), { type: 'press', item: item(), what: 'a', input: { choice: 'a' } }, NOW).state;
    expect(T.step(busy, { type: 'leave' }, NOW).state).toMatchObject({ name: 'answering', itemId: 'ask:1' });
    const refused = T.step(busy, { type: 'refused', itemId: 'ask:1', reason: 'not-open' }, NOW).state;
    expect(T.step(refused, { type: 'leave' }, NOW).state).toMatchObject({ name: 'ready', itemId: null, reason: null });
  });
  it('an event the table does not know changes nothing', () => {
    const s = ready();
    expect(T.step(s, { type: 'nonsense' }, NOW)).toEqual({ state: s, effect: null });
  });
});

describe('the decision page (decision-requests.md 6)', () => {
  const dItem = (over: Record<string, unknown> = {}) => item({ id: 'decision:d1', origin: { source: 'decision', decisionId: 'd1', by: 'session:abc', question: 'Which?', options: [{ id: 'A', label: 'Keep' }, { id: 'B', label: 'Change' }], recommend: 'B' }, input: { type: 'choice', options: [{ id: 'A', recommended: false }, { id: 'B', recommended: true }] }, ...over });
  const row = (over: Record<string, unknown> = {}) => ({ id: 'd1', kind: 'decision', taskId: '7', meta: { v: 1, by: 'session:abc', state: 'open', question: 'Which?', context: 'c', options: [{ id: 'A', label: 'Keep', pros: ['p'], cons: [] }, { id: 'B', label: 'Change', pros: [], cons: ['x'] }], recommend: 'B', recommendWhy: 'w', reversible: true, chosen: null, note: null, decidedBy: null, decidedAt: null, closedAt: null, ...over } });

  it('has its own address, the item of the todo page, and the CLI line of kim decision show', () => {
    expect(T.parseRoute('#/decision/d1')).toEqual({ itemId: 'decision:d1' });
    expect(T.routeOf('decision:d1')).toBe('#/decision/d1');
    expect(T.parseRoute(T.routeOf('decision:a b'))).toEqual({ itemId: 'decision:a b' });
    expect(T.cli({ itemId: 'decision:d1' })).toEqual(['kim decision show d1']);
  });

  it('has one button per option, the recommended one marked, and answers with the one answer request of kim todo answer', () => {
    expect(T.controls(dItem())).toEqual({ kind: 'choice', options: [{ id: 'A', recommended: false }, { id: 'B', recommended: true }], accept: true, ack: false, own: 'decision' });
    // An ordinary question takes own words too; what they do depends on the kind, and the hint says it.
    for (const words of ['question', 'review', 'wait']) expect(T.controls(item({ origin: { ...item().origin, words } })).own).toBe(words);
    expect(T.controls(item({ kind: 'answer', input: { type: 'value' }, origin: { ...item().origin, words: 'spec' } })).own).toBe('spec');
    expect(T.controls(item({ kind: 'read', input: { type: 'none' } })).own).toBeUndefined();
    const hints = ['question', 'review', 'wait', 'spec'].map((u) => T.ownWords('x'.repeat(5000), u));
    expect(hints.every((h: any) => h.send)).toBe(true); // the limits are the decision's
    expect(new Set(hints.map((h: any) => h.hint)).size).toBe(4);
    expect(T.ownWords('  ', 'wait').send).toBe(false);
    expect(T.answerRequest(dItem(), { choice: 'A' })).toEqual({ commandId: 'todo-answer:decision:d1', itemId: 'decision:d1', choice: 'A' });
    const s = T.step({ name: 'ready', itemId: null, reason: null, armed: null, hasList: true }, { type: 'press', item: dItem({ reversible: false }), what: 'choice:A', input: { choice: 'A' } }, NOW);
    expect(s.effect).toBeNull(); // irreversible: the first tap only arms
  });

  it('sends own words as typed, says when they cannot be sent, and keeps them with an option as its note', () => {
    const words = '  mine\n ';
    expect(T.answerRequest(dItem(), { own: true, text: words })).toEqual({ commandId: 'todo-answer:decision:d1', itemId: 'decision:d1', text: words });
    expect(T.answerRequest(dItem(), { choice: 'A', text: words })).toMatchObject({ choice: 'A', text: 'mine' });
    expect(T.answerRequest(dItem(), { acceptRecommended: true, text: words })).toMatchObject({ acceptRecommended: true, text: 'mine' });
    expect(T.ownWords(' \n', 'decision').send).toBe(false);
    expect(T.ownWords('x', 'decision')).toMatchObject({ send: true });
    expect(T.ownWords('x'.repeat(401), 'decision')).toMatchObject({ send: true, max: 400 });
    expect(T.ownWords('x'.repeat(4001), 'decision')).toMatchObject({ send: false, max: 4000 });
    const s = T.step({ name: 'ready', itemId: null, reason: null, armed: null, hasList: true }, { type: 'press', item: dItem({ reversible: false }), what: 'own', input: { own: true, text: 'x' } }, NOW);
    expect(s.effect).toBeNull(); // irreversible: the first tap only arms, as for an option
  });

  it('dismisses a decision with a reason by the withdraw call, without a second tap, one command per item', () => {
    expect(T.dismissRequest(dItem(), '  wrong request ')).toEqual({ commandId: 'todo-dismiss:decision:d1', id: 'd1', reason: 'wrong request' });
    expect(T.dismissRequest(dItem(), '   ')).toEqual({ commandId: 'todo-dismiss:decision:d1', id: 'd1' });
    expect(T.dismissRequest(dItem(), 'x'.repeat(300)).reason).toHaveLength(200);
    const s = T.step({ name: 'ready', itemId: null, reason: null, armed: null, hasList: true }, { type: 'press', item: dItem({ reversible: false }), what: 'dismiss', input: { dismiss: true, reason: 'no' } }, NOW);
    expect(s.effect).toEqual({ call: 'withdrawDecision', req: { commandId: 'todo-dismiss:decision:d1', id: 'd1', reason: 'no' } });
    expect(s.state.name).toBe('answering');
  });

  it('shows the stored decision: options with pros and cons, the mark, and how it ended; an unreadable row is null', () => {
    const v = T.decisionView(row());
    expect(v).toMatchObject({ question: 'Which?', state: 'open', recommendWhy: 'w', result: null });
    expect(v.options.map((o: any) => [o.id, o.recommended, o.pros, o.cons])).toEqual([['A', false, ['p'], []], ['B', true, [], ['x']]]);
    expect(T.decisionView(row({ state: 'decided', chosen: 'A', decidedBy: 'user', decidedAt: 'T', note: 'ok' })).result).toEqual({ chosen: 'A', by: 'user', at: 'T', note: 'ok' });
    expect(T.decisionView(row({ state: 'decided', answer: ' my\nwords ', decidedBy: 'user', decidedAt: 'T' })).result).toEqual({ answer: ' my\nwords ', by: 'user', at: 'T' });
    expect(T.decisionView(row({ state: 'withdrawn', closedAt: 'T2' })).result).toEqual({ at: 'T2', by: null, reason: null, dismissed: false });
    expect(T.decisionView(row({ state: 'withdrawn', closedAt: 'T2', closedBy: 'session:abc' })).result.dismissed).toBe(false);
    expect(T.decisionView(row({ state: 'withdrawn', closedAt: 'T2', closedBy: 'user', closeReason: 'wrong' })).result).toEqual({ at: 'T2', by: 'user', reason: 'wrong', dismissed: true });
    expect(T.decisionView(null)).toBeNull();
    expect(T.decisionView({ id: 'x', kind: 'request', meta: {} })).toBeNull();
    expect(T.decisionView({ id: 'x', kind: 'decision', meta: { v: 2 } })).toBeNull();
  });
});
