import { describe, expect, it } from 'vitest';
import { USER, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { PluginContext, Principal, Storage, Tx } from '@kimbiseo/contracts';
import { boot, mk, ns, ok, toAsking } from './helpers.js';
import type { H } from './helpers.js';

// The items of `answer-once.test.ts`, and the two ways to bring two requests together. They run on the memory storage there and on the database of the live server in `answer-once-db.test.ts`.

export const session: Principal = { kind: 'session', id: '0f8fad5b-d9cb-469f-a165-70867728950e', credentialId: 'c1' };
export type Res = { ok: boolean; reason?: string } & Record<string, unknown>;
export type Send = (commandId: string, over?: Record<string, unknown>, as?: Principal) => Promise<Res>;
export interface Item { itemId: string; send: Send; answer: Record<string, unknown>; stands: unknown; other?: Record<string, unknown> }

const opt = (label: string) => ({ label, pros: ['fast'], cons: ['risky'], effect: 'Does it.' });
const decision = { question: 'Which settings?', context: 'ctx', options: [opt('Keep'), opt('Change')], recommend: 'B', recommendWhy: 'cheap', reversible: true, whyNow: 'The bake blocks the next build.', waitCost: 'The build stays idle.', undo: 'Change it back.', evidence: [{ label: 'bake report', ref: 'report:r1' }], noImages: 'nothing to compare' };
const values = { budget: { maxTurns: 9, maxMinutes: 9 }, 'exceptions.other': { id: 'x-other', when: { kind: 'other' }, action: 'hold', reversible: true }, 'scope.forbid': ['secrets/**'] };

export const sender = (h: H, itemId: string, answer: Record<string, unknown>): Send => (commandId, over, as = USER) => h.as(as).answerTodo({ commandId, itemId, actor: 'user', ...(over ?? answer) } as never) as never;
export const make = (h: H, itemId: string, answer: Record<string, unknown>, stands: unknown, other?: Record<string, unknown>): Item => ({ itemId, answer, stands, ...(other ? { other } : {}), send: sender(h, itemId, answer) });
export const question = async (h: H, answer: Record<string, unknown>, stands: unknown, other: Record<string, unknown>) => make(h, `ask:${(await toAsking(h, { title: 'asks' })).askId}`, answer, stands, other);
export const filed = async (h: H) => { const t = await mk(h); return `decision:${(await ok(h.as(session).fileDecision({ commandId: h.cid(), taskId: t.id, by: 'user', decision } as never) as never)).id as string}`; };

export const ITEMS: Array<[string, (h: H) => Promise<Item>]> = [
  ['an option', (h) => question(h, { choice: 'a' }, { choice: 'a' }, { choice: 'b' })],
  ['an option with words', (h) => question(h, { choice: 'a', text: 'from Friday' }, { choice: 'a', text: 'from Friday' }, { choice: 'a', text: 'from Monday' })],
  ['own words', (h) => question(h, { text: ' neither ' }, { text: ' neither ' }, { choice: 'a' })],
  ['a notice', async (h) => { const t = await mk(h); const n = (await h.c.openNotice({ commandId: h.cid(), taskId: t.id, actor: 'user', key: 'k', text: 'read me' })) as { askId: string }; return make(h, `ask:${n.askId}`, { ack: true }, { acked: true }); }],
  ['a question of a specification', async (h) => {
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'planned', settings: {} }));
    await ok(h.c.putMilestone({ commandId: h.cid(), id: 'm1', projectId: 'alpha', order: 1, goal: { title: 'Sync retry' } }));
    const spec = { goal: 'a failed sync is retried', detail: 'add a bounded retry to the sync job', output: { artifactKind: 'result' }, successCriteria: [{ id: 'c1', text: 'retried', required: true, check: { kind: 'file', path: 'out/result.md', exists: true } }] };
    await h.c.applyJudgment({ commandId: h.cid(), site: 'spec', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec, recommend: {} }] } as never);
    const ask = (await ns(h, 'asks', { status: 'open' }))[0]!;
    return make(h, `ask:${ask.id as string}`, { values }, { values }, { text: 'something else' });
  }],
  ['an option of a decision', async (h) => make(h, await filed(h), { choice: 'A' }, { choice: 'A' }, { choice: 'B' })],
  ['an option of a decision with words', async (h) => make(h, await filed(h), { choice: 'A', text: 'but later' }, { choice: 'A', text: 'but later' }, { choice: 'A' })],
  ['own words on a decision', async (h) => make(h, await filed(h), { text: ' neither ' }, { text: ' neither ' }, { choice: 'A' })],
];
type CreateStorage = (ctx: Pick<PluginContext, 'options'> & Partial<PluginContext>) => Promise<Storage>;
/** A ledger whose storage lets a test act before each transaction, and inside one. */
async function watched(create: CreateStorage) {
  const storage = await create({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const hook: { before?: (() => Promise<void>) | undefined; inside?: (() => Promise<void>) | undefined } = {};
  const real = storage.namespace('ledger');
  const spied = new Proxy(real, {
    get(target, key) {
      if (key !== 'transaction') { const v = Reflect.get(target, key) as unknown; return typeof v === 'function' ? v.bind(target) : v; }
      return async (fn: (tx: Tx) => Promise<unknown>) => { await hook.before?.(); return target.transaction(async (tx) => { const out = await fn(tx); await hook.inside?.(); return out; }); };
    },
  }) as Storage;
  const h = await boot({ storage: spied });
  return { h: { ...h, storage }, hook };
}
const SECOND: Array<['the same request' | 'another answer', boolean]> = [['the same request', true], ['another answer', false]];

export function twoTogether(create: CreateStorage, items = ITEMS): void {
  describe.each(items)('two requests together, %s', (_name, build) => {
    it.each(SECOND)('%s: wherever the first one ends within the second, the second is judged by what is stored', async (_kind, same) => {
      let steps = 0;
      for (let k = 0; k <= steps; k++) {
        const { h, hook } = await watched(create);
        const it = await build(h);
        if (!same && !it.other) return;
        let first: Res | undefined;
        let n = 0;
        hook.before = async () => {
          if (n++ !== k) return;
          const own = hook.before;
          hook.before = undefined; // the first request runs from its start to its end here
          first = await it.send('web:1');
          hook.before = own;
        };
        const second = await it.send(same ? 'web:1' : 'web:2', same ? undefined : it.other);
        steps = Math.max(steps, n - 1);
        expect(first, `before transaction ${k + 1}`).toMatchObject({ ok: true });
        if (same) expect(second, `before transaction ${k + 1}`).toEqual(first);
        else expect(second, `before transaction ${k + 1}`).toMatchObject({ ok: false, reason: 'not-open', stands: { status: 'answered', answer: it.stands, by: 'user' } });
      }
      expect(steps).toBe(0); // one transaction: there is no second place where another request could come between
    });

    it.each(SECOND)('%s: it comes while the first one is still in its transaction', async (_kind, same) => {
      const { h, hook } = await watched(create);
      const it = await build(h);
      if (!same && !it.other) return;
      let reached!: () => void, release!: () => void;
      const at = new Promise<void>((r) => { reached = r; });
      const gate = new Promise<void>((r) => { release = r; });
      hook.inside = async () => { hook.inside = undefined; reached(); await gate; };
      const one = it.send('web:1');
      await at;
      let ended = false;
      const two = it.send(same ? 'web:1' : 'web:2', same ? undefined : it.other).then((r) => { ended = true; return r; });
      await new Promise((r) => setTimeout(r, 30));
      expect(ended).toBe(false);
      release();
      const [first, second] = await Promise.all([one, two]);
      expect(first).toMatchObject({ ok: true });
      if (same) expect(second).toEqual(first);
      else expect(second).toMatchObject({ ok: false, reason: 'not-open', stands: { status: 'answered', answer: it.stands, by: 'user' } });
    });
  });
}
