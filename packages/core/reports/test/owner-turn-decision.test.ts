import { describe, expect, it } from 'vitest';
import type { ActionItem } from '@kimbiseo/contracts';
import { buildOwner, renderAway, buildAway } from '@kimbiseo/reports';

/** A filed decision is an owner item whose origin is `decision`: its options are `{id, label}`, not strings (the away report read them as strings and failed with "s.replace is not a function"). */
const decisionItem: ActionItem = {
  id: 'decision:01MABWPJDMK8WTWQX52PAJ4WYP',
  kind: 'decide',
  actors: ['person:owner'],
  taskId: '2007',
  title: 'UE 5.9 migration',
  targets: [{ type: 'artifact', ref: '01MABWPJDMK8WTWQX52PAJ4WYP' }],
  input: { type: 'choice', options: [{ id: 'A', recommended: true }, { id: 'B', recommended: false }] },
  since: '2026-12-21T08:50:12.020Z',
  priority: 500,
  origin: { source: 'decision', decisionId: '01MABWPJDMK8WTWQX52PAJ4WYP', by: 'coordinator:x', question: 'Run it once more?', options: [{ id: 'A', label: 'A. run once' }, { id: 'B', label: 'B. wait for the build' }], recommend: 'A' },
  dueAt: null,
  onDue: null,
  defaultOption: null,
  reversible: true,
  projectId: 'P-demo',
} as ActionItem;

describe('owner turn: a decision request', () => {
  it('becomes a decide row whose options are the labels, and the away text prints them', () => {
    const turn = buildOwner({ todo: [decisionItem] } as never, 10, null);
    expect(turn.decide?.rows).toEqual([
      { askId: '01MABWPJDMK8WTWQX52PAJ4WYP', taskId: '2007', ownerKind: null, ownerId: null, title: 'UE 5.9 migration', kind: 'decision', question: 'Run it once more?', options: ['A. run once', 'B. wait for the build'], createdAt: '2026-12-21T08:50:12.020Z' },
    ]);
    expect(turn.act?.rows).toEqual([]);
    expect(turn.review?.rows).toEqual([]);
    const doc = buildAway({ todo: [decisionItem], failures: [], notes: [], lastInput: null, optionSince: null } as never, { at: '2026-12-21T09:30:00.000Z' });
    expect(renderAway(doc).join('\n')).toContain('[A. run once | B. wait for the b...]');
  });
});
