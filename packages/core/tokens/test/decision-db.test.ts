// The decision table on the real database engine (integration level); decision.test.ts runs it on memory.
import { afterEach, beforeEach, describe, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { createDatabaseStorage } from '@kimbiseo/sdk/testing';
import { runRow, table } from './decision-helpers.js';

let storage: Storage;
beforeEach(async () => {
  storage = await createDatabaseStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
});
afterEach(() => storage.close());

describe('the decision table (core 4.15.16) on pglite', () => {
  for (const r of table.rows) it(`${r.row}: ${r.name}`, () => runRow(storage, r));
});
