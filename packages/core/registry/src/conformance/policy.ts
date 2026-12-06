import { PolicyResultSchema } from '@kimbiseo/contracts';
import type { PolicyPlugin } from '@kimbiseo/contracts';
import type { ConformanceCase } from './types.js';

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

/** The contract every policy plugin passes (core 4.15.4). It needs no external system, so it always runs. */
export const policyCases: ConformanceCase<() => Promise<PolicyPlugin>>[] = [
  {
    name: 'every irreversible action is one of the actions',
    async run(make) {
      const p = await make();
      for (const a of p.irreversible) assert(p.actions.includes(a), `irreversible action ${a} is not in actions`);
    },
  },
  {
    name: 'check answers every declared action with a valid result',
    async run(make) {
      const p = await make();
      for (const kind of p.actions) {
        const out = await p.check({ kind, payload: {} }, { actor: 'conformance' });
        PolicyResultSchema.parse(out);
      }
    },
  },
  {
    name: 'check gives the same answer for the same input',
    async run(make) {
      const p = await make();
      for (const kind of p.actions) {
        const a = await p.check({ kind, payload: { x: 1 } }, { actor: 'conformance' });
        const b = await p.check({ kind, payload: { x: 1 } }, { actor: 'conformance' });
        assert(a.verdict === b.verdict, `${kind}: the verdict changes between identical calls`);
      }
    },
  },
  {
    name: 'rewrite comes only with allow and never for a command',
    async run(make) {
      const p = await make();
      for (const kind of p.actions) {
        const out = await p.check({ kind, payload: { command: 'echo hello' } }, { actor: 'conformance' });
        if (out.rewrite !== undefined) {
          assert(out.verdict === 'allow', `${kind}: a rewrite came with ${out.verdict}`);
          assert(kind !== 'command', 'a command was rewritten behind the scenes');
        }
      }
    },
  },
];
