import { describe, expect, it } from 'vitest';
import { DECISION_OPTION_IDS, DecisionInput, DecisionMeta, MAX_DECISION_ANSWER, isDecisionOwner, newDecisionMeta, readDecisionReply } from '../src/decision.js';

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
  it('has one answer when decided and none otherwise: an option, or the words of the owner exactly as typed', () => {
    const m = newDecisionMeta(DecisionInput.parse(input()), 'user');
    expect('answer' in m).toBe(false); // a row without own words is written as before the field existed
    const ended = { state: 'decided', decidedBy: 'user', decidedAt: 'T' };
    const words = '  Neither.\n\nDo C, then tell me.  \n';
    expect(DecisionMeta.parse({ ...m, ...ended, answer: words }).answer).toBe(words);
    expect(DecisionMeta.safeParse({ ...m, ...ended, chosen: 'A', note: 'n' }).success).toBe(true);
    for (const bad of [{ ...ended }, { ...ended, chosen: 'A', answer: 'x' }, { ...ended, answer: 'x', note: 'n' }, { ...ended, answer: ' \n ' }, { ...ended, answer: 'x'.repeat(MAX_DECISION_ANSWER + 1) }, { answer: 'x' }, { chosen: 'A' }]) expect(DecisionMeta.safeParse({ ...m, ...bad }).success, JSON.stringify(bad).slice(0, 80)).toBe(false);
  });
  it('readDecisionReply takes exactly one of an option, the recommendation and own words', () => {
    const m = newDecisionMeta(DecisionInput.parse(input()), 'user');
    expect(readDecisionReply(m, { choice: 'A', note: ' why ' })).toEqual({ ok: true, fields: { chosen: 'A', note: 'why' } });
    expect(readDecisionReply(m, { acceptRecommended: true })).toEqual({ ok: true, fields: { chosen: 'B', note: null } });
    expect(readDecisionReply(m, { answer: ' A ' })).toEqual({ ok: true, fields: { chosen: null, note: null, answer: ' A ' } });
    expect(readDecisionReply(m, { answer: 'x'.repeat(MAX_DECISION_ANSWER) }).ok).toBe(true);
    const reason = (r: Parameters<typeof readDecisionReply>[1], d = m) => { const x = readDecisionReply(d, r); return x.ok ? null : x.reason; };
    expect(reason({})).toBe('answer-shape');
    expect(reason({ choice: 'A', answer: 'x' })).toBe('answer-shape');
    expect(reason({ acceptRecommended: true, answer: 'x' })).toBe('answer-shape');
    expect(reason({ answer: 'x', note: 'n' })).toBe('answer-shape');
    expect(reason({ answer: '' })).toBe('answer-empty');
    expect(reason({ answer: ' \n\t' })).toBe('answer-empty');
    expect(reason({ answer: 'x'.repeat(MAX_DECISION_ANSWER + 1) })).toBe('text-too-long');
    expect(reason({ choice: 'A', note: 'x'.repeat(401) })).toBe('text-too-long');
    expect(reason({ choice: 'F' })).toBe('invalid-choice');
    expect(reason({ acceptRecommended: true }, { ...m, recommend: null })).toBe('no-recommendation');
  });
  it('the owner is the caller named user, and nobody else', () => {
    expect(isDecisionOwner('user')).toBe(true);
    for (const c of ['coordinator:abc', 'session:abc', 'declared:abc', 'dispatcher', 'judgment', 'unknown', '']) expect(isDecisionOwner(c)).toBe(false);
  });
});

// The owner card (owner-card.md 2, O1): the fields a filing needs, and the card derived from the stored meta.
import { decisionFieldsMissing, ownerCardOfDecision } from '../src/index.js';

const full = (over: Record<string, unknown> = {}) =>
  DecisionInput.parse(input({ whyNow: 'Blocks the build.', waitCost: 'The build idles.', undo: 'Change it back.', evidence: [{ label: 'report', ref: 'report:1' }], noImages: 'nothing to compare', options: [{ ...opt('Keep'), effect: 'Keeps it.' }, { ...opt('Change'), effect: 'Rebakes it.' }], ...over }));

describe('decisionFieldsMissing (O1)', () => {
  it('is empty for a complete card', () => {
    expect(decisionFieldsMissing(full())).toEqual([]);
  });
  it('names each missing field on its own', () => {
    expect(decisionFieldsMissing(full({ whyNow: null }))).toEqual(['whyNow']);
    expect(decisionFieldsMissing(full({ waitCost: null }))).toEqual(['waitCost']);
    expect(decisionFieldsMissing(full({ undo: null }))).toEqual(['undo']);
    expect(decisionFieldsMissing(full({ evidence: [] }))).toEqual(['evidence', 'report']);
    expect(decisionFieldsMissing(full({ noImages: null }))).toEqual(['images']);
    expect(decisionFieldsMissing(full({ noImages: null, evidence: [{ label: 'shots', ref: 'report:1', images: true }] }))).toEqual([]);
    expect(decisionFieldsMissing(full({ options: [{ ...opt('Keep'), effect: 'x' }, opt('Change')] }))).toEqual(['effect:B']);
  });
  it('accepts no evidence with a reason, and no undo when irreversible', () => {
    expect(decisionFieldsMissing(full({ evidence: [], noEvidence: 'a matter of taste' }))).toEqual(['report']);
    expect(decisionFieldsMissing(full({ undo: null, reversible: false }))).toEqual([]);
  });
  it('names every missing field of a bare filing', () => {
    expect(decisionFieldsMissing(DecisionInput.parse(input()))).toEqual(['whyNow', 'waitCost', 'effect:A', 'effect:B', 'effect:C', 'evidence', 'report', 'images', 'undo']);
  });
  it('bounds the new texts and the evidence list', () => {
    for (const bad of [{ whyNow: 'w'.repeat(201) }, { waitCost: 'w'.repeat(201) }, { undo: 'w'.repeat(201) }, { evidence: Array.from({ length: 7 }, () => ({ label: 'l', ref: 'r' })) }, { evidence: [{ label: 'l'.repeat(81), ref: 'r' }] }])
      expect(DecisionInput.safeParse(input(bad)).success).toBe(false);
  });
});

describe('ownerCardOfDecision', () => {
  it('a complete card has no missing row, one answer line per option, and every field once', () => {
    const card = ownerCardOfDecision('D1', newDecisionMeta(full(), 'user'));
    expect(card.missing).toEqual([]);
    expect(card.rows.map((r) => r.key)).toEqual(['what', 'whyNow', 'waitCost', 'context', 'options', 'recommend', 'evidence', 'undo']);
    expect(card.answerWith).toEqual(['A  kim decision decide D1 A   [button: A. Keep]', 'B  kim decision decide D1 B   [button: B. Change]', 'own words  kim decision decide D1 --text "..."   [button: Send my own answer]']);
  });
  it('a row filed before the fields still parses, and its card says what is missing first', () => {
    const old = { ...newDecisionMeta(DecisionInput.parse(input()), 'user') } as Record<string, unknown>;
    for (const k of ['whyNow', 'waitCost', 'undo', 'evidence', 'noEvidence', 'noImages']) delete old[k];
    old.options = (old.options as Record<string, unknown>[]).map(({ effect: _e, ...o }) => o);
    const meta = DecisionMeta.parse(old);
    const card = ownerCardOfDecision('D0', meta);
    expect(card.missing).toContain('whyNow');
    expect(card.rows[0]).toMatchObject({ key: 'missing' });
  });
});
