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
