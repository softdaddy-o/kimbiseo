import { describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { migrateWakes } from '../src/migrate-wakes.js';

// `kim task migrate-wakes` (held-and-waiting.md 7): old wake fields become time waits through V26.

const T0 = '2030-01-01T00:00:00.000Z';
const HOUR = 3_600_000;

async function setup() {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const clock = fixedClock(T0, 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('id') });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  const c = client(ledgerContract, t);
  let n = 0;
  const mk = async (wake: Record<string, unknown>, state: 'ready' | 'backlog' = 'ready') => {
    const r = await c.create({ commandId: `c${n++}`, title: 't', lane: 'fast', actor: 'user', ack: 'auto', state, project: null, blockedBy: [], origin: 'local', body: { prompt: 'p' } });
    if (!r.ok) throw new Error(r.reason);
    await storage.namespace('ledger').transaction((tx) => tx.update('tasks', r.id, wake));
    return r.id;
  };
  const raw = (id: string, fields: Record<string, unknown>) => storage.namespace('ledger').transaction((tx) => tx.update('tasks', id, fields));
  return { c, mk, raw, at: (ms: number) => new Date(Date.parse(T0) + ms).toISOString(), nowMs: Date.parse(T0) };
}

describe('migrateWakes', () => {
  it('dry run reports; apply turns future and past wakes into time waits, and leaves repeating wakes and waiting tasks', async () => {
    const s = await setup();
    const future = await s.mk({ wakeAt: s.at(2 * HOUR), wakeNote: 'look again' });
    const past = await s.mk({ wakeAt: s.at(-HOUR) });
    const repeating = await s.mk({ wakeAt: s.at(HOUR), wakeEverySec: 3600 });
    const waiting = await s.mk({ wakeAt: s.at(3 * HOUR) });
    await s.c.setWait({ commandId: 'w', taskId: waiting, actor: 'user', reason: 'r', kind: 'time', on: { at: s.at(4 * HOUR) } });
    // V34 emptied the old fields of `waiting`; put the old wake back as an old database would have it
    await s.raw(waiting, { wakeAt: s.at(3 * HOUR) });
    const ids = (n: number) => `m${n}`;
    const dry = await migrateWakes(s.c, { apply: false, nowMs: s.nowMs, commandId: ids });
    expect(dry.map((r) => [r.taskId, r.action, r.at, r.reason])).toEqual([
      [past, 'would-wait', s.at(60_000), undefined],
      [repeating, 'left', null, 'repeating'],
      [future, 'would-wait', s.at(2 * HOUR), undefined],
      [waiting, 'left', null, 'already-waiting'],
    ]);
    expect((await s.c.get({ id: future }))).toMatchObject({ state: 'ready', wakeAt: s.at(2 * HOUR) });
    const done = await migrateWakes(s.c, { apply: true, nowMs: s.nowMs, commandId: ids });
    expect(done.map((r) => [r.taskId, r.action, r.state])).toEqual([
      [past, 'waiting', 'waiting'],
      [repeating, 'left', 'ready'],
      [future, 'waiting', 'waiting'],
      [waiting, 'left', 'waiting'],
    ]);
    expect(await s.c.get({ id: future })).toMatchObject({ state: 'waiting', wakeAt: null, wakeNote: null });
    expect((await s.c.waits({ taskId: future, open: true }))[0]).toMatchObject({ kind: 'time', on: { at: s.at(2 * HOUR), note: 'look again' } });
    expect((await s.c.waits({ taskId: past, open: true }))[0]).toMatchObject({ kind: 'time', on: { at: s.at(60_000) } });
    // a second run finds only the repeating wake
    expect((await migrateWakes(s.c, { apply: true, nowMs: s.nowMs, commandId: (n) => `again${n}` })).map((r) => r.taskId)).toEqual([repeating, waiting]);
  });
});
