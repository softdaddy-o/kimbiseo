import assert from 'node:assert/strict';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type { ContractDef, Transport, TransportKit } from '@kimbiseo/contracts';
import { client, defineContract } from '@kimbiseo/contracts';
import type { ConformanceCase } from './types.js';

const echo = defineContract({
  module: 'conformance-echo',
  version: '1.0.0',
  commands: { add: { req: z.object({ commandId: z.string(), n: z.number() }), res: z.object({ total: z.number() }) } },
  queries: { get: { req: z.object({}), res: z.object({ total: z.number() }) } },
});

export const transportCases: ConformanceCase<TransportKit>[] = [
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
