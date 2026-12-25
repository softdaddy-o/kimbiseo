import { describe, expect, it } from 'vitest';
import { RESULT_CONCLUSION_LIMIT, ownerCardOfItem, ownerCardOfReview, ownerCardOfSpecGap, readResultReport, renderOwnerCard, resultReportFlaws } from '../src/owner-card.js';

// The owner card of the items other than a decision (owner-card.md 2 and 3): the review card from the result report, the spec gap card, the printer.
// The Korean heading of the result report is written as escapes: this repository holds English only.
const KO_CONCLUSION = '\uACB0\uB860';
const KO_EVIDENCE = '\uADFC\uAC70';

describe('readResultReport', () => {
  it('reads the first line under the conclusion heading and the lines under the evidence heading', () => {
    const r = readResultReport('# Title\n\n## Conclusion\n**Shipped** and checked.\nmore\n\n## Facts\n- x\n\n## Evidence\n- report 12\n- CL 3401\n');
    expect(r).toEqual({ conclusion: 'Shipped and checked.', evidence: ['report 12', 'CL 3401'], conclusionTooLong: false });
  });
  it('reads the Korean headings of the same meaning', () => {
    const r = readResultReport(`## ${KO_CONCLUSION}\nOne line.\n\n## ${KO_EVIDENCE}\n- a\n`);
    expect(r).toMatchObject({ conclusion: 'One line.', evidence: ['a'] });
  });
  it('takes the links of the text as evidence when there is no evidence heading, and shows none when there is nothing', () => {
    expect(readResultReport('## Conclusion\nok\nsee https://example.invalid/a and https://example.invalid/a and https://example.invalid/b').evidence).toEqual(['https://example.invalid/a', 'https://example.invalid/b']);
    expect(readResultReport('just words')).toEqual({ conclusion: null, evidence: [], conclusionTooLong: false });
  });
  it('reads a labelled line, and takes no other line as the conclusion', () => {
    expect(readResultReport(`**${KO_CONCLUSION}:** The check is done.\n\nMore text.`).conclusion).toBe('The check is done.');
    expect(readResultReport('Intro line.\n\nConclusion: it shipped.').conclusion).toBe('it shipped.');
    expect(readResultReport('All 44 items are classified.\n\n**By number**').conclusion).toBeNull();
  });
  it('cuts a conclusion longer than the limit and says so', () => {
    const r = readResultReport(`## Conclusion\n${'x'.repeat(RESULT_CONCLUSION_LIMIT + 50)}`);
    expect(r.conclusionTooLong).toBe(true);
    expect(r.conclusion!.length).toBe(RESULT_CONCLUSION_LIMIT);
  });
  it('names what a report lacks', () => {
    expect(resultReportFlaws('done it')).toEqual(['conclusion', 'evidence']);
    expect(resultReportFlaws('## Conclusion\nok\n\n## Evidence\n- r')).toEqual([]);
    expect(resultReportFlaws(`## Conclusion\n${'y'.repeat(400)}\n- https://example.invalid/a`)).toEqual(['conclusion-too-long']);
  });
});

const reviewItem = { id: 'ask:01MACFXPV7M8TSKCBZKXMXVTZ9', taskId: '2206', title: 'Code work for planners and artists, submit blocked beforehand', since: '2026-12-21T14:26:08.870Z' };
const optionTexts = [{ id: 'approve', label: 'Finish as is', consequence: 'The task becomes done.', consequenceKey: 'The task becomes {status}.', consequenceVals: { status: 'done' } }, { id: 'changes', label: 'Give feedback', consequence: 'The task becomes ready to run.' }, { id: 'continue', label: 'Accept and continue', consequence: 'The task becomes ready to run.' }];
const reviewAsk = { id: '01MACFXPV7M8TSKCBZKXMXVTZ9', kind: 'result_review', question: 'A run finished with a result. Do you accept it?', options: ['approve', 'changes', 'continue'], recommend: 'approve', createdAt: reviewItem.since };

