// A minimal child host for transport tests: serves a small module over stdin and stdout.
// Plugins are loaded through the registry, like everything else.
import { z } from 'zod';
import { defineContract } from '@kimbiseo/contracts';
import { createTestRegistry } from '@kimbiseo/sdk';

const contract = defineContract({
  module: 'echo',
  version: '1.0.0',
  commands: { add: { req: z.object({ commandId: z.string(), n: z.number() }), res: z.object({ total: z.number() }) } },
  queries: {
    get: { req: z.object({}), res: z.object({ total: z.number(), pid: z.number() }) },
    fail: { req: z.object({}), res: z.object({}) },
  },
});

const registry = await createTestRegistry({
  plugins: [
    { id: 'inproc', package: '@kimbiseo/transport-inproc' },
    { id: 'stdio', package: '@kimbiseo/transport-stdio' },
    { id: 'socket', package: '@kimbiseo/transport-socket' },
  ],
});
const local = (await registry.openTransport('inproc')).kit.local();
let total = 0;
local.mount(contract, {
  add: async ({ n }) => ({ total: (total += n) }),
  get: async () => ({ total, pid: process.pid }),
  fail: async () => {
    throw new Error('echo failed on purpose');
  },
});
// KIM_ECHO_TRANSPORT picks the cross-process transport this child serves with (default stdio).
await (await registry.openTransport(process.env.KIM_ECHO_TRANSPORT ?? 'stdio')).kit.serve({ input: process.stdin, output: process.stdout }, local);
