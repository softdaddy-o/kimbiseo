// Regression (M9 review): the re-check after an allowed ask answers `ask` (a plugin failed) and the original goes out.
import { afterEach, describe, expect, it } from 'vitest';
import type { PolicyPlugin, Storage } from '@kimbiseo/contracts';
import { ledgerContract, nullLogger, trackerContract } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { createPolicyEngine } from '@kimbiseo/policy';
import { createTracker } from '@kimbiseo/tracker';
import { client, createInprocTransport, createMemoryStorage, createTestRegistry, fixedClock, sequentialIds, startFakeJira } from '@kimbiseo/sdk/testing';
import type { FakeJira } from '@kimbiseo/sdk/testing';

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

describe('M9 review regressions 2', () => {
  it('a re-check that falls back to ask after an allowed ask does not send the unmasked original', async () => {
    const jira = await startFakeJira();
    open.push(jira);
    const storage = await createMemoryStorage();
    open.push(storage);
    const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
    const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('task') });
    const registry = await createTestRegistry({
      plugins: [
        { id: 'jira', package: '@kimbiseo/tracker-jira', options: { baseUrl: jira.url, write: true } },
        { id: 'content-policy', package: '@kimbiseo/policy-content', options: { rules } },
      ],
    });
    // A content plugin that fails from its second call on (a timeout, a broken rules file after reload, ...).
    let calls = 0;
    const flaky: PolicyPlugin = {
      actions: ['tracker.write'],
      irreversible: ['tracker.write'],
      async check(a, c) {
        calls += 1;
        if ((c as { answer?: unknown }).answer === 'allow') throw new Error('plugin down');
        return registry.policies.plugins()[0]!.check(a, c);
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
    await lc.addThread({ commandId: 'x1', taskId: r.taskId, by: 'user', kind: 'comment', text: 'check-with-me the log at path:/secret/dir/x.txt' });
    await tc.sync({});
    const [hold] = await tc.policyHolds({ state: 'pending' });
    await tc.policyAnswer({ commandId: 'x2', key: hold!.key, verdict: 'allow' });
    clock.advance(3 * 60_000);
    await tc.sync({});
    expect(jira.world.commentTexts(row.key).join('\n')).not.toContain('/secret/dir');
  });

  it('a held write that could not be judged adds policy-unavailable, and not any more once its task is finished', async () => {
    const jira = await startFakeJira();
    open.push(jira);
    const storage = await createMemoryStorage();
    open.push(storage);
    const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
    const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('task') });
    const slow = { schemaVersion: 1, rules: [{ id: 'slow', match: { kind: 'regex', value: String.raw`((a)+)+$` }, action: 'mask', replacement: 'x' }] };
    const registry = await createTestRegistry({
      plugins: [
        { id: 'jira', package: '@kimbiseo/tracker-jira', options: { baseUrl: jira.url, write: true } },
        { id: 'content-policy', package: '@kimbiseo/policy-content', options: { rules: slow, allowComplexPatterns: true, timeoutMs: 100 } },
      ],
    });
    const events: string[] = [];
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const tracker = await createTracker({
      storage: storage.namespace('tracker'),
      ledger: client(ledgerContract, t),
      plugins: registry.trackers,
      policy: createPolicyEngine({ plugins: () => registry.policies.plugins(), clock, record: (e) => void events.push(`${e.name}:${e.outcome}`) }),
      clock,
      logger: nullLogger,
    } as never);
    t.mount(trackerContract, tracker.handlers);
    const tc = client(trackerContract, t);
    const lc = client(ledgerContract, t);
    const row = jira.world.addIssue({ summary: 'S', priority: 'High' });
    const r = (await tc.assign({ commandId: 'a1', tracker: 'jira', externalId: row.key, via: 'e' })) as { taskId: string };
    await lc.addThread({ commandId: 'x1', taskId: r.taskId, by: 'user', kind: 'comment', text: 'a'.repeat(40) + '!' });
    const sent = () => jira.world.commentTexts(row.key).join('\n').includes('aaaa');
    const trace = async () => (await tc.traceOutbox({ afterSeq: 0, limit: 1000 })).map((x) => `${x.name}:${x.reason ?? ''}`);
    await tc.sync({});
    expect(sent()).toBe(false);
    expect((await tc.status({})).reasons).toContain('policy-unavailable');
    expect(await trace()).toContain('tracker.write.held:policy-unavailable');
    // a finished task's retry marker is no reason (a finished task's link adds nothing to the status)
    const before = (await lc.get({ id: r.taskId })) as { rev: number };
    const closed = await lc.transition({ commandId: 'close1', taskId: r.taskId, event: 'close', rev: before.rev, actor: 'user', evidence: { reason: 'done' } });
    expect(closed.ok).toBe(true);
    expect((await tc.status({})).reasons).not.toContain('policy-unavailable');
  });

  it('a pattern that would run for ever is held and judged again, and denied only after three failures in a row; the process keeps running and nothing unchecked goes out', async () => {
    const jira = await startFakeJira();
    open.push(jira);
    const storage = await createMemoryStorage();
    open.push(storage);
    const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
    const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('task') });
    const slow = { schemaVersion: 1, rules: [{ id: 'slow', match: { kind: 'regex', value: String.raw`((a)+)+$` }, action: 'mask', replacement: 'x' }] };
    const registry = await createTestRegistry({
      plugins: [
        { id: 'jira', package: '@kimbiseo/tracker-jira', options: { baseUrl: jira.url, write: true } },
        { id: 'content-policy', package: '@kimbiseo/policy-content', options: { rules: slow, allowComplexPatterns: true, timeoutMs: 100 } },
      ],
    });
    const events: string[] = [];
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const tracker = await createTracker({
      storage: storage.namespace('tracker'),
      ledger: client(ledgerContract, t),
      plugins: registry.trackers,
      policy: createPolicyEngine({ plugins: () => registry.policies.plugins(), clock, record: (e) => void events.push(`${e.name}:${e.outcome}`) }),
      clock,
      logger: nullLogger,
    } as never);
    t.mount(trackerContract, tracker.handlers);
    const tc = client(trackerContract, t);
    const lc = client(ledgerContract, t);
    const row = jira.world.addIssue({ summary: 'S', priority: 'High' });
    const r = (await tc.assign({ commandId: 'a1', tracker: 'jira', externalId: row.key, via: 'e' })) as { taskId: string };
    await lc.addThread({ commandId: 'x1', taskId: r.taskId, by: 'user', kind: 'comment', text: 'a'.repeat(40) + '!' });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 10);
    const sent = () => jira.world.commentTexts(row.key).join('\n').includes('aaaa');
    const trace = async () => (await tc.traceOutbox({ afterSeq: 0, limit: 1000 })).map((x) => `${x.name}:${x.reason ?? ''}`);
    await tc.sync({});
    expect(sent()).toBe(false);
    expect((await tc.status({})).reasons).toContain('policy-unavailable');
    expect(await trace()).toContain('tracker.write.held:policy-unavailable');
    expect(await tc.policyHolds({})).toEqual([]);
    clock.advance(3 * 60_000);
    await tc.sync({});
    expect(sent()).toBe(false);
    expect((await tc.policyHolds({})).length).toBe(0);
    clock.advance(3 * 60_000);
    await tc.sync({});
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(3);
    expect(sent()).toBe(false);
    expect(await tc.policyHolds({ state: 'denied' })).toHaveLength(1);
    expect(await trace()).toContain('tracker.write.denied:policy-deny');
    expect((await tc.status({})).reasons).toEqual(expect.arrayContaining(['policy-deny']));
    expect(events).toContain('policy.fallback:ask');
  });

  it('a judgment that fails once and then works sends the write (a short overload does not lose it)', async () => {
    const jira = await startFakeJira();
    open.push(jira);
    const storage = await createMemoryStorage();
    open.push(storage);
    const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
    const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('task') });
    const registry = await createTestRegistry({ plugins: [{ id: 'jira', package: '@kimbiseo/tracker-jira', options: { baseUrl: jira.url, write: true } }] });
    let calls = 0;
    const flaky: PolicyPlugin = {
      actions: ['tracker.write'],
      irreversible: ['tracker.write'],
      async check() {
        if (++calls <= 2) throw new Error('overloaded');
        return { verdict: 'allow', reason: 'ok' };
      },
    };
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const tracker = await createTracker({ storage: storage.namespace('tracker'), ledger: client(ledgerContract, t), plugins: registry.trackers, policy: createPolicyEngine({ plugins: () => [flaky], clock }), clock, logger: nullLogger } as never);
    t.mount(trackerContract, tracker.handlers);
    const tc = client(trackerContract, t);
    const lc = client(ledgerContract, t);
    const row = jira.world.addIssue({ summary: 'S', priority: 'High' });
    const r = (await tc.assign({ commandId: 'a1', tracker: 'jira', externalId: row.key, via: 'e' })) as { taskId: string };
    await lc.addThread({ commandId: 'x1', taskId: r.taskId, by: 'user', kind: 'comment', text: 'hello there' });
    await tc.sync({});
    expect(jira.world.commentTexts(row.key).join('\n')).not.toContain('hello there');
    clock.advance(3 * 60_000);
    await tc.sync({});
    expect(jira.world.commentTexts(row.key).join('\n')).toContain('hello there');
    expect((await tc.status({})).reasons).toEqual([]);
  });
});