describe('the review card (the shape of the review of #2206)', () => {
  it('shows the conclusion, the evidence, what each answer does, and one command per answer', () => {
    const card = ownerCardOfReview(reviewItem, reviewAsk, '# #2206\n\n## Conclusion\nCode is built locally; the submit hook blocks code files. CL 76837 is shelved.\n\n## Evidence\n- independent review: PASS-WITH-NOTES\n- CL 76837', ['2210'], optionTexts);
    expect(card.kind).toBe('review');
    expect(card.missing).toEqual([]);
    const row = (k: string) => card.rows.find((r) => r.key === k);
    expect(row('conclusion')?.text).toBe('Code is built locally; the submit hook blocks code files. CL 76837 is shelved.');
    expect(row('evidence')?.list).toEqual(['independent review: PASS-WITH-NOTES', 'CL 76837']);
    expect(row('whyNow')?.text).toBe('task #2206 is ready for your OK since 2026-12-21 14:26');
    expect(row('waitCost')?.text).toBe('#2210 wait for this task');
    expect(row('options')?.list).toEqual(['approve. Finish as is | then: The task becomes done.', 'changes. Give feedback | then: The task becomes ready to run.', 'continue. Accept and continue | then: The task becomes ready to run.']);
    expect(row('recommend')?.text).toBe('approve: the worker submitted the result as finished');
    expect(card.answerWith).toEqual([
      'approve  kim todo answer ask:01MACFXPV7M8TSKCBZKXMXVTZ9 approve   [button: Finish as is]',
      'changes  kim todo answer ask:01MACFXPV7M8TSKCBZKXMXVTZ9 changes --text "..."   [button: Give feedback]',
      'continue  kim todo answer ask:01MACFXPV7M8TSKCBZKXMXVTZ9 continue --text "..."   [button: Accept and continue]',
      'own words  kim todo answer ask:01MACFXPV7M8TSKCBZKXMXVTZ9 --text "..."   [button: Send my own answer]',
    ]);
    // The page translates the word before a part, so the part is there by itself too; the line is made from it.
    expect(row('options')?.parts?.[0]).toEqual({ head: 'approve. Finish as is', say: { key: 'Finish as is', before: 'approve. ' }, notes: [{ word: 'then', text: 'The task becomes done.', say: { key: 'The task becomes {status}.', vals: { status: 'done' } } }] });
  });
  it('names code that is not on the base branch, and a rejected landing with its reasons', () => {
    const card = ownerCardOfReview(reviewItem, reviewAsk, 'Done.', undefined, optionTexts, [
      { state: 'fetched', sha: '0123456789abcdef', ref: 'refs/kimbiseo/landing/r1', reasons: [] },
      { state: 'rejected', sha: null, ref: null, reasons: ['the clone .git/config changed during the run'] },
      { state: 'unknown', sha: '89abcdef01234567', ref: 'refs/kimbiseo/landing/r2', reasons: ['git failed'] },
    ]);
    expect(card.rows.find((r) => r.key === 'landing')?.list).toEqual([
      'code not found on the base branch: refs/kimbiseo/landing/r1 01234567',
      'code not found on the base branch, the landing was rejected: the clone .git/config changed during the run',
      'could not check whether code is on the base branch: refs/kimbiseo/landing/r2 89abcdef (git failed)',
    ]);
    expect(ownerCardOfReview(reviewItem, reviewAsk, 'Done.').rows.some((r) => r.key === 'landing')).toBe(false);
  });
  it('a result with no conclusion heading shows Missing: conclusion, evidence as the first row (the shape of the review of #2180)', () => {
    const card = ownerCardOfReview({ ...reviewItem, id: 'ask:01MACPWTXT1QAVHXXVAQ65EXGN', taskId: '2180' }, reviewAsk, '# Round 4 final report\n\n## What was done\n- updated the contracts');
    expect(card.missing).toEqual(['conclusion', 'evidence']);
    expect(card.rows[0]).toEqual({ key: 'missing', label: 'Missing', text: 'conclusion, evidence' });
    expect(card.rows.some((r) => r.key === 'conclusion')).toBe(false);
  });
  it('a result that could not be read shows Missing: result and still lists the answers', () => {
    const card = ownerCardOfReview(reviewItem, reviewAsk, null);
    expect(card.missing).toEqual(['result']);
    expect(card.answerWith).toHaveLength(4);
    // without the workflow words the options are still listed by their ids
    expect(card.rows.find((r) => r.key === 'options')?.list).toEqual(['approve', 'changes', 'continue']);
  });
});

