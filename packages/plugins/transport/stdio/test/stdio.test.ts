import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ContractError, client, defineContract } from '@kimbiseo/contracts';
import { echoHostPath } from '@kimbiseo/sdk/testing';
import { connectStdio } from '@kimbiseo/transport-stdio';

const echo = defineContract({
  module: 'echo',
  version: '1.0.0',
  commands: { add: { req: z.object({ commandId: z.string(), n: z.number() }), res: z.object({ total: z.number() }) } },
  queries: {
    get: { req: z.object({}), res: z.object({ total: z.number(), pid: z.number() }) },
    fail: { req: z.object({}), res: z.object({}) },
  },
});

const start = () => connectStdio({ file: process.execPath, args: [echoHostPath] });

describe('stdio transport', () => {
  it('calls a module in a child process, which really is another process', async () => {
    const remote = await start();
    try {
      const c = client(echo, remote);
      expect(await c.add({ commandId: 'a', n: 2 })).toEqual({ total: 2 });
      expect(await c.add({ commandId: 'b', n: 3 })).toEqual({ total: 5 });
      const got = await c.get({});
      expect(got.total).toBe(5);
      expect(got.pid).not.toBe(process.pid);
    } finally {
      await remote.close();
    }
  });

  it('answers many calls in flight at once, each to its own caller', async () => {
    const remote = await start();
    try {
      const c = client(echo, remote);
      await Promise.all(Array.from({ length: 20 }, (_, i) => c.add({ commandId: `c${i}`, n: 1 })));
      expect((await c.get({})).total).toBe(20);
    } finally {
      await remote.close();
    }
  });

  it('turns a remote failure and an invalid request into rejections, and keeps working', async () => {
    const remote = await start();
    try {
      const c = client(echo, remote);
      await expect(c.fail({})).rejects.toThrow(/echo failed on purpose/);
      await expect(remote.call('echo', 'add', { commandId: 'x', n: 'no' })).rejects.toBeInstanceOf(ContractError);
      await expect(remote.call('nowhere', 'get', {})).rejects.toThrow(/not mounted/);
      expect(await c.add({ commandId: 'ok', n: 1 })).toEqual({ total: 1 });
    } finally {
      await remote.close();
    }
  });

  it('rejects calls once the child has gone, and refuses a child that never reports ready', async () => {
    const remote = await start();
    await remote.close();
    await expect(remote.call('echo', 'get', {})).rejects.toThrow(/exited/);
    await expect(connectStdio({ file: process.execPath, args: ['-e', 'process.exit(0)'] })).rejects.toThrow(/exited/);
    await expect(connectStdio({ file: 'no-such-program-here', args: [] })).rejects.toThrow(/could not start|exited/);
  });
});
