import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { createMemoryStorage } from '@kimbiseo/sdk/testing';
import { effectiveWindow, evaluateAccount, mergeVerdict } from '@kimbiseo/tokens';
import { runRow, table } from './decision-helpers.js';

let storage: Storage;
beforeEach(async () => {
  storage = await createMemoryStorage();
});
afterEach(() => storage.close());

describe('the decision table (core 4.15.16) on memory', () => {
  it('has at least one row for every row id D1 to D9', () => {
    const ids = new Set(table.rows.map((r) => r.row));
    for (let n = 1; n <= 9; n++) expect(ids.has(`D${n}`), `D${n}`).toBe(true);
  });

  for (const r of table.rows) it(`${r.row}: ${r.name}`, () => runRow(storage, r));
});

describe('the decision functions', () => {
  const row = (source: string, usedPct: number, observedAt: string, resetAt: string | null = null) => ({ account: 'a', kind: '5h', source, usedPct, resetAt, observedAt });
  const NOW = new Date('2030-01-01T01:00:00Z');

  it('uses the newest usable value of any source, and the larger percent on a tie', () => {
    const e = effectiveWindow([row('r', 40, '2030-01-01T00:50:00Z'), row('m', 60, '2030-01-01T00:55:00Z'), row('x', 70, '2030-01-01T00:55:00Z')], NOW, 900);
    expect(e).toMatchObject({ state: 'measured', row: { source: 'x', usedPct: 70 } });
  });

  it('says why nothing is usable', () => {
    expect(effectiveWindow([], NOW, 900).state).toBe('none');
    expect(effectiveWindow([row('r', 40, '2030-01-01T00:00:00Z')], NOW, 900).state).toBe('stale');
    expect(effectiveWindow([row('r', 40, '2030-01-01T00:59:00Z', '2030-01-01T00:59:30Z')], NOW, 900).state).toBe('reset');
    // Stale but its reset time is still ahead: the largest such value is a lower bound.
    expect(effectiveWindow([row('r', 40, '2030-01-01T00:00:00Z', '2030-01-01T04:00:00Z'), row('m', 55, '2030-01-01T00:10:00Z', '2030-01-01T04:00:00Z')], NOW, 900)).toMatchObject({ state: 'bound', row: { usedPct: 55 } });
    // A fresh row of another source rescues a stale one.
    expect(effectiveWindow([row('r', 40, '2030-01-01T00:00:00Z'), row('m', 50, '2030-01-01T00:59:00Z')], NOW, 900)).toMatchObject({ state: 'measured', row: { source: 'm' } });
  });

  it('merges a reading only when it is newer than the stored row of its key and not from the future', () => {
    const stored = { observedAt: '2030-01-01T00:30:00.000Z' };
    expect(mergeVerdict({ stored: null, at: '2030-01-01T00:00:00Z', now: NOW })).toBe('applied');
    expect(mergeVerdict({ stored, at: '2030-01-01T00:20:00Z', now: NOW })).toBe('older');
    expect(mergeVerdict({ stored, at: '2030-01-01T00:30:00Z', now: NOW })).toBe('older');
    expect(mergeVerdict({ stored, at: '2030-01-01T00:40:00Z', now: NOW })).toBe('applied');
    expect(mergeVerdict({ stored, at: '2030-01-01T01:02:00Z', now: NOW })).toBe('future');
    expect(mergeVerdict({ stored, at: '2030-01-01T01:00:30Z', now: NOW })).toBe('applied');
  });

  it('never reports a headroom below 0, however far over the window is', () => {
    const v = evaluateAccount({
      cfg: { id: 'a', windows: { '5h': { capacityTokens: 100 } }, ceilingPct: 100, staleAfterSec: 900 },
      rows: [row('r', 100, '2030-01-01T00:59:00Z')],
      heldTokens: 5000,
      recordedSince: () => 5000,
      estimate: 1000,
      now: NOW,
    });
    expect(v.permit).toBe(false);
    expect(v.headroomPct).toBe(0);
    expect(v.windows[0]?.headroomPct).toBe(0);
  });
});
