import { afterEach, describe, expect, it } from 'vitest';
import type { Booted } from './helpers.js';
import { ask, boot, cid, def, sync } from './helpers.js';

const open: Booted[] = [];
const make = async (o: Parameters<typeof boot>[0] = {}) => {
  const b = await boot(o);
  open.push(b);
  return b;
};
afterEach(async () => {
  while (open.length) await open.pop()!.storage.close();
});

describe('request and grant (5.5 rows request, grant)', () => {
  it('grants a free resource at once, with startBy from the resource and expiresAt after the ttl', async () => {
    const b = await make();
    await sync(b, def('editor', { startWithinMin: 2 }));
    const l = await ask(b, 'run-1', 'editor', { ttlSec: 600 });
    expect(l).toMatchObject({ state: 'granted', resourceId: 'editor', mode: 'exclusive', holder: 'run-1', blockedReason: null });
    expect(l.grantedAt).toBe(b.at(0));
    expect(l.startBy).toBe(b.at(120));
    expect(l.expiresAt).toBe(b.at(600));
  });

  it('a repeated request with the same key and command returns the same lease and writes nothing new', async () => {
    const b = await make();
    await sync(b, def('editor'));
    const a = await ask(b, 'run-1', 'editor');
    const again = await ask(b, 'run-1', 'editor');
    expect(again.id).toBe(a.id);
    expect(await b.c.leases({})).toHaveLength(1);
  });

  it('a second exclusive request waits and is granted when the first is returned', async () => {
    const b = await make();
    await sync(b, def('editor'));
    const first = await ask(b, 'run-1', 'editor');
    const second = await ask(b, 'run-2', 'editor');
    expect(second).toMatchObject({ state: 'requested', blockedReason: 'resource-lock' });
    const rel = await b.c.release({ commandId: cid(), leaseId: first.id, reason: 'run ended' });
    expect(rel.lease).toMatchObject({ state: 'released', endReason: 'returned' });
    expect(await b.c.lease({ leaseId: second.id })).toMatchObject({ state: 'granted', blockedReason: null });
  });

  it('write leases fill the capacity; an exclusive lease waits behind them and nothing is granted past its count limit', async () => {
    const b = await make();
    await sync(b, def('build', { capacity: 2 }));
    const w1 = await ask(b, 'w1', 'build', { mode: 'write' });
    const w2 = await ask(b, 'w2', 'build', { mode: 'write' });
    const ex = await ask(b, 'ex', 'build', { mode: 'exclusive' });
    const w3 = await ask(b, 'w3', 'build', { mode: 'write' });
    expect([w1.state, w2.state, ex.state, w3.state]).toEqual(['granted', 'granted', 'requested', 'requested']);
    expect(ex.blockedReason).toBe('resource-lock');
    expect((await b.c.lease({ leaseId: w3.id }))?.blockedReason).toBe('capacity');
    await b.c.release({ commandId: cid(), leaseId: w1.id, reason: 'done' });
    await b.c.release({ commandId: cid(), leaseId: w2.id, reason: 'done' });
    expect((await b.c.lease({ leaseId: ex.id }))?.state).toBe('granted');
    expect((await b.c.lease({ leaseId: w3.id }))?.state).toBe('requested');
  });

  it('read and write leases are limited apart; `shared` is stored as `read`', async () => {
    const b = await make();
    await sync(b, def('build', { capacity: 1, readCapacity: 2 }));
    const r1 = await ask(b, 'r1', 'build', { mode: 'shared' });
    const r2 = await ask(b, 'r2', 'build', { mode: 'read' });
    const r3 = await ask(b, 'r3', 'build', { mode: 'read' });
    const w1 = await ask(b, 'w1', 'build', { mode: 'write' });
    expect([r1.state, r2.state, r3.state, w1.state]).toEqual(['granted', 'granted', 'requested', 'granted']);
    expect(r1.mode).toBe('read');
    expect(r3.blockedReason).toBe('capacity');
  });

  it('priority decides the order, then the earlier request', async () => {
    const b = await make();
    await sync(b, def('editor'));
    const holder = await ask(b, 'holder', 'editor');
    const lowEarly = await ask(b, 'low', 'editor', { priority: 1 });
    const same = await ask(b, 'same', 'editor', { priority: 1 });
    const high = await ask(b, 'high', 'editor', { priority: 9 });
    await b.c.release({ commandId: cid(), leaseId: holder.id, reason: 'done' });
    expect((await b.c.lease({ leaseId: high.id }))?.state).toBe('granted');
    await b.c.release({ commandId: cid(), leaseId: high.id, reason: 'done' });
    expect((await b.c.lease({ leaseId: lowEarly.id }))?.state).toBe('granted');
    await b.c.release({ commandId: cid(), leaseId: lowEarly.id, reason: 'done' });
    expect((await b.c.lease({ leaseId: same.id }))?.state).toBe('granted');
  });

  it('exclusiveWith blocks in both directions', async () => {
    const b = await make();
    await sync(b, def('editor-a', { exclusiveWith: ['editor-b'] }), def('editor-b'));
    const a = await ask(b, 'a', 'editor-a');
    const second = await ask(b, 'b', 'editor-b');
    expect(second).toMatchObject({ state: 'requested', blockedReason: 'resource-lock', holdDetail: { cause: 'exclusive-with', with: 'editor-a' } });
    await b.c.release({ commandId: cid(), leaseId: a.id, reason: 'done' });
    expect((await b.c.lease({ leaseId: second.id }))?.state).toBe('granted');
    const third = await ask(b, 'c', 'editor-a');
    expect(third).toMatchObject({ state: 'requested', blockedReason: 'resource-lock', holdDetail: { cause: 'exclusive-with', with: 'editor-b' } });
  });

  it('asking by kind picks the least loaded resource of that kind', async () => {
    const b = await make();
    await sync(b, def('pc-1', { kind: 'machine' }), def('pc-2', { kind: 'machine' }));
    const mk = (key: string) => b.c.request({ commandId: cid(), requestKey: key, holder: { key, taskId: null, kind: 'run', runId: null }, needs: [{ kind: 'machine', mode: 'exclusive' }], priority: 0 });
    const one = (await mk('k1')).leases[0]!;
    const two = (await mk('k2')).leases[0]!;
    expect([one.resourceId, two.resourceId].sort()).toEqual(['pc-1', 'pc-2']);
    expect((await mk('k3')).leases[0]?.state).toBe('requested');
  });

  it('refuses a resource that is not listed, a kind nobody has, and a disabled resource', async () => {
    const b = await make();
    await sync(b, def('off', { enabled: false }));
    const r = await b.c.request({ commandId: cid(), requestKey: 'x', holder: { key: 'x', taskId: null, kind: 'run', runId: null }, needs: [{ resource: 'nope', mode: 'exclusive' }, { kind: 'ghost', mode: 'shared' }, { resource: 'off', mode: 'exclusive' }], priority: 0 });
    expect(r.leases).toHaveLength(0);
    expect(r.rejected).toEqual([
      { need: 'nope', reason: 'unknown-resource' },
      { need: 'kind:ghost', reason: 'no-resource-of-kind' },
      { need: 'off', reason: 'inactive' },
    ]);
  });

  it('a resource that left the list turns inactive but keeps its leases', async () => {
    const b = await make();
    await sync(b, def('editor'), def('other'));
    const l = await ask(b, 'a', 'editor');
    await sync(b, def('other'));
    expect((await b.c.resources({})).find((r) => r.id === 'editor')?.active).toBe(false);
    expect((await b.c.lease({ leaseId: l.id }))?.state).toBe('granted');
  });
});

