import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import { client, createDatabaseStorage, createInprocTransport } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { boot, ok } from './helpers.js';

// SP1e: how many milestones would J4 (the specification site) pick up. J4 reads `ledger.specDrafts`, so that query is the dry count.
// 1. The rule on a small ledger: per project the active milestones, or the first open one when none is active; draft only.
// 2. A measurement on a real ledger. `KIM_DRY_COUNT_HOME=<kimbiseo home>` copies `<home>/data/db` to a temporary folder (the real database is
//    never opened, so it cannot be locked or migrated), opens the copy with the real database plugin and prints one `J4-DRY-COUNT` line.
//    Without the variable the second test is skipped.

describe('the milestones J4 would pick up (SP1e dry count)', () => {
  it('per project: the active milestones, or the first open one when none is active; a done, dropped or approved milestone is left out', async () => {
    const h = await boot();
    for (const p of ['a', 'b', 'c', 'd']) await ok(h.c.putProject({ commandId: h.cid(), id: p, title: p, status: 'active' }));
    const ms = (projectId: string, rows: Array<[string, string]>) => rows.map(async ([id, status], i) => ok(h.c.putMilestone({ commandId: h.cid(), id, projectId, order: i + 1, status } as never)));
    await Promise.all([
      ...ms('a', [['a1', 'done'], ['a2', 'pending'], ['a3', 'pending']]), // none active: the first open one (a2)
      ...ms('b', [['b1', 'active'], ['b2', 'active'], ['b3', 'pending']]), // both active ones
      ...ms('c', [['c1', 'done'], ['c2', 'dropped']]), // nothing open
    ]);
    const picked = (await h.c.specDrafts({ limit: 200 })).map((d) => d.ownerId).sort();
    expect(picked).toEqual(['a2', 'b1', 'b2']);
  });

  const home = process.env.KIM_DRY_COUNT_HOME;
  it.skipIf(!home)('on a copy of a real ledger', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kim-j4-dry-'));
    const copy = join(dir, 'db');
    cpSync(join(home as string, 'data', 'db'), copy, { recursive: true });
    const storage = await createDatabaseStorage({ options: { dataDir: copy, strictIndexes: false }, clock: systemClock, logger: nullLogger });
    try {
      const ledger = await createLedger({ storage: storage.namespace('ledger'), clock: systemClock });
      const t = createInprocTransport({ validateResponses: false });
      t.mount(ledgerContract, ledger.handlers);
      const c = client(ledgerContract, t);
      const projects = await c.projects({});
      const perProject: Record<string, { milestones: number; open: number; active: number; drafts: number }> = {};
      const drafts = await c.specDrafts({ limit: 200 });
      for (const p of projects) {
        const ms = await c.milestones({ projectId: p.id });
        perProject[p.id] = {
          milestones: ms.length,
          open: ms.filter((m) => m.status !== 'done' && m.status !== 'dropped').length,
          active: ms.filter((m) => m.status === 'active').length,
          drafts: drafts.filter((d) => d.project === p.id).length,
        };
      }
      const total = {
        projects: projects.length,
        milestones: Object.values(perProject).reduce((n, p) => n + p.milestones, 0),
        open: Object.values(perProject).reduce((n, p) => n + p.open, 0),
        j4Candidates: drafts.length,
        withQuestionsUsed: drafts.filter((d) => d.questionsUsed > 0).length,
        withSpec: drafts.filter((d) => d.spec !== null).length,
      };
      const tasks = await c.find({});
      const byProject: Record<string, number> = {};
      for (const k of tasks) byProject[k.project ?? '(none)'] = (byProject[k.project ?? '(none)'] ?? 0) + 1;
      Object.assign(total, { tasks: tasks.length, tasksWithMilestone: tasks.filter((k) => k.milestone !== null).length, tasksByProject: byProject });
      console.log(`J4-DRY-COUNT ${JSON.stringify({ total, perProject })}`);
      expect(total.j4Candidates).toBeLessThanOrEqual(total.open);
    } finally {
      await storage.close();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 300_000);
});
