import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ContractError, client, defineContract, principalString } from '@kimbiseo/contracts';
import type { Transport } from '@kimbiseo/contracts';
import { dialLocal, listenLocal } from '@kimbiseo/transport-socket';

const echo = defineContract({
  module: 'echo',
  version: '1.0.0',
  commands: { add: { req: z.object({ commandId: z.string(), n: z.number() }), res: z.object({ total: z.number() }) } },
  queries: { get: { req: z.object({}), res: z.object({ total: z.number() }) } },
});

function service(): Transport {
  let total = 0;
  return {
    async call(module, op, req) {
      if (module !== 'echo') throw new Error(`no module ${module}`);
      if (op === 'add') total += (req as { n: number }).n;
      return { total };
    },
  };
}

function endpoint(): string {
  const id = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\kb-test-${id}` : join(mkdtempSync(join(tmpdir(), 'kb-sock-')), 'k.sock');
}

describe('local socket (named pipe or Unix socket)', () => {
  it('serves calls to a client that presents the token, to several clients at once', async () => {
    const ep = endpoint();
    const server = await listenLocal({ endpoint: ep, token: 'tok' }, service());
    try {
      const a = await dialLocal({ endpoint: ep, token: 'tok' });
      const b = await dialLocal({ endpoint: ep, token: 'tok' });
      await Promise.all([client(echo, a).add({ commandId: '1', n: 2 }), client(echo, b).add({ commandId: '2', n: 3 })]);
      expect((await client(echo, a).get({})).total).toBe(5);
      await a.close();
      await b.close();
    } finally {
      await server.close();
    }
  });

  it('names the caller of each connection: a live credential, a declared session, nobody; a wrong credential is refused', async () => {
    const ep = endpoint();
    const seen: string[] = [];
    const who: Transport = {
      async call(_module, _op, _req, ctx) {
        seen.push(ctx ? principalString(ctx.principal) : 'none');
        return { total: 0 };
      },
    };
    const guid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    const credentials = async (t: string) => (t === 'good' ? { kind: 'session' as const, id: guid, credentialId: 'c1' } : null);
    const server = await listenLocal({ endpoint: ep, token: 'tok', credentials }, who);
    try {
      for (const hello of [{ credential: 'good' }, { session: guid.toUpperCase() }, {}, { session: 'not-a-guid' }, { credential: 'good', session: '11111111-1111-4111-8111-111111111111' }]) {
        const c = await dialLocal({ endpoint: ep, token: 'tok', hello });
        await client(echo, c).get({});
        await c.close();
      }
      expect(seen).toEqual([`session:${guid}`, `declared:${guid}`, 'unknown', 'unknown', `session:${guid}`]);
      await expect(dialLocal({ endpoint: ep, token: 'tok', hello: { credential: 'bad' } })).rejects.toBeInstanceOf(ContractError);
    } finally {
      await server.close();
    }
  });

  it('tells a refused credential why, instead of closing silently', async () => {
    const ep = endpoint();
    const who: Transport = { async call() { return { total: 0 }; } };
    const server = await listenLocal({ endpoint: ep, token: 'tok', credentials: async () => null, explainRefusal: async (t) => (t === 'old' ? 'token expired at T; reissue with kim auth issue' : null) }, who);
    try {
      await expect(dialLocal({ endpoint: ep, token: 'tok', hello: { credential: 'old' } })).rejects.toThrow('credential refused: token expired at T; reissue with kim auth issue');
      await expect(dialLocal({ endpoint: ep, token: 'tok', hello: { credential: 'other' } })).rejects.toThrow(/closed the connection/);
    } finally {
      await server.close();
    }
  });

  it('refuses a client with a wrong token', async () => {
    const ep = endpoint();
    const server = await listenLocal({ endpoint: ep, token: 'tok' }, service());
    try {
      await expect(dialLocal({ endpoint: ep, token: 'nope' })).rejects.toBeInstanceOf(ContractError);
    } finally {
      await server.close();
    }
  });

  it('will not listen without a token, and a second listener on a live endpoint is refused', async () => {
    const ep = endpoint();
    await expect(listenLocal({ endpoint: ep, token: '' }, service())).rejects.toThrow(/token/);
    const server = await listenLocal({ endpoint: ep, token: 'tok' }, service());
    try {
      await expect(listenLocal({ endpoint: ep, token: 'tok' }, service())).rejects.toThrow(/already listening/);
    } finally {
      await server.close();
    }
  });

  it('reports a clear error when nothing listens, and fails calls in flight when the server goes away', async () => {
    const ep = endpoint();
    await expect(dialLocal({ endpoint: ep, token: 'tok' })).rejects.toThrow(/cannot reach the server/);
    const server = await listenLocal({ endpoint: ep, token: 'tok' }, service());
    const c = await dialLocal({ endpoint: ep, token: 'tok' });
    await server.close();
    await expect(client(echo, c).get({})).rejects.toThrow();
  });

  it.skipIf(process.platform === 'win32')('makes a Unix socket file readable by the current user only', async () => {
    const ep = endpoint();
    const server = await listenLocal({ endpoint: ep, token: 'tok' }, service());
    try {
      expect(statSync(ep).mode & 0o077).toBe(0);
    } finally {
      await server.close();
    }
  });
});
