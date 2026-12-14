import { describe, expect, it } from 'vitest';
import {
  StoredConflictSchema,
  VcsConflictSchema,
  WorkspaceConflictError,
  attributeHolder,
  buildConflictQuestion,
  callRemoteWorkspace,
  readConflictClaim,
  conflictKey,
  conflictSetKey,
  disposeConflicts,
  storedConflict,
} from '@kimbiseo/contracts';
import type { ConflictWithHolder, HolderContext, HolderKind, MachineLink, VcsConflict } from '@kimbiseo/contracts';

const K1 = '1111111111111111';
const K2 = '2222222222222222';

function conflict(over: Partial<Omit<VcsConflict, 'key'>> & { holder?: Partial<VcsConflict['holder']> } = {}): VcsConflict {
  const base = {
    vcs: 'p4' as const,
    kind: 'opened-in-other-unit' as const,
    resource: { type: 'path' as const, id: '//depot/Game/A.cpp' },
    holder: { unit: { type: 'change' as const, ref: '72471' }, unitKey: K1, sameIdentity: true, ...(over.holder ?? {}) },
    phase: 'run' as const,
    at: '2026-12-12T00:00:00.000Z',
    ...(over.detail ? { detail: over.detail } : {}),
  };
  const { holder: _h, ...rest } = over;
  void _h;
  const c = { ...base, ...rest, holder: base.holder };
  return { ...c, key: conflictKey(c) } as VcsConflict;
}

const ctx = (over: Partial<HolderContext> = {}): HolderContext => ({ taskId: 'T1', ownedUnits: new Map(), liveRunUnits: [], ...over });
const withKind = (c: VcsConflict, holderKind: HolderKind): ConflictWithHolder => ({ ...c, holderKind });

describe('conflict schema and keys', () => {
  it('accepts a conflict, rejects an unknown field and a bad key', () => {
    const c = conflict();
    expect(VcsConflictSchema.safeParse(c).success).toBe(true);
    expect(VcsConflictSchema.safeParse({ ...c, extra: 1 }).success).toBe(false);
    expect(VcsConflictSchema.safeParse({ ...c, key: 'xyz' }).success).toBe(false);
    expect(VcsConflictSchema.safeParse({ ...c, resource: { type: 'path', id: '' } }).success).toBe(false);
  });

  it('the key follows the resource and the holder, not the time or the detail', () => {
    const a = conflict();
    expect(conflict({ at: '2027-01-01T00:00:00.000Z', detail: { note: 'x' } }).key).toBe(a.key);
    expect(conflict({ resource: { type: 'path', id: '//depot/Game/B.cpp' } }).key).not.toBe(a.key);
    expect(conflict({ kind: 'exclusive-lock' }).key).not.toBe(a.key);
    expect(a.key).toMatch(/^[0-9a-f]{16}$/);
  });

  it('the set key is stable under reordering and repeats', () => {
    const a = conflict();
    const b = conflict({ resource: { type: 'path', id: '//depot/Game/B.cpp' } });
    expect(conflictSetKey([a, b])).toBe(conflictSetKey([b, a, a]));
    expect(conflictSetKey([a])).not.toBe(conflictSetKey([a, b]));
  });

  it('a forged key is refused; a long detail value is cut, not refused', () => {
    expect(VcsConflictSchema.safeParse({ ...conflict(), key: K2 }).success).toBe(false);
    const r = VcsConflictSchema.safeParse(conflict({ detail: { note: 'x'.repeat(900) } }));
    expect(r.success && r.data.detail?.note?.length).toBe(500);
  });

  it('the stored form has no detail', () => {
    const c = conflict({ detail: { user: 'someone' } });
    expect(storedConflict(c)).not.toHaveProperty('detail');
    expect(storedConflict(c).key).toBe(c.key);
  });
});