describe('machine authority', () => {
  it('only one authority per machine; requests need our authority', async () => {
    const b = await make({ options: { authorityId: 'server-a' } });
    await sync(b, def('editor', { machine: 'pc-1' }));
    expect((await ask(b, 'a', 'editor').catch(() => null)) ?? null).toBeNull(); // rejected: no authority yet
    expect(await b.c.claimAuthority({ commandId: cid(), machineId: 'pc-1', authorityId: 'server-a' })).toEqual({ ok: true, holder: 'server-a' });
    expect(await b.c.claimAuthority({ commandId: cid(), machineId: 'pc-1', authorityId: 'server-b' })).toEqual({ ok: false, holder: 'server-a' });
    expect((await ask(b, 'a', 'editor')).state).toBe('granted');
  });

  it('a machine held by another authority is refused with its own reason', async () => {
    const b = await make({ options: { authorityId: 'server-a' } });
    await sync(b, def('editor', { machine: 'pc-2' }));
    await b.c.claimAuthority({ commandId: cid(), machineId: 'pc-2', authorityId: 'server-z' });
    const r = await b.c.request({ commandId: cid(), requestKey: 'x', holder: { key: 'x', taskId: null, kind: 'run', runId: null }, needs: [{ resource: 'editor', mode: 'exclusive' }], priority: 0 });
    expect(r.rejected).toEqual([{ need: 'editor', reason: 'authority-elsewhere' }]);
  });

  it('claiming again with the same id is harmless', async () => {
    const b = await make();
    await b.c.claimAuthority({ commandId: cid(), machineId: 'pc-1', authorityId: 'local' });
    expect(await b.c.claimAuthority({ commandId: cid(), machineId: 'pc-1', authorityId: 'local' })).toEqual({ ok: true, holder: 'local' });
  });
});

