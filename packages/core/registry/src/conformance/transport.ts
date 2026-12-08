import assert from 'node:assert/strict';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type { ContractDef, Transport, TransportKit } from '@kimbiseo/contracts';
import { ContractError, client, defineContract } from '@kimbiseo/contracts';
import type { ConformanceCase } from './types.js';

const echo = defineContract({
  module: 'conformance-echo',
  version: '1.0.0',
  commands: { add: { req: z.object({ commandId: z.string(), n: z.number() }), res: z.object({ total: z.number() }) } },
  queries: { get: { req: z.object({}), res: z.object({ total: z.number() }) } },
});

/** A stand-in module host: validates the request against the echo contract, then answers. */
function echoService(): Transport {
  let total = 0;
  return {
    async call(module, op, req) {
      if (module !== echo.module) throw new ContractError(`module ${module} is not served`);
      const def: ContractDef = echo;
      const spec = def.commands[op] ?? def.queries[op];
      if (!spec) throw new ContractError(`${op} is not in the contract`);
      const parsed = spec.req.safeParse(req);
      if (!parsed.success) throw new ContractError(`request invalid: ${parsed.error.message}`);
      if (op === 'add') total += (parsed.data as { n: number }).n;
      return { total };
    },
  };
}

export const transportCases: ConformanceCase<TransportKit>[] = [
  {
    name: 'a transport is checked by at least one case: it offers local, serve, or listen with dial',
    async run(kit) {
      // The cases below return quietly for a part the kit does not have. A kit with none of the parts would pass them all
      // without a single check, so that is a failure here.
      if (!kit.local && !kit.serve && !(kit.listen && kit.dial)) throw new Error('the kit offers none of local, serve, or listen with dial, so nothing could be checked');
      if (!!kit.listen !== !!kit.dial) throw new Error('a kit that listens must also dial, and the other way round');
    },
  },
  {
    name: 'listen and dial: a client with the token calls the module, a wrong token and a request that is not valid are refused',
    async run(kit) {
      if (!kit.listen || !kit.dial) return;
      if (!kit.conformanceEndpoint) throw new Error('a kit with listen and dial must give conformanceEndpoint() so the suite can use it');
      const base = kit.conformanceEndpoint();
      const o = { ...base, contractMajor: (m: string) => (m === echo.module ? 1 : undefined) };
      const server = await kit.listen(o, echoService());
      try {
        const remote = await kit.dial({ ...o, endpoint: server.endpoint });
        try {
          const c = client(echo, remote);
          assert.deepEqual(await c.add({ commandId: 'a', n: 2 }), { total: 2 });
          assert.deepEqual(await c.add({ commandId: 'b', n: 3 }), { total: 5 });
          assert.deepEqual(await c.get({}), { total: 5 });
          await assert.rejects(remote.call(echo.module, 'add', { commandId: 'c', n: 'x' }), 'an invalid request is refused');
          await assert.rejects(remote.call('nobody', 'get', {}), 'a module that is not served is refused');
          assert.deepEqual(await c.get({}), { total: 5 }, 'a refused call writes nothing');
        } finally {
          await remote.close();
        }
        await assert.rejects(async () => {
          const bad = await kit.dial!({ ...o, endpoint: server.endpoint, token: `${base.token}-wrong` });
          try {
            await bad.call(echo.module, 'get', {});
          } finally {
            await bad.close();
          }
        }, 'a wrong token is refused');
      } finally {
        await server.close();
      }
    },
  },
  {
    name: 'local: calls a mounted module and refuses an invalid request',
    async run(kit) {
      if (!kit.local) return; // not every transport carries calls inside one process
      const t = kit.local({ validateResponses: true });
      let total = 0;
      t.mount(echo, { add: async ({ n }: { n: number }) => ({ total: (total += n) }), get: async () => ({ total }) });
      const c = client(echo, t);
      assert.deepEqual(await c.add({ commandId: 'a', n: 2 }), { total: 2 });
      await assert.rejects(c.add({ commandId: 'b', n: 'x' as never }));
    },
  },
  {
    name: 'serve: answers JSON lines for a mounted module',
    async run(kit) {
      if (!kit.serve) return;
      // A minimal stand-in for the module host: validates the request, then answers.
      let total = 0;
      const local: Transport = {
        async call(module, op, req) {
          assert.equal(module, 'conformance-echo');
          const def: ContractDef = echo;
          const spec = def.commands[op] ?? def.queries[op];
          assert.ok(spec, 'operation is in the contract');
          const parsed = spec.req.parse(req) as { n?: number };
          if (op === 'add') total += parsed.n ?? 0;
          return { total };
        },
      };
      const input = new PassThrough();
      const output = new PassThrough();
      // A socket transport refuses to serve without a token; a stream transport ignores it.
      const token = 'conformance-token';
      const before = process.env.KIM_SOCKET_TOKEN;
      process.env.KIM_SOCKET_TOKEN = token;
      const done = kit.serve({ input, output }, local).finally(() => {
        if (before === undefined) delete process.env.KIM_SOCKET_TOKEN;
        else process.env.KIM_SOCKET_TOKEN = before;
      });
      const control = createInterface({ input: output })[Symbol.asyncIterator]();
      const first = JSON.parse((await control.next()).value as string) as { ready?: boolean; listen?: { host: string; port: number } };
      assert.equal(first.ready, true);
      // A stream transport answers on the stream itself; a socket transport announces where it listens and answers there.
      let lines = control;
      let write = (text: string) => void input.write(text);
      let sock: Socket | undefined;
      if (first.listen) {
        assert.equal(first.listen.host, '127.0.0.1', 'a socket transport listens on the loopback address only');
        const s2 = connect({ host: first.listen.host, port: first.listen.port });
        sock = s2;
        lines = createInterface({ input: s2 })[Symbol.asyncIterator]();
        write = (text) => void s2.write(text);
        write(JSON.stringify({ auth: token }) + '\n');
        assert.deepEqual(JSON.parse((await lines.next()).value as string), { ready: true });
      }
      write(JSON.stringify({ id: 1, module: 'conformance-echo', op: 'add', req: { commandId: 'a', n: 3 } }) + '\n');
      assert.deepEqual(JSON.parse((await lines.next()).value as string), { id: 1, ok: true, res: { total: 3 } });
      write(JSON.stringify({ id: 2, module: 'conformance-echo', op: 'add', req: { commandId: 'a', n: 'x' } }) + '\n');
      const bad = JSON.parse((await lines.next()).value as string) as { id: number; ok: boolean };
      assert.equal(bad.id, 2);
      assert.equal(bad.ok, false);
      sock?.destroy();
      input.end();
      await done;
    },
  },
];