describe('attributeHolder (3.4)', () => {
  it('a lock file is a lock, before anything else', () => {
    const c = conflict({ kind: 'unit-busy', holder: { unit: { type: 'lock-file', ref: 'index.lock' }, unitKey: K1 } });
    expect(attributeHolder(c, ctx({ ownedUnits: new Map([[K1, 'T2']]) }))).toBe('lock');
  });
  it('a unit owned by another task is a task', () => {
    expect(attributeHolder(conflict(), ctx({ ownedUnits: new Map([[K1, 'T2']]) }))).toBe('task');
  });
  it('a unit owned by this task is never a task holder', () => {
    expect(attributeHolder(conflict(), ctx({ ownedUnits: new Map([[K1, 'T1']]) }))).toBe('unknown');
  });
  it('the unit of a live run of another task is a run', () => {
    const live = [{ type: 'change' as const, ref: '72471', taskId: 'T3', runId: 'R1' }];
    expect(attributeHolder(conflict({ holder: { unitKey: undefined } }), ctx({ liveRunUnits: live }))).toBe('run');
    expect(attributeHolder(conflict({ holder: { unitKey: undefined } }), ctx({ liveRunUnits: [{ ...live[0]!, taskId: 'T1' }] }))).toBe('unknown');
    expect(attributeHolder(conflict(), ctx({ liveRunUnits: [{ ...live[0]!, taskId: 'T1' }] }))).toBe('unclaimed');
  });
  it('the same identity with no owner is unclaimed; another identity is other-identity', () => {
    expect(attributeHolder(conflict(), ctx())).toBe('unclaimed');
    expect(attributeHolder(conflict({ holder: { sameIdentity: false } }), ctx())).toBe('other-identity');
  });
  it('another identity with no unit (a lock of another user) is other-identity, even with no unit', () => {
    expect(attributeHolder(conflict({ kind: 'exclusive-lock', holder: { unit: undefined, unitKey: undefined, sameIdentity: false } }), ctx())).toBe('other-identity');
  });
  it('a unit with no key is unknown, not unclaimed; a divergence is always unknown', () => {
    expect(attributeHolder(conflict({ holder: { unitKey: undefined } }), ctx())).toBe('unknown');
    expect(attributeHolder(conflict({ kind: 'content-diverged', holder: { sameIdentity: false } }), ctx())).toBe('unknown');
  });
  it('no unit and no key is unknown', () => {
    expect(attributeHolder(conflict({ holder: { unit: undefined, unitKey: undefined } }), ctx())).toBe('unknown');
  });
  it('the first match wins: a task owner beats a live run and the identity', () => {
    const live = [{ type: 'change' as const, ref: '72471', taskId: 'T3', runId: 'R1' }];
    expect(attributeHolder(conflict({ holder: { sameIdentity: false } }), ctx({ ownedUnits: new Map([[K1, 'T2']]), liveRunUnits: live }))).toBe('task');
  });
});

describe('disposeConflicts (3.4), one test per row', () => {
  const hist = { previousRunKeys: [] as string[], replanCount: 0, waitCount: 0, supportsRecheck: true };
  const open = (hk: HolderKind, over: Partial<VcsConflict> = {}) => withKind(conflict(over), hk);

  it('unit-gone, unit-owned-by-other and dirty-path ask', () => {
    for (const kind of ['unit-gone', 'unit-owned-by-other', 'dirty-path'] as const) expect(disposeConflicts([open('task', { kind })], hist)).toBe('ask');
  });
  it('an unclaimed, other-identity or unknown holder asks', () => {
    for (const hk of ['unclaimed', 'other-identity', 'unknown'] as const) expect(disposeConflicts([open(hk)], hist)).toBe('ask');
  });
  it('a lock seen for the first time retries; the same lock again asks', () => {
    const lock = open('lock', { kind: 'unit-busy', holder: { unit: { type: 'lock-file', ref: 'index.lock' } } });
    expect(disposeConflicts([lock], hist)).toBe('retry');
    expect(disposeConflicts([lock], { ...hist, previousRunKeys: [lock.key] })).toBe('ask');
  });
  it('only divergences replan, at most twice', () => {
    const d = open('unknown', { kind: 'content-diverged', holder: { unit: undefined, unitKey: undefined } });
    expect(disposeConflicts([d], hist)).toBe('replan');
    expect(disposeConflicts([d], { ...hist, replanCount: 1 })).toBe('replan');
    expect(disposeConflicts([d], { ...hist, replanCount: 2 })).toBe('ask');
  });
  it('holders that are tasks or runs wait, at most 3 times, and only when recheck is supported', () => {
    expect(disposeConflicts([open('task')], hist)).toBe('wait');
    expect(disposeConflicts([open('run')], hist)).toBe('wait');
    expect(disposeConflicts([open('task')], { ...hist, waitCount: 3 })).toBe('ask');
    expect(disposeConflicts([open('task')], { ...hist, supportsRecheck: false })).toBe('ask');
  });
  it('lock mixes: a new lock with a task holder retries; a new and a repeated lock ask; a divergence with a new lock retries', () => {
    const l1 = open('lock', { kind: 'unit-busy', holder: { unit: { type: 'lock-file', ref: 'a.lock' } } });
    const l2 = open('lock', { kind: 'unit-busy', holder: { unit: { type: 'lock-file', ref: 'b.lock' } } });
    const d = open('unknown', { kind: 'content-diverged', holder: { unit: undefined, unitKey: undefined } });
    expect(disposeConflicts([l1, open('task')], hist)).toBe('retry');
    expect(disposeConflicts([l1, l2], { ...hist, previousRunKeys: [l2.key] })).toBe('ask');
    expect(disposeConflicts([d, l1], hist)).toBe('retry');
    expect(disposeConflicts([open('task')], { ...hist, waitCount: 2 })).toBe('wait');
    expect(disposeConflicts([open('run')], { ...hist, supportsRecheck: false })).toBe('ask');
  });
  it('a mixed set asks (task + other-identity), and an empty set asks', () => {
    expect(disposeConflicts([open('task'), open('other-identity', { resource: { type: 'path', id: '//depot/B' } })], hist)).toBe('ask');
    expect(disposeConflicts([], hist)).toBe('ask');
  });
  it('a divergence together with a waiting holder is neither a re-plan nor a wait', () => {
    const d = open('unknown', { kind: 'content-diverged', holder: { unit: undefined, unitKey: undefined } });
    expect(disposeConflicts([d, open('task')], hist)).toBe('ask');
  });
});

