import { describe, it } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { storageCases } from '@kimbiseo/sdk/testing';
import { create } from '@kimbiseo/storage-memory';

describe('storage-memory shares the Storage contract', () => {
  for (const c of storageCases) {
    it(c.name, () => c.run(() => create({ id: 'mem', options: {}, clock: systemClock, logger: nullLogger })));
  }
});
