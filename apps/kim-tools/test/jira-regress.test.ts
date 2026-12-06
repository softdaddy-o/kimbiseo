// Regression tests for the M9 review findings (real ledger, Jira plugin, fake Jira over HTTP, content-policy plugin).
import { afterEach, describe, expect, it } from 'vitest';
import type { Storage } from '@kimbiseo/contracts';
import { ledgerContract, nullLogger, trackerContract } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { createPolicyEngine } from '@kimbiseo/policy';
import { createTracker } from '@kimbiseo/tracker';
import { client, createInprocTransport, createMemoryStorage, createTestRegistry, fixedClock, sequentialIds, startFakeJira } from '@kimbiseo/sdk/testing';
import type { FakeJira } from '@kimbiseo/sdk/testing';

const MIN = 60_000;
const rules = {
  schemaVersion: 1,
  rules: [
    { id: 'local-path', match: { kind: 'regex', value: 'path:\\S+' }, action: 'mask', replacement: '[path]' },
    { id: 'confirm-first', match: { kind: 'text', value: 'check-with-me' }, action: 'ask' },
  ],
};
const open: Array<Storage | FakeJira> = [];
afterEach(async () => {
  for (const o of open.splice(0)) await ('close' in o ? o.close() : undefined);
});

async function boot(policy: boolean, hook?: (step: string, cid: string, world: any) => Promise<void>) {
  const jira = await startFakeJira();
  open.push(jira);
  const storage = await createMemoryStorage();
  open.push(storage);
  const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('task') });
  const registry = await createTestRegistry({
    plugins: [
      { id: 'jira', package: '@kimbiseo/tracker-jira', options: { baseUrl: jira.url, write: true } },
      ...(policy ? [{ id: 'content-policy', package: '@kimbiseo/policy-content', options: { rules } }] : []),
    ],
  });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  const tracker = await createTracker({
    storage: storage.namespace('tracker'),
    ledger: client(ledgerContract, t),
    plugins: registry.trackers,
    ...(policy ? { policy: createPolicyEngine({ plugins: () => registry.policies.plugins(), clock }) } : {}),
    clock,
    logger: nullLogger,
    ...(hook ? { unsafeTestAfterAssignStep: (s: string, c: string) => hook(s, c, jira.world) } : {}),
  } as never);
  t.mount(trackerContract, tracker.handlers);
  const tc = client(trackerContract, t);
  const lc = client(ledgerContract, t);
  let n = 0;
  return { world: jira.world, tc, lc, clock, cid: () => `c-${++n}` };
}

describe('M9 review regressions', () => {
  it('close -> reopen -> close again in Jira closes the task again', async () => {
    const h = await boot(false);
    const row = h.world.addIssue({ summary: 'S', priority: 'High' });
    const r = await h.tc.assign({ commandId: 'a1', tracker: 'jira', externalId: row.key, via: 'e' });
    expect(r.ok).toBe(true);
    const taskId = (r as { taskId: string }).taskId;
    await h.tc.sync({});
    h.world.setStatus(row.key, 'Done', 'Done');
    h.clock.advance(3 * MIN);
    await h.tc.sync({});
    expect((await h.lc.get({ id: taskId }))?.state).toBe('done');
    h.world.setStatus(row.key, 'To Do', null);
    h.clock.advance(3 * MIN);
    await h.tc.sync({});
    const mid = (await h.lc.get({ id: taskId }))?.state;
    h.world.setStatus(row.key, 'Done', 'Done');
    h.clock.advance(3 * MIN);
    await h.tc.sync({});
    h.clock.advance(3 * MIN);
    await h.tc.sync({});
    expect({ mid, end: (await h.lc.get({ id: taskId }))?.state }).toEqual({ mid: expect.not.stringMatching(/^done$/), end: 'done' });
  });

  it('title A -> B -> A -> B comes through every time', async () => {
    const h = await boot(false);
    const row = h.world.addIssue({ summary: 'A', priority: 'High' });
    const r = await h.tc.assign({ commandId: 'a1', tracker: 'jira', externalId: row.key, via: 'e' });
    const taskId = (r as { taskId: string }).taskId;
    const seen: string[] = [];
    for (const s of ['B', 'A', 'B']) {
      h.world.edit(row.key, { summary: s });
      h.clock.advance(3 * MIN);
      await h.tc.sync({});
      seen.push(String((await h.lc.get({ id: taskId }))?.title));
    }
    expect(seen).toEqual(['B', 'A', 'B']);
  });

  it('ask answered allow still masks what a mask rule matched', async () => {
    const h = await boot(true);
    const row = h.world.addIssue({ summary: 'S', priority: 'High' });
    const r = await h.tc.assign({ commandId: 'a1', tracker: 'jira', externalId: row.key, via: 'e' });
    const taskId = (r as { taskId: string }).taskId;
    await h.lc.addThread({ commandId: h.cid(), taskId, by: 'user', kind: 'comment', text: 'check-with-me the log at path:/secret/dir/x.txt' });
    await h.tc.sync({});
    const [hold] = await h.tc.policyHolds({ state: 'pending' });
    await h.tc.policyAnswer({ commandId: h.cid(), key: hold!.key, verdict: 'allow' });
    h.clock.advance(3 * MIN);
    await h.tc.sync({});
    const all = h.world.commentTexts(row.key).join('\n');
    expect(all).toContain('check-with-me');
    expect(all).not.toContain('/secret/dir');
  });

  it('losing the mark race does not erase the winner mark', async () => {
    const h = await boot(false, async (step, _cid, world) => {
      // another ledger writes its mark right after ours (both read "no mark" before writing)
      if (step === 'mark') world.get(key).props['kimbiseo.link'] = { mark: 'other-ledger-cmd' };
    });
    const row = h.world.addIssue({ summary: 'S', priority: 'High' });
    var key = row.key;
    const r = await h.tc.assign({ commandId: 'a1', tracker: 'jira', externalId: row.key, via: 'e' });
    expect(r.ok).toBe(false);
    expect(h.world.get(row.key).props['kimbiseo.link']).toEqual({ mark: 'other-ledger-cmd' });
  });

  it('a read-only Jira tracker does not report a skipped write as sent', async () => {
    const jira = await startFakeJira();
    open.push(jira);
    const storage = await createMemoryStorage();
    open.push(storage);
    const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
    const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('task') });
    const registry = await createTestRegistry({ plugins: [{ id: 'jira', package: '@kimbiseo/tracker-jira', options: { baseUrl: jira.url, write: false } }] });
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const tracker = await createTracker({ storage: storage.namespace('tracker'), ledger: client(ledgerContract, t), plugins: registry.trackers, clock, logger: nullLogger });
    t.mount(trackerContract, tracker.handlers);
    const tc = client(trackerContract, t);
    // A read-only plugin cannot write the mark, so the link is made by a test through the engine's own table only when allowed; here the assignment is refused.
    const row = jira.world.addIssue();
    expect((await tc.assign({ commandId: 'a', tracker: 'jira', externalId: row.key, via: 'e' })).ok).toBe(false);
    expect(jira.world.writes()).toEqual([]);
    const names = (await tc.traceOutbox({ afterSeq: 0, limit: 100 })).map((r) => r.name);
    expect(names).not.toContain('tracker.sync.pushed');
  });
});
