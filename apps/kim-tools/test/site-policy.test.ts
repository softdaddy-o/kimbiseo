import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { settleSite } from '@kimbiseo/dispatcher';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';

// Which ops a site may request is the dispatcher's policy, given with every reply. The one place the end of a judgment run reaches the ledger is
// `settleSite`, and nothing else may call `settleJudgment` or `applyJudgment`.

async function world() {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock: fixedClock('2030-01-01T00:00:00.000Z', 0), ids: sequentialIds('id') });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  const c = client(ledgerContract, t);
  await c.putProject({ commandId: 'p1', id: 'alpha', title: 'Alpha', status: 'active' });
  return c;
}

const settle = (c: Awaited<ReturnType<typeof world>>, { actions, ...r }: { commandId: string; site: 'inbox' | 'thread'; actions: Array<Record<string, unknown> & { op: string }> }) =>
  settleSite(c, { ...r, key: 'k', limits: { attempts: 3, runFailures: 6 }, end: { kind: 'reply', actions } });

const body = { purpose: 'p', successDefinition: 's', detail: 'd' };

describe('the site policy lives in the dispatcher', () => {
  it('an op outside the site is not sent to the ledger and is reported as op-not-allowed; the others are applied, results in the order of the actions', async () => {
    const c = await world();
    const post = await c.addInbox({ commandId: 'a1', by: 'user', text: 'do x' });
    const { results } = await settle(c, {
      commandId: 'j1',
      site: 'inbox',
      actions: [{ op: 'close', taskId: 'nope', rev: 1, evidence: 'x' }, { op: 'create', via: post.id, title: 'do x', project: 'alpha', body }, { op: 'hold', taskId: 'nope', rev: 1, reason: 'x' }],
    });
    expect(results.map((r) => [r.index, r.op, r.ok, r.reason ?? null])).toEqual([[0, 'close', false, 'op-not-allowed'], [1, 'create', true, null], [2, 'hold', false, 'op-not-allowed']]);
    expect((await c.inbox({ status: 'created' })).map((p) => p.id)).toEqual([post.id]);
  });

  it('clarify is allowed at the inbox site only, and only refused actions leave the entry as it was', async () => {
    const c = await world();
    const post = await c.addInbox({ commandId: 'a1', by: 'user', text: 'do x' });
    const { results: r } = await settle(c, { commandId: 'j1', site: 'thread', actions: [{ op: 'clarify', via: post.id, reply: 'which?' }] });
    expect(r).toMatchObject([{ ok: false, reason: 'op-not-allowed' }]);
    expect((await c.inbox({ status: 'new' })).map((p) => p.id)).toEqual([post.id]);
  });

  it('the ledger itself does not judge by site: an op it has a schema for is applied or refused on its data', async () => {
    const c = await world();
    const r = await c.applyJudgment({ commandId: 'j1', site: 'inbox', actions: [{ op: 'close', taskId: 'nope', rev: 1, evidence: 'x' }] });
    expect(r.results[0]).toMatchObject({ ok: false });
    expect(r.results[0]!.reason).not.toBe('op-not-allowed');
  });

  it('nothing but the dispatcher calls applyJudgment or settleJudgment', () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        if (name === 'node_modules' || name === 'dist' || name === '.git' || name === 'test') continue;
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|mjs|js)$/.test(name) && /\.(apply|settle)Judgment\(/.test(readFileSync(p, 'utf8'))) found.push(p.slice(root.length).split('\\').join('/'));
      }
    };
    walk(join(root, 'packages'));
    walk(join(root, 'apps'));
    expect(found.filter((f) => !f.startsWith('packages/core/dispatcher/src/'))).toEqual([]);
  });
});