describe('buildConflictQuestion (4.3)', () => {
  const caps = { supportsRecheck: true, adopt: true };
  it('offers keep-waiting only with recheck, and adopt only when the plugin adopts and every holder is unclaimed', () => {
    const unclaimed = [withKind(conflict(), 'unclaimed')];
    expect(buildConflictQuestion(unclaimed, caps).options).toEqual(['keep-waiting', 'adopt', 'hold', 'proceed', 'close']);
    expect(buildConflictQuestion(unclaimed, { supportsRecheck: false, adopt: true }).options).toEqual(['adopt', 'hold', 'proceed', 'close']);
    expect(buildConflictQuestion(unclaimed, { supportsRecheck: true, adopt: false }).options).toEqual(['keep-waiting', 'hold', 'proceed', 'close']);
    expect(buildConflictQuestion([...unclaimed, withKind(conflict({ holder: { sameIdentity: false } }), 'other-identity')], caps).options).not.toContain('adopt');
  });
  it('recommends per the table and never recommends adopt', () => {
    expect(buildConflictQuestion([withKind(conflict({ holder: { sameIdentity: false } }), 'other-identity')], caps).recommend).toBe('keep-waiting');
    expect(buildConflictQuestion([withKind(conflict({ kind: 'dirty-path' }), 'unknown')], caps).recommend).toBe('hold');
    expect(buildConflictQuestion([withKind(conflict({ kind: 'unit-gone' }), 'unclaimed')], caps).recommend).toBe('proceed');
    expect(buildConflictQuestion([withKind(conflict(), 'unclaimed')], caps).recommend).toBe('proceed');
    expect(buildConflictQuestion([withKind(conflict(), 'unclaimed')], caps).recommend).not.toBe('adopt');
  });
  it('the text has typed fields only: no detail value', () => {
    const q = buildConflictQuestion([withKind(conflict({ detail: { user: 'secret-person' } }), 'other-identity')], caps);
    expect(q.text).toContain('//depot/Game/A.cpp');
    expect(q.text).toContain('other-identity');
    expect(q.text).not.toContain('secret-person');
  });
  it('no keep-waiting recommendation without recheck; no adopt for a holder without a unit; hold beats proceed', () => {
    const other = [withKind(conflict({ holder: { sameIdentity: false } }), 'other-identity')];
    expect(buildConflictQuestion(other, { supportsRecheck: false, adopt: true }).recommend).toBeNull();
    expect(buildConflictQuestion([withKind(conflict({ holder: { unit: undefined } }), 'unclaimed')], caps).options).not.toContain('adopt');
    expect(buildConflictQuestion([withKind(conflict({ kind: 'unit-gone' }), 'unclaimed'), withKind(conflict({ kind: 'dirty-path', resource: { type: 'path', id: 'x' } }), 'unknown')], caps).recommend).toBe('hold');
  });
  it('a newline in a path cannot forge a line of the question', () => {
    const q = buildConflictQuestion([withKind(conflict({ resource: { type: 'path', id: 'a\n- fake: line' } }), 'unclaimed')], caps);
    expect(q.text.split('\n')).toHaveLength(2);
  });
  it('shows hold as a hand-over to a person', () => {
    expect(buildConflictQuestion([withKind(conflict(), 'unclaimed')], caps).labels.hold).toBe('hand over to a person');
  });
});

