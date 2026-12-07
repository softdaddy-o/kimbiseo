import { describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { RunSpec } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { recentFor, resolvePersona, runJudgment } from '@kimbiseo/dispatcher';
import { client, createInprocTransport, createTestRegistry, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';

// The whole path of a pointing sentence with the real ledger: J1 drops a report and suggests work in its reply, the reply is recorded on the
// entry, and the next entry ("do that") is judged with that exchange read back from the ledger records.

async function world() {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('id') });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  const c = client(ledgerContract, t);
  await c.putProject({ commandId: 'p1', id: 'alpha', title: 'Alpha', status: 'active' });
  return { c, clock };
}

describe('J1 with the recent conversation read from the ledger', () => {
  it('a suggestion in a reply is read back, and "do that" creates the work that was suggested', async () => {
    const w = await world();
    const registry = await createTestRegistry({ plugins: [{ id: 'llm', package: '@kimbiseo/judgment-llm' }] });
    const engine = registry.judgment.get('llm')!;
    const profile = { model: 'm', timeoutSec: 60, guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] } };
    const run = async (replies: unknown[], entryId: string, text: string, recent: Awaited<ReturnType<typeof recentFor>>) => {
      const specs: RunSpec[] = [];
      let n = 0;
      const out = await runJudgment(
        { engine, profile, newRunId: () => `r${++n}`, sandboxDir: '/sandbox', execute: async (spec) => (specs.push(spec), { ok: true, output: replies[Math.min(specs.length - 1, replies.length - 1)] }) },
        { site: 'inbox', persona: resolvePersona('inbox'), bundle: { entries: [{ id: entryId, by: 'user', text, at: new Date().toISOString(), taskId: null }], context: { projects: ['alpha'], openTasks: [], recent } }, resultSchema: {} },
        { projects: ['alpha'], openTaskIds: [], entryIds: [entryId] },
      );
      return { out, specs };
    };

    // 1. A report. J1 drops it and suggests the work in its reply.
    const first = await w.c.addInbox({ commandId: 'a1', by: 'user', text: 'the sync job keeps failing at night' });
    const r1 = await run([{ summary: 'report', actions: [{ op: 'drop', inboxId: first.id, reason: 'a report, not a request', reply: 'Shall I add a bounded retry to the sync job in alpha?' }] }], first.id, 'the sync job keeps failing at night', await recentFor(w.c, 'user', 'cli'));
    expect(r1.out.ok).toBe(true);
    if (!r1.out.ok) return;
    expect((await w.c.applyJudgment({ commandId: 'j1', site: 'inbox', actions: r1.out.result.actions })).results[0]).toMatchObject({ ok: true });
    w.clock.advance(60_000);

    // 2. The next entry points back. The window comes from the ledger records: the entry, its outcome and the reply.
    const second = await w.c.addInbox({ commandId: 'a2', by: 'user', text: 'do that' });
    const recent = await recentFor(w.c, 'user', 'cli');
    expect(recent).toHaveLength(1);
    expect(recent[0]).toMatchObject({ entryId: first.id, outcome: { status: 'dropped', reason: 'a report, not a request' }, assistant: 'Shall I add a bounded retry to the sync job in alpha?' });
    const create = { op: 'create', via: second.id, title: 'Add a bounded retry to the sync job', project: 'alpha', reply: 'Created the retry task.', body: { purpose: 'failed syncs are lost', successDefinition: 'a failed sync is retried three times', detail: 'add a bounded retry' } };
    const r2 = await run([{ summary: 'suggested work', actions: [create] }], second.id, 'do that', recent);
    expect(r2.specs[0]!.prompt).toContain('Shall I add a bounded retry to the sync job in alpha?');
    expect(r2.out.ok).toBe(true);
    if (!r2.out.ok) return;
    const applied = (await w.c.applyJudgment({ commandId: 'j2', site: 'inbox', actions: r2.out.result.actions })).results[0]!;
    expect(applied).toMatchObject({ ok: true });
    expect((await w.c.get({ id: applied.taskId! }))!.body).toMatchObject({ userWords: 'do that' });

    // 3. The window now holds both exchanges, oldest first; nothing was stored besides the entries.
    expect((await recentFor(w.c, 'user', 'cli')).map((e) => [e.entryId, e.outcome.status])).toEqual([[first.id, 'dropped'], [second.id, 'created']]);
  });

  it('is fail-open: a ledger that cannot answer gives an empty window and the judgment goes on', async () => {
    const broken = { recentExchanges: async () => Promise.reject(new Error('ledger down')) } as never;
    expect(await recentFor(broken, 'user', 'cli')).toEqual([]);
  });
});
