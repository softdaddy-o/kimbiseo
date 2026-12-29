import { describe, expect, it } from 'vitest';
import type { ActionItem } from '@kimbiseo/contracts';
import { buildAway, readOwnerCards, renderAway } from '@kimbiseo/reports';

// The away report prints the owner card under each item (owner-card.md 6). The items have the ids and the shape of the real ones of 2026-12-22: the open decision of #2212
// (filed before the card fields existed), the review of #2206 (a result with a conclusion heading) and the review of #2180 (a result with none). The texts are English paraphrases.

const SINCE = '2026-12-21T14:26:08.870Z';
const item = (id: string, kind: ActionItem['kind'], taskId: string | null, origin: unknown): ActionItem =>
  ({ id, kind, actors: ['person:owner'], taskId, title: `task ${taskId}`, targets: [], input: { type: 'none' }, since: SINCE, priority: 1, origin, dueAt: null, onDue: null, defaultOption: null, reversible: true, projectId: 'P-demo', brief: null }) as ActionItem;

const oldDecisionMeta = {
  v: 1,
  by: 'coordinator:1324a1c6',
  state: 'open',
  question: 'How should the engine-build download be opened?',
  context: 'The manager cannot take https and a password. See the report of task 2212.',
  options: [
    { id: 'A', label: 'Funnel for 7 days', pros: ['can start today'], cons: ['depends on one PC'] },
    { id: 'B', label: 'Relay agent on the build machine', pros: ['no relay PC'], cons: ['policy risk'] },
  ],
  recommend: 'A',
  recommendWhy: 'the only option that starts today',
  reversible: true,
  chosen: null,
  note: null,
  decidedBy: null,
  decidedAt: null,
  closedAt: null,
};
const decisionItem = item('decision:01MACQH5P50WYXMN1Z9WRYEG8B', 'decide', '2212', { source: 'decision', decisionId: '01MACQH5P50WYXMN1Z9WRYEG8B', by: 'coordinator:1324a1c6', question: oldDecisionMeta.question, options: [{ id: 'A', label: 'A. Funnel' }, { id: 'B', label: 'B. Relay agent' }], recommend: 'A' });
const review = (askId: string, taskId: string) => item(`ask:${askId}`, 'review', taskId, { source: 'ask', askId, askKind: 'result_review', ownerKind: null, ownerId: null, question: 'A run finished with a result. Do you accept it?', options: ['approve', 'changes', 'continue'] });
const review2206 = review('01MACFXPV7M8TSKCBZKXMXVTZ9', '2206');
const review2180 = review('01MACPWTXT1QAVHXXVAQ65EXGN', '2180');

const askRow = (id: string, taskId: string, run: string) => ({ id, taskId, kind: 'result_review', subject: `result-review:${run}`, question: 'A run finished with a result. Do you accept it?', options: ['approve', 'changes', 'continue'], recommend: 'approve', createdAt: SINCE, items: null });
const results: Record<string, string> = {
  run2206: '# #2206 planners and artists may write code\n\n## Conclusion\nCode is built locally; a hook blocks code files before submit. CL 76837 is shelved.\n\n## Evidence\n- independent review: PASS-WITH-NOTES',
  run2180: '# Task 2180 round 4 final report\n\n## Work done\n- updated the contracts',
};
const ledger = (over: Record<string, unknown> = {}) => ({
  artifactsList: async () => [{ id: '01MACQH5P50WYXMN1Z9WRYEG8B', kind: 'decision', meta: oldDecisionMeta }],
  attention,
  asks: async () => [askRow('01MACFXPV7M8TSKCBZKXMXVTZ9', '2206', 'run2206'), askRow('01MACPWTXT1QAVHXXVAQ65EXGN', '2180', 'run2180')],
  ...over,
});
const attention = async () => ({ items: [{ askId: '01MACFXPV7M8TSKCBZKXMXVTZ9', options: [{ id: 'approve', label: 'Finish as is', consequence: 'The task becomes done.' }, { id: 'changes', label: 'Give feedback', consequence: 'The task becomes ready to run.' }, { id: 'continue', label: 'Accept and continue', consequence: 'The task becomes ready to run.' }] }, { askId: '01MACPWTXT1QAVHXXVAQ65EXGN', options: [{ id: 'approve', label: 'Finish as is', consequence: 'The task becomes done.' }, { id: 'changes', label: 'Give feedback', consequence: 'The task becomes ready to run.' }, { id: 'continue', label: 'Accept and continue', consequence: 'The task becomes ready to run.' }] }] });
const runs = { get: async ({ runId }: { runId: string }) => ({ result: { text: results[runId] } }) };

