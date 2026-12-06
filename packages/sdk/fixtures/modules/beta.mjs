// A second fake module: pure arithmetic plus a small note list in its own storage namespace.
import { betaContract as contract } from './contracts.mjs';

export const module = {
  contract,
  async create(ctx) {
    await ctx.storage.define([{ name: 'notes', kind: 'log', fields: { commandId: { type: 'string' }, text: { type: 'string' } } }]);
    return {
      handlers: {
        note: ({ commandId, text }) =>
          ctx.storage.transaction(async (tx) => {
            const all = await tx.read('notes', 0, 1000);
            if (!all.some((r) => r.commandId === commandId)) {
              await tx.append('notes', { commandId, text });
              return { count: all.length + 1 };
            }
            return { count: all.length };
          }),
        double: async ({ n }) => ({ value: n * 2 }),
        notes: async () => ({ texts: (await ctx.storage.transaction((tx) => tx.read('notes', 0, 1000))).map((r) => r.text) }),
        where: async () => ({ pid: process.pid }),
      },
    };
  },
};
