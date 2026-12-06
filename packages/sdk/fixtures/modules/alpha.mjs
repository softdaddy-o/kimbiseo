// A fake module used to test the module host. It keeps counters in its own storage namespace and
// asks the `beta` module to double a number, through the contract, without knowing where beta runs.
import { client } from '@kimbiseo/contracts';
import { alphaContract as contract, betaContract } from './contracts.mjs';

export const module = {
  contract,
  async create(ctx) {
    await ctx.storage.define([
      { name: 'counts', fields: { total: { type: 'int' } } },
      { name: 'done', fields: { result: { type: 'json' } } },
    ]);
    const beta = client(betaContract, { call: ctx.call });

    // A command is applied once; the same commandId returns the stored answer.
    const once = (commandId, compute) =>
      ctx.storage.transaction(async (tx) => {
        const seen = await tx.get('done', commandId);
        if (seen) return seen.result;
        const result = await compute(tx);
        await tx.insert('done', { id: commandId, result });
        return result;
      });
    const bump = async (tx, key, n) => {
      const row = await tx.get('counts', key);
      const total = (row?.total ?? 0) + n;
      if (row) await tx.update('counts', key, { total });
      else await tx.insert('counts', { id: key, total });
      return total;
    };

    return {
      handlers: {
        add: ({ commandId, key, n }) => once(commandId, async (tx) => ({ total: await bump(tx, key, n) })),
        addDoubled: async ({ commandId, key, n }) => {
          // The call to the other module happens outside the transaction, as the storage contract requires.
          const { value } = await beta.double({ n });
          return once(commandId, async (tx) => ({ total: await bump(tx, key, value), doubled: value }));
        },
        get: async ({ key }) => ({ total: (await ctx.storage.transaction((tx) => tx.get('counts', key)))?.total ?? 0 }),
        where: async () => ({ pid: process.pid }),
      },
    };
  },
};
