import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { AccountConfig, tokensContract } from '@kimbiseo/contracts';
import { client, createInprocTransport, sequentialIds } from '@kimbiseo/sdk/testing';
import { createTokens } from '@kimbiseo/tokens';

// The decision table of core 4.15.16 and the one runner that both storage levels use (decision.test.ts on memory, decision-db.test.ts on the database).

interface Step {
  observe?: { account: string; kind: string; usedPct: number; resetAt?: string; source?: string; at?: string };
  advance?: number;
  reserve?: { key?: string; provider?: string; estimate: number; excludeAccounts?: string[]; model?: string; allowModels?: unknown[]; taskId?: string };
  release?: string;
  record?: { account: string; input: number; output: number; reservation?: string };
  expect?: { allow?: boolean; account?: string | null; reasonCode?: string; retryAt?: string | null };
}
export interface Row {
  row: string;
  name: string;
  accounts: unknown[];
  steps: Step[];
}
export const table = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/decision-table.json', import.meta.url)), 'utf8')) as { start: string; rows: Row[] };

/** A real tokens module over the in-process transport, with a clock the table can move. */
async function boot(storage: Storage, accounts: unknown[]) {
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

/** Runs one row of the table against a fresh tokens module on the given storage. */
export async function runRow(storage: Storage, r: Row): Promise<void> {
  const { c, advance, now } = await boot(storage, r.accounts);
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
}
