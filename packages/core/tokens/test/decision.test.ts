import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { AccountConfig, nullLogger, systemClock, tokensContract } from '@kimbiseo/contracts';
import { client, createInprocTransport, createMemoryStorage, createTestStorage as createStorage, sequentialIds } from '@kimbiseo/sdk/testing';
import { createTokens, effectiveWindow, evaluateAccount, mergeVerdict } from '@kimbiseo/tokens';

interface Step {
  observe?: { account: string; kind: string; usedPct: number; resetAt?: string; source?: string; at?: string };
  advance?: number;
  reserve?: { key?: string; provider?: string; estimate: number; excludeAccounts?: string[]; model?: string; allowModels?: unknown[]; taskId?: string };
  release?: string;
  record?: { account: string; input: number; output: number; reservation?: string };
  expect?: { allow?: boolean; account?: string | null; reasonCode?: string; retryAt?: string | null };
}
interface Row {
  row: string;
  name: string;
  accounts: unknown[];
  steps: Step[];
}
const table = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/decision-table.json', import.meta.url)), 'utf8')) as { start: string; rows: Row[] };

let storage: Storage;
let backend: 'pglite' | 'memory' = 'pglite';
beforeEach(async () => {
  storage = backend === 'memory' ? await createMemoryStorage() : await createStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(() => storage.close());

/** A real tokens module over the in-process transport, with a clock the table can move. */
async function boot(accounts: unknown[]) {
  let t = Date.parse(table.start);
  const tokens = await createTokens({
    storage: storage.namespace('tokens'),
    clock: { now: () => new Date(t) },
    ids: sequentialIds('tok'),
    accounts: accounts.map((a) => AccountConfig.parse(a)),
  });
  const transport = createInprocTransport({ validateResponses: true });
  transport.mount(tokensContract, tokens.handlers);
  return { c: client(tokensContract, transport), advance: (sec: number) => void (t += sec * 1000), now: () => new Date(t).toISOString() };
}

describe.each(['pglite', 'memory'] as const)('the decision table (core 4.15.16) on %s', (kind) => {
  beforeEach(() => {
    backend = kind;
  });

  it('has at least one row for every row id D1 to D9', () => {
    const ids = new Set(table.rows.map((r) => r.row));
    for (let n = 1; n <= 9; n++) expect(ids.has(`D${n}`), `D${n}`).toBe(true);
  });

  for (const r of table.rows) {
    it(`${r.row}: ${r.name}`, async () => {
      const { c, advance, now } = await boot(r.accounts);
      const held = new Map<string, string>();
      let n = 0;
      for (const [i, s] of r.steps.entries()) {
        const at = `step ${i + 1}`;
        if (s.advance !== undefined) advance(s.advance);
        if (s.observe) {
          const res = await c.observe({ resetAt: null, source: 'manual', at: now(), ...s.observe });
          expect(res.applied, `${at}: observe`).toBe(true);
        }
        if (s.record) {
          await c.record({ commandId: `rec${++n}`, runId: `run${n}`, provider: 'p', model: 'm', account: s.record.account, ...(s.record.reservation ? { reservationId: held.get(s.record.reservation) as string } : {}), usage: { input: s.record.input, cachedInput: 0, output: s.record.output } });
        }
        if (s.release) await c.release({ commandId: `rel${++n}`, reservationId: held.get(s.release) as string });
        if (s.reserve) {
          const q = s.reserve;
          const res = await c.reserve({
            // A step with a key keeps one command id, so a repeated key is a replay of the same command.
            commandId: q.key ? `cmd-${q.key}` : `cmd${++n}`,
            runKey: q.key ? `key-${q.key}` : `key${n}`,
            taskId: q.taskId ?? null,
            provider: q.provider ?? 'p',
            tier: 'small',
            estimate: q.estimate,
            excludeAccounts: q.excludeAccounts ?? [],
            ...(q.model ? { model: q.model } : {}),
            ...(q.allowModels ? { allowModels: q.allowModels as never } : {}),
          });
          if (q.key && res.reservationId) held.set(q.key, res.reservationId);
          if (s.expect) {
            for (const [k, v] of Object.entries(s.expect)) expect((res as Record<string, unknown>)[k], `${at}: ${k}`).toEqual(v);
            // A refusal never holds anything, and a permit always does.
            expect(res.reservationId !== null, `${at}: reservation`).toBe(res.allow);
          }
        }
      }
    });
  }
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
