// Regression (M9 review): a retry slot left under an old write key keeps `policy-unavailable` for good.
import { afterEach, describe, expect, it } from 'vitest';
import type { PolicyPlugin, Storage } from '@kimbiseo/contracts';
import { ledgerContract, nullLogger, trackerContract } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { createPolicyEngine } from '@kimbiseo/policy';
import { createTracker } from '@kimbiseo/tracker';
import { client, createInprocTransport, createMemoryStorage, createTestRegistry, fixedClock, sequentialIds, startFakeJira } from '@kimbiseo/sdk/testing';
import type { FakeJira } from '@kimbiseo/sdk/testing';

const open: Array<Storage | FakeJira> = [];
afterEach(async () => {
  for (const o of open.splice(0)) await ('close' in o ? o.close() : undefined);
});

describe('M9 review regressions 4', () => {
  it('one failed judgment, then the content changes and is judged: no policy-unavailable stays behind', async () => {
    const jira = await startFakeJira();
    open.push(jira);
    const storage = await createMemoryStorage();
    open.push(storage);
    const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
    const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('task') });
    const registry = await createTestRegistry({ plugins: [{ id: 'jira', package: '@kimbiseo/tracker-jira', options: { baseUrl: jira.url, write: true } }] });
    let down = true;
    const flaky: PolicyPlugin = {
      actions: ['tracker.write'],
      irreversible: ['tracker.write'],
      async check() {
        if (down) throw new Error('plugin down');
        return { verdict: 'allow', reason: 'ok' };
      },
    };
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const tracker = await createTracker({
      storage: storage.namespace('tracker'),
      ledger: client(ledgerContract, t),
      plugins: registry.trackers,
      policy: createPolicyEngine({ plugins: () => [flaky], clock }),
      clock,
      logger: nullLogger,
    } as never);
    t.mount(trackerContract, tracker.handlers);
    const tc = client(trackerContract, t);
    const lc = client(ledgerContract, t);
    const row = jira.world.addIssue({ summary: 'S', priority: 'High' });
    const r = (await tc.assign({ commandId: 'a1', tracker: 'jira', externalId: row.key, via: 'e' })) as { taskId: string };
    await tc.sync({}); // state write for "ready" fails once
    expect((await tc.status({})).reasons).toContain('policy-unavailable');
    // the task moves on before the next round, so the next state write has other content
    const task = (await lc.get({ id: r.taskId }))!;
    expect((await lc.transition({ commandId: 'x1', taskId: r.taskId, event: 'run-start', rev: task.rev, actor: 'dispatcher', evidence: { runId: 'run-1' } })).ok).toBe(true);
    down = false;
    clock.advance(3 * 60_000);
    await tc.sync({});
    clock.advance(3 * 60_000);
    await tc.sync({});
    expect(jira.world.get(row.key).status).toBe('In Progress');
    const [link] = await tc.links({});
    expect({ reasons: (await tc.status({})).reasons, keys: Object.keys(link!.fieldHashes) }).toEqual({ reasons: [], keys: expect.not.arrayContaining([expect.stringMatching(/^policyRetry:/)]) });
  });

  it('the retry slot is one per field: new content overwrites it and counts again, and a content that went back to what Jira has clears it', async () => {
    const jira = await startFakeJira();
    open.push(jira);
    const storage = await createMemoryStorage();
    open.push(storage);
    const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
    const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('task') });
    const registry = await createTestRegistry({ plugins: [{ id: 'jira', package: '@kimbiseo/tracker-jira', options: { baseUrl: jira.url, write: true } }] });
    let down = true;
    const flaky: PolicyPlugin = { actions: ['tracker.write'], irreversible: ['tracker.write'], async check() { if (down) throw new Error('plugin down'); return { verdict: 'allow', reason: 'ok' }; } };
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const tracker = await createTracker({ storage: storage.namespace('tracker'), ledger: client(ledgerContract, t), plugins: registry.trackers, policy: createPolicyEngine({ plugins: () => [flaky], clock }), clock, logger: nullLogger } as never);
    t.mount(trackerContract, tracker.handlers);
    const tc = client(trackerContract, t);
    const lc = client(ledgerContract, t);
    const row = jira.world.addIssue({ summary: 'S', priority: 'High' });
    const r = (await tc.assign({ commandId: 'a1', tracker: 'jira', externalId: row.key, via: 'e' })) as { taskId: string };
    const slots = async () => Object.keys((await tc.links({}))[0]!.fieldHashes).filter((k) => k.startsWith('policyRetry:'));
    await tc.sync({});
    expect(await slots()).toEqual(['policyRetry:state']);
    // other content (the task runs), still failing: the same slot, counted again; never a second key
    const task = (await lc.get({ id: r.taskId }))!;
    await lc.transition({ commandId: 'x1', taskId: r.taskId, event: 'run-start', rev: task.rev, actor: 'dispatcher', evidence: { runId: 'run-1' } });
    clock.advance(3 * 60_000);
    await tc.sync({});
    expect(await slots()).toEqual(['policyRetry:state']);
    const slot = JSON.parse((await tc.links({}))[0]!.fieldHashes['policyRetry:state']!) as { n: number };
    expect(slot.n).toBe(1);
    // once the plugin works again the slot is cleared and the alert goes
    down = false;
    clock.advance(3 * 60_000);
    await tc.sync({});
    expect(await slots()).toEqual([]);
    expect((await tc.status({})).reasons).toEqual([]);
  });

  it('an allowed hold that another policy keeps asking about shows policy-recheck, and sends when that policy allows', async () => {
    const jira = await startFakeJira();
    open.push(jira);
    const storage = await createMemoryStorage();
    open.push(storage);
    const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
    const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('task') });
    const registry = await createTestRegistry({ plugins: [{ id: 'jira', package: '@kimbiseo/tracker-jira', options: { baseUrl: jira.url, write: true } }] });
    let stillAsks = true;
    const other: PolicyPlugin = { actions: ['tracker.write'], irreversible: [], async check(a, c) { return a && (c as { answer?: unknown }).answer === 'allow' && !stillAsks ? { verdict: 'allow', reason: 'ok' } : { verdict: 'ask', reason: 'second opinion' }; } };
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const tracker = await createTracker({ storage: storage.namespace('tracker'), ledger: client(ledgerContract, t), plugins: registry.trackers, policy: createPolicyEngine({ plugins: () => [other], clock }), clock, logger: nullLogger } as never);
    t.mount(trackerContract, tracker.handlers);
    const tc = client(trackerContract, t);
    const row = jira.world.addIssue({ summary: 'S', priority: 'High' });
    await tc.assign({ commandId: 'a1', tracker: 'jira', externalId: row.key, via: 'e' });
    await tc.sync({});
    const [hold] = await tc.policyHolds({ state: 'pending' });
    await tc.policyAnswer({ commandId: 'x1', key: hold!.key, verdict: 'allow' });
    clock.advance(3 * 60_000);
    await tc.sync({});
    expect((await tc.status({})).reasons).toContain('policy-recheck');
    expect(jira.world.writes().filter((w) => w.path.endsWith('/comment')).length).toBe(0);
    stillAsks = false;
    clock.advance(3 * 60_000);
    await tc.sync({});
    expect((await tc.status({})).reasons).not.toContain('policy-recheck');
    expect(jira.world.writes().length).toBeGreaterThan(1);
  });
});
