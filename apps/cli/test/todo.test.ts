import { describe, expect, it } from 'vitest';
import { parseValues, renderItem, renderTodo } from '../src/todo.js';

// `kim todo` (action-items.md 5.1, unit AI-4): the text forms (the commands on a real ledger are in todo-cli.test.ts).

describe('todo text forms', () => {
  it('parses --value pairs as JSON when they are, strings otherwise, and refuses a pair without a path', () => {
    expect(parseValues(['a.b=1', 'c=hello', 'd={"x":true}'])).toEqual({ ok: true, values: { 'a.b': 1, c: 'hello', d: { x: true } } });
    expect(parseValues(['=1'])).toMatchObject({ ok: false });
    expect(parseValues(['novalue'])).toMatchObject({ ok: false });
  });

  const item = (over: Record<string, unknown>) => ({ id: 'ask:1', kind: 'decide', actors: ['person:owner'], taskId: '7', title: 'a task', targets: [], input: { type: 'choice', options: [{ id: 'yes', recommended: true }, { id: 'no', recommended: false }] }, since: '2030-01-01T08:10:00.000Z', priority: 0, origin: { source: 'ask', askId: '1', askKind: 'direction', ownerKind: 'task', ownerId: '7', question: 'Which?', options: ['yes', 'no'] }, dueAt: null, onDue: null, defaultOption: null, ...over }) as never;

  it('groups by kind in the order of the table and marks overdue items and the default', () => {
    const now = Date.parse('2030-01-02T00:00:00.000Z');
    const lines = renderTodo([item({}), item({ id: 'ask:2', dueAt: '2030-01-01T12:00:00.000Z', onDue: 'default', defaultOption: 'no' })], 'person:owner', now);
    expect(lines[0]).toBe('person:owner - 2 open, 1 overdue');
    expect(lines).toContain('decide (2)  Decision');
    const rows = lines.filter((l) => l.includes('ask:'));
    expect(rows[0]).toContain('ask:2');
    expect(rows[0]).toContain('(overdue)');
    expect(rows[0]).toContain('then default: no');
    expect(rows[1]).toContain('[yes*] [no]');
    expect(renderTodo([], 'person:owner', now)).toEqual(['person:owner - 0 open']);
  });

  it('shows a decision item with its question and the command that shows it', () => {
    const d = item({ id: 'decision:d1', origin: { source: 'decision', decisionId: 'd1', by: 'session:abc', question: 'Which settings?', options: [{ id: 'A', label: 'Keep' }], recommend: 'A' } });
    expect(renderTodo([d], 'person:owner', 0).some((l) => l.includes('a task: Which settings?'))).toBe(true);
    expect(renderItem(d, 0)).toContain('decision: Which settings? (asked by session:abc; kim decision show d1)');
  });

  it('shows one item with its options and due action', () => {
    const lines = renderItem(item({ dueAt: '2030-01-03T00:00:00.000Z', onDue: 'escalate' }), Date.parse('2030-01-02T00:00:00.000Z'));
    expect(lines).toContain('options: [yes*] [no]');
    expect(lines.some((l) => l.startsWith('due: 2030-01-03') && l.endsWith('then: escalate'))).toBe(true);
  });
});
