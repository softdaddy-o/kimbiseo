// The tracker engine against the real ledger, the public Jira plugin (talking to a fake Jira over HTTP) and the real content-policy plugin.
// Plugins are loaded only through the registry. Only the clock is scripted.
import { afterEach, describe, expect, it } from 'vitest';
import type { ContractClient, Storage } from '@kimbiseo/contracts';
import { ledgerContract, nullLogger, trackerContract } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { createPolicyEngine } from '@kimbiseo/policy';
import { createTracker } from '@kimbiseo/tracker';
import { FakeJiraWorld, client, createInprocTransport, createMemoryStorage, createTestRegistry, fixedClock, sequentialIds, startFakeJira } from '@kimbiseo/sdk/testing';
import type { FakeJira } from '@kimbiseo/sdk/testing';

const T0 = '2030-01-01T00:00:00.000Z';
const MIN = 60_000;

const rules = {
  schemaVersion: 1,
  rules: [
    { id: 'private-system', match: { kind: 'word', value: 'banned-word' }, action: 'deny' },
    { id: 'local-path', match: { kind: 'regex', value: 'path:\\S+' }, action: 'mask', replacement: '[path]' },
    { id: 'confirm-first', match: { kind: 'text', value: 'check-with-me' }, action: 'ask' },
  ],
};

const open: Array<Storage | FakeJira> = [];
afterEach(async () => {
  for (const o of open.splice(0)) await ('close' in o ? o.close() : undefined);
});

interface H {
  world: FakeJiraWorld;
  ledger: ContractClient<typeof ledgerContract>;
  tracker: ContractClient<typeof trackerContract>;
  clock: ReturnType<typeof fixedClock>;
  policyEvents: Array<{ name: string; outcome?: string | null }>;
  cid(): string;
  sync(): Promise<unknown>;
  assign(externalId: string, tracker?: string): Promise<{ ok: true; taskId: string } | { ok: false; reason: string }>;
  trace(): Promise<string[]>;
  comments(key: string): string[];
}

async function boot(o: { policy: boolean; second?: boolean; otherSite?: FakeJira; afterStep?: (step: string) => void }): Promise<H> {
  const jira = await startFakeJira();
  open.push(jira);
  const storage = await createMemoryStorage();
  open.push(storage);
  const clock = fixedClock(T0, 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('task') });
  const opts = { baseUrl: jira.url, write: true };
  const registry = await createTestRegistry({
    plugins: [
      { id: 'jira', package: '@kimbiseo/tracker-jira', options: opts },
      ...(o.second ? [{ id: 'jira-b', package: '@kimbiseo/tracker-jira', options: o.otherSite ? { ...opts, baseUrl: o.otherSite.url } : opts }] : []),
      ...(o.policy ? [{ id: 'content-policy', package: '@kimbiseo/policy-content', options: { rules } }] : []),
    ],
  });
  expect(registry.failures).toEqual([]);
  const policyEvents: H['policyEvents'] = [];
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  const tracker = await createTracker({
    storage: storage.namespace('tracker'),
    ledger: client(ledgerContract, t),
    plugins: registry.trackers,
    policy: createPolicyEngine({ plugins: () => registry.policies.plugins(), clock, record: (e) => void policyEvents.push({ name: String(e.name), outcome: e.outcome ?? null }) }),
    clock,
    logger: nullLogger,
    ...(o.afterStep ? { unsafeTestAfterAssignStep: (step: string) => o.afterStep!(step) } : {}),
  });
  t.mount(trackerContract, tracker.handlers);
  const tc = client(trackerContract, t);
  let n = 0;
  return {
    world: jira.world,
    ledger: client(ledgerContract, t),
    tracker: tc,
    clock,
    policyEvents,
    cid: () => `cmd-${++n}`,
    sync: () => tc.sync({}),
    assign: async (externalId, tracker = 'jira') => {
      const r = await tc.assign({ commandId: `assign-${++n}`, tracker, externalId, via: 'entry-1' });
      return r.ok ? { ok: true, taskId: r.taskId } : { ok: false, reason: r.reason };
    },
    trace: async () => (await tc.traceOutbox({ afterSeq: 0, limit: 1000 })).map((r) => `${r.name}:${r.reason ?? ''}`),
    comments: (key) => jira.world.commentTexts(key),
  };
}

async function taken(h: H) {
  const row = h.world.addIssue({ summary: 'Fix the login', priority: 'High' });
  const r = await h.assign(row.key);
  if (!r.ok) throw new Error(`assign failed: ${r.reason}`);
  return { key: row.key, taskId: r.taskId };
}