describe('not started and expiry (5.5 rows not started, heartbeat, expiry, return)', () => {
  it('revokes a lease whose holder never sent a heartbeat by startBy and grants the next candidate', async () => {
    const b = await make();
    await sync(b, def('editor', { startWithinMin: 2 }));
    const first = await ask(b, 'a', 'editor');
    const next = await ask(b, 'b', 'editor');
    b.clock.advance(119_000);
    expect((await b.c.sweep({})).revoked).toBe(0);
    b.clock.advance(2_000);
    const report = await b.c.sweep({});
    expect(report).toMatchObject({ revoked: 1, granted: 1 });
    expect(await b.c.lease({ leaseId: first.id })).toMatchObject({ state: 'revoked', endReason: 'not-started', reclaim: 'none' });
    expect((await b.c.lease({ leaseId: next.id }))?.state).toBe('granted');
  });

  it('a heartbeat before startBy keeps the lease and extends the end', async () => {
    const b = await make();
    await sync(b, def('editor'));
    const l = await ask(b, 'a', 'editor', { ttlSec: 300 });
    b.clock.advance(100_000);
    expect(await b.c.heartbeat({ leaseId: l.id })).toEqual({ ok: true, state: 'granted', refusal: null });
    b.clock.advance(100_000);
    await b.c.sweep({});
    const now = await b.c.lease({ leaseId: l.id });
    expect(now?.state).toBe('granted');
    expect(now?.expiresAt).toBe(b.at(100 + 300));
  });

  it('expires a started lease that stopped sending heartbeats, and the run holder gets a pending reclaim', async () => {
    const b = await make();
    await sync(b, def('editor'));
    const l = await ask(b, 'a', 'editor', { ttlSec: 300 });
    await b.c.heartbeat({ leaseId: l.id });
    b.clock.advance(301_000);
    expect((await b.c.sweep({})).expired).toBe(1);
    expect(await b.c.lease({ leaseId: l.id })).toMatchObject({ state: 'expired', endReason: 'expired', reclaim: 'pending' });
    await b.c.confirmReclaim({ commandId: cid(), leaseId: l.id });
    expect((await b.c.lease({ leaseId: l.id }))?.reclaim).toBe('confirmed');
  });

  it('a heartbeat on an ended lease says no', async () => {
    const b = await make();
    await sync(b, def('editor'));
    const l = await ask(b, 'a', 'editor');
    await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done' });
    expect(await b.c.heartbeat({ leaseId: l.id })).toEqual({ ok: false, state: 'released', refusal: null });
    expect(await b.c.heartbeat({ leaseId: 'nope' })).toEqual({ ok: false, state: null, refusal: null });
  });

  it('a sweep is idempotent: a second one changes nothing', async () => {
    const b = await make();
    await sync(b, def('editor'));
    await ask(b, 'a', 'editor');
    b.clock.advance(200_000);
    await b.c.sweep({});
    const before = JSON.stringify(await b.c.leases({}));
    expect(await b.c.sweep({})).toMatchObject({ revoked: 0, expired: 0, granted: 0 });
    expect(JSON.stringify(await b.c.leases({}))).toBe(before);
  });

  it('withdrawing a lease that was never granted frees the queue', async () => {
    const b = await make();
    await sync(b, def('editor'));
    await ask(b, 'a', 'editor');
    const waiting = await ask(b, 'b', 'editor');
    expect((await b.c.release({ commandId: cid(), leaseId: waiting.id, reason: 'gave up' })).lease).toMatchObject({ state: 'released', endReason: 'withdrawn' });
  });

  it('a lease that ended once cannot end again', async () => {
    const b = await make();
    await sync(b, def('editor'));
    const l = await ask(b, 'a', 'editor');
    await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'done' });
    const again = await b.c.release({ commandId: cid(), leaseId: l.id, reason: 'again' });
    expect(again.lease).toMatchObject({ state: 'released', endReason: 'returned' });
  });
});

