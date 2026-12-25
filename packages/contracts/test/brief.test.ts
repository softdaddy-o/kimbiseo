import { describe, expect, it } from 'vitest';
import { ownerCardOfBrief, recommendOf, AskBriefInput, NO_NEWS, briefGaps, briefReread, hasMachineWord, heldBackText, pagesIn, holdsQuote, recordedWords } from '../src/index.js';
import type { AskBrief, BriefAsk, BriefGap, BriefNews } from '../src/index.js';

// 2198 (question-brief.md): the one judge of whether a question may be put to the owner. One row per gap.

const ask: BriefAsk = { kind: 'decision', options: ['hold', 'close'], recommend: 'hold' };
const facts = NO_NEWS;
const NOW = Date.parse('2030-01-01T05:00:00.000Z');
const ready = (over: Record<string, unknown> = {}): AskBrief =>
  ({ state: 'ready', what: 'Shall the measurement be put on hold?', options: [{ id: 'hold', label: 'Hold', effect: 'It stops until you say go.' }, { id: 'close', label: 'Close', effect: 'It ends for good.' }], recommend: 'hold', recommendWhy: 'The machine is in use until Monday.', checks: [], searched: [{ taskId: 't1', upTo: 3 }], source: 'task:4', by: 'judgment', at: '2030-01-01T00:00:00.000Z', ...over }) as AskBrief;
const stamp = { searched: [{ taskId: 't1', upTo: 3 }], source: 'task:4', by: 'judgment', at: '2030-01-01T00:00:00.000Z' };
const review: BriefAsk = { kind: 'result_review', options: ['approve', 'changes', 'continue'], recommend: 'approve' };

const cases: Array<[string, BriefAsk, AskBrief | null, BriefNews, BriefGap[]]> = [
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
  ['a comment of the owner an hour ago', ask, ready(), { ...facts, owner: '2030-01-01T04:00:00.000Z' }, ['owner-commented']],
  ['a comment of the owner two hours ago that nobody could read for', ask, ready(), { ...facts, owner: '2030-01-01T03:00:00.000Z' }, []],
  ['a comment of a coordinator, a record of the owner or a change', ask, ready(), { owner: null, record: '2030-01-01T04:00:00.000Z', other: '2030-01-01T04:00:00.000Z' }, []],
  ['a result to check nobody has read for', review, null, facts, ['unread']],
  ['a question for one actor', { ...ask, assignee: 'person:kim' }, null, facts, []],
  ['something the owner does by hand', { ...ask, kind: 'user_action', options: [] }, null, facts, []],
];