const say = (h: H, taskId: string, text: string) => h.ledger.addThread({ commandId: h.cid(), taskId, by: 'user', kind: 'comment', text });
const bodies = (h: H, key: string): string => h.comments(key).join('\n---\n');

describe('chat assignment and the projection (the plugin end to end, writes on)', () => {
  it('hands a Jira issue over: mark on the issue, a task with its content, then the state and the summary on Jira', async () => {
    const h = await boot({ policy: false });
    const { key, taskId } = await taken(h);
    expect(h.world.get(key).props['kimbiseo.link']).toEqual({ mark: expect.stringMatching(/^assign-/) });
    expect(await h.ledger.get({ id: taskId })).toMatchObject({ title: 'Fix the login', priority: 700, origin: 'tracker:jira', state: 'ready' });
    await h.sync();
    expect(h.world.get(key).status).toBe('To Do');
    expect(h.comments(key)).toEqual([expect.stringMatching(/^\[kimbiseo-status\]\nstate: ready/)]);
    const [link] = await h.tracker.links({});
    expect(link).toMatchObject({ tracker: 'jira', externalId: key, syncState: 'ok' });
  });

  it('refuses an issue that is in progress, one that is closed, and one another command already marked', async () => {
    const h = await boot({ policy: false });
    for (const over of [{ status: 'In Progress' }, { status: 'Done', resolution: 'Done' }, { props: { 'kimbiseo.link': { mark: 'someone-else' } } }]) {
      const row = h.world.addIssue(over);
      expect((await h.assign(row.key)).ok).toBe(false);
    }
    expect(h.world.requests.filter((r) => r.method === 'PUT' && r.path.endsWith('/properties/kimbiseo.link'))).toEqual([]);
    expect(await h.tracker.links({})).toEqual([]);
  });

  it('a person editing the title and a person closing the issue come through the next pull', async () => {
    const h = await boot({ policy: false });
    const { key, taskId } = await taken(h);
    await h.sync();
    h.world.edit(key, { summary: 'Fix the login page', priority: 'Highest' });
    h.clock.advance(3 * MIN);
    await h.sync();
    expect(await h.ledger.get({ id: taskId })).toMatchObject({ title: 'Fix the login page', priority: 900 });
    h.world.setStatus(key, 'Done', "Won't Do");
    h.clock.advance(3 * MIN);
    await h.sync();
    expect((await h.ledger.get({ id: taskId }))?.state).toBe('done');
  });

  it('an /answer comment typed in Jira answers the open question', async () => {
    const h = await boot({ policy: false });
    const { key, taskId } = await taken(h);
    await h.sync();
    const task = (await h.ledger.get({ id: taskId }))!;
    const runId = 'run-1';
    await h.ledger.transition({ commandId: h.cid(), taskId, event: 'run-start', rev: task.rev, actor: 'dispatcher', evidence: { runId } });
    const t2 = (await h.ledger.get({ id: taskId }))!;
    await h.ledger.transition({ commandId: h.cid(), taskId, event: 'run-end:ask', rev: t2.rev, actor: 'dispatcher', evidence: { runId, ask: { kind: 'direction', subject: 'which', question: 'Which way?', options: ['a', 'b'] } } });
    await h.sync();
    expect(bodies(h, key)).toMatch(/question .*: Which way\? \(answer with \/answer <a\|b>\)/);
    h.world.comment(key, '/answer b', 'Ann');
    h.clock.advance(3 * MIN);
    await h.sync();
    expect(await h.ledger.asks({ taskId, status: 'open' })).toEqual([]);
    expect((await h.ledger.thread({ taskId, limit: 50 })).map((r) => r.text)).toContain('/answer b');
  });

  it('a link mark removed by hand in Jira sends the work back (the task is held)', async () => {
    const h = await boot({ policy: false });
    const { key, taskId } = await taken(h);
    await h.sync();
    delete h.world.get(key).props['kimbiseo.link'];
    h.clock.advance(3 * MIN);
    await h.sync();
    expect((await h.ledger.get({ id: taskId }))?.state).toBe('held');
    expect(await h.tracker.links({})).toEqual([expect.objectContaining({ syncState: 'unlinked' })]);
  });
});