describe('observation: availability and busyReason (4.15.3)', () => {
  it('does not grant while the user is using the machine, and grants on the next round when they stop', async () => {
    const b = await make();
    await sync(b, def('editor'));
    b.world.obs.set('editor', { present: true, available: false, busyReason: 'keyboard active' });
    const l = await ask(b, 'a', 'editor');
    expect(l).toMatchObject({ state: 'requested', blockedReason: 'resource-lock', holdDetail: { cause: 'busy' } });
    b.world.obs.set('editor', { present: true, available: true });
    expect((await b.c.sweep({})).granted).toBe(1);
    expect((await b.c.lease({ leaseId: l.id }))?.blockedReason).toBeNull();
  });

  it('a gate resource (the presence of the PC) blocks every resource it gates', async () => {
    const b = await make();
    await sync(b, def('presence-pc1'), def('editor', { gatedBy: ['presence-pc1'] }), def('free'));
    b.world.obs.set('presence-pc1', { present: true, available: false, busyReason: 'user is typing' });
    expect(await ask(b, 'a', 'editor')).toMatchObject({ state: 'requested', blockedReason: 'resource-lock', holdDetail: { cause: 'busy' } });
    expect((await ask(b, 'b', 'free')).state).toBe('granted');
    b.world.obs.set('presence-pc1', { present: true, available: true });
    await b.c.sweep({});
    expect((await b.c.leases({ resourceId: 'editor' }))[0]?.state).toBe('granted');
  });

  it('refuses a lease when the presence reading fails (gate or machine resource), but not for other resources', async () => {
    const b = await make({ options: { authorityId: 'a' } });
    await sync(b, def('presence-pc1', { machine: 'pc1' }), def('editor', { gatedBy: ['presence-pc1'] }), def('plain'), def('on-pc', { machine: 'pc1' }));
    await b.c.claimAuthority({ commandId: cid(), machineId: 'pc1', authorityId: 'a' });
    b.world.failing.add('presence-pc1');
    expect(await ask(b, 'a', 'editor')).toMatchObject({ state: 'requested', blockedReason: 'presence-unknown' });
    expect((await ask(b, 'b', 'presence-pc1')).blockedReason).toBe('presence-unknown');
    expect((await ask(b, 'c', 'plain')).state).toBe('granted');
    const rows = await b.c.traceOutbox({ afterSeq: 0, limit: 100 });
    expect(rows.some((r) => r.name === 'resources.observe.failed')).toBe(true);
    b.world.failing.delete('presence-pc1');
    await b.c.sweep({});
    expect((await b.c.leases({ resourceId: 'editor' }))[0]?.state).toBe('granted');
  });

  it('a resource whose own observation fails (not a presence resource) follows its own rule: the lease is granted', async () => {
    const b = await make({ options: { authorityId: 'a' } });
    await sync(b, def('presence-pc1', { machine: 'pc1' }), def('editor', { machine: 'pc1', gatedBy: ['presence-pc1'] }), def('on-pc', { machine: 'pc1' }));
    await b.c.claimAuthority({ commandId: cid(), machineId: 'pc1', authorityId: 'a' });
    b.world.failing.add('editor');
    b.world.failing.add('on-pc');
    expect((await ask(b, 'a', 'editor')).state).toBe('granted');
    expect((await ask(b, 'b', 'on-pc')).state).toBe('granted');
    const rows = await b.c.traceOutbox({ afterSeq: 0, limit: 100 });
    expect(rows.some((r) => r.name === 'resources.observe.failed')).toBe(true);
  });

  it('a gatedBy that names no registered resource refuses the lease (presence-unknown) and leaves a trace', async () => {
    const b = await make();
    await sync(b, def('editor', { gatedBy: ['presence-missing'] }));
    expect(await ask(b, 'a', 'editor')).toMatchObject({ state: 'requested', blockedReason: 'presence-unknown' });
    const rows = await b.c.traceOutbox({ afterSeq: 0, limit: 100 });
    expect(rows.some((r) => r.name === 'resources.observe.failed' && r.reason === 'gate-missing')).toBe(true);
    // registering the gate later lets the lease through at the next round
    await sync(b, def('editor', { gatedBy: ['presence-missing'] }), def('presence-missing'));
    await b.c.sweep({});
    expect((await b.c.leases({}))[0]?.state).toBe('granted');
  });

  it('a gate that is switched off counts as missing', async () => {
    const b = await make();
    await sync(b, def('editor', { gatedBy: ['presence'] }), def('presence', { enabled: false }));
    expect((await ask(b, 'a', 'editor')).blockedReason).toBe('presence-unknown');
  });

  it('keeps the last observation on the resource row', async () => {
    const b = await make();
    await sync(b, def('editor'));
    b.world.obs.set('editor', { present: false });
    await ask(b, 'a', 'editor');
    expect((await b.c.resources({}))[0]).toMatchObject({ present: false, available: null, observedAt: b.at(0), held: 1 });
  });

  it('a sweep refreshes the observation of a resource that is only held', async () => {
    const b = await make();
    await sync(b, def('editor'));
    await ask(b, 'a', 'editor');
    expect((await b.c.resources({}))[0]?.present).toBe(true);
    b.world.obs.set('editor', { present: false });
    await b.c.sweep({});
    expect((await b.c.resources({}))[0]?.present).toBe(false);
  });

  it('an observation that fails does not stop work and leaves a trace', async () => {
    const b = await make();
    await sync(b, def('editor'));
    b.world.failing.add('editor');
    expect((await ask(b, 'a', 'editor')).state).toBe('granted');
    const rows = await b.c.traceOutbox({ afterSeq: 0, limit: 100 });
    expect(rows.some((r) => r.name === 'resources.observe.failed' && r.kind === 'failure')).toBe(true);
  });

  it('bind asks the plugin for connection details of a granted lease', async () => {
    const b = await make({ bind: true });
    await sync(b, def('editor'));
    const l = await ask(b, 'a', 'editor');
    expect(await b.c.bind({ commandId: cid(), leaseId: l.id })).toEqual({ env: { TOOL_PORT: '4101' }, contextLines: ['editor of editor'] });
    const waiting = await ask(b, 'b', 'editor');
    await expect(b.c.bind({ commandId: cid(), leaseId: waiting.id })).rejects.toThrow(/not granted/);
  });

  it('bind of a plugin without bind gives nothing to add', async () => {
    const b = await make();
    await sync(b, def('editor'));
    const l = await ask(b, 'a', 'editor');
    expect(await b.c.bind({ commandId: cid(), leaseId: l.id })).toEqual({ env: {}, contextLines: [] });
  });
});

