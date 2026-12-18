import { describe, expect, it } from 'vitest';
import { ACTION_KINDS, DEFAULT_OWNERS, actionKindOfAsk, actorsOf, ownerBuckets, todoOf } from '../src/index.js';
import type { AskView } from '../src/index.js';

const ask = (id: string, o: Partial<AskView> = {}): AskView =>
  ({ id, taskId: '1', kind: 'decision', ownerKind: null, ownerId: null, items: null, subject: 's', question: 'q', options: ['yes', 'no'], recommend: 'yes', reversible: true, status: 'open', createdAt: '2026-12-14T00:00:00.000Z', answeredAt: null, answer: null, answeredBy: null, fromWait: null, decision: null, conclusion: null, ...o }) as AskView;
const tasks = [{ id: '1', title: 'one', priority: 1 }];

describe('action kinds', () => {
  it('maps every stored question kind to a kind of act', () => {
    expect(actionKindOfAsk('direction')).toBe('decide');
    expect(actionKindOfAsk('decision')).toBe('decide');
    expect(actionKindOfAsk('spec_gap')).toBe('answer');
    expect(actionKindOfAsk('result_review')).toBe('review');
    expect(actionKindOfAsk('user_action')).toBe('act');
  });
  it('gives no kind to a question kind it does not know, and todoOf leaves it out', () => {
    expect(actionKindOfAsk('future_kind')).toBeNull();
    expect(todoOf({ actor: 'person:owner', tasks: [{ id: '1', title: 't', priority: 0 }], asks: [{ ...ask('z'), kind: 'future_kind' as never }] })).toEqual([]);
  });
  it('has a bucket only for the kinds the owner report lists', () => {
    expect(Object.entries(ACTION_KINDS).filter(([, r]) => r.bucket === null).map(([k]) => k)).toEqual(['read', 'work']);
  });
});

describe('actorsOf', () => {
  it('prefers a stored actor, then the settings, then the default owner', () => {
    expect(actorsOf({ storedActor: 'session:abc', audience: 'owner' })).toEqual(['session:abc']);
    expect(actorsOf({ audience: 'owner' }, { owners: ['person:a', 'person:b'] })).toEqual(['person:a', 'person:b']);
    expect(actorsOf({ audience: 'owner' })).toEqual(DEFAULT_OWNERS);
  });
  it('gives submit items to the submitters, else to the owners', () => {
    expect(actorsOf({ audience: 'submit' }, { owners: ['person:a'] })).toEqual(['person:a']);
    expect(actorsOf({ audience: 'submit' }, { owners: ['person:a'], submitters: ['person:s'] })).toEqual(['person:s']);
  });
});

describe('todoOf', () => {
  const asks = [ask('a', { kind: 'user_action' }), ask('b', { kind: 'result_review', status: 'answered' }), ask('c', { kind: 'spec_gap', taskId: null, ownerKind: 'milestone', ownerId: 'P/M1' })];
  const submits = [{ ref: '10', taskId: '1', description: 'd', registeredAt: '2026-12-14T01:00:00.000Z' }];
  it('lists the open items of the owner, questions first', () => {
    const items = todoOf({ actor: 'person:owner', tasks, asks, submits });
    expect(items.map((i) => `${i.id}:${i.kind}`)).toEqual(['ask:a:act', 'ask:c:answer', 'change:10:submit']);
    expect(ownerBuckets(items).decide.map((i) => i.id)).toEqual(['ask:c']);
  });
  it('lists nothing for another actor, and the items of a configured one', () => {
    expect(todoOf({ actor: 'session:abc', tasks, asks, submits })).toEqual([]);
    expect(todoOf({ actor: 'person:kim', tasks, asks, submits, settings: { owners: ['person:kim'] } })).toHaveLength(3);
    expect(todoOf({ actor: 'person:kim', tasks, asks, submits, settings: { owners: ['person:*'] } })).toHaveLength(3);
  });
  it('leaves out the items of a source that was not read', () => {
    expect(todoOf({ actor: 'person:owner', tasks, submits }).map((i) => i.kind)).toEqual(['submit']);
    expect(todoOf({ actor: 'person:owner', tasks, asks }).map((i) => i.kind)).toEqual(['act', 'answer']);
  });
  it('marks the recommended option of a choice', () => {
    const [i] = todoOf({ actor: 'person:owner', tasks, asks: [ask('d')] });
    expect(i?.input).toEqual({ type: 'choice', options: [{ id: 'yes', recommended: true }, { id: 'no', recommended: false }] });
  });
});
