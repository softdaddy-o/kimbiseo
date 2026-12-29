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
  const standing = (i: any, got: unknown) => T.standing(T.itemOf(i), got);
  it('shows what stands on a closed question, and says nothing about the press', () => {
    const i = item(); // options a and b, b recommended
    const row = (answer: unknown, status = 'answered') => [{ id: '0', status: 'answered', answer: { choice: 'other' } }, { id: '1', kind: 'direction', status, answer }];
    const says = (answer: string | null) => ({ answer, closed: null, reason: '' });
    expect(standing(i, row({ choice: 'b' }))).toEqual(says('b'));
    expect(standing(i, row({ choice: 'b', byDefault: true }))).toEqual(says('b')); // closed by its default
    expect(standing(i, row({ text: 'when ready', choice: 'a' }))).toEqual(says('a: when ready'));
    expect(standing(i, row({ text: ' soon ' }))).toEqual(says(' soon ')); // as it is stored
    expect(standing(i, row(null, 'cancelled'))).toEqual(says(null));
    // not known: no row, an open question, an answer the page has no words for
    for (const r of [undefined, null, [], row(null, 'open'), row({ values: { x: 1 } })]) expect(standing(i, r)).toBeNull();
    expect(standing(item({ kind: 'answer', input: { type: 'value', paths: ['x'] } }), row({ choice: 'accept-recommended' }))).toBeNull(); // a code is not shown
    const named = item({ brief: { gaps: [], brief: { state: 'ready', at: 'x', recommend: 'b', options: [{ id: 'a', label: 'Stop here' }, { id: 'b', label: 'Go on' }] } } });
    expect(standing(named, row({ choice: 'a' }))).toEqual(says('Stop here'));
  });
  it('reads the decision, or the questions of the task; a notice and a question without a task have no read', () => {
    expect(T.readOf(item())).toEqual({ call: 'asks', req: { taskId: item().taskId, limit: 1000 } });
    expect(T.readOf(item({ id: 'decision:d1' }))).toEqual({ call: 'artifactsGet', req: { id: 'd1' } });
    expect(T.readOf(item({ taskId: null }))).toBeNull();
    expect(T.readOf(item({ kind: 'read' }))).toBeNull();
  });
  it('shows what stands on a closed decision', () => {
    const d = item({ id: 'decision:d1', origin: { source: 'decision', decisionId: 'd1', by: 'x', question: 'q', options: [], recommend: 'b' } });
    const row = (over: object) => ({ id: 'd1', taskId: '1', kind: 'decision', meta: { v: 1, by: 'coordinator:x', state: 'decided', question: 'q', context: 'c', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }], recommend: 'b', chosen: null, note: null, decidedBy: 'user', decidedAt: 'x', closedAt: null, ...over } });
    expect(standing(d, row({ chosen: 'a', note: 'but later' }))).toEqual({ answer: 'a: but later', closed: null, reason: '' });
    expect(standing(d, row({ answer: ' neither' }))).toEqual({ answer: ' neither', closed: null, reason: '' });
    const gone = (by: string, reason: string | null) => row({ state: 'withdrawn', decidedBy: null, decidedAt: null, closedAt: 'x', closedBy: by, closeReason: reason });
    expect(standing(d, gone('user', 'a duplicate'))).toEqual({ answer: null, closed: 'dismissed', reason: 'a duplicate' });
    expect(standing(d, gone('coordinator:x', null))).toEqual({ answer: null, closed: 'withdrawn', reason: '' });
    expect(standing(d, row({ state: 'open', decidedBy: null, decidedAt: null }))).toBeNull();
    expect(standing(d, null)).toBeNull();
  });
  it('sends exactly one kind of answer, without a command id: the press gives it', () => {
    const i = item();
    expect(T.answerRequest(i, { choice: 'a' })).toEqual({ itemId: 'ask:1', choice: 'a' });
    expect(T.answerRequest(i, { acceptRecommended: true })).toEqual({ itemId: 'ask:1', acceptRecommended: true });
    expect(T.answerRequest(i, { values: { x: 1 } })).toEqual({ itemId: 'ask:1', values: { x: 1 } });
    expect(T.answerRequest(i, { ack: true })).toEqual({ itemId: 'ask:1', ack: true });
    expect(T.assignRequest(i, 'person:lead')).toEqual({ itemId: 'ask:1', to: 'person:lead' });
  });
  it('words a known refusal and shows an unknown one as it is', () => {
    expect(T.reasonText('not-open')).toMatch(/not open/);
    expect(T.reasonText('weird-reason')).toBe('weird-reason');
  });
});