describe('release directives (4.6)', () => {
  it('requested -> done when observe sees the resource gone, and the queue moves', async () => {
    const b = await make();
    await sync(b, def('editor'));
    const waiting = await ask(b, 'w', 'editor', { priority: 0 });
    await b.c.release({ commandId: cid(), leaseId: waiting.id, reason: 'reset' });
    const r = await b.c.directRelease({ commandId: cid(), resourceId: 'editor', reason: 'user asked' });
    expect(r).toMatchObject({ reason: null, directive: { state: 'requested', resourceId: 'editor', ackBy: b.at(120) } });
    const later = await ask(b, 'later', 'editor');
    expect(later).toMatchObject({ state: 'requested', blockedReason: 'resource-lock', holdDetail: { cause: 'directive-open' } });
    b.world.obs.set('editor', { present: false });
    const report = await b.c.sweep({});
    expect(report).toMatchObject({ directivesDone: 1, granted: 1 });
    expect((await b.c.directives({}))[0]).toMatchObject({ state: 'done', endedAt: b.at(0) });
  });

  it('nobody handles it: expired then escalated after ackBy, and the question carries the right options', async () => {
    const b = await make({ stop: true });
    await sync(b, def('editor'), def('protected', { userProtected: true }));
    await b.c.directRelease({ commandId: cid(), resourceId: 'editor', reason: 'lease-expired' });
    await b.c.directRelease({ commandId: cid(), resourceId: 'protected', reason: 'lease-expired' });
    b.clock.advance(119_000);
    expect((await b.c.sweep({})).directivesEscalated).toBe(0);
    b.clock.advance(2_000);
    expect((await b.c.sweep({})).directivesEscalated).toBe(2);
    const esc = await b.c.escalations({});
    expect(esc).toEqual([
      { directiveId: expect.any(String), resourceId: 'editor', subject: 'release:editor', options: ['user-brings-down', 'keep-as-is', 'plugin-forces-down'] },
      { directiveId: expect.any(String), resourceId: 'protected', subject: 'release:protected', options: ['user-brings-down', 'keep-as-is'] },
    ]);
    // Every state change is in the trace: requested, escalated (the table passes through expired inside one round)
    const names = (await b.c.traceOutbox({ afterSeq: 0, limit: 200 })).filter((r) => r.directiveId).map((r) => r.name);
    expect(names.filter((n) => n === 'resources.directive.escalated')).toHaveLength(2);
    // The system did not stop anything
    expect(b.world.stopCalls).toEqual([]);
  });

  it('no directive stays in requested forever: after ackBy every one is escalated, done or cancelled', async () => {
    const b = await make();
    await sync(b, def('r1'), def('r2'), def('r3'));
    for (const id of ['r1', 'r2', 'r3']) await b.c.directRelease({ commandId: cid(), resourceId: id, reason: 'test' });
    b.world.obs.set('r2', { present: false });
    const cancelled = (await b.c.directives({ resourceId: 'r3' }))[0]!;
    await b.c.cancelDirective({ commandId: cid(), directiveId: cancelled.id });
    b.clock.advance(121_000);
    await b.c.sweep({});
    expect((await b.c.directives({ state: 'requested' })).length).toBe(0);
    expect((await b.c.directives({})).map((d) => d.state).sort()).toEqual(['cancelled', 'done', 'escalated']);
  });

  it('while escalated nothing new is granted on the resource; the person bringing it down ends it', async () => {
    const b = await make();
    await sync(b, def('editor'));
    await b.c.directRelease({ commandId: cid(), resourceId: 'editor', reason: 'x' });
    b.clock.advance(130_000);
    await b.c.sweep({});
    const [esc] = await b.c.escalations({});
    await b.c.markQuestion({ commandId: cid(), directiveId: esc!.directiveId, questionId: 'q-1' });
    expect(await b.c.escalations({})).toEqual([]);
    const l = await ask(b, 'a', 'editor');
    expect(l).toMatchObject({ state: 'requested', blockedReason: 'resource-lock', holdDetail: { cause: 'directive-open' } });
    await b.c.sweep({});
    expect((await b.c.lease({ leaseId: l.id }))?.state).toBe('requested');
    b.world.obs.set('editor', { present: false });
    await b.c.sweep({});
    expect((await b.c.directives({}))[0]).toMatchObject({ state: 'done', questionId: 'q-1' });
    expect((await b.c.lease({ leaseId: l.id }))?.state).toBe('granted');
  });

  it('the answer "keep it as is" cancels the directive and frees the resource', async () => {
    const b = await make();
    await sync(b, def('editor'));
    await b.c.directRelease({ commandId: cid(), resourceId: 'editor', reason: 'x' });
    b.clock.advance(130_000);
    await b.c.sweep({});
    const d = (await b.c.directives({}))[0]!;
    expect((await b.c.cancelDirective({ commandId: cid(), directiveId: d.id })).directive?.state).toBe('cancelled');
    expect((await ask(b, 'a', 'editor')).state).toBe('granted');
  });

  it('a resource has at most one open directive', async () => {
    const b = await make();
    await sync(b, def('editor'));
    const one = await b.c.directRelease({ commandId: cid(), resourceId: 'editor', reason: 'a' });
    const two = await b.c.directRelease({ commandId: cid(), resourceId: 'editor', reason: 'b' });
    expect(two.reason).toBe('already-open');
    expect(two.directive?.id).toBe(one.directive?.id);
    expect(await b.c.directives({})).toHaveLength(1);
    expect((await b.c.directRelease({ commandId: cid(), resourceId: 'nope', reason: 'c' })).reason).toBe('unknown-resource');
  });

  it('a directive whose resource cannot be observed is not called done; it still escalates on time', async () => {
    const b = await make();
    await sync(b, def('editor'));
    b.world.failing.add('editor');
    await b.c.directRelease({ commandId: cid(), resourceId: 'editor', reason: 'x' });
    await b.c.sweep({});
    expect((await b.c.directives({}))[0]?.state).toBe('requested');
    b.clock.advance(130_000);
    await b.c.sweep({});
    expect((await b.c.directives({}))[0]?.state).toBe('escalated');
  });

  it('an expired lease of an outside holder whose resource is still up gets a directive; one whose resource is gone does not', async () => {
    const b = await make();
    await sync(b, def('up'), def('gone'));
    const a = await ask(b, 'a', 'up', { kind: 'external', ttlSec: 100 });
    const g = await ask(b, 'g', 'gone', { kind: 'external', ttlSec: 100 });
    await b.c.heartbeat({ leaseId: a.id, caller: { sessionId: a.holder } });
    await b.c.heartbeat({ leaseId: g.id, caller: { sessionId: g.holder } });
    b.world.obs.set('gone', { present: false });
    b.clock.advance(101_000);
    await b.c.sweep({});
    const ds = await b.c.directives({});
    // M5: both expiries opened a directive in the same step as the expiry; the one whose resource is confirmed gone was closed as done.
    expect(ds).toHaveLength(2);
    expect(ds.find((d) => d.resourceId === 'up')).toMatchObject({ reason: 'lease-expired', leaseId: a.id, state: 'requested' });
    expect(ds.find((d) => d.resourceId === 'gone')).toMatchObject({ leaseId: g.id, state: 'done' });
    expect((await b.c.lease({ leaseId: a.id }))?.reclaim).toBe('none');
  });

  it('a lease view carries dueAt, the one derived end of the lease (#2089 U1)', async () => {
    const b = await make();
    await sync(b, def('up'));
    const a = await ask(b, 'a', 'up', { kind: 'external', etaMin: 60 });
    const v = await b.c.lease({ leaseId: a.id });
    expect(v?.dueAt).not.toBeNull();
    expect(v?.dueAt).toBe(v?.expiresAt ?? new Date(Date.parse(v!.grantedAt!) + 60 * 60_000).toISOString());
  });

  it('machines carry the liveness state of a granted lease from the stored observation (#2089 L3)', async () => {
    const b = await make();
    await sync(b, def('up'), def('gone'), def('lost'));
    const a = await ask(b, 'a', 'up', { kind: 'external', etaMin: 600 });
    await ask(b, 'g', 'gone', { kind: 'external', etaMin: 600 });
    await ask(b, 'l', 'lost', { kind: 'external', etaMin: 600 });
    b.world.obs.set('gone', { present: false });
    b.world.obs.set('lost', { present: false, available: false, busyReason: 'unreachable' });
    await b.c.sweep({});
    const of = async () => new Map((await b.c.machines({})).flatMap((m) => m.held).map((l) => [l.resourceId, l.liveness]));
    // A present process with no evidence of use is unknown (never idle); absent is gone; unreachable is not absent (M6).
    expect(await of()).toEqual(new Map([['up', 'unknown'], ['gone', 'gone'], ['lost', 'unknown']]));
    await b.c.heartbeat({ leaseId: a.id, caller: { sessionId: a.holder } });
    expect((await of()).get('up')).toBe('alive');
  });

  it('an observation made before the grant says nothing about the holder: unknown, not gone (#2089 L3)', async () => {
    const b = await make();
    await sync(b, def('r'));
    b.world.obs.set('r', { present: false });
    await b.c.sweep({});
    b.clock.advance(60_000);
    b.world.failing.add('r');
    await ask(b, 'a', 'r', { kind: 'external', etaMin: 600 });
    const of = async () => (await b.c.machines({})).flatMap((m) => m.held).find((l) => l.resourceId === 'r')?.liveness;
    expect(await of()).toBe('unknown');
    b.world.failing.delete('r');
    await b.c.sweep({});
    expect(await of()).toBe('gone');
  });

  it('M6: a resource that answers present=false because it is unreachable is not confirmed gone; its directive stays open', async () => {
    const b = await make();
    await sync(b, def('up'));
    const a = await ask(b, 'a', 'up', { kind: 'external', ttlSec: 100 });
    await b.c.heartbeat({ leaseId: a.id, caller: { sessionId: a.holder } });
    b.world.obs.set('up', { present: false, available: false, busyReason: 'unreachable' });
    b.clock.advance(101_000);
    await b.c.sweep({});
    expect((await b.c.directives({}))[0]).toMatchObject({ resourceId: 'up', leaseId: a.id, state: 'requested' });
    // and a later round does not close it either
    await b.c.sweep({});
    expect((await b.c.directives({}))[0]?.state).toBe('requested');
  });

  it('never stops a process by any path, including for a protected resource', async () => {
    const b = await make({ stop: true });
    await sync(b, def('editor', { userProtected: true }));
    const l = await ask(b, 'a', 'editor', { kind: 'external', ttlSec: 60 });
    await b.c.heartbeat({ leaseId: l.id, caller: { sessionId: l.holder } });
    b.clock.advance(61_000);
    await b.c.sweep({});
    b.clock.advance(130_000);
    await b.c.sweep({});
    expect((await b.c.directives({}))[0]?.state).toBe('escalated');
    expect(b.world.stopCalls).toEqual([]);
  });
});

