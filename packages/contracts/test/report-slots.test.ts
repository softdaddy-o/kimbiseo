import { describe, expect, it } from 'vitest';
import { originDescription, reportSlots } from '../src/index.js';

const rep = (id: string, name: string, title: string, at: string, hash = 'aaaaaaaa1111') => ({ id, hash, registeredAt: at, meta: { name, title } });

describe('reportSlots: one current report per name', () => {
  it('folds the hash-suffixed re-attach and the same title into the newest, keeping every version', () => {
    const slots = reportSlots([
      rep('1', 'deep.md', 'Deep dive', '2026-01-01T00:00:00Z'),
      rep('2', 'deep-bbbbbbbb.md', 'Deep dive, revised', '2026-01-02T00:00:00Z', 'bbbbbbbb2222'),
      rep('3', 'final.md', 'Deep dive', '2026-01-03T00:00:00Z', 'cccccccc'),
      rep('4', 'other.md', 'Other', '2026-01-01T00:00:00Z'),
    ]);
    expect(slots.map((s) => [s.current.id, s.earlier.map((e) => e.id)])).toEqual([['3', []], ['2', ['1']], ['4', []]]);
    expect(slots.flatMap((s) => [s.current, ...s.earlier])).toHaveLength(4);
  });
  it('joins the suffixed file to its base name', () => {
    const slots = reportSlots([rep('1', 'deep.md', 'v1', '2026-01-01T00:00:00Z'), rep('2', 'deep-bbbbbbbb.md', 'v2', '2026-01-02T00:00:00Z', 'bbbbbbbb2222')]);
    expect(slots).toHaveLength(1);
    expect(slots[0]!.current.id).toBe('2');
  });
  it('merges two groups that one report links by name and title', () => {
    const slots = reportSlots([rep('3', 'a.md', 'T3', '2026-01-03T00:00:00Z'), rep('2', 'b.md', 'T2', '2026-01-02T00:00:00Z'), rep('1', 'a.md', 'T2', '2026-01-01T00:00:00Z')]);
    expect(slots).toHaveLength(1);
    expect(slots[0]!.current.id).toBe('3');
    expect(slots[0]!.earlier).toHaveLength(2);
  });
  it('runs from its own source text (the web page)', () => {
    const copy = new Function(`${reportSlots.toString()}; return reportSlots;`)() as typeof reportSlots;
    expect(copy([rep('1', 'a.md', 'A', '2026-01-01T00:00:00Z')])).toHaveLength(1);
  });
});

describe('originDescription', () => {
  it('reads a Korean purpose label from the request words', () => {
    const userWords = 'x. \uBAA9\uC801: keep it small \uD604\uC0C1: big';
    expect(originDescription({ title: 't', body: { userWords }, by: 'user', via: 'create', at: '2026-12-22' })).toContain('Purpose: keep it small\n');
  });
  it('states purpose, origin and related tasks', () => {
    const text = originDescription({ title: 'Fix the land tool', body: { userWords: 'New task. Purpose: child processes end with it. Success: found in #2163' }, by: 'coordinator:x', via: 'inbox:1', at: '2026-12-22T01:00:00.000Z' });
    expect(text).toContain('Purpose: child processes end with it.');
    expect(text).toContain('Origin: coordinator:x · 2026-12-22 · inbox:1 · related #2163');
  });
  it('says the purpose is unknown rather than inventing one', () => {
    expect(originDescription({ title: 't', body: {}, by: 'user', via: 'create', at: '2026-12-22' })).toContain('Purpose: not stated');
  });
});