describe('the state table, row by row', () => {
  const ready = () => T.step(T.step(T.initial(), { type: 'read' }, NOW).state, { type: 'response', ids: ['ask:1'] }, NOW).state;

  it('open: loading, one read; a refresh with a list keeps showing it', () => {
    const r = T.step(T.initial(), { type: 'read' }, NOW);
    expect(r).toMatchObject({ state: { name: 'loading' }, effect: { call: 'todo' } });
    expect(T.step(ready(), { type: 'read' }, NOW)).toMatchObject({ state: { name: 'ready' }, effect: { call: 'todo' } });
  });
  it('response: ready', () => {
    expect(ready()).toMatchObject({ name: 'ready', hasList: true });
  });
  it('press on a reversible item: the one call to make; the state stays, because the request is not kept here', () => {
    const s = ready();
    expect(T.step(s, { type: 'press', item: item(), what: 'a', input: { choice: 'a' } }, NOW)).toEqual({ state: s, effect: { call: 'answerTodo', req: { itemId: 'ask:1', choice: 'a' } } });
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
  it('a list without the item ends its first tap; a list with it does not', () => {
    const armed = T.step(ready(), { type: 'press', item: item({ reversible: false }), what: 'a', input: { choice: 'a' } }, NOW).state;
    expect(T.step(armed, { type: 'response', ids: ['ask:1'] }, NOW).state.armed).not.toBeNull();
    expect(T.step(armed, { type: 'response', ids: ['ask:2'] }, NOW).state.armed).toBeNull();
  });
  it('a failed read: failed with the reason; the next response is ready again', () => {
    const failed = T.step(ready(), { type: 'read-failed', reason: 'down' }, NOW).state;
    expect(failed).toMatchObject({ name: 'failed', reason: 'down', hasList: true });
    expect(T.step(failed, { type: 'response', ids: [] }, NOW).state.name).toBe('ready');
  });
  it('press works on the list that is shown, also after a failed read; before the first list it calls nothing', () => {
    const press = { type: 'press', item: item(), what: 'a', input: { choice: 'a' } };
    const failed = T.step(ready(), { type: 'read-failed', reason: 'down' }, NOW).state;
    expect(T.step(failed, press, NOW)).toMatchObject({ state: { name: 'failed' }, effect: { call: 'answerTodo' } });
    const loading = T.step(T.initial(), { type: 'read' }, NOW).state;
    expect(T.step(loading, press, NOW)).toEqual({ state: loading, effect: null });
  });
  it('disarm: the second-tap window ending drops the arm; inside the window it stays', () => {
    const armed = T.step(ready(), { type: 'press', item: item({ reversible: false }), what: 'a', input: { choice: 'a' } }, NOW).state;
    expect(armed.armed).not.toBeNull();
    expect(T.step(armed, { type: 'disarm' }, NOW + 1000).state.armed).not.toBeNull();
    expect(T.step(armed, { type: 'disarm' }, NOW + T.ARM_MS + 1).state.armed).toBeNull();
  });
  it('leave: ends the first tap', () => {
    const armed = T.step(ready(), { type: 'press', item: item({ reversible: false }), what: 'a', input: { choice: 'a' } }, NOW).state;
    expect(T.step(armed, { type: 'leave' }, NOW).state).toMatchObject({ name: 'ready', armed: null });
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
    expect(T.answerRequest(dItem(), { choice: 'A' })).toEqual({ itemId: 'decision:d1', choice: 'A' });
    const s = T.step({ name: 'ready', reason: null, armed: null, hasList: true }, { type: 'press', item: dItem({ reversible: false }), what: 'choice:A', input: { choice: 'A' } }, NOW);
    expect(s.effect).toBeNull(); // irreversible: the first tap only arms
  });

  it('sends own words as typed, says when they cannot be sent, and keeps them with an option as its note', () => {
    const words = '  mine\n ';
    expect(T.answerRequest(dItem(), { own: true, text: words })).toEqual({ itemId: 'decision:d1', text: words });
    expect(T.answerRequest(dItem(), { choice: 'A', text: words })).toMatchObject({ choice: 'A', text: 'mine' });
    expect(T.answerRequest(dItem(), { acceptRecommended: true, text: words })).toMatchObject({ acceptRecommended: true, text: 'mine' });
    expect(T.ownWords(' \n', 'decision').send).toBe(false);
    expect(T.ownWords('x', 'decision')).toMatchObject({ send: true });
    expect(T.ownWords('x'.repeat(401), 'decision')).toMatchObject({ send: true, max: 400 });
    expect(T.ownWords('x'.repeat(4001), 'decision')).toMatchObject({ send: false, max: 4000 });
    const s = T.step({ name: 'ready', reason: null, armed: null, hasList: true }, { type: 'press', item: dItem({ reversible: false }), what: 'own', input: { own: true, text: 'x' } }, NOW);
    expect(s.effect).toBeNull(); // irreversible: the first tap only arms, as for an option
  });

  it('dismisses a decision with a reason by the withdraw call, without a second tap', () => {
    expect(T.dismissRequest(dItem(), '  wrong request ')).toEqual({ id: 'd1', reason: 'wrong request' });
    expect(T.dismissRequest(dItem(), '   ')).toEqual({ id: 'd1' });
    expect(T.dismissRequest(dItem(), 'x'.repeat(300)).reason).toHaveLength(200);
    const s = T.step({ name: 'ready', reason: null, armed: null, hasList: true }, { type: 'press', item: dItem({ reversible: false }), what: 'dismiss', input: { dismiss: true, reason: 'no' } }, NOW);
    expect(s.effect).toEqual({ call: 'withdrawDecision', req: { id: 'd1', reason: 'no' } });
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
