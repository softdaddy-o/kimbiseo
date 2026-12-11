import { afterEach, describe, expect, it } from 'vitest';
import { nullLogger, schemaCollection, systemClock } from '@kimbiseo/contracts';
import type { CollectionSchema, Storage } from '@kimbiseo/contracts';
import { createDatabaseStorage } from '@kimbiseo/sdk/testing';
import { createTokens, tokensSchema } from '@kimbiseo/tokens';

// Integration level: it needs the real database plugin, because only that plugin stores a column type that can be asked for.
const open: Storage[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

const AT = '2030-01-01T00:00:00.000Z';

const oldShape = (schema: CollectionSchema[]): CollectionSchema[] =>
  schema.map((c) => ({ ...c, fields: Object.fromEntries(Object.entries(c.fields).map(([k, f]) => [k, f.type === 'intid' ? { ...f, type: 'string' as const } : f])) }));

describe('the tokens module and the task id columns', () => {
  it('refuses a pglite database that still has text task ids, and says what to run', async () => {
    const storage = await createDatabaseStorage({ options: {}, clock: systemClock, logger: nullLogger });
    open.push(storage);
    const space = storage.namespace('tokens');
    await space.define([...oldShape(tokensSchema), schemaCollection]);
    await space.transaction((tx) => tx.insert('_schema', { id: 'tokens', version: 2, appliedAt: AT, appVersion: '0.0.0' }));
    await expect(createTokens({ storage: space })).rejects.toThrow(/run `kim migrate task-ids`/);
    expect(await space.storedType?.('usage', 'taskId')).toBe('text');
  });

  it('opens a new install', async () => {
    const storage = await createDatabaseStorage({ options: {}, clock: systemClock, logger: nullLogger });
    open.push(storage);
    const space = storage.namespace('tokens');
    await createTokens({ storage: space });
    expect(await space.storedType?.('usage', 'taskId')).toBe('bigint');
  });
});