describe('health signal resources.lease_overrun', () => {
  it('is ok with nothing late, warns for a lease past its end, turns critical when it stays', async () => {
    const b = await make({ options: { overrunGraceSec: 60 } });
    await sync(b, def('editor'));
    const l = await ask(b, 'a', 'editor', { ttlSec: 100 });
    await b.c.heartbeat({ leaseId: l.id });
    expect((await b.c.healthSignals({}))[0]).toMatchObject({ name: 'resources.lease_overrun', level: 'ok', value: 0 });
    // past its end, but inside the grace period
    expect((await b.c.healthSignals({ now: b.at(130) }))[0]?.level).toBe('ok');
    // still granted well past its end (nobody swept)
    expect((await b.c.healthSignals({ now: b.at(200) }))[0]).toMatchObject({ level: 'warn', value: 1 });
    expect((await b.c.healthSignals({ now: b.at(100 + 61 * 10 + 1) }))[0]?.level).toBe('critical');
  });

  it('an expired run lease whose reclaim nobody confirmed counts until it is confirmed', async () => {
    const b = await make({ options: { overrunGraceSec: 60 } });
    await sync(b, def('editor'));
    const l = await ask(b, 'a', 'editor', { ttlSec: 100 });
    await b.c.heartbeat({ leaseId: l.id });
    b.clock.advance(101_000);
    await b.c.sweep({});
    expect((await b.c.healthSignals({ now: b.at(101 + 30) }))[0]?.value).toBe(0);
    expect((await b.c.healthSignals({ now: b.at(101 + 90) }))[0]).toMatchObject({ level: 'warn', value: 1 });
    await b.c.confirmReclaim({ commandId: cid(), leaseId: l.id });
    expect((await b.c.healthSignals({ now: b.at(101 + 90) }))[0]).toMatchObject({ level: 'ok', value: 0 });
  });
});

