import { describe, expect, it } from 'vitest';
import { DECISION_OPTION_IDS, DecisionInput, DecisionMeta, isDecisionOwner, newDecisionMeta } from '../src/decision.js';

// Decision requests (decision-requests.md 2 and 6): what a session may file, and the stored meta.

const opt = (label: string) => ({ label, pros: ['fast'], cons: ['risky'] });
const input = (over: Record<string, unknown> = {}) => ({ question: 'Which settings?', context: 'The bake looks soft.', options: [opt('Keep'), opt('Change'), opt('Both')], recommend: 'B', recommendWhy: 'It is the cheapest.', reversible: true, ...over });

describe('DecisionInput', () => {
  it('accepts a full decision, and one with no recommendation', () => {
    expect(DecisionInput.safeParse(input()).success).toBe(true);
    expect(DecisionInput.safeParse(input({ recommend: null, recommendWhy: null })).success).toBe(true);
  });
  it('refuses 1 or 7 options, a recommendation that is not an option, a recommendation with no reason, a reason with no recommendation, an unknown key, an empty label and texts over the bounds', () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => opt(`O${i}`));
    for (const bad of [
      input({ options: many(1) }),
      input({ options: many(7) }),
      input({ recommend: 'C', options: many(2) }),
      input({ recommendWhy: null }),
      input({ recommend: null }),
      { ...input(), extra: 1 },
      input({ options: [opt(''), opt('B')] }),
      input({ options: [{ ...opt('A'), pros: ['x', 'x', 'x', 'x', 'x', 'x'] }, opt('B')] }),
      input({ question: 'q'.repeat(301) }),
      input({ context: 'c'.repeat(2001) }),
      input({ recommendWhy: 'w'.repeat(401) }),
      input({ options: [{ ...opt('A'), cons: ['c'.repeat(201)] }, opt('B')] }),
      input({ options: [{ label: 'A', pros: [], cons: [], id: 'A' }, opt('B')] }),
    ])
      expect(DecisionInput.safeParse(bad).success).toBe(false);
  });
});

describe('DecisionMeta', () => {
  it('assigns the letters in order and starts open with nothing chosen', () => {
    const m = newDecisionMeta(DecisionInput.parse(input()), 'session:x');
    expect(m.options.map((o) => o.id)).toEqual(DECISION_OPTION_IDS.slice(0, 3));
    expect(m).toMatchObject({ v: 1, by: 'session:x', state: 'open', chosen: null, note: null, decidedBy: null, decidedAt: null, closedAt: null });
    expect(DecisionMeta.safeParse(m).success).toBe(true);
  });
  it('is strict at every level', () => {
    const m = newDecisionMeta(DecisionInput.parse(input()), 'user');
    expect(DecisionMeta.safeParse({ ...m, extra: 1 }).success).toBe(false);
    expect(DecisionMeta.safeParse({ ...m, options: [{ ...m.options[0], extra: 1 }, m.options[1]] }).success).toBe(false);
    expect(DecisionMeta.safeParse({ ...m, state: 'closed' }).success).toBe(false);
    expect(DecisionMeta.safeParse({ ...m, chosen: 'G' }).success).toBe(false);
  });
  it('the owner is the caller named user, and nobody else', () => {
    expect(isDecisionOwner('user')).toBe(true);
    for (const c of ['coordinator:abc', 'session:abc', 'declared:abc', 'dispatcher', 'judgment', 'unknown', '']) expect(isDecisionOwner(c)).toBe(false);
  });
});
