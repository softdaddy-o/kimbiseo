// The contracts of the fake modules, kept apart from both implementations the way real contracts live in
// the contracts package: a module imports the contract of any module it calls, never its code.
import { z } from 'zod';
import { defineContract } from '@kimbiseo/contracts';

export const alphaContract = defineContract({
  module: 'alpha',
  version: '1.0.0',
  commands: {
    add: { req: z.object({ commandId: z.string(), key: z.string(), n: z.number().int() }), res: z.object({ total: z.number().int() }) },
    addDoubled: {
      req: z.object({ commandId: z.string(), key: z.string(), n: z.number().int() }),
      res: z.object({ total: z.number().int(), doubled: z.number().int() }),
    },
  },
  queries: {
    get: { req: z.object({ key: z.string() }), res: z.object({ total: z.number().int() }) },
    where: { req: z.object({}), res: z.object({ pid: z.number().int() }) },
  },
});

export const betaContract = defineContract({
  module: 'beta',
  version: '1.0.0',
  commands: {
    note: { req: z.object({ commandId: z.string(), text: z.string() }), res: z.object({ count: z.number().int() }) },
  },
  queries: {
    double: { req: z.object({ n: z.number().int() }), res: z.object({ value: z.number().int() }) },
    notes: { req: z.object({}), res: z.object({ texts: z.array(z.string()) }) },
    where: { req: z.object({}), res: z.object({ pid: z.number().int() }) },
  },
});
