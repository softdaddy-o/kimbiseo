import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { kim, kimProcess, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

const serverBin = join(resolve(fileURLToPath(new URL('../../..', import.meta.url))), 'apps', 'server', 'dist', 'bin.js');

const homes: TestHome[] = [];
const fresh = () => {
  const h = makeHome();
  homes.push(h);
  // One fake resource plugin and two resources of capacity 1.
  const pluginsFile = join(h.home, 'config', 'plugins.json');
  const plugins = JSON.parse(readFileSync(pluginsFile, 'utf8')) as { plugins: unknown[] };
  const world = { m1: { present: true, available: true }, m2: { present: true, available: true } };
  plugins.plugins.push({ id: 'fake-res', slot: 'resource', package: '@kimbiseo/resource-fake', options: { world } });
  writeFileSync(pluginsFile, JSON.stringify(plugins));
  const dir = join(h.home, 'config', 'resources.d');
  mkdirSync(dir, { recursive: true });
  for (const id of ['m1', 'm2']) writeFileSync(join(dir, `${id}.json`), JSON.stringify({ schemaVersion: 1, id, plugin: 'fake', capacity: 1, readCapacity: 1, startWithinMin: null }));
  return h;
};
afterEach(() => {
  for (const h of homes.splice(0)) h.cleanup();
});

const json = (s: string) => JSON.parse(s) as Record<string, any>;

describe('kim grant: a session asks for, holds and gives back a grant', () => {
  it('grants a free resource, shows the queue place of a second request, hands over on release', async () => {
    const home = fresh();
    const a = await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka', '--json']);
    expect(a.code, a.stderr).toBe(0);
    expect(json(a.stdout)).toMatchObject({ state: 'held', event: 'granted' });

    const b = await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb', '--json']);
    expect(b.code, b.stderr).toBe(0);
    expect(json(b.stdout)).toMatchObject({ state: 'open', reply: { rank: 1 } });

    // asking again with the same id gives the same grant
    const again = await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb', '--json']);
    expect(json(again.stdout).leases.map((l: { id: string }) => l.id)).toEqual(json(b.stdout).leases.map((l: { id: string }) => l.id));

    const list = await kim(home, ['grant', 'list', '--json']);
    expect(json(`{"x":${list.stdout}}`).x).toHaveLength(2);

    const rel = await kim(home, ['grant', 'release', 'ka', '--session', 'sess-a', '--contract-protection', 'free', '--json']);
    expect(rel.code, rel.stderr).toBe(0);
    expect(json(rel.stdout).released).toHaveLength(1);

    const waited = await kim(home, ['grant', 'status', 'kb', '--json']);
    expect(waited.code, waited.stderr).toBe(0);
    expect(json(waited.stdout)).toMatchObject({ state: 'held', event: 'granted' });
    expect(json((await kim(home, ['grant', 'status', 'ka', '--json'])).stdout)).toMatchObject({ state: 'ended', event: 'released' });
  });

  it('the text answer says what to do next: heartbeat and release when granted, wait when queued', async () => {
    const home = fresh();
    const a = await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    expect(a.stdout).toMatch(/you hold it from now: keep it alive with `kim grant heartbeat ka`/);
    expect(a.stdout).toContain('kim grant keepalive ka --pid <job pid>'); // a long job is told how to be beaten for
    const q = await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb']);
    expect(q.stdout).toMatch(/you are queued: wait with `kim grant wait kb`/);
  });

  it('a queued request prints what to do meanwhile (text and JSON); a granted one does not (task 2063)', async () => {
    const home = fresh();
    const a = await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    expect(a.stdout).not.toContain('While queued');
    const q = await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb']);
    expect(q.stdout).toContain('While queued: keep doing work that needs no editor');
    expect(q.stdout).toContain('`kim grant request <resource> --mode read`');
    expect(q.stdout).toContain('read-only');
    expect(q.stdout).toContain('Do not launch another editor or headless Unreal.');
    expect(q.stdout).toContain('Run `kim grant list`');
    expect(q.stdout).toContain('not a reason to end your turn');
    const qj = json((await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb', '--json'])).stdout);
    expect(qj.whileQueued).toContain('While queued');
    expect(qj).toMatchObject({ state: 'open', reply: { rank: 1 } });
    expect(json((await kim(home, ['grant', 'status', 'kb', '--json'])).stdout).whileQueued).toContain('While queued');
    expect(json((await kim(home, ['grant', 'request', 'm2', '--session', 'sess-a', '--json'])).stdout).whileQueued).toBeUndefined();
  });

  it('kim grant release --as-owner accepts the lease id that kim grant list shows, not only the request key (task 2063)', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'a-long-request-key']);
    const list = (await kim(home, ['grant', 'list'])).stdout;
    const leaseId = /lease (\S+)\)/.exec(list)?.[1];
    expect(leaseId).toBeTruthy();
    const r = await kim(home, ['grant', 'release', leaseId!, '--as-owner', '--reason', 'editor closed', '--json']);
    expect(r.code, r.stderr).toBe(0);
    expect(json(r.stdout)).toMatchObject({ requestKey: 'a-long-request-key', ok: true });
    expect(json((await kim(home, ['grant', 'status', 'a-long-request-key', '--json'])).stdout)).toMatchObject({ state: 'ended' });
  });

  it('kim grant list asks for the live states itself (ended leases cannot hide a live one), and a lease id works for status (task 2063)', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb']);
    const listed = json(`{"x":${(await kim(home, ['grant', 'list', '--json'])).stdout}}`).x as Array<{ id: string; requestKey: string; state: string }>;
    expect(listed.map((l) => l.requestKey).sort()).toEqual(['ka', 'kb']);
    const waiting = listed.find((l) => l.requestKey === 'kb')!;
    expect(json((await kim(home, ['grant', 'status', waiting.id, '--json'])).stdout)).toMatchObject({ requestKey: 'kb', state: 'open' });
  });

  it('a keyless repeat request of a queued session, resource and mode reuses the queued request: no duplicate (task 2063)', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    const first = json((await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--json'])).stdout);
    const second = json((await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--json'])).stdout);
    const third = await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b']);
    expect(second.requestKey).toBe(first.requestKey);
    expect(second.reused).toBe(true);
    expect(third.stdout).toContain('reused, nothing added');
    const list = json(`{"x":${(await kim(home, ['grant', 'list', '--json'])).stdout}}`).x as Array<{ requestKey: string }>;
    expect(list.filter((l) => l.requestKey === first.requestKey)).toHaveLength(1);
    expect(list).toHaveLength(2);
    // another mode or another session is its own request
    const other = json((await kim(home, ['grant', 'request', 'm1', '--session', 'sess-c', '--json'])).stdout);
    expect(other.requestKey).not.toBe(first.requestKey);
  });

  it('the default mode is write, so a read request is granted next to a holder; exclusive needs a reason and blocks readers (task 2063)', async () => {
    const home = fresh();
    const w = json((await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'kw', '--json'])).stdout);
    expect(w.state).toBe('held');
    expect(w.leases[0].mode).toBe('write');
    const r = json((await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--mode', 'read', '--key', 'kr', '--json'])).stdout);
    expect(r).toMatchObject({ state: 'held' });
    expect(r.leases[0].mode).toBe('read');
    // exclusive without a reason is refused and nothing is queued
    const bare = await kim(home, ['grant', 'request', 'm2', '--session', 'sess-a', '--mode', 'exclusive', '--key', 'kx']);
    expect(bare.code).toBe(2);
    expect(bare.stderr).toContain('--note');
    const x = json((await kim(home, ['grant', 'request', 'm2', '--session', 'sess-a', '--mode', 'exclusive', '--note', 'consistent snapshot', '--key', 'kx', '--json'])).stdout);
    expect(x).toMatchObject({ state: 'held' });
    const blocked = json((await kim(home, ['grant', 'request', 'm2', '--session', 'sess-b', '--mode', 'read', '--key', 'kr2', '--json'])).stdout);
    expect(blocked.state).toBe('open');
    expect(blocked.whileQueued).toContain('--mode read');
  });

  it('refuses a release by a session that does not hold the grant, and changes nothing', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    const r = await kim(home, ['grant', 'release', 'ka', '--session', 'sess-other', '--contract-protection', 'free', '--json']);
    expect(r.code).toBe(1);
    expect(json(r.stdout).refusals[0].refusal).toBe('not-holder');
    expect(json((await kim(home, ['grant', 'status', 'ka', '--json'])).stdout)).toMatchObject({ state: 'held' });
  });

  it('kim grant release --as-owner: the owner ends a request of a holder that is gone, without its session id, with a reason; the next request is granted; the reason is required', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb']);
    const noReason = await kim(home, ['grant', 'release', 'ka', '--as-owner', '--json']);
    expect(noReason.code).toBe(2);
    const r = await kim(home, ['grant', 'release', 'ka', '--as-owner', '--reason', 'the holder session is gone', '--json']);
    expect(r.code, r.stderr).toBe(0);
    expect(json(r.stdout)).toMatchObject({ ok: true, released: [{ from: 'granted' }] });
    expect(json((await kim(home, ['grant', 'status', 'ka', '--json'])).stdout)).toMatchObject({ state: 'ended', event: 'released', reason: 'owner-released' });
    expect(json((await kim(home, ['grant', 'status', 'kb', '--json'])).stdout)).toMatchObject({ state: 'held', event: 'granted' });
    const again = await kim(home, ['grant', 'release', 'ka', '--as-owner', '--reason', 'again', '--json']);
    expect(again.code).toBe(2);
    expect(json(again.stdout)).toMatchObject({ ok: false, reason: 'unknown-request' });
  });

  it('kim grant reclaim: shows the reading, refuses an alive grant without --confirm-alive and changes nothing, then ends it as the owner with the reason; a reason is required', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb']);
    const noReason = await kim(home, ['grant', 'reclaim', 'ka', '--json']);
    expect(noReason.code).not.toBe(0);
    const first = await kim(home, ['grant', 'reclaim', 'ka', '--reason', 'the session is gone', '--json']);
    // a grant just made reads alive (inside its first quiet window)
    expect(first.code).toBe(1);
    expect(json(first.stdout)).toMatchObject({ ok: false, reason: 'alive', readings: [{ liveness: 'alive' }] });
    expect(json((await kim(home, ['grant', 'status', 'ka', '--json'])).stdout)).toMatchObject({ state: 'held' });
    const confirmed = await kim(home, ['grant', 'reclaim', 'ka', '--reason', 'the session is gone', '--confirm-alive', '--json']);
    expect(confirmed.code, confirmed.stderr).toBe(0);
    expect(json((await kim(home, ['grant', 'status', 'ka', '--json'])).stdout)).toMatchObject({ state: 'ended', reason: 'owner-released' });
    expect(json((await kim(home, ['grant', 'status', 'kb', '--json'])).stdout)).toMatchObject({ state: 'held' });
  });

  it('a plain release by the holder is the statement that the grant is no longer needed; --contract-protection needed keeps the grant and says what to pass', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    const refused = await kim(home, ['grant', 'release', 'ka', '--session', 'sess-a', '--contract-protection', 'needed', '--json']);
    expect(refused.code).toBe(1);
    expect(json(refused.stdout).refusals[0].refusal).toBe('contract-needs-lease');
    expect(json(refused.stdout).refusals[0].hint).toMatch(/--contract-protection free/);
    const plain = await kim(home, ['grant', 'release', 'ka', '--session', 'sess-a', '--json']);
    expect(plain.code, plain.stderr).toBe(0);
    expect(json(plain.stdout).released).toHaveLength(1);
  });

  it('a release by another session names the holder and the flags to pass', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    const r = await kim(home, ['grant', 'release', 'ka', '--session', 'sess-other', '--json']);
    const hint = json(r.stdout).refusals[0].hint as string;
    expect(hint).toMatch(/holder is sess-a/);
    expect(hint).not.toMatch(/--contract-protection free/);
    expect(hint).toMatch(/ask that session, or the owner/);
  });

  it('R14-b: a wait or status on an id that no lease carries is refused unknown-request', async () => {
    const home = fresh();
    const w = await kim(home, ['grant', 'status', 'nothing', '--json']);
    expect(w.code).toBe(2);
    expect(json(w.stdout).refusal).toBe('unknown-request');
  });

  it('R14-a: a withdrawn request is told withdrawn', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb']);
    expect((await kim(home, ['grant', 'release', 'kb', '--session', 'sess-b', '--json'])).code).toBe(0);
    const w = await kim(home, ['grant', 'status', 'kb', '--json']);
    expect(json(w.stdout)).toMatchObject({ state: 'ended', event: 'withdrawn' });
  });

  it('R14-e: a free resource is granted with no work item and nothing else to read', async () => {
    const home = fresh();
    const r = await kim(home, ['grant', 'request', 'm2', '--session', 'sess-a', '--key', 'k2', '--json']);
    expect(r.code, r.stderr).toBe(0);
    expect(json(r.stdout)).toMatchObject({ state: 'held', leases: [{ taskId: null, state: 'granted' }] });
  });

  it('without --key the same session can ask for the same resource again after it released it', async () => {
    const home = fresh();
    const first = json((await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--json'])).stdout);
    expect(first.state).toBe('held');
    expect((await kim(home, ['grant', 'release', first.requestKey, '--session', 'sess-a', '--contract-protection', 'free'])).code).toBe(0);
    const second = await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--json']);
    expect(second.code, second.stderr).toBe(0);
    expect(json(second.stdout)).toMatchObject({ state: 'held' });
    expect(json(second.stdout).requestKey).not.toBe(first.requestKey);
  });

  it('R9: a second request of the same family (same session and task, keys differing in the last digits) closes the older waiting one', async () => {
    const home = fresh();
    const t9 = await seedTask(home, 'nine');
    expect(json((await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka', '--json'])).stdout).state).toBe('held');
    const first = json((await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--task', t9, '--key', 'fam-1', '--json'])).stdout);
    expect(first.state).toBe('open');
    const second = json((await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--task', t9, '--key', 'fam-2', '--json'])).stdout);
    expect(second.state).toBe('open');
    const old = json((await kim(home, ['grant', 'status', first.requestKey, '--json'])).stdout);
    expect(old.leases[0]).toMatchObject({ state: 'released', endReason: 'superseded' });
  });

  it('a timeout that is not a number is refused', async () => {
    const home = fresh();
    const r = await kim(home, ['grant', 'wait', 'k', '--timeout', 'abc']);
    expect(r.code).toBe(2);
  });

  it('a wait needs a server (it would hold the database lock) and says so', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    const r = await kim(home, ['grant', 'wait', 'ka']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain('server');
  });

  it('with a server, a wait ends when another session releases', async () => {
    const home = fresh();
    const child = spawn(process.execPath, [serverBin, '--home', home.home], { env: home.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    try {
      const end = Date.now() + 90_000;
      for (;;) {
        const r = await kim(home, ['status', '--json', '--server']);
        if (r.code === 0 && json(r.stdout).mode === 'server') break;
        if (Date.now() > end) throw new Error('server did not come up');
        await new Promise((res) => setTimeout(res, 300));
      }
      // R14-b: a wait on an id that no lease carries is refused
      const none = await kim(home, ['grant', 'wait', 'nothing', '--json']);
      expect(none.code).toBe(2);
      expect(json(none.stdout).refusal).toBe('unknown-request');
      await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
      // a grant given at once counts as started when the request returns it to the holder (R8)
      expect(json((await kim(home, ['grant', 'status', 'ka', '--json'])).stdout).leases[0]).toMatchObject({ state: 'granted', startedAt: expect.any(String) });
      await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb']);
      // A wait runs beside the release that ends it, so it must be its own process (the in-process kim runs one command at a time).
      const waiting = kimProcess(home, ['grant', 'wait', 'kb', '--timeout', '60', '--json', '--session', 'sess-b']);
      await new Promise((r) => setTimeout(r, 1500));
      const rel = await kim(home, ['grant', 'release', 'ka', '--session', 'sess-a', '--contract-protection', 'free']);
      expect(rel.code, rel.stderr).toBe(0);
      const w = await waiting;
      expect(w.code, w.stderr).toBe(0);
      expect(json(w.stdout)).toMatchObject({ state: 'held', event: 'granted' });
      // the wait that returned a grant counted as the holder's start (R8): the lease has a start time and a sign of life
      const started = json((await kim(home, ['grant', 'status', 'kb', '--json'])).stdout);
      expect(started.leases[0]).toMatchObject({ state: 'granted', startedAt: expect.any(String), heartbeatAt: expect.any(String) });
      // the holder that meets its grant on the queued path is told how to keep it for a long job (text answer)
      await kim(home, ['grant', 'request', 'm1', '--session', 'sess-c', '--key', 'kc']);
      const waitingText = kimProcess(home, ['grant', 'wait', 'kc', '--timeout', '60', '--session', 'sess-c']);
      await new Promise((r) => setTimeout(r, 1500));
      expect((await kim(home, ['grant', 'release', 'kb', '--session', 'sess-b', '--contract-protection', 'free'])).code).toBe(0);
      const wt = await waitingText;
      expect(wt.code, wt.stderr).toBe(0);
      expect(wt.stdout).toContain('kim grant keepalive kc --pid <job pid>');
      expect((await kim(home, ['grant', 'release', 'kc', '--session', 'sess-c', '--contract-protection', 'free'])).code).toBe(0);
      expect((await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb2'])).code).toBe(0); // the lease state the steps below expect: sess-b holds it again

      // A wait that runs out of time says "still waiting" with its own exit code (4), never a result that reads as done (#2089).
      await kim(home, ['grant', 'request', 'm1', '--session', 'sess-d', '--key', 'kd']);
      const slow = await kim(home, ['grant', 'wait', 'kd', '--timeout', '2', '--json']);
      expect(slow.code, slow.stderr).toBe(4);
      expect(json(slow.stdout)).toMatchObject({ waitOutcome: 'still-waiting', timedOut: true, state: 'open' });
      const slowText = await kim(home, ['grant', 'wait', 'kd', '--timeout', '1']);
      expect(slowText.code, slowText.stderr).toBe(4);
      expect(slowText.stderr).toMatch(/NOT GRANTED YET/);

      // A grant that arrived in the queue says it is not started until the holder starts it (so R8 does not revoke it unseen).
      await kim(home, ['grant', 'release', 'kb2', '--session', 'sess-b', '--contract-protection', 'free']);
      const arrived = await kim(home, ['grant', 'status', 'kd']);
      expect(arrived.stdout).toMatch(/GRANTED BUT NOT STARTED/);
      await kim(home, ['grant', 'heartbeat', 'kd', '--session', 'sess-d']);
      expect((await kim(home, ['grant', 'status', 'kd'])).stdout).not.toMatch(/NOT STARTED/);
      // A wait on a request that its own retry supersedes ends at once with the reason (exit 1), so no waiter hangs.
      await kim(home, ['grant', 'request', 'm1', '--session', 'sess-c', '--task', 'w1', '--key', 'k7-x-1']);
      const waitOld = kimProcess(home, ['grant', 'wait', 'k7-x-1', '--timeout', '60', '--json']);
      await new Promise((r) => setTimeout(r, 1500));
      await kim(home, ['grant', 'request', 'm1', '--session', 'sess-c', '--task', 'w1', '--key', 'k7-x-2']);
      const wo = await waitOld;
      expect(wo.code, wo.stderr).toBe(1);
      expect(json(wo.stdout)).toMatchObject({ state: 'ended', event: 'withdrawn', reason: 'superseded' });
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited;
    }
  });

  it('kim import grants: dry run writes nothing, the import keeps held grants and the queue order, a second run changes nothing', async () => {
    const home = fresh();
    const file = join(home.home, 'grants.json');
    const e = (requestKey: string, extra: Record<string, unknown> = {}) => ({ requestKey, resource: 'm1', mode: 'write', holder: `session-${requestKey}`, requestedAt: '2020-12-31T10:00:00.000Z', ...extra });
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, entries: [e('a', { grantedAt: '2020-12-31T10:05:00.000Z' }), e('b'), e('c', { requestedAt: '2020-12-31T10:00:00.000Z' })] }));
    const dry = await kim(home, ['import', 'grants', file, '--dry-run', '--json']);
    expect(dry.code, dry.stderr).toBe(0);
    expect(json(dry.stdout)).toMatchObject({ dryRun: true, imported: { held: 1, waiting: 2 } });
    expect(json(`{"x":${(await kim(home, ['grant', 'list', '--json'])).stdout}}`).x).toHaveLength(0);

    const done = await kim(home, ['import', 'grants', file, '--json']);
    expect(done.code, done.stderr).toBe(0);
    expect(json((await kim(home, ['grant', 'status', 'a', '--json'])).stdout)).toMatchObject({ state: 'held' });
    expect(json((await kim(home, ['grant', 'status', 'b', '--json'])).stdout).reply.rank).toBe(1);
    expect(json((await kim(home, ['grant', 'status', 'c', '--json'])).stdout).reply.rank).toBe(2);

    const again = await kim(home, ['import', 'grants', file, '--json']);
    expect(json(again.stdout)).toMatchObject({ imported: { held: 0, waiting: 0 }, alreadyImported: ['a', 'b', 'c'] });
    // a request that the adapter turned from the old REQ text into the typed call is answered by the same status the adapter reads for its GRANT line
    const req = await kim(home, ['grant', 'request', 'm2', '--session', 'sess-new', '--key', 'kn', '--json']);
    expect(json(req.stdout)).toMatchObject({ state: 'held', event: 'granted' });
  });

  it('a plain request id names the one imported request whose key lists it; an id that two requests list is refused with both keys', async () => {
    const home = fresh();
    const file = join(home.home, 'grants.json');
    const held = JSON.stringify(['T-1', 'k1-pp-1', 'pc.editor']);
    const waitA = JSON.stringify(['T-2', 'k2-pp-1', 'pc.editor']);
    const waitB = JSON.stringify(['T-2', 'k2-pp-2', 'pc.editor']);
    const e = (requestKey: string, holder: string, extra: Record<string, unknown> = {}) => ({ requestKey, resource: 'm1', mode: 'write', holder, requestedAt: '2020-12-31T10:00:00.000Z', ...extra });
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, entries: [e(held, 'sess-a', { grantedAt: '2020-12-31T10:05:00.000Z' }), e(waitA, 'sess-b'), e(waitB, 'sess-c'), e('[not json', 'sess-d')] }));
    expect((await kim(home, ['import', 'grants', file])).code).toBe(0);

    const st = await kim(home, ['grant', 'status', 'k1-pp-1', '--json']);
    expect(st.code, st.stderr).toBe(0);
    expect(json(st.stdout)).toMatchObject({ requestKey: held, state: 'held' });
    expect(json((await kim(home, ['grant', 'status', 'k2-pp-2', '--json'])).stdout)).toMatchObject({ requestKey: waitB, reply: { rank: 2 } });

    // T-2 is listed by two requests: refused, nothing picked, both keys named
    const amb = await kim(home, ['grant', 'status', 'T-2', '--json']);
    expect(amb.code).toBe(2);
    expect(json(amb.stdout)).toMatchObject({ refusal: 'ambiguous-request', candidates: [waitA, waitB] });
    const ambRel = await kim(home, ['grant', 'release', 'T-2', '--session', 'sess-b', '--contract-protection', 'free', '--json']);
    expect(ambRel.code).toBe(2);
    expect(json(ambRel.stdout)).toMatchObject({ refusal: 'ambiguous-request' });
    const ambBeat = await kim(home, ['grant', 'heartbeat', 'T-2', '--session', 'sess-b', '--json']);
    expect(ambBeat.code).toBe(2);
    expect(json(ambBeat.stdout)).toMatchObject({ refusal: 'ambiguous-request' });
    // the owner beats and extends with the plain id
    const beat = await kim(home, ['grant', 'heartbeat', 'k1-pp-1', '--session', 'sess-a', '--json']);
    expect(beat.code, beat.stderr).toBe(0);
    const ext = await kim(home, ['grant', 'extend', 'k1-pp-1', '--session', 'sess-a', '--eta', '90', '--json']);
    expect(ext.code, ext.stderr).toBe(0);
    // a key that starts with [ but is not JSON is used as given and never lists a plain id
    expect((await kim(home, ['grant', 'status', '[not json', '--json'])).code).toBe(0);
    expect((await kim(home, ['grant', 'status', 'not json', '--json'])).code).toBe(2);
    expect(json((await kim(home, ['grant', 'status', 'k2-pp-1', '--json'])).stdout).leases[0].state).toBe('requested');

    // an id that nothing lists is still refused as unknown
    expect((await kim(home, ['grant', 'status', 'k9-none', '--json'])).code).toBe(2);

    // the owner releases with the plain id, and the next request is granted
    const rel = await kim(home, ['grant', 'release', 'k1-pp-1', '--session', 'sess-a', '--contract-protection', 'free', '--json']);
    expect(rel.code, rel.stderr).toBe(0);
    expect(json(rel.stdout)).toMatchObject({ requestKey: held });
    expect(json(rel.stdout).released).toHaveLength(1);
    expect(json((await kim(home, ['grant', 'status', 'k2-pp-1', '--json'])).stdout)).toMatchObject({ state: 'held' });
  });

  it('kim import grants refuses a file that does not match the schema', async () => {
    const home = fresh();
    const file = join(home.home, 'bad.json');
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, entries: [{ requestKey: 'a' }] }));
    const r = await kim(home, ['import', 'grants', file]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('refused');
  });

  it('heartbeat: the owner keeps the grant alive with a phase; another session is refused; a request that is not granted has nothing to beat', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb']);
    const ok = await kim(home, ['grant', 'heartbeat', 'ka', '--session', 'sess-a', '--phase', 'working', '--job-open', '--json']);
    expect(ok.code, ok.stderr).toBe(0);
    expect(json(ok.stdout).beaten).toHaveLength(1);
    const lease = json((await kim(home, ['grant', 'status', 'ka', '--json'])).stdout).leases[0];
    expect(lease).toMatchObject({ phase: 'working', jobOpen: true });
    expect(lease.heartbeatAt).not.toBeNull();
    const other = await kim(home, ['grant', 'heartbeat', 'ka', '--session', 'sess-other', '--json']);
    expect(other.code).toBe(1);
    expect(json(other.stdout).refusals[0].refusal).toBe('not-holder');
    const waiting = await kim(home, ['grant', 'heartbeat', 'kb', '--session', 'sess-b', '--json']);
    expect(waiting.code).toBe(2);
    expect((await kim(home, ['grant', 'heartbeat', 'ka', '--session', 'sess-a', '--phase', 'nope'])).code).toBe(2);
  });

  it('keepalive: beats the lease while the job process exists and ends when it is gone; refuses a request with no grant, a missing process and a bad interval; --detach starts a background process (lease-reclaim.md 6.3)', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb']);
    const job = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore', windowsHide: true });
    try {
      const done = await kim(home, ['grant', 'keepalive', 'ka', '--pid', String(job.pid), '--session', 'sess-a', '--interval', '10', '--json']);
      expect(done.code, done.stderr).toBe(0);
      expect(done.stdout, done.stderr).toContain('job-exited'); expect(json(done.stdout)).toMatchObject({ end: 'job-exited', beats: expect.any(Number) }); expect(json(done.stdout).beats).toBeGreaterThanOrEqual(1);
      expect(json((await kim(home, ['grant', 'status', 'ka', '--json'])).stdout).leases[0].heartbeatAt).not.toBeNull();
    } finally {
      job.kill();
    }
    expect((await kim(home, ['grant', 'keepalive', 'kb', '--pid', String(process.pid), '--session', 'sess-b', '--json'])).code).toBe(2); // queued: no granted lease
    expect((await kim(home, ['grant', 'keepalive', 'ka', '--pid', String(process.pid), '--session', 'sess-a', '--interval', '5'])).code).toBe(2);
    expect((await kim(home, ['grant', 'keepalive', 'ka', '--pid', '2147483646', '--session', 'sess-a', '--detach', '--json'])).code).toBe(2); // no such process
    // The job stays alive until this test ends it (the `finally` below): a fixed lifetime ran out under a slow machine and the keepalive ended with the job before it took the request.
    const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });
    const started: number[] = [];
    // no server runs here, so the program of the keepalive holds the database while it beats (a moment, once a minute): a command that meets it tries again
    const again = async (args: string[]) => {
      let r = await kim(home, args);
      for (let i = 0; i < 20 && /database is in use/.test(r.stderr); i++) r = await kim(home, args);
      return r;
    };
    try {
      // the caller rule is checked before anything is started
      const refused = await kim(home, ['grant', 'keepalive', 'ka', '--pid', String(live.pid), '--session', 'sess-other', '--detach', '--json']);
      expect(refused.code, refused.stdout + refused.stderr).toBe(1);
      expect(json(refused.stdout).refusals[0].refusal).toBe('not-holder');
      // one keepalive per request: the second start names the first
      const d1 = await kim(home, ['grant', 'keepalive', 'ka', '--pid', String(live.pid), '--session', 'sess-a', '--detach', '--json']);
      const d2 = await again(['grant', 'keepalive', 'ka', '--pid', String(live.pid), '--session', 'sess-a', '--detach', '--json']);
      // The started keepalives are noted before anything is asserted, so the `finally` ends them whatever fails below.
      for (const d of [d1, d2]) {
        try {
          const pid = (JSON.parse(d.stdout) as { keepalivePid?: number }).keepalivePid;
          if (typeof pid === 'number' && pid > 0) started.push(pid);
        } catch {
          // no JSON: nothing was started that this call can name
        }
      }
      expect(d1.stdout, d1.stderr).not.toBe('');
      expect(d2.stdout, d2.stderr).not.toBe('');
      const [i1, i2] = [json(d1.stdout), json(d2.stdout)];
      expect(i1.jobPid).toBe(live.pid);
      expect(i1.keepalivePid).toBeGreaterThan(0);
      expect(i2).toMatchObject({ keepalivePid: i1.keepalivePid, existing: true });
      const third = json((await again(['grant', 'keepalive', 'ka', '--pid', String(live.pid), '--session', 'sess-a', '--detach', '--json'])).stdout);
      expect(third).toMatchObject({ keepalivePid: i1.keepalivePid, existing: true });
    } finally {
      for (const pid of new Set(started)) {
        try {
          process.kill(pid);
        } catch {
          // already gone
        }
      }
      live.kill();
    }
  });

  it('extend: the owner raises the estimate; a lower one, another session and a bad number are refused', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka', '--eta', '30']);
    const ok = await kim(home, ['grant', 'extend', 'ka', '--session', 'sess-a', '--eta', '90', '--json']);
    expect(ok.code, ok.stderr).toBe(0);
    expect(json((await kim(home, ['grant', 'status', 'ka', '--json'])).stdout).leases[0].etaMin).toBe(90);
    const lower = await kim(home, ['grant', 'extend', 'ka', '--session', 'sess-a', '--eta', '60', '--json']);
    expect(lower.code).toBe(1);
    expect(json(lower.stdout).refusals[0].refusal).toBe('not-raised');
    const other = await kim(home, ['grant', 'extend', 'ka', '--session', 'sess-other', '--eta', '200', '--json']);
    expect(json(other.stdout).refusals[0].refusal).toBe('not-holder');
    expect((await kim(home, ['grant', 'extend', 'ka', '--session', 'sess-a', '--eta', 'x'])).code).toBe(2);
    expect((await kim(home, ['grant', 'extend', 'nothing', '--session', 'sess-a', '--eta', '5'])).code).toBe(2);
  });

  it('needs a session id', async () => {
    const home = fresh();
    const r = await kim(home, ['grant', 'request', 'm1']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--session');
  });
});