describe('briefGaps', () => {
  it.each(cases)('%s', (_name, a, brief, f, gaps) => {
    expect(briefGaps(a, brief, f, NOW)).toEqual(gaps);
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

  it('is read for at once the first time and for words of the owner, an hour after the reading for the rest', () => {
    const q = { ...ask, createdAt: '2030-01-01T00:00:00.000Z' };
    const at = '2030-01-01T00:10:00.000Z';
    const now = Date.parse('2030-01-01T00:30:00.000Z');
    expect(briefReread(q, null, NO_NEWS, now)).toEqual({ since: q.createdAt, due: true });
    expect(briefReread({ ...q, options: [] }, null, NO_NEWS, now)).toBeNull();
    expect(briefReread(q, ready(), NO_NEWS, now)).toBeNull();
    expect(briefReread(q, ready(), { ...NO_NEWS, owner: at }, now)).toEqual({ since: at, due: true });
    expect(briefReread(q, ready(), { ...NO_NEWS, record: at }, now)).toEqual({ since: at, due: true });
    expect(briefReread(q, ready(), { ...NO_NEWS, other: at }, now)).toEqual({ since: at, due: false });
    expect(briefReread(q, ready(), { ...NO_NEWS, other: at }, now + 1_800_000)).toEqual({ since: at, due: true });
    expect(briefReread(q, ready({ by: 'coordinator:c1' }), { ...NO_NEWS, other: at }, now + 1_800_000)).toBeNull();
  });

  it('finds the recorded words of the owner and nothing a coordinator says', () => {
    const w = { ownerNames: ['the owner'], verbatimWords: ['verbatim', 'order'], paraphraseWords: ['summary'], linkWords: ['from', 'of', 'then'] };
    expect(recordedWords('Verbatim (the owner, 10:00):\n> do it\n> today\n\n- so we start', w)).toEqual(['do it\ntoday\n']);
    expect(recordedWords('Checked. Order of the owner "look at all of them", 22:46', w)).toEqual(['look at all of them']);
    expect(recordedWords('Checked (order of the owner "look at all of them", 22:46)', w)).toEqual([]);
    // The label itself names the owner: a name in the lines above does not say whose words these are.
    expect(recordedWords('The owner asked for a review.\n- verbatim: "PASS, close it now"', w)).toEqual([]);
    expect(recordedWords('The owner asked. Verbatim: "PASS, close it now"', w)).toEqual([]);
    expect(recordedWords('The owner asked for it, verbatim verdict: "PASS, close it now"', w)).toEqual([]);
    expect(recordedWords('The owner, not verbatim: "close it now"', w)).toEqual([]);
    // Nor does a name in the same sentence: nothing else may stand in a label.
    expect(recordedWords('The owner asked for a review, and the reviewer answered verbatim: "PASS, close it now"', w)).toEqual([]);
    expect(recordedWords('My proposal to the owner, verbatim: "close it now"', w)).toEqual([]);
    expect(recordedWords('Verbatim (reviewer for the owner): "close it now"', w)).toEqual([]);
    expect(recordedWords('Verbatim, from the owner (a summary): "close it now"', w)).toEqual([]);
    expect(recordedWords('We start. Verbatim, from the owner (10:30, spoken): "do it"', w)).toEqual(['do it']);
    expect(recordedWords('Closed the review.\n- verbatim verdict: "PASS"', w)).toEqual([]);
    expect(recordedWords('A question for the owner: "shall we?"', w)).toEqual([]);
    // The label of one passage does not reach the next one on its line.
    expect(recordedWords('Verbatim (the owner): "do it". I suggest "close it now"', w)).toEqual(['do it']);
    expect(recordedWords('Verbatim (the owner): "do it", "close it now"', w)).toEqual(['do it']);
    expect(recordedWords('Verbatim (the owner): "do it", then the owner, verbatim: "today"', w)).toEqual(['do it', 'today']);
    expect(recordedWords('Order of the owner (verbatim, 12-21 15:5x): "do it" so we start', w)).toEqual(['do it']);
    expect(recordedWords('Verbatim (the owner):\n> do it\n\n"close it now" is my proposal', w)).toEqual(['do it\n']);
    expect(recordedWords('Verbatim (the owner): "do it"\n"close it now" is my proposal', w)).toEqual(['do it']);
    expect(recordedWords('Verbatim (the owner) **"do it"**. I suggest "close it now"', w)).toEqual(['do it']);
    expect(recordedWords('Verbatim (the owner)"do it". I suggest "close it now"', w)).toEqual([]);
    expect(recordedWords('Verbatim (the owner): do it now\n\n"close it now" is my proposal', w)).toEqual([]);
    // A label leads straight to its passage: no other sentence between them.
    expect(recordedWords('Verbatim (the owner): \'do it\'. I suggest "close it now"', w)).toEqual([]);
    expect(recordedWords('Verbatim (the owner): do it. I suggest "close it now"', w)).toEqual([]);
    expect(recordedWords('The verbatim words of the owner are in #12. My proposal is "close it now"', w)).toEqual([]);
    expect(recordedWords('Verbatim (the owner, 10:30, no. 2; spoken):\n- "do it"', w)).toEqual(['do it']);
  });

  it('a quote is a whole passage or a part long enough to say something', () => {
    expect(holdsQuote(['do it'], 'do  it')).toBe(true);
    expect(holdsQuote(['do it today'], 'it')).toBe(false);
    expect(holdsQuote(['do it today, please'], 'it today')).toBe(true);
  });

  it('gives pages a person can open; a feed stands for its site', () => {
    expect(pagesIn('see https://news.example/rss.xml, and (https://x.example/a/b).')).toEqual([{ name: 'news.example', url: 'https://news.example/' }, { name: 'x.example/a/b', url: 'https://x.example/a/b' }]);
  });

  it('tells the coordinator the entry and the words', () => {
    expect(heldBackText({ rereadSince: null, gaps: ['answered'], brief: { state: 'answered', answer: { taskId: '7', seq: 3, quote: 'later' }, ...stamp } })).toBe('the owner has already answered: #7 entry 3: "later"');
  });
});

it('one recommendation: the one of the sentence, on the list too; a stop of the policy needs no sentence (2198)', () => {
  const b = ready({ recommend: 'close' });
  expect(recommendOf({ recommend: 'hold', brief: b })).toBe('close');
  expect(recommendOf({ recommend: 'hold', brief: null })).toBe('hold');
  expect(briefGaps({ kind: 'decision', subject: 'policy:push:x', options: [], recommend: null }, null, NO_NEWS, 0)).toEqual([]);
  expect(briefGaps({ kind: 'decision', subject: 'x', options: [], recommend: null }, null, NO_NEWS, 0)).toEqual(['options']);
});

describe('the card of a question that was read for', () => {
  const card = { kind: 'review' as const, rows: [{ key: 'conclusion', label: 'Result', text: 'All three criteria are met.' }, { key: 'evidence', label: 'Evidence', list: ['https://a.example/rss.xml'] }, { key: 'landing', label: 'Code', list: ['landed'] }], answerWith: [], missing: [] };
  const row = (c: ReturnType<typeof ownerCardOfBrief>, key: string) => c.rows.find((r) => r.key === key);
  const q = { options: ['hold', 'close'] } as never;
  it('shows each point with its page and what the state means, and not the conclusion or the addresses of the result text', () => {
    const b = ready({ checks: [{ text: 'news is out', state: 'shown', page: { name: 'news page', url: 'https://a.example/' } }, { text: 'it runs daily', state: 'said' }, { text: 'no repeat', state: 'open' }] }) as never;
    const c = ownerCardOfBrief(card as never, 'ask:q', q, b);
    expect(row(c, 'conclusion')).toBeUndefined();
    expect(JSON.stringify(c)).not.toContain('rss.xml');
    expect(row(c, 'landing')).toBeDefined();
    expect(row(c, 'evidence')).toMatchObject({ parts: [{ head: 'news is out', notes: [{ word: 'open it here', text: 'news page', link: 'https://a.example/' }] }, { head: 'it runs daily', notes: [{ word: 'only the result says so' }] }, { head: 'no repeat', notes: [{ word: 'not reached' }] }] });
  });
  it('keeps the conclusion when nothing was named to check, gives limits their own line, and says when there are newer comments', () => {
    const b = ready({ options: [{ id: 'hold', label: 'Hold', effect: 'It stops.', limits: 'Nothing is deleted.' }, { id: 'close', label: 'Close', effect: 'It ends.' }] }) as never;
    const c = ownerCardOfBrief(card as never, 'ask:q', q, b, true);
    expect(row(c, 'conclusion')).toBeDefined();
    expect(row(c, 'newer')).toBeDefined();
    expect(row(c, 'options')).toMatchObject({ parts: [{ head: 'Hold', notes: [{ word: 'then', text: 'It stops.' }, { word: 'limits', text: 'Nothing is deleted.' }] }, { head: 'Close', notes: [{ word: 'then', text: 'It ends.' }] }] });
    expect(row(ownerCardOfBrief(card as never, 'ask:q', q, b), 'newer')).toBeUndefined();
  });
});
