import { describe, expect, it } from 'vitest';
import { ACTION_KINDS, ANY_PERSON, DEFAULT_OWNERS, actionKindOfAsk, actorsOf, ownerBuckets, todoOf } from '../src/index.js';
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
    expect(Object.entries(ACTION_KINDS).filter(([, r]) => r.bucket === null).map(([k]) => k)).toEqual(['read', 'work', 'request']);
  });
});

describe('request items', () => {
  const req = (id: string, taskId = '1') => ({ id, taskId, op: 'milestone.set' as const, by: 'session:s', target: 'p/M1', since: '2030-01-01T00:00:00.000Z' });
  it('gives one item per open request, for the owners of the task project, oldest first inside a priority', () => {
    const items = todoOf({ actor: 'person:owner', tasks, requests: [req('b'), req('a')] });
    expect(items.map((i) => i.id)).toEqual(['request:a', 'request:b']);
    expect(items[0]).toMatchObject({ kind: 'request', taskId: '1', title: 'milestone.set p/M1', targets: [{ type: 'artifact', ref: 'a' }], input: { type: 'none' }, origin: { source: 'request', requestId: 'a', by: 'session:s', target: 'p/M1' } });
  });
  it('is for the owners only, and absent when the source was not read', () => {
    expect(todoOf({ actor: 'person:other', tasks, requests: [req('a')] })).toEqual([]);
    expect(todoOf({ actor: 'all', tasks, requests: [req('a')] })).toHaveLength(1);
    expect(todoOf({ actor: 'person:owner', tasks })).toEqual([]);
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

describe('todoOf: the work source (W1, W2)', () => {
  const two = [{ id: '1', title: 'one', priority: 1 }, { id: '2', title: 'two', priority: 5 }];
  const w = (taskId: string, assignees: string[], since = '2030-01-01T00:00:00.000Z') => ({ taskId, state: 'ready' as const, assignees, since });
  it('gives no item for an autonomous assignee, and leaves the source out when it was not read', () => {
    expect(todoOf({ actor: 'all', tasks: two, works: [w('1', ['kimbiseo:auto'])] })).toEqual([]);
    expect(todoOf({ actor: 'person:alice', tasks: two })).toEqual([]);
  });
  it('gives the actors that are not autonomous an item with the task origin, most urgent first', () => {
    const items = todoOf({ actor: 'person:alice', tasks: two, works: [w('1', ['person:alice']), w('2', ['person:alice', 'person:bob'])] });
    expect(items.map((i) => i.id)).toEqual(['work:2', 'work:1']);
    expect(items[0]).toMatchObject({ kind: 'work', actors: ['person:alice', 'person:bob'], origin: { source: 'task', taskId: '2', state: 'ready' }, input: { type: 'none' } });
    expect(todoOf({ actor: 'person:carol', tasks: two, works: [w('1', ['person:alice'])] })).toEqual([]);
  });
  it('a task with an open question is not listed again as work, and a running task is no work for the owner (2198)', () => {
    const works = [w('1', ['person:owner', 'person:alice']), w('2', ['person:owner', 'person:alice'])];
    const ids = (actor: string, o: Record<string, unknown> = {}) => todoOf({ actor, tasks: two, works, ...o }).map((i) => i.id);
    expect(ids('person:owner').sort()).toEqual(['work:1', 'work:2']);
    expect(ids('person:owner', { asks: [ask('q')] })).toEqual(['ask:q', 'work:2']);
    expect(ids('person:owner', { asks: [ask('q', { status: 'answered' })] }).sort()).toEqual(['work:1', 'work:2']);
    const running = { works: [{ ...works[0]!, state: 'running' as const }, works[1]!] };
    expect(ids('person:owner', running)).toEqual(['work:2']);
    expect(ids('person:alice', running)).toContain('work:1');
  });
  it('the owner has the work that names the owner; ready work open to any person is the list of person:*, and no task is in both', () => {
    const works = [w('1', ['session:*', 'person:*']), w('2', ['person:owner', 'person:*'])];
    const ids = (actor: string, over: typeof works = works) => todoOf({ actor, tasks: two, works: over }).map((i) => i.id);
    expect(ids('person:owner')).toEqual(['work:2']);
    expect(ids(ANY_PERSON)).toEqual(['work:1']);
    expect(ids(ANY_PERSON, [w('1', ['session:*'])])).toEqual([]);
    expect(ids(ANY_PERSON, [{ ...works[0]!, state: 'running' as never }])).toEqual([]);
    expect(todoOf({ actor: ANY_PERSON, tasks: two, works, asks: [ask('q')] })).toEqual([]);
    expect(ids('person:alice').sort()).toEqual(['work:1', 'work:2']);
    expect(ids('all').sort()).toEqual(['work:1', 'work:2']);
  });
  it('matches a class entry such as session:*', () => {
    expect(todoOf({ actor: 'session:abc', tasks: two, works: [w('1', ['session:*', 'llm:*'])] }).map((i) => i.id)).toEqual(['work:1']);
  });
});

describe('one classification of the kinds of question', () => {
  it('no reader outside the contracts and the ledger names a stored kind or decision of a question (in code, a string, a comment or a log text, quoted or not): they ask ACTION_OF_ASK or ledger.todo', async () => {
    const { readdirSync, readFileSync, statSync } = await import('node:fs');
    const { join } = await import('node:path');
    const root = join(process.cwd());
    const found = new Set<string>();
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist' || name === 'test' || name.startsWith('.')) continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|js|mjs|cjs)$/.test(name) && /(^|[^A-Za-z0-9_-])(result_review|accept-result|spec_gap|user_action|spec-gap)([^A-Za-z0-9_-]|$)/.test(readFileSync(p, 'utf8'))) found.add(p.slice(root.length + 1).replace(/\\/g, '/'));
      }
    };
    walk(join(root, 'apps'));
    walk(join(root, 'packages'));
    const allowed = (f: string): boolean => f.startsWith('packages/core/ledger/src/') || f.startsWith('packages/contracts/src/');
    expect([...found].filter((f) => !allowed(f))).toEqual([]);
  });
});