describe('a Jira write with a prohibited string', () => {
  it('is blocked by the policy plugin, and a policy event, a tracker event and the alert reason are left; the same text goes out unchanged without the plugin', async () => {
    const withPolicy = await boot({ policy: true });
    const a = await taken(withPolicy);
    await say(withPolicy, a.taskId, 'this mentions a banned-word here');
    await say(withPolicy, a.taskId, 'this one is fine');
    await withPolicy.sync();
    expect(withPolicy.comments(a.key).join('\n')).not.toContain('banned-word');
    expect(withPolicy.comments(a.key).join('\n')).toContain('this one is fine');
    expect(withPolicy.policyEvents).toEqual([expect.objectContaining({ name: 'policy.verdict', outcome: 'deny' })]);
    expect(await withPolicy.trace()).toContain('tracker.write.denied:policy-deny');
    expect((await withPolicy.tracker.status({})).reasons).toContain('policy-deny');
    expect(withPolicy.world.get(a.key).status).toBe('To Do');
    // the held record names the rule and keeps the text out
    expect(JSON.stringify(await withPolicy.tracker.policyHolds({}))).not.toContain('banned-word');

    const without = await boot({ policy: false });
    const b = await taken(without);
    await say(without, b.taskId, 'this mentions a banned-word here');
    await without.sync();
    expect(without.comments(b.key).join('\n')).toContain('this mentions a banned-word here');
    expect(without.policyEvents).toEqual([]);
    expect((await without.tracker.status({})).reasons).toEqual([]);
  });

  it('a prohibited string in the summary skips that state write only, the next content is judged again', async () => {
    const h = await boot({ policy: true });
    const { key, taskId } = await taken(h);
    await h.sync();
    const first = h.comments(key).join('\n');
    expect(first).toContain('state: ready');
    // An open question puts its text into the summary of the state write.
    const t = (await h.ledger.get({ id: taskId }))!;
    expect((await h.ledger.transition({ commandId: h.cid(), taskId, event: 'run-start', rev: t.rev, actor: 'dispatcher', evidence: { runId: 'run-9' } })).ok).toBe(true);
    const t2 = (await h.ledger.get({ id: taskId }))!;
    expect((await h.ledger.transition({ commandId: h.cid(), taskId, event: 'run-end:ask', rev: t2.rev, actor: 'dispatcher', evidence: { runId: 'run-9', ask: { kind: 'direction', subject: 's', question: 'May the banned-word tool run?', options: [] } } })).ok).toBe(true);
    h.clock.advance(3 * MIN);
    await h.sync();
    expect(h.comments(key).join('\n')).not.toContain('banned-word');
    expect(h.comments(key).join('\n')).toBe(first);
    expect(h.world.get(key).status).toBe('To Do');
    expect((await h.tracker.status({})).reasons).toContain('policy-deny');
    // Content that changes is judged again and goes out.
    const t3 = (await h.ledger.get({ id: taskId }))!;
    await h.ledger.transition({ commandId: h.cid(), taskId, event: 'answer', rev: t3.rev, actor: 'user', evidence: { askId: (await h.ledger.asks({ taskId, status: 'open' }))[0]!.id, answer: { text: 'no' } } });
    const t4 = (await h.ledger.get({ id: taskId }))!;
    expect((await h.ledger.transition({ commandId: h.cid(), taskId, event: 'run-start', rev: t4.rev, actor: 'dispatcher', evidence: { runId: 'run-10' } })).ok).toBe(true);
    h.clock.advance(3 * MIN);
    await h.sync();
    expect(h.world.get(key).status).toBe('In Progress');
  });

  it('mask: the text goes out with the match replaced', async () => {
    const h = await boot({ policy: true });
    const { key, taskId } = await taken(h);
    await say(h, taskId, 'the log is at path:/some/where/log.txt ok');
    await h.sync();
    expect(h.comments(key).join('\n')).toContain('the log is at [path] ok');
    expect(h.comments(key).join('\n')).not.toContain('/some/where');
    expect(h.policyEvents).toEqual([expect.objectContaining({ name: 'policy.rewrite' })]);
  });

  it('ask: held with the notification event until the user answers, then it goes out', async () => {
    const h = await boot({ policy: true });
    const { key, taskId } = await taken(h);
    await say(h, taskId, 'please check-with-me first');
    await h.sync();
    expect(h.comments(key).join('\n')).not.toContain('check-with-me');
    expect(await h.trace()).toContain('tracker.write.held:policy-ask');
    expect((await h.tracker.status({})).reasons).toContain('policy-ask');
    const [hold] = await h.tracker.policyHolds({ state: 'pending' });
    expect(await h.tracker.policyAnswer({ commandId: h.cid(), key: hold!.key, verdict: 'allow' })).toEqual({ ok: true });
    h.clock.advance(3 * MIN);
    await h.sync();
    expect(h.comments(key).join('\n')).toContain('please check-with-me first');
  });
});