describe('attribution of remote runs (data model)', () => {
  it('records the run and the machine that hold a lease, and finds leases by machine', async () => {
    const b = await make();
    await sync(b, def('editor'), def('other'));
    const l = await ask(b, 'a', 'editor');
    await ask(b, 'b', 'other');
    const r = await b.c.attribute({ commandId: cid(), leaseId: l.id, runId: 'run-77', host: 'pc-render' });
    expect(r.lease).toMatchObject({ runId: 'run-77', host: 'pc-render' });
    expect((await b.c.leases({ host: 'pc-render' })).map((x) => x.id)).toEqual([l.id]);
  });
});

describe('replay', () => {
  it('every command replays to the same answer without a second write', async () => {
    const b = await make();
    await sync(b, def('editor'));
    const c1 = { commandId: 'fixed-1', requestKey: 'k', holder: { key: 'k', taskId: null, kind: 'run' as const, runId: null }, needs: [{ resource: 'editor', mode: 'exclusive' as const }], priority: 0 };
    const first = await b.c.request(c1);
    expect(await b.c.request(c1)).toEqual(first);
    const d1 = await b.c.directRelease({ commandId: 'fixed-2', resourceId: 'editor', reason: 'x' });
    expect(await b.c.directRelease({ commandId: 'fixed-2', resourceId: 'editor', reason: 'x' })).toEqual(d1);
    expect(await b.c.directives({})).toHaveLength(1);
  });
});