describe('readOwnerCards on the real items', () => {
  it('the decision filed before the card fields shows what it lacks, and every option can still be answered', async () => {
    const cards = await readOwnerCards(ledger() as never, [decisionItem], undefined, runs);
    const c = cards.get(decisionItem.id)!;
    expect(c.kind).toBe('decide');
    expect(c.missing).toEqual(['whyNow', 'waitCost', 'effect:A', 'effect:B', 'evidence', 'report', 'images', 'undo']);
    expect(c.rows[0]).toMatchObject({ key: 'missing', label: 'Missing', text: 'whyNow, waitCost, effect:A, effect:B, evidence, report, images, undo' });
    expect(c.answerWith).toEqual(['A  kim decision decide 01MACQH5P50WYXMN1Z9WRYEG8B A   [button: A. Funnel for 7 days]', 'B  kim decision decide 01MACQH5P50WYXMN1Z9WRYEG8B B   [button: B. Relay agent on the build machine]', 'own words  kim decision decide 01MACQH5P50WYXMN1Z9WRYEG8B --text "..."   [button: Send my own answer]']);
  });
  it('the review of #2206 shows its conclusion and evidence; the review of #2180 shows Missing: conclusion, evidence', async () => {
    const cards = await readOwnerCards(ledger() as never, [review2206, review2180], undefined, runs);
    const a = cards.get(review2206.id)!;
    expect(a.missing).toEqual([]);
    expect(a.rows.find((r) => r.key === 'conclusion')?.text).toBe('Code is built locally; a hook blocks code files before submit. CL 76837 is shelved.');
    expect(a.rows.find((r) => r.key === 'evidence')?.list).toEqual(['independent review: PASS-WITH-NOTES']);
    expect(a.rows.find((r) => r.key === 'options')?.list![0]).toBe('approve. Finish as is | then: The task becomes done.');
    const b = cards.get(review2180.id)!;
    expect(b.missing).toEqual(['conclusion', 'evidence']);
    expect(b.rows[0]!.text).toBe('conclusion, evidence');
  });
  it('a source that cannot be read is reported, and the card says what is missing instead of inventing it', async () => {
    const failed: string[] = [];
    const cards = await readOwnerCards(ledger({ asks: async () => { throw new Error('boom'); } }) as never, [review2206], (s) => failed.push(s), runs);
    expect(failed).toEqual(['ledger.asks']);
    expect(cards.get(review2206.id)!.missing).toEqual(['result']);
    const noRuns = await readOwnerCards(ledger() as never, [review2206]);
    expect(noRuns.get(review2206.id)!.missing).toEqual(['result']);
  });
});

describe('the away report prints the card of a change list', () => {
  it('shows the change and why it is waiting under its line', async () => {
    const change = item('change:3401', 'submit', '2212', { source: 'change', ref: '3401', description: 'Fix the bake settings', registeredAt: SINCE });
    const cards = await readOwnerCards(ledger() as never, [change], undefined, runs);
    const doc = buildAway({ todo: [change], cards, failures: [], notes: [], lastInput: null, optionSince: null } as never, { at: '2026-12-22T01:00:00.000Z' });
    expect(doc.owner.submit?.rows[0]?.card?.kind).toBe('submit');
    const text = renderAway(doc).join('\n');
    expect(text).toContain('To submit: 3401: Fix the bake settings');
    expect(text).toContain('Why now: task 2212: ready since 2026-12-21 14:26');
  });
});

describe('the away report prints the card under the item', () => {
  it('prints the rows and the answer commands of each review, and keeps them in the JSON document', async () => {
    const todo = [decisionItem, review2206, review2180];
    const cards = await readOwnerCards(ledger() as never, todo, undefined, runs);
    const data = { todo, cards, failures: [], notes: [], lastInput: null, optionSince: null } as never;
    const doc = buildAway(data, { at: '2026-12-22T01:00:00.000Z' });
    expect(doc.owner.review?.rows.find((r) => r.askId === '01MACFXPV7M8TSKCBZKXMXVTZ9')?.card?.kind).toBe('review');
    const text = renderAway(doc).join('\n');
    expect(text).toContain('Result: Code is built locally; a hook blocks code files before submit. CL 76837 is shelved.');
    expect(text).toContain('Missing: conclusion, evidence');
    expect(text).toContain('Answer with:');
    expect(text).toContain('approve  kim todo answer ask:01MACFXPV7M8TSKCBZKXMXVTZ9 approve   [button: Finish as is]');
    expect(text).toContain('continue  kim todo answer ask:01MACPWTXT1QAVHXXVAQ65EXGN continue --text "..."   [button: Accept and continue]');
    expect(text).toContain('A  kim decision decide 01MACQH5P50WYXMN1Z9WRYEG8B A');
  });
  it('an item with no card keeps its one line, as before', () => {
    const data = { todo: [review2206], failures: [], notes: [], lastInput: null, optionSince: null } as never;
    const text = renderAway(buildAway(data, { at: '2026-12-22T01:00:00.000Z' })).join('\n');
    expect(text).toContain('01MACFXPV7M8TSKCBZKXMXVTZ9 result_review');
    expect(text).not.toContain('Answer with:');
  });
});