describe('the spec gap card (the shape of the question on the market research milestone)', () => {
  const ask = {
    id: '01MAB066TCR47CFBW5SZ3469SD',
    kind: 'spec_gap',
    question: 'Specification of "Market research": 2 item(s) need your answer.',
    options: ['accept-recommended'],
    recommend: 'accept-recommended',
    createdAt: '2026-12-21T00:31:55.722Z',
    items: [
      { path: 'scope.forbid', reason: 'risk', recommend: ['store design', 'payment'] },
      { path: 'budget', reason: 'risk', recommend: { maxTurns: 40 } },
      { path: 'approve', reason: 'approve', recommend: true },
    ],
  };
  it('lists every open item with its reason and proposed value, not a count', () => {
    const card = ownerCardOfSpecGap({ id: 'ask:01MAB066TCR47CFBW5SZ3469SD', title: 'Market research', since: ask.createdAt }, ask);
    expect(card.kind).toBe('spec');
    expect(card.missing).toEqual([]);
    const items = card.rows.filter((r) => r.key.startsWith('item:'));
    expect(items.map((r) => r.key)).toEqual(['item:scope.forbid', 'item:budget', 'item:approve']);
    expect(items[0]!.list).toEqual(['risk', 'proposed: ["store design","payment"]', 'accept it, or give your own: --value scope.forbid=<value>']);
    expect(items[2]!.list![0]).toBe('the approval of the milestone');
    expect(card.answerWith[0]).toBe('accept-recommended  kim todo answer ask:01MAB066TCR47CFBW5SZ3469SD --accept-recommended   [button: Accept every proposed value]');
    expect(card.answerWith[1]).toContain('--value scope.forbid=<value> --value budget=<value> --value approve=<value>');
  });
  it('an item with no proposed value must be answered, and no accept-everything line is offered', () => {
    const card = ownerCardOfSpecGap({ id: 'ask:x', title: 'M', since: ask.createdAt }, { ...ask, items: [{ path: 'goal', reason: 'missing' }] });
    expect(card.rows.find((r) => r.key === 'item:goal')?.list).toEqual(['missing', 'no proposed value: give one', 'give: --value goal=<value>']);
    expect(card.answerWith).toHaveLength(2);
    expect(card.answerWith[1]).toBe('own words  kim todo answer ask:x --text "..."   [button: Send my own answer]');
  });
  it('a question that carries no items shows Missing: items', () => {
    expect(ownerCardOfSpecGap({ id: 'ask:x', title: 'M', since: ask.createdAt }, { ...ask, items: null }).missing).toEqual(['items']);
  });
});

describe('ownerCardOfItem and the printer', () => {
  it('dispatches by origin and kind, and returns null for an origin that is no owner question', () => {
    const base = { id: 'ask:a1', taskId: '5', title: 'A task', since: '2030-01-02T03:04:05.000Z' };
    expect(ownerCardOfItem({ ...base, origin: { source: 'task', taskId: '5', state: 'ready' } })).toBeNull();
    const act = ownerCardOfItem({ ...base, origin: { source: 'ask', askId: 'a1', askKind: 'user_action', question: 'Plug in the cable', options: ['done'] } });
    expect(act).toMatchObject({ kind: 'act', answerWith: ['done  kim todo answer ask:a1 done   [button: done]', 'own words  kim todo answer ask:a1 --text "..."   [button: Send my own answer]'] });
    const notice = ownerCardOfItem({ ...base, origin: { source: 'ask', askId: 'n1', askKind: 'notice', question: 'Read this', options: [] } });
    expect(notice!.answerWith).toEqual([]); // a notice is seen, not answered
    const change = ownerCardOfItem({ ...base, id: 'change:3401', origin: { source: 'change', ref: '3401', description: 'Fix the bake' } });
    expect(change?.rows[0]).toEqual({ key: 'what', label: 'To submit', text: '3401: Fix the bake' });
  });
  it('a decision item whose meta could not be read still shows its question and options, with Missing: decision-details', () => {
    const card = ownerCardOfItem({ id: 'decision:d1', taskId: '5', title: 'A task', since: '2030-01-02T03:04:05.000Z', origin: { source: 'decision', decisionId: 'd1', by: 'session:x', question: 'Which?', options: [{ id: 'A', label: 'Keep' }], recommend: null } });
    expect(card?.missing).toEqual(['decision-details']);
    expect(card?.answerWith).toEqual(['A  kim decision decide d1 A   [button: A. Keep]', 'own words  kim decision decide d1 --text "..."   [button: Send my own answer]']);
  });
  it('prints lists as dashes and the answer lines under Answer with', () => {
    expect(renderOwnerCard({ kind: 'act', rows: [{ key: 'what', label: 'To do', text: 'x' }, { key: 'o', label: 'Options', list: ['a', 'b'] }], answerWith: ['a  cmd'], missing: [] }, '  ')).toEqual(['  To do: x', '  Options:', '    - a', '    - b', '  Answer with:', '    a  cmd']);
  });
});
