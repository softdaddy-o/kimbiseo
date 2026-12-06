import { z } from 'zod';
import { defineContract } from '../contract.js';

const Rec = z.record(z.string(), z.unknown());
const Where = z.record(z.string(), z.unknown());

/**
 * Read-only view of a storage, served by the process that owns the data and consumed by the
 * `storage-remote` plugin. There are no commands: a remote reader cannot write.
 */
export const storageReadContract = defineContract({
  module: 'storage-read',
  version: '1.0.0',
  commands: {},
  queries: {
    get: {
      req: z.object({ namespace: z.string().default(''), collection: z.string(), id: z.string() }),
      res: Rec.nullable(),
    },
    find: {
      req: z.object({
        namespace: z.string().default(''),
        collection: z.string(),
        where: Where.optional(),
        orderBy: z.array(z.object({ field: z.string(), dir: z.enum(['asc', 'desc']).optional() })).optional(),
        limit: z.number().int().min(0).optional(),
      }),
      res: z.array(Rec),
    },
    read: {
      req: z.object({ namespace: z.string().default(''), log: z.string(), afterSeq: z.number().int(), limit: z.number().int().min(0) }),
      res: z.array(Rec),
    },
  },
});
