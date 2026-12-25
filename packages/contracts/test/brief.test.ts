import { describe, expect, it } from 'vitest';
import { AskBriefInput, briefDue, briefGaps, hasMachineWord, heldBackText } from '../src/index.js';
import type { AskBrief, BriefAsk, BriefFacts, BriefGap } from '../src/index.js';

// 2198 (question-brief.md): the one judge of whether a question may be put to the owner. One row per gap.

const ask: BriefAsk = { kind: 'decision', options: ['hold', 'close'], recommend: 'hold' };
const facts: BriefFacts = { required: [{ taskId: 't1', upTo: 3 }], source: 'task:4' };
const ready = (over: Record<string, unknown> = {}): AskBrief =>
  ({ state: 'ready', what: 'Shall the measurement be put on hold?', options: [{ id: 'hold', label: 'Hold', effect: 'It stops until you say go.' }, { id: 'close', label: 'Close', effect: 'It ends for good.' }], recommend: 'hold', recommendWhy: 'The machine is in use until Monday.', searched: [{ taskId: 't1', upTo: 3 }], source: 'task:4', by: 'judgment', at: '2030-01-01T00:00:00.000Z', ...over }) as AskBrief;
const stamp = { searched: [{ taskId: 't1', upTo: 3 }], source: 'task:4', by: 'judgment', at: '2030-01-01T00:00:00.000Z' };
const review: BriefAsk = { kind: 'result_review', options: ['approve', 'changes', 'continue'], recommend: 'approve' };

const cases: Array<[string, BriefAsk, AskBrief | null, BriefFacts, BriefGap[]]> = [
  ['a complete brief', ask, ready(), facts, []],
  ['nobody has read for it', ask, null, facts, ['unread']],
  ['a question of a run is a choice too', { ...ask, kind: 'direction' }, null, facts, ['unread']],
  ['an item without a proposed value', { ...ask, kind: 'spec_gap', options: [] }, null, facts, ['options']],
  ['an option is not explained', ask, ready({ options: [{ id: 'hold', label: 'Hold', effect: 'It stops.' }] }), facts, ['options']],
  ['an option the question does not have', ask, ready({ options: [{ id: 'hold', label: 'Hold', effect: 'It stops.' }, { id: 'burn', label: 'Burn', effect: 'It burns.' }] }), facts, ['options']],
  ['a recommendation that is no option', ask, ready({ recommend: 'burn' }), facts, ['recommend']],
  ['a machine word in the sentence', ask, ready({ what: 'The run ended: not-retryable. What now?' }), facts, ['machine-word']],
  ['a machine word in an effect', ask, ready({ options: [{ id: 'hold', label: 'Hold', effect: 'scope.forbid stays open' }, { id: 'close', label: 'Close', effect: 'It ends.' }] }), facts, ['machine-word']],
  ['the owner has already answered', ask, { state: 'answered', answer: { taskId: 't1', seq: 3, quote: 'later' }, ...stamp }, facts, ['answered']],
  ['nothing to decide', ask, { state: 'not-for-owner', reason: 'another session does the work', ...stamp }, facts, ['not-for-owner']],
  ['the task changed after the reading', ask, ready(), { ...facts, source: 'task:5' }, ['stale']],
  ['the owner commented after the reading', ask, ready(), { ...facts, required: [{ taskId: 't1', upTo: 4 }] }, ['unsearched']],
  ['a thread that was not read', ask, ready(), { ...facts, required: [{ taskId: 't1', upTo: 3 }, { taskId: 't2', upTo: 0 }] }, ['unsearched']],
  ['a result with a conclusion', review, null, { required: [{ taskId: 't1', upTo: 0 }], source: null, concluded: true }, []],
  ['a result without a conclusion', review, null, { required: [], source: null, concluded: false }, ['unread']],
  ['a result the owner commented on since', review, null, { required: [{ taskId: 't1', upTo: 9 }], source: null, concluded: true }, ['overtaken']],
  ['a question for one actor', { ...ask, assignee: 'person:kim' }, null, facts, []],
  ['something the owner does by hand', { ...ask, kind: 'user_action', options: [] }, null, facts, []],
];

describe('briefGaps', () => {
  it.each(cases)('%s', (_name, a, brief, f, gaps) => {
    expect(briefGaps(a, brief, f)).toEqual(gaps);
  });

  it('a brief without `searched` is not a brief', () => {
    const { searched: _s, source: _o, by: _b, at: _a, ...rest } = ready();
    expect(AskBriefInput.safeParse(rest).success).toBe(false);
    expect(AskBriefInput.safeParse({ ...rest, searched: [] }).success).toBe(true);
    // What code fills in is not taken from a writer.
    expect(AskBriefInput.safeParse({ ...rest, searched: [], by: 'user' }).success).toBe(false);
  });

  it('finds an internal id and leaves plain words alone', () => {
    expect(hasMachineWord('the wait of run 01MAMKC79KJGKBCXJX0RJKG5CS')).toBe(true);
    expect(hasMachineWord('Shall the budget of the scope stay as it is?')).toBe(false);
  });

  it('is read for at once the first time, and again only after the interval; a coordinator settles the rest', () => {
    const now = Date.parse('2030-01-01T00:30:00.000Z');
    expect(briefDue(['unread'], null, now, 3_600_000)).toBe(true);
    expect(briefDue(['options'], null, now, 3_600_000)).toBe(false);
    expect(briefDue(['unsearched'], ready(), now, 3_600_000)).toBe(false);
    expect(briefDue(['unsearched'], ready(), now + 1_800_000, 3_600_000)).toBe(true);
    expect(briefDue(['answered'], ready(), now + 9_000_000, 3_600_000)).toBe(false);
    expect(briefDue([], ready(), now + 9_000_000, 3_600_000)).toBe(false);
  });

  it('tells the coordinator the entry and the words', () => {
    expect(heldBackText({ gaps: ['answered'], brief: { state: 'answered', answer: { taskId: '7', seq: 3, quote: 'later' }, ...stamp } })).toBe('the owner has already answered: #7 entry 3: "later"');
  });
});
