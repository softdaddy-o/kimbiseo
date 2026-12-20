import { expect, it } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { createTestStorage } from '@kimbiseo/sdk/testing';

// write-requests.md 4 (serialization): a second transaction does not run until the first has ended. The write-request apply relies on it for the order of a new milestone
// (no other transaction can commit between its read and its write); if the storage is ever replaced by one that interleaves, this test fails and that section is reopened.

it('a transaction started inside another waits for it to end', async () => {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const ns = storage.namespace('ledger');
  const order: string[] = [];
  let b: Promise<void> | undefined;
  await ns.transaction(async () => {
    order.push('A start');
    b = ns.transaction(async () => {
      order.push('B body');
    });
    await new Promise((r) => setTimeout(r, 300));
    order.push('A end');
  });
  await b;
  expect(order).toEqual(['A start', 'A end', 'B body']);
});
