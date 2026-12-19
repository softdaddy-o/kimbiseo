import { describe, expect, it } from 'vitest';
import { actorOfRun, runMatchesBy } from '../src/index.js';

const run = (o: Record<string, unknown>) => ({ id: 'r1', kind: 'external', claimedBy: null, workerKind: null, workerId: null, profile: 'p', ...o }) as never;
const session = run({ claimedBy: 'declared:0f8fad5b-d9cb-469f-a165-70867728950e', workerKind: 'session' });
const llm = run({ claimedBy: 'declared:0f8fad5b-d9cb-469f-a165-70867728950e', workerKind: 'llm', workerId: 'llm:codex' });
const person = run({ claimedBy: 'user', workerKind: 'person', workerId: 'person:mina' });
const owner = run({ claimedBy: 'user', workerKind: 'owner' });
const kim = run({ kind: 'work', profile: 'worker-small' });

describe('actorOfRun', () => {
  it('reads one actor reference from the stored worker fields', () => {
    expect(actorOfRun(session)).toBe('session:0f8fad5b-d9cb-469f-a165-70867728950e');
    expect(actorOfRun(llm)).toBe('llm:codex');
    expect(actorOfRun(person)).toBe('person:mina');
    expect(actorOfRun(owner)).toBe('person:owner');
    expect(actorOfRun(kim)).toBe('kimbiseo:worker-small');
    // A claim row written before the worker kind existed is a session run.
    expect(actorOfRun(run({ claimedBy: 'session:abc' }))).toBe('session:abc');
  });
});

describe('runMatchesBy', () => {
  it('kim and elsewhere split the actors in two', () => {
    expect([session, llm, person, owner, kim].map((r) => runMatchesBy(r, 'kim'))).toEqual([false, false, false, false, true]);
    expect([session, llm, person, owner, kim].map((r) => runMatchesBy(r, 'elsewhere'))).toEqual([true, true, true, true, false]);
  });
  it('a kind with a star matches every actor of the kind, and one actor matches exactly', () => {
    expect([session, llm, person, owner].map((r) => runMatchesBy(r, 'person:*'))).toEqual([false, false, true, true]);
    expect([session, llm, person, owner].map((r) => runMatchesBy(r, 'llm:*'))).toEqual([false, true, false, false]);
    expect(runMatchesBy(person, 'person:mina')).toBe(true);
    expect(runMatchesBy(person, 'person:bo')).toBe(false);
    // The worker id the listings printed before still selects the run.
    expect(runMatchesBy(session, 'declared:0f8fad5b-d9cb-469f-a165-70867728950e')).toBe(true);
  });
});