describe('one Jira issue through one tracker', () => {
  it('a second tracker plugin cannot link an issue the first one holds: the link mark stops it first, nothing is written', async () => {
    const h = await boot({ policy: false, second: true });
    const { key } = await taken(h);
    const before = h.world.writes().length;
    expect(await h.assign(key, 'jira-b')).toMatchObject({ ok: false, reason: expect.stringMatching(/already carries a link mark/) });
    expect(h.world.writes()).toHaveLength(before);
    expect((await h.tracker.links({})).filter((l) => l.externalId === key)).toHaveLength(1);
    expect(h.world.get(key).props['kimbiseo.link']).toEqual({ mark: expect.stringMatching(/^assign-/) });
  });

  it('and when the mark is gone from the issue (a person removed it, no pull yet), the link table stops it: zero double links', async () => {
    const h = await boot({ policy: false, second: true });
    const { key } = await taken(h);
    delete h.world.get(key).props['kimbiseo.link'];
    const before = h.world.writes().length;
    expect(await h.assign(key, 'jira-b')).toMatchObject({ ok: false, reason: expect.stringMatching(/already linked through the tracker jira/) });
    expect(h.world.writes()).toHaveLength(before);
    expect((await h.tracker.links({})).filter((l) => l.externalId === key)).toHaveLength(1);
    expect(await h.tracker.assignments({ state: 'assigning' })).toEqual([]);
  });

  it('the same key on a different site is a different issue and may be linked; on the same site it may not', async () => {
    const other = await startFakeJira();
    open.push(other);
    const h = await boot({ policy: false, second: true, otherSite: other });
    const { key } = await taken(h);
    other.world.addIssue({ key });
    expect(await h.assign(key, 'jira-b')).toMatchObject({ ok: true });
    expect((await h.tracker.links({})).filter((l) => l.externalId === key)).toHaveLength(2);
    const same = await boot({ policy: false, second: true });
    const t = await taken(same);
    delete same.world.get(t.key).props['kimbiseo.link'];
    expect(await same.assign(t.key, 'jira-b')).toMatchObject({ ok: false, reason: expect.stringMatching(/already linked through/) });
  });

  it('a closure that comes back to the same value (closed, reopened, closed again) is applied every time', async () => {
    const h = await boot({ policy: false });
    const { key, taskId } = await taken(h);
    await h.sync();
    const states: string[] = [];
    for (const status of ['Done', 'To Do', 'Done']) {
      h.world.setStatus(key, status);
      h.clock.advance(3 * MIN);
      await h.sync();
      states.push((await h.ledger.get({ id: taskId }))!.state);
    }
    expect(states).toEqual(['done', 'ready', 'done']);
  });

  it('a title that goes A, B, A, B is followed every time', async () => {
    const h = await boot({ policy: false });
    const { key, taskId } = await taken(h);
    const titles: string[] = [];
    for (const t of ['B', 'A', 'B']) {
      h.world.edit(key, { summary: t });
      h.clock.advance(3 * MIN);
      await h.sync();
      titles.push((await h.ledger.get({ id: taskId }))!.title);
    }
    expect(titles).toEqual(['B', 'A', 'B']);
  });

  it('losing the race for the link mark leaves the winner mark alone', async () => {
    const h = await boot({
      policy: false,
      afterStep: (step) => {
        if (step === 'mark') for (const row of h.world.issues.values()) row.props['kimbiseo.link'] = { mark: 'winner-command' };
      },
    });
    const row = h.world.addIssue();
    expect(await h.assign(row.key)).toMatchObject({ ok: false, reason: expect.stringMatching(/already carries a link mark/) });
    expect(h.world.get(row.key).props['kimbiseo.link']).toEqual({ mark: 'winner-command' });
    expect(await h.tracker.links({})).toEqual([]);
  });

  it('an ask answered allow still applies the mask rule of the same text before it is sent', async () => {
    const h = await boot({ policy: true });
    const { key, taskId } = await taken(h);
    await say(h, taskId, 'check-with-me the log at path:/secret/dir/x.txt');
    await h.sync();
    expect(h.comments(key).join('\n')).not.toContain('check-with-me');
    const [hold] = await h.tracker.policyHolds({ state: 'pending' });
    await h.tracker.policyAnswer({ commandId: h.cid(), key: hold!.key, verdict: 'allow' });
    h.clock.advance(3 * MIN);
    await h.sync();
    const out = h.comments(key).join('\n');
    expect(out).toContain('check-with-me the log at [path]');
    expect(out).not.toContain('/secret/dir');
  });
});
