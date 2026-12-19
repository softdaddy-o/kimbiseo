// The case tables of grant-decisions.md (unit RG1a) that are pure decisions. Each test name starts with its case id.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  HOLD_CLASS,
  READ_ROLE,
  RESERVE_CAP_MINUTES,
  admit,
  approvalWaitOver,
  decideAccess,
  decideRelease,
  releaseNextOf,
  confirmedAbsent,
  livenessFromObservation,
  livenessState,
  decideRepeat,
  evaluateRequest,
  headBlocksFollower,
  holdClass,
  HOLD_PRIORITY,
  holdEventNeeded,
  modesCompatible,
  needsApproval,
  notStarted,
  pathsOverlap,
  queueOrder,
  reclaimDecision,
  requestReply,
  startByMs,
  unknownInput,
  validateRequest,
  yieldIgnored,
} from '@kimbiseo/resources';
import type { AccessMode, EvaluationInput, HoldReason, ReclaimInput, RequestFields } from '@kimbiseo/resources';
import type { LivenessReading } from '@kimbiseo/contracts';

const MIN = 60_000;
const access = (path: string, mode: AccessMode, held: Array<{ path: string; mode: AccessMode }>, capacity = 1, readCapacity = 8) => decideAccess({ path, mode, held, capacity, readCapacity });

