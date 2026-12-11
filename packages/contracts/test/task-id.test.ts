import { describe, expect, it } from 'vitest';
import { compareIntId, compareTaskIds, formatTaskId, isIntId, parseTaskId } from '@kimbiseo/contracts';

describe('task ids', () => {
  it('parses a typed task exactly: 123 or #123, nothing else', () => {
    expect(parseTaskId('123')).toBe('123');
    expect(parseTaskId('#123')).toBe('123');
    expect(parseTaskId('1')).toBe('1');
    for (const bad of ['', '#', '0', '#0', '012', '12a', ' 12', '12 ', '##1', '1.5', '-1', '01HZZ00000000000000000AAAA', 'task-0001', '1234567890123456789']) {
      expect(parseTaskId(bad), JSON.stringify(bad)).toBeNull();
    }
  });

  it('shows a task as #123 and anything else as it is', () => {
    expect(formatTaskId('123')).toBe('#123');
    expect(formatTaskId('judgment')).toBe('judgment');
    expect(formatTaskId('01HZZ00000000000000000AAAA')).toBe('01HZZ00000000000000000AAAA');
  });

  it('orders task ids as numbers, not as text', () => {
    expect(['10', '9', '100', '2'].sort(compareIntId)).toEqual(['2', '9', '10', '100']);
    expect(['10', 'judgment', '9', 'abc'].sort(compareTaskIds)).toEqual(['9', '10', 'abc', 'judgment']);
    expect(compareTaskIds('9', '10')).toBeLessThan(0);
    expect(['9', '10'].sort()).toEqual(['10', '9']); // what a text sort would do
  });

  it('knows a decimal id string', () => {
    expect(isIntId('7')).toBe(true);
    expect(isIntId('007')).toBe(false);
    expect(isIntId(7)).toBe(false);
  });
});
