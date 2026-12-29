import { describe, expect, it } from 'vitest';
import { HoldDecider, localTime, stateLabel } from '@kimbiseo/contracts';

// held-and-waiting.md 5: one wording per case, as an English key with values and the filled text.
const NOW = Date.parse('2026-12-12T10:00:00Z');
const time = (iso: string): string => `T(${iso})`;
const waiting = (blockedBy: string[] = []) => ({ state: 'waiting', blockedBy });
const label = (openWait: { kind: string; on: unknown; label?: string }, blockedBy: string[] = []) => stateLabel({ task: waiting(blockedBy), openWait, hold: null, time });

describe('stateLabel', () => {
  it('words each wait kind', () => {
    expect(label({ kind: 'time', on: { at: '2026-12-12T18:00:00Z' } })).toMatchObject({ words: { key: 'waiting \u2014 {what}', vals: { what: { say: { key: 'until {time}', vals: { time: { at: '2026-12-12T18:00:00Z' } } } } } }, text: 'waiting \u2014 until T(2026-12-12T18:00:00Z)' });
    expect(label({ kind: 'task', on: { mode: 'all' } }, ['1966']).text).toBe('waiting \u2014 until #1966 is done');
    expect(label({ kind: 'task', on: { mode: 'all' } }, ['1966', '1851']).text).toBe('waiting \u2014 until #1966 and #1851 are done');
    expect(label({ kind: 'task', on: { mode: 'any' } }, ['1966', '1851']).text).toBe('waiting \u2014 until #1966 or #1851 is done');
    expect(label({ kind: 'lease', on: { leaseIds: ['l1'] }, label: 'editor on build-pc' }).text).toBe('waiting \u2014 until editor on build-pc is free');
    const held = { vcs: 'p4', kind: 'opened-in-other-unit', resource: { type: 'path', id: '//depot/Source/A.cpp' }, holder: { unit: { type: 'change', ref: '72471' }, sameIdentity: true }, holderKind: 'unclaimed' };
    const vcsOn = (c: object) => ({ machine: null, project: null, plugin: 'workspace-p4', conflicts: [c] });
    expect(label({ kind: 'vcs', on: vcsOn(held) }).text).toBe('waiting \u2014 until //depot/Source/A.cpp is released');
    expect(label({ kind: 'vcs', on: vcsOn({ ...held, holderTask: '73' }) }).text).toBe('waiting \u2014 until //depot/Source/A.cpp is released (#73)');
    expect(label({ kind: 'vcs', on: vcsOn({ ...held, resource: { type: 'unit', id: '72471' } }) }).text).toBe('waiting \u2014 until 72471 is released');
    expect(label({ kind: 'judgment', on: { question: 'q' } }).text).toBe('waiting \u2014 for a judgment');
    expect(label({ kind: 'external', on: { source: 'jira', key: 'k' } }).text).toBe('waiting \u2014 for a signal from jira');
    expect(label({ kind: 'file', on: { path: '/tmp/out/report.json', after: '2026-12-12T00:00:00Z' } }).text).toBe('waiting \u2014 for file report.json');
    const composite = { kind: 'composite', on: { mode: 'any', parts: [{ kind: 'time', on: { at: 'x' } }, { kind: 'task', on: { mode: 'all' } }] } };
    expect(label({ kind: 'composite', on: { mode: 'all', parts: [{ kind: 'judgment', on: {} }, { kind: 'external', on: {} }, { kind: 'lease', on: {} }] } }).text).toBe('waiting \u2014 for a judgment and for a signal from external and until a resource is free');
    expect(label(composite, ['5']).text).toBe('waiting \u2014 until T(x) or until #5 is done');
  });

  it('words a hold by its decider; an old hold without one is the owner\'s; a long reason is cut', () => {
    const held = (hold: { decider: string; reason: string } | null, reasonMax?: number) => stateLabel({ task: { state: 'held', blockedBy: [] }, openWait: null, hold, time, ...(reasonMax ? { reasonMax } : {}) });
    expect(held({ decider: 'owner', reason: 'not now' })).toMatchObject({ words: { key: 'held \u2014 decider: {who} \u2014 {reason}', vals: { who: { who: 'owner' }, reason: 'not now' } }, text: 'held \u2014 decider: owner \u2014 not now' });
    expect(held({ decider: 'person:mina', reason: 'r' }).text).toBe('held \u2014 decider: mina \u2014 r');
    expect(held({ decider: 'session:0b1c2d3e-4f5a', reason: 'r' }).text).toBe('held \u2014 decider: session 0b1c2d3e \u2014 r');
    expect(held(null).text).toBe('held \u2014 decider: owner \u2014 (no reason)');
    expect(held({ decider: 'owner', reason: 'x'.repeat(100) }, 80).text).toBe(`held \u2014 decider: owner \u2014 ${'x'.repeat(79)}\u2026`);
  });

  it('other states are their own name; a waiting task without its wait read is too', () => {
    expect(stateLabel({ task: { state: 'ready', blockedBy: [] }, openWait: null, hold: null, time }).text).toBe('ready');
    expect(stateLabel({ task: waiting(), openWait: null, hold: null, time }).text).toBe('waiting');
  });

  it('localTime: HH:MM within the next 24 hours, else MM-DD HH:MM', () => {
    const f = localTime(NOW);
    expect(f(new Date(NOW + 3600_000).toISOString())).toMatch(/^\d\d:\d\d$/);
    expect(f(new Date(NOW + 2 * 86400_000).toISOString())).toMatch(/^\d\d-\d\d \d\d:\d\d$/);
    expect(f(new Date(NOW - 60_000).toISOString())).toMatch(/^\d\d-\d\d \d\d:\d\d$/);
  });

  it('HoldDecider accepts owner, person:<name> and session:<principal> only', () => {
    for (const ok of ['owner', 'person:mina', 'session:abc']) expect(HoldDecider.safeParse(ok).success).toBe(true);
    for (const bad of ['', 'user', 'person:', 'person:two words', `person:${'a'.repeat(65)}`, 'coordinator:x']) expect(HoldDecider.safeParse(bad).success).toBe(false);
  });
});
