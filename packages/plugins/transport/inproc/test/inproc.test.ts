import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ContractError, client, defineContract } from '@kimbiseo/contracts';
import { createInprocTransport } from '@kimbiseo/transport-inproc';

describe('in-process transport', () => {
  const contract = defineContract({
    module: 'demo',
    version: '1.0.0',
    commands: { add: { req: z.object({ commandId: z.string(), n: z.number() }), res: z.object({ total: z.number() }) } },
    queries: { get: { req: z.object({}), res: z.object({ total: z.number() }) } },
  });

  it('refuses a runner principal for every module but runner, and lets the other principals through', async () => {
    const t = createInprocTransport();
    t.mount(contract, { add: async () => ({ total: 1 }), get: async () => ({ total: 1 }) });
    const runner = { principal: { kind: 'runner' as const, id: 'mac', credentialId: 'c' } };
    await expect(t.call('demo', 'get', {}, runner)).rejects.toThrow(/runner credential may call only the runner module/);
    await expect(t.call('demo', 'add', { commandId: 'a', n: 1 }, runner)).rejects.toThrow(ContractError);
    expect(await t.call('demo', 'get', {}, { principal: { kind: 'session', id: '0f8fad5b-d9cb-469f-a165-70867728950e', credentialId: 'c' } })).toEqual({ total: 1 });
    expect(await t.call('demo', 'get', {})).toEqual({ total: 1 });
  });

  it('validates requests and responses at the in-process boundary and freezes results', async () => {
    let total = 0;
    const t = createInprocTransport({ validateResponses: true });
    t.mount(contract, {
      add: async ({ n }) => ({ total: (total += n) }),
      get: async () => ({ total }),
    });
    const c = client(contract, t);
    expect(await c.add({ commandId: 'a', n: 2 })).toEqual({ total: 2 });
    expect(Object.isFrozen(await c.get({}))).toBe(true);
    await expect(c.add({ commandId: 'a', n: 'two' as never })).rejects.toThrow(ContractError);

    const bad = createInprocTransport({ validateResponses: true });
    bad.mount(contract, { add: async () => ({ total: 'x' as never }), get: async () => ({ total: 0 }) });
    await expect(client(contract, bad).add({ commandId: 'a', n: 1 })).rejects.toThrow(/response invalid/);
  });

  it('refuses a module that does not implement the whole contract', () => {
    const t = createInprocTransport();
    expect(() => t.mount(contract, { add: async () => ({ total: 0 }) } as never)).toThrow(/does not implement/);
  });
});
