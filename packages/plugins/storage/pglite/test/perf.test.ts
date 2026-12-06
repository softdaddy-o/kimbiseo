import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import type { Storage } from '@kimbiseo/contracts';
import { create } from '@kimbiseo/storage-pglite';

const open: Storage[] = [];
const scratch: string[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** The M0 gate: a write transaction on a database holding 10,000 rows finishes within 20 ms at the 95th percentile. */
const BUDGET_MS = 20;
const ROWS = 10_000;
const SAMPLES = 400;

describe('storage-pglite write latency', () => {
  it(`keeps the 95th percentile of a write transaction under ${BUDGET_MS} ms with ${ROWS} rows (file-backed)`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-perf-'));
    scratch.push(dir);
    const s = await create({ id: 'perf', options: { dataDir: join(dir, 'db') }, clock: systemClock, logger: nullLogger });
    open.push(s);
    await s.define([
      { name: 'tasks', fields: { state: { type: 'string' }, n: { type: 'int' }, note: { type: 'string' } }, indexes: [['state'], ['n']] },
      { name: 'events', kind: 'log', fields: { taskId: { type: 'string' }, text: { type: 'string' } } },
    ]);
    for (let start = 0; start < ROWS; start += 500) {
      await s.transaction(async (tx) => {
        for (let i = start; i < start + 500; i++) await tx.insert('tasks', { id: `t${i}`, state: i % 7 === 0 ? 'ready' : 'done', n: i, note: `row ${i}` });
      });
    }

    // A typical write: a conditional update of one row and an event appended in the same transaction.
    const write = (i: number) =>
      s.transaction(async (tx) => {
        const id = `t${(i * 37) % ROWS}`;
        await tx.update('tasks', id, { note: `touched ${i}` }, { state: (await tx.get('tasks', id))?.state });
        await tx.append('events', { taskId: id, text: `touched ${i}` });
      });

    for (let i = 0; i < 30; i++) await write(i); // warm up
    const ms: number[] = [];
    for (let i = 0; i < SAMPLES; i++) {
      const t0 = performance.now();
      await write(1000 + i);
      ms.push(performance.now() - t0);
    }
    ms.sort((a, b) => a - b);
    const p = (q: number) => ms[Math.min(ms.length - 1, Math.ceil(q * ms.length) - 1)] as number;
    console.log(`pglite write transaction, ${ROWS} rows, ${SAMPLES} samples: p50 ${p(0.5).toFixed(2)} ms, p95 ${p(0.95).toFixed(2)} ms, p99 ${p(0.99).toFixed(2)} ms, max ${p(1).toFixed(2)} ms`);
    expect(p(0.95)).toBeLessThanOrEqual(BUDGET_MS);
  });
});