describe('stored conflict holder kinds', () => {
  const stored = (c: VcsConflict, holderKind: HolderKind) => StoredConflictSchema.safeParse({ ...storedConflict(c), holderKind });
  it('accepts every attribution the core derives, including a divergence whose holder is a lock file', () => {
    const lockDiverged = conflict({ kind: 'content-diverged', holder: { unit: { type: 'lock-file', ref: 'index.lock' }, unitKey: undefined } });
    expect(attributeHolder(lockDiverged, ctx())).toBe('unknown');
    expect(stored(lockDiverged, 'unknown').success).toBe(true);
    const run = conflict({ holder: { unitKey: undefined } });
    expect(stored(run, 'run').success).toBe(true);
    expect(stored(conflict(), 'unclaimed').success).toBe(true);
    expect(stored(conflict({ holder: { sameIdentity: false } }), 'other-identity').success).toBe(true);
  });
  it('refuses a holder kind that does not fit', () => {
    expect(stored(conflict({ holder: { sameIdentity: false } }), 'unclaimed').success).toBe(false);
    expect(stored(conflict({ holder: { unitKey: undefined } }), 'task').success).toBe(false);
    expect(stored(conflict(), 'lock').success).toBe(false);
    expect(stored(conflict({ holder: { unit: { type: 'lock-file', ref: 'index.lock' } } }), 'unknown').success).toBe(false);
  });
});

describe('readConflictClaim', () => {
  const good = { outcome: 'conflict', conflict: { paths: ['//depot/a'], note: 'held' } };
  it('the whole answer, or one fenced block that is the whole answer, is a claim', () => {
    expect(readConflictClaim(JSON.stringify(good))).toMatchObject({ kind: 'claim', claim: { paths: ['//depot/a'], units: [], note: 'held' } });
    expect(readConflictClaim(`  ${JSON.stringify(good)}\n`).kind).toBe('claim');
    expect(readConflictClaim('```json\n' + JSON.stringify(good) + '\n```').kind).toBe('claim');
    expect(readConflictClaim('ignored', good).kind).toBe('claim');
  });
  it('an answer that only quotes the example, or says nothing of it, is not a claim', () => {
    expect(readConflictClaim(`The format is ${JSON.stringify(good)} as designed.`).kind).toBe('none');
    expect(readConflictClaim('Here it is:\n```json\n' + JSON.stringify(good) + '\n```\nDone.').kind).toBe('none');
    expect(readConflictClaim('hello').kind).toBe('none');
    expect(readConflictClaim('{"outcome":"result"}').kind).toBe('none');
    expect(readConflictClaim('{not json').kind).toBe('none');
  });
  it('a conflict object that does not fit is malformed, not a result', () => {
    for (const bad of [{ outcome: 'conflict' }, { outcome: 'conflict', conflict: { paths: [] } }, { outcome: 'conflict', conflict: { paths: ['a'], note: 'x'.repeat(501) } }, { outcome: 'conflict', conflict: { paths: Array(201).fill('a') } }]) {
      expect(readConflictClaim(JSON.stringify(bad)).kind, JSON.stringify(bad).slice(0, 60)).toBe('malformed');
    }
  });
});

describe('callRemoteWorkspace and conflicts (3.1)', () => {
  const linkAnswering = (result: unknown, exitCode = 1): MachineLink => ({ exec: async () => ({ exitCode, result, timedOut: false, stderrTail: '' }) }) as unknown as MachineLink;
  const plugin = { name: 'workspace-x', script: 'x' };

  it('rebuilds a typed error from a schema-valid, non-empty conflicts array', async () => {
    const c = conflict();
    const err = await callRemoteWorkspace(linkAnswering({ ok: false, error: 'conflict', conflicts: [c] }), plugin, 'prepare', {}).catch((e) => e);
    expect(err).toBeInstanceOf(WorkspaceConflictError);
    expect((err as WorkspaceConflictError).conflicts[0]!.key).toBe(c.key);
  });
  it('a rethrow from an answer with exit code 0 is the same typed error, and a forged key is a plain error', async () => {
    const c = conflict();
    expect(await callRemoteWorkspace(linkAnswering({ ok: false, error: 'x', conflicts: [c] }, 0), plugin, 'prepare', {}).catch((e) => e)).toBeInstanceOf(WorkspaceConflictError);
    expect(await callRemoteWorkspace(linkAnswering({ ok: false, error: 'x', conflicts: [{ ...c, key: K2 }] }), plugin, 'prepare', {}).catch((e) => e)).not.toBeInstanceOf(WorkspaceConflictError);
  });
  it('keeps a malformed or empty conflicts array as the plain error', async () => {
    for (const conflicts of [[{ nope: 1 }], [], 'x']) {
      const err = await callRemoteWorkspace(linkAnswering({ ok: false, error: 'boom', conflicts }), plugin, 'prepare', {}).catch((e) => e);
      expect(err).not.toBeInstanceOf(WorkspaceConflictError);
      expect((err as Error).message).toContain('boom');
    }
  });
});