describe('G4: no decision reads text', () => {
  const root = new URL('../src/', import.meta.url);
  for (const file of ['decisions.ts', 'grant.ts']) {
    it(`${file} matches no text`, () => {
      const code = readFileSync(new URL(file, root), 'utf8')
        .split('\n')
        .filter((l) => !l.trim().startsWith('//') && !l.trim().startsWith('*') && !l.trim().startsWith('/*'))
        .join('\n');
      for (const banned of ['RegExp', '.match(', '.matchAll(', '.test(', '.search(', '.replace(', '.replaceAll(', 'toLowerCase', 'toUpperCase', '.startsWith(', '.endsWith(', '.localeCompare(', '.includes(']) {
        expect(code.includes(banned), `${file} uses ${banned}`).toBe(false);
      }
      expect(/\/[^/\s][^/\n]*\/[gimsuy]*\.(test|exec)\(|=~/.test(code)).toBe(false);
    });
  }
});

describe('R1 entry validation', () => {
  const ok: RequestFields = { requestId: 'r1', workItem: 'w1', sessionId: 's1', kind: 'build', resources: [{ path: 'm.p', mode: 'write' }], etaMin: 30, priority: 0, need: { memGiB: 0, diskGiB: 0 } };
  const kinds = new Set(['build', 'gate']);
  it('R1-a: eta 0 and an unknown mode: refused, the errors name both fields', () => {
    const errors = validateRequest({ ...ok, etaMin: 0, resources: [{ path: 'm.p', mode: 'delete' }] }, kinds);
    expect(errors).toEqual([
      { field: 'etaMin', code: 'below-minimum' },
      { field: 'resources.0.mode', code: 'bad-mode' },
    ]);
  });
  it('R1-b: the note is not an input: the check takes no note and a valid request has no errors', () => {
    expect(validateRequest(ok, kinds)).toEqual([]);
    expect('note' in ok).toBe(false);
  });
  it('R1-c: no resources and an unknown kind: error on kind', () => {
    expect(validateRequest({ ...ok, kind: 'other', resources: [] }, kinds)).toEqual([{ field: 'kind', code: 'required' }]);
  });
});

describe('R2 queue order and head-of-line policy', () => {
  const q = (id: string, priority: number, requestedAt: string) => ({ id, priority, requestedAt });
  it('R2-d: equal priority orders by the earlier request, then by id', () => {
    const order = queueOrder([q('b', 1, '2030-01-01T00:00:00Z'), q('a', 1, '2030-01-01T00:00:00Z'), q('c', 1, '2029-12-31T00:00:00Z')]).map((x) => x.id);
    expect(order).toEqual(['c', 'a', 'b']);
  });
  it('R2-e: priority decides before time, and a long wait changes nothing', () => {
    const order = queueOrder([q('low', 0, '2020-01-01T00:00:00Z'), q('high', 5, '2030-01-01T00:00:00Z')]).map((x) => x.id);
    expect(order).toEqual(['high', 'low']);
  });
  it('R2-a: a head held for workspace-behind does not block a request that wants other resources', () => {
    expect(headBlocksFollower({ reason: 'workspace-behind', heldMinutes: 5 }, false)).toBe(false);
    expect(headBlocksFollower({ reason: 'workspace-behind', heldMinutes: 5 }, true)).toBe(true);
  });
  it('R2-b: a head held for needs-approval never blocks a follower', () => {
    expect(headBlocksFollower({ reason: 'needs-approval', heldMinutes: 1 }, true)).toBe(false);
  });
  it('R2-c: a reserving head stops reserving after the cap', () => {
    expect(headBlocksFollower({ reason: 'resource-lock', heldMinutes: RESERVE_CAP_MINUTES - 1 }, true)).toBe(true);
    expect(headBlocksFollower({ reason: 'resource-lock', heldMinutes: RESERVE_CAP_MINUTES + 1 }, true)).toBe(false);
    expect(headBlocksFollower({ reason: 'resource-lock', heldMinutes: 10 }, true, 5)).toBe(false);
  });
  it('every hold reason has the class of the table', () => {
    const expected: Record<HoldReason, string> = {
      'resource-lock': 'reserving',
      capacity: 'reserving',
      'window-closed': 'reserving',
      'capacity-memory': 'reserving',
      'capacity-disk': 'reserving',
      'workspace-behind': 'reserving',
      'prepare-pending': 'reserving',
      'presence-unknown': 'reserving',
      'needs-approval': 'non-reserving',
      queue: 'behind',
    };
    expect(Object.keys(HOLD_CLASS).sort()).toEqual(Object.keys(expected).sort());
    for (const [reason, cls] of Object.entries(expected)) expect(holdClass(reason as HoldReason), reason).toBe(cls);
  });
});

describe('G9 progress and the order of hold reasons', () => {
  const free: EvaluationInput = { needsApproval: false, windowOpen: true, presenceUnknown: false, workspace: 'ok', prepare: 'done', access: { ok: true }, admission: { ok: true }, reservedByHead: false };
  const reasonOf = (e: ReturnType<typeof evaluateRequest>) => (e.grant ? null : e.reason);
  // One input that raises each reason alone.
  const alone: Record<HoldReason, Partial<EvaluationInput>> = {
    'needs-approval': { needsApproval: true },
    'window-closed': { windowOpen: false },
    'presence-unknown': { presenceUnknown: true },
    'workspace-behind': { workspace: 'behind' },
    'prepare-pending': { prepare: 'pending' },
    'resource-lock': { access: { ok: false, reason: 'resource-lock' } },
    capacity: { access: { ok: false, reason: 'capacity' } },
    'capacity-disk': { admission: { ok: false, reason: 'capacity-disk' } },
    'capacity-memory': { admission: { ok: false, reason: 'capacity-memory' } },
    queue: { reservedByHead: true },
  };
  it('R2-f: a free resource and one waiting request: granted', () => {
    expect(evaluateRequest(free)).toEqual({ grant: true });
  });
  it('R2-g: every hold reason of the closed set is returned alone by one input, and nothing else is', () => {
    expect(Object.keys(alone).sort()).toEqual([...HOLD_PRIORITY].sort());
    expect(Object.keys(alone).sort()).toEqual(Object.keys(HOLD_CLASS).sort());
    for (const reason of HOLD_PRIORITY) expect(reasonOf(evaluateRequest({ ...free, ...alone[reason] })), reason).toBe(reason);
  });
  it('unknown reads keep their reason and carry the detail unknown', () => {
    expect(evaluateRequest({ ...free, presenceUnknown: true })).toEqual({ grant: false, reason: 'presence-unknown', detail: { unknown: true } });
    expect(evaluateRequest({ ...free, workspace: 'unknown' })).toEqual({ grant: false, reason: 'workspace-behind', detail: { unknown: true } });
    expect(evaluateRequest({ ...free, prepare: 'unknown' })).toEqual({ grant: false, reason: 'prepare-pending', detail: { unknown: true } });
    expect(evaluateRequest({ ...free, admission: { ok: false, reason: 'capacity-disk', detail: { unknown: true } } })).toEqual({ grant: false, reason: 'capacity-disk', detail: { unknown: true } });
  });
  it('R2-i: when all reasons hold at once the first of the priority list wins, and removing the winner exposes the next one in order', () => {
    // `resource-lock` and `capacity` share the access decision, which reports the lock first (R3); `capacity-disk` and `capacity-memory` share the
    // admission decision, which reports disk first (R4). Those pairs are checked in R2-j and R3.
    const order = HOLD_PRIORITY.filter((r) => r !== 'capacity-memory' && r !== 'capacity');
    const raised = (from: number): EvaluationInput => order.slice(from).reduce<EvaluationInput>((acc, r) => ({ ...acc, ...alone[r] }), { ...free });
    order.forEach((reason, n) => expect(reasonOf(evaluateRequest(raised(n))), reason).toBe(reason));
    expect(reasonOf(evaluateRequest(raised(order.length)))).toBeNull();
  });
  it('R2-j: presence unknown and capacity at once: presence-unknown; capacity and queue at once: capacity; disk and memory short: disk', () => {
    expect(reasonOf(evaluateRequest({ ...free, ...alone['presence-unknown'], ...alone.capacity }))).toBe('presence-unknown');
    expect(reasonOf(evaluateRequest({ ...free, ...alone.capacity, ...alone.queue }))).toBe('capacity');
    const both = admit({ readOnly: false, need: { memGiB: 8, diskGiB: 30 }, free: { memGiB: 4, diskGiB: 20 }, minimum: { memGiB: 4, diskGiB: 25 } });
    expect(reasonOf(evaluateRequest({ ...free, admission: both }))).toBe('capacity-disk');
  });
  it('R2-h: a request ended by a table row holds nothing: the decision reads only the leases granted now', () => {
    expect(access('m.p', 'write', [], 1)).toEqual({ ok: true });
  });
});

describe('R3 access: modes and capacity', () => {
  it('paths overlap when equal or ancestor and descendant, not when only a prefix of a name', () => {
    expect(pathsOverlap('m.p.content', 'm.p.content')).toBe(true);
    expect(pathsOverlap('m', 'm.p.binaries')).toBe(true);
    expect(pathsOverlap('m.p.binaries', 'm')).toBe(true);
    expect(pathsOverlap('m.p', 'm.pp')).toBe(false);
  });
  it('only exclusive is incompatible with another mode', () => {
    expect(modesCompatible('read', 'read')).toBe(true);
    expect(modesCompatible('read', 'write')).toBe(true);
    expect(modesCompatible('write', 'write')).toBe(true);
    for (const m of ['read', 'write', 'exclusive'] as const) {
      expect(modesCompatible('exclusive', m)).toBe(false);
      expect(modesCompatible(m, 'exclusive')).toBe(false);
    }
  });
  it('R3-a: read while another holds read, readCapacity 4: granted', () => {
    expect(access('m.p.content', 'read', [{ path: 'm.p.content', mode: 'read' }], 1, 4)).toEqual({ ok: true });
  });
  it('R3-b: read and write on one path are both granted', () => {
    expect(access('m.p.content', 'write', [{ path: 'm.p.content', mode: 'read' }])).toEqual({ ok: true });
    expect(access('m.p.content', 'read', [{ path: 'm.p.content', mode: 'write' }])).toEqual({ ok: true });
  });
  it('R3-c: write while a write is held, capacity 1: waits capacity', () => {
    expect(access('m.p.content', 'write', [{ path: 'm.p.content', mode: 'write' }], 1)).toEqual({ ok: false, reason: 'capacity' });
  });
  it('R3-d: capacity 2: two granted, the third waits capacity', () => {
    const held: Array<{ path: string; mode: AccessMode }> = [];
    expect(access('app', 'write', held, 2)).toEqual({ ok: true });
    held.push({ path: 'app', mode: 'write' });
    expect(access('app', 'write', held, 2)).toEqual({ ok: true });
    held.push({ path: 'app', mode: 'write' });
    expect(access('app', 'write', held, 2)).toEqual({ ok: false, reason: 'capacity' });
  });
  it('R3-e: exclusive on m while a write is held on m.p.binaries: resource-lock', () => {
    expect(access('m', 'exclusive', [{ path: 'm.p.binaries', mode: 'write' }])).toEqual({ ok: false, reason: 'resource-lock' });
  });
  it('R3-f: read on m.p.binaries while exclusive is held on m: resource-lock', () => {
    expect(access('m.p.binaries', 'read', [{ path: 'm', mode: 'exclusive' }])).toEqual({ ok: false, reason: 'resource-lock' });
  });
  it('R3-g: readCapacity 2: two granted, the third waits capacity', () => {
    const held = [{ path: 'r', mode: 'read' as const }];
    expect(access('r', 'read', held, 1, 2)).toEqual({ ok: true });
    held.push({ path: 'r', mode: 'read' });
    expect(access('r', 'read', held, 1, 2)).toEqual({ ok: false, reason: 'capacity' });
  });
  it('a lock and a count limit at once: the lock is reported', () => {
    expect(access('m', 'exclusive', [{ path: 'm', mode: 'write' }, { path: 'm', mode: 'write' }], 2)).toEqual({ ok: false, reason: 'resource-lock' });
    expect(access('m', 'write', [{ path: 'm', mode: 'exclusive' }, { path: 'm', mode: 'write' }], 1)).toEqual({ ok: false, reason: 'resource-lock' });
  });
  it('R3-h: a lease on another branch of the tree does not conflict', () => {
    expect(access('m.p.content', 'exclusive', [{ path: 'n.p.content', mode: 'write' }])).toEqual({ ok: true });
  });
  it('write limits and read limits are separate: many readers do not use up the writers', () => {
    const readers = Array.from({ length: 8 }, () => ({ path: 'r', mode: 'read' as const }));
    expect(access('r', 'write', readers, 1, 8)).toEqual({ ok: true });
  });
});

describe('R4 admission against the declared need', () => {
  const minimum = { memGiB: 4, diskGiB: 25 };
  const base = { readOnly: false, need: { memGiB: 0, diskGiB: 0 }, free: { memGiB: 32, diskGiB: 16 }, minimum };
  it('R4-a: free disk 16 against a minimum of 25 holds a write request', () => {
    expect(admit(base)).toEqual({ ok: false, reason: 'capacity-disk' });
  });
  it('R4-b: the same machine passes a read-only request', () => {
    expect(admit({ ...base, readOnly: true })).toEqual({ ok: true });
  });
  it('R4-c: the declared need counts: free 40, minimum 25: need 20 holds, need 10 passes', () => {
    expect(admit({ ...base, free: { memGiB: 32, diskGiB: 40 }, need: { memGiB: 0, diskGiB: 20 } }).ok).toBe(false);
    expect(admit({ ...base, free: { memGiB: 32, diskGiB: 40 }, need: { memGiB: 0, diskGiB: 10 } }).ok).toBe(true);
  });
  it('R4-d: memory unreadable with a declared memory need: hold, detail unknown', () => {
    expect(admit({ ...base, free: { memGiB: null, diskGiB: 100 }, need: { memGiB: 8, diskGiB: 0 } })).toEqual({ ok: false, reason: 'capacity-memory', detail: { unknown: true } });
  });
  it('R4-e: memory unreadable without a memory need: granted', () => {
    expect(admit({ ...base, free: { memGiB: null, diskGiB: 100 } })).toEqual({ ok: true });
  });
  it('memory below the minimum after the declared use holds', () => {
    expect(admit({ ...base, free: { memGiB: 8, diskGiB: 100 }, need: { memGiB: 6, diskGiB: 0 } })).toEqual({ ok: false, reason: 'capacity-memory' });
  });
});

describe('R5 inputs that cannot be read', () => {
  it('R5-a: presence unreadable holds with presence-unknown', () => {
    expect(unknownInput('presence', true)).toEqual({ effect: 'hold', reason: 'presence-unknown', detail: { unknown: true } });
  });
  it('R5-b: memory unreadable and no memory need: granted', () => {
    expect(unknownInput('memory', false)).toEqual({ effect: 'grant' });
  });
  it('R5-c: an act read that fails causes no act', () => {
    for (const k of ['liveness', 'activity', 'ownership', 'occupancy'] as const) expect(unknownInput(k, true), k).toEqual({ effect: 'no-act' });
  });
  it('R5-d: disk unreadable and the request is read-only: granted (it does not depend on disk)', () => {
    expect(unknownInput('disk', false)).toEqual({ effect: 'grant' });
  });
  it('R5-e: disk unreadable and the request depends on it: hold, detail unknown', () => {
    expect(unknownInput('disk', true)).toEqual({ effect: 'hold', reason: 'capacity-disk', detail: { unknown: true } });
  });
  it('R5-f: the resource own observation fails: granted with a trace', () => {
    expect(unknownInput('resource-observe', true)).toEqual({ effect: 'grant-with-trace' });
  });
  it('every grant read has a hold reason of the closed set', () => {
    for (const [kind, r] of Object.entries(READ_ROLE)) if (r.role === 'grant') expect(r.reason && HOLD_CLASS[r.reason], kind).toBe('reserving');
  });
});

describe('R7 approvals', () => {
  it('R7-a: irreversible with no approval holds; R7-b: with an approval of its scope it does not', () => {
    expect(needsApproval({ irreversible: true, touchesOrphan: false, approvalScopes: [] })).toBe(true);
    expect(needsApproval({ irreversible: true, touchesOrphan: false, approvalScopes: ['irreversible'] })).toBe(false);
  });
  it('an approval of another scope does not cover the attribute; no attribute needs none', () => {
    expect(needsApproval({ irreversible: true, touchesOrphan: true, approvalScopes: ['irreversible'] })).toBe(true);
    expect(needsApproval({ irreversible: false, touchesOrphan: false, approvalScopes: [] })).toBe(false);
  });
  it('R7-c: the approval wait ends after approvalWaitMin', () => {
    expect(approvalWaitOver(59, 60)).toBe(false);
    expect(approvalWaitOver(60, 60)).toBe(true);
  });
});

describe('R8 from grant to first use', () => {
  const t0 = Date.parse('2030-01-01T00:00:00Z');
  it('R8-a: granted, startWithinMin 5, no heartbeat by 5 minutes: not started', () => {
    expect(notStarted({ nowMs: t0 + 5 * MIN, startByMs: startByMs(t0, 5), startedAtMs: null })).toBe(true);
  });
  it('R8-b: with a heartbeat at minute 3 it is not revoked', () => {
    expect(notStarted({ nowMs: t0 + 5 * MIN, startByMs: startByMs(t0, 5), startedAtMs: t0 + 3 * MIN })).toBe(false);
  });
  it('R8-c: startWithinMin null: never revoked for not starting', () => {
    expect(startByMs(t0, null)).toBeNull();
    expect(notStarted({ nowMs: t0 + 999 * MIN, startByMs: null, startedAtMs: null })).toBe(false);
  });
});

describe('R9 requests: repeat and reply', () => {
  const res = [{ path: 'm.p', mode: 'write' }];
  it('R9-d: repeat of an open id with another mode: request-conflict', () => {
    expect(decideRepeat({ open: true, kind: 'build', resources: res }, { kind: 'build', resources: [{ path: 'm.p', mode: 'exclusive' }] })).toEqual({ ok: false, reason: 'request-conflict' });
  });
  it('R9-e: repeat of a closed id: request-closed', () => {
    expect(decideRepeat({ open: false, kind: 'build', resources: res }, { kind: 'build', resources: res })).toEqual({ ok: false, reason: 'request-closed' });
  });
  it('a repeat with the same content is a no-op, whatever the order of the resources', () => {
    const two = [{ path: 'a', mode: 'read' }, { path: 'b', mode: 'write' }];
    expect(decideRepeat({ open: true, kind: 'build', resources: two }, { kind: 'build', resources: [...two].reverse() })).toEqual({ ok: true, noop: true });
  });
  it('R9-f: a reply always has a wait reason, a rank and the next evaluation time', () => {
    expect(requestReply({ holdReason: 'resource-lock', rank: 3, nowMs: Date.parse('2030-01-01T00:00:00Z'), roundSec: 30 })).toEqual({ waitReason: 'resource-lock', rank: 3, nextEvaluationAt: '2030-01-01T00:00:30.000Z' });
    expect(requestReply({ holdReason: null, rank: 1, nowMs: 0, roundSec: 30 }).waitReason).toBe('none');
  });
});

describe('R11 reclaim', () => {
  const now = Date.parse('2030-01-01T12:00:00Z');
  const base: ReclaimInput = {
    nowMs: now,
    grantedAtMs: now - 120 * MIN,
    etaMin: 60,
    liveness: 'idle',
    kind: 'normal',
    reclaimMode: 'on' as const,
    phase: 'idle',
    jobOpen: false,
    machineHasUserLease: false,
  };
  it('R11-a: past eta, no evidence for 40 minutes: reclaimed, inactive', () => {
    expect(reclaimDecision(base)).toEqual({ action: 'reclaim', endReason: 'inactive' });
  });
  it('R11-b: past eta, heartbeat 10 minutes ago: not reclaimed', () => {
    expect(reclaimDecision({ ...base, liveness: 'alive' })).toEqual({ action: 'none', why: 'active' });
  });
  it('R11-c: before the eta nothing happens, however quiet', () => {
    expect(reclaimDecision({ ...base, etaMin: 300 })).toEqual({ action: 'none', why: 'not-overdue' });
  });
  it('R11-d: phase critical protects the lease', () => {
    expect(reclaimDecision({ ...base, phase: 'critical' })).toEqual({ action: 'none', why: 'protected' });
  });
  it('R11-e: an open external job protects the lease', () => {
    expect(reclaimDecision({ ...base, jobOpen: true })).toEqual({ action: 'none', why: 'protected' });
  });
  it('R11-f: evidence that cannot be read: no reclaim, round unknown', () => {
    expect(reclaimDecision({ ...base, liveness: 'unknown' })).toEqual({ action: 'none', why: 'unknown' });
  });
  it('R11-h: a holder confirmed gone is reclaimed like an idle one (the keepalive rule is in livenessState)', () => {
    expect(reclaimDecision({ ...base, liveness: 'gone' })).toEqual({ action: 'reclaim', endReason: 'inactive' });
  });
  it('R11-g: fasttrack, user, service leases and resources that are not reclaimable are never reclaimed', () => {
    for (const kind of ['fasttrack', 'user', 'service'] as const) expect(reclaimDecision({ ...base, kind }), kind).toEqual({ action: 'none', why: 'exempt' });
    expect(reclaimDecision({ ...base, reclaimMode: 'off' as const })).toEqual({ action: 'none', why: 'exempt' });
    expect(reclaimDecision({ ...base, reclaimMode: 'warn' as const, liveness: 'gone' })).toEqual({ action: 'reclaim', endReason: 'inactive' }); // the caller decides what warn does with it
  });
  it('R11-h: a user lease on the machine stops every reclaim there', () => {
    expect(reclaimDecision({ ...base, machineHasUserLease: true })).toEqual({ action: 'none', why: 'user-lease' });
  });
});

describe('R12 release', () => {
  const lease = { requestId: 'r1', owner: 's1', actors: ['s9'] };
  it('R12-a: the owner with a free contract releases', () => {
    expect(decideRelease({ caller: { requestId: 'r1', sessionId: 's1' }, lease, contractProtection: 'free' })).toEqual({ ok: true });
  });
  it('R10-a: an actor releases', () => {
    expect(decideRelease({ caller: { requestId: 'r1', sessionId: 's9' }, lease, contractProtection: 'free' })).toEqual({ ok: true });
  });
  it('R12-b and R10-b: a session that is neither owner nor actor is refused not-holder', () => {
    expect(decideRelease({ caller: { requestId: 'r1', sessionId: 's2' }, lease, contractProtection: 'free' })).toEqual({ ok: false, reason: 'not-holder' });
  });
  it('another request id is a tuple mismatch', () => {
    expect(decideRelease({ caller: { requestId: 'r2', sessionId: 's1' }, lease, contractProtection: 'free' })).toEqual({ ok: false, reason: 'tuple-mismatch' });
  });
  it('R12-d: contract protection needed or unreadable refuses', () => {
    expect(decideRelease({ caller: { requestId: 'r1', sessionId: 's1' }, lease, contractProtection: 'needed' })).toEqual({ ok: false, reason: 'contract-needs-lease' });
    expect(decideRelease({ caller: { requestId: 'r1', sessionId: 's1' }, lease, contractProtection: 'unreadable' })).toEqual({ ok: false, reason: 'contract-needs-lease' });
  });
  it('R12-f: what a refused caller can do next is data: pass free, ask the holder, or leave a run-owned lease to its run', () => {
    expect(releaseNextOf('contract-needs-lease', 'external', 's1')).toEqual({ kind: 'pass-contract-protection', value: 'free' });
    expect(releaseNextOf('not-holder', 'external', 's1')).toEqual({ kind: 'ask-holder', holder: 's1' });
    expect(releaseNextOf('not-holder', 'run', 'run-7')).toEqual({ kind: 'run-owns-lease', run: 'run-7' });
    expect(releaseNextOf('tuple-mismatch', 'external', 's1')).toBeNull();
  });
  it('R12-e: a second release answers already-released, and only for a holder', () => {
    expect(decideRelease({ caller: { requestId: 'r1', sessionId: 's1' }, lease, contractProtection: 'free', alreadyReleased: true })).toEqual({ ok: true, alreadyReleased: true });
    expect(decideRelease({ caller: { requestId: 'r1', sessionId: 's2' }, lease, contractProtection: 'free', alreadyReleased: true }).ok).toBe(false);
  });
});

describe('R13 and R14', () => {
  it('R13-b: a yield with no release for 30 minutes raises the ignored-yield signal; a release clears it', () => {
    expect(yieldIgnored(0, 29 * MIN, false)).toBe(false);
    expect(yieldIgnored(0, 30 * MIN, false)).toBe(true);
    expect(yieldIgnored(0, 90 * MIN, true)).toBe(false);
    expect(yieldIgnored(0, 10 * MIN, false, 5)).toBe(true);
  });
  it('R14-c and R14-d: a hold event only when the reason code changes', () => {
    expect(holdEventNeeded('capacity-disk', 'capacity-disk')).toBe(false);
    expect(holdEventNeeded('capacity-disk', 'resource-lock')).toBe(true);
    expect(holdEventNeeded(null, 'queue')).toBe(true);
    expect(holdEventNeeded('queue', null)).toBe(true);
  });
});

describe('liveness (resource-liveness.md, #2089 L1)', () => {
  const NOW = Date.parse('2026-12-18T12:00:00.000Z');
  const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
  const reading = (o: Partial<LivenessReading>): LivenessReading => ({ process: 'present', useReadable: true, lastUseAt: null, signals: [], ...o });
  const st = (r: LivenessReading, o: Partial<Parameters<typeof livenessState>[1]> = {}) => livenessState(r, { nowMs: NOW, quietMin: 5, heartbeatMs: null, grantedAtMs: NOW - 60 * 60_000, ...o });

  it('absent is gone, but gone against a fresh keepalive is unknown (the two disagree, nothing ends)', () => {
    expect(st(reading({ process: 'absent' }))).toBe('gone');
    expect(st(reading({ process: 'absent' }), { heartbeatMs: NOW - 60_000 })).toBe('unknown');
  });
  it('a holder expected to keep the grant alive: silence with nothing unreadable is idle; a signal that could not be read is unknown', () => {
    expect(st(reading({ useReadable: false }), { keepaliveExpected: true })).toBe('idle');
    expect(st(reading({ useReadable: false, signals: [{ name: 'p', readable: false, at: null, kind: 'proxy' }] }), { keepaliveExpected: true })).toBe('unknown');
  });
  it('the table: unreadable is unknown, present is alive or idle by the newest use', () => {
    expect(st(reading({ process: 'unreadable' }))).toBe('unknown');
    expect(st(reading({ lastUseAt: ago(2) }))).toBe('alive');
    expect(st(reading({ lastUseAt: ago(30) }))).toBe('idle');
  });
  it('present with no readable use is unknown, never idle; a keepalive in the window makes it alive', () => {
    expect(st(reading({ useReadable: false }))).toBe('unknown');
    expect(st(reading({ useReadable: false, lastUseAt: null }), { heartbeatMs: NOW - 60_000 })).toBe('alive');
    expect(st(reading({ useReadable: false }), { heartbeatMs: NOW - 30 * 60_000 })).toBe('unknown');
  });
  it('a lease granted inside the quiet window is alive (just started); a keepalive newer than old use wins', () => {
    expect(st(reading({ lastUseAt: ago(30) }), { grantedAtMs: NOW - 60_000 })).toBe('alive');
    expect(st(reading({ lastUseAt: ago(30) }), { heartbeatMs: NOW - 60_000 })).toBe('alive');
  });
  it('the window is the resource quietMin', () => {
    expect(st(reading({ lastUseAt: ago(8) }), { quietMin: 10 })).toBe('alive');
    expect(st(reading({ lastUseAt: ago(8) }), { quietMin: 5 })).toBe('idle');
  });
  it('livenessFromObservation: a failed read and an unreachable machine are unreadable, a plain present=false is absent', () => {
    expect(livenessFromObservation(null).process).toBe('unreadable');
    expect(livenessFromObservation({ present: false, busyReason: 'unreachable' }).process).toBe('unreadable');
    expect(livenessFromObservation({ present: false }).process).toBe('absent');
    expect(confirmedAbsent({ present: false })).toBe(true);
    expect(confirmedAbsent({ present: false, busyReason: 'unreachable' })).toBe(false);
    expect(confirmedAbsent(null)).toBe(false);
    expect(confirmedAbsent({ present: true })).toBe(false);
  });
  it('livenessFromObservation reads only the activity of the lease own processes (same pid and start time); no record means all', () => {
    const born = '2026-12-18T09:00:00.000Z';
    const obs = { present: true, activity: [{ pid: 1, bornAt: born, lastAt: ago(1) }, { pid: 2, bornAt: born, lastAt: ago(40) }, { pid: 3, bornAt: born, lastAt: null }] };
    expect(livenessFromObservation(obs, [{ pid: 2, bornAt: born }])).toMatchObject({ process: 'present', useReadable: true, lastUseAt: ago(40) });
    // a recycled pid (later start time) is not the lease's process
    expect(livenessFromObservation(obs, [{ pid: 2, bornAt: '2026-12-18T11:00:00.000Z' }]).useReadable).toBe(false);
    expect(livenessFromObservation(obs, [{ pid: 3, bornAt: born }])).toMatchObject({ useReadable: false, lastUseAt: null });
    // no process record: no activity counts (D6), the process presence still does
    expect(livenessFromObservation(obs)).toMatchObject({ process: 'present', useReadable: false, lastUseAt: null });
    // activity older than the grant is not the holder's: it is read, it adds no use
    expect(livenessFromObservation(obs, [{ pid: 2, bornAt: born }], ago(10))).toMatchObject({ useReadable: true, lastUseAt: null });
    expect(livenessFromObservation(obs, [{ pid: 1, bornAt: born }], ago(10))).toMatchObject({ useReadable: true, lastUseAt: ago(1) });
    expect(livenessFromObservation({ present: true }).useReadable).toBe(false);
  });
});
