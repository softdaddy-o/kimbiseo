import { describe, expect, it } from 'vitest';
import { buildOverview, overviewLines } from '../src/overview.js';

// The text report and the web report print the ready queue from the same rows: this pins the text side (the web side is pinned in apps/server/test/report-logic.test.ts).

const row = (over: Record<string, unknown>) => ({ taskId: '3', title: 'First', project: null, priority: 1, executor: 'external', notBefore: null, status: 'external', reason: null, detail: null, since: null, ...over });

describe('overviewLines: the ready queue', () => {
  it('names the actors asked for a task that is for an external worker, and nothing for one that has none or runs in KimBiseo', () => {
    const o = buildOverview({ queue: { rows: [row({ assignees: ['person:owner', 'llm:codex'] }), row({ taskId: '4', title: 'Bare' }), row({ taskId: '5', title: 'Kim', executor: 'kim', status: 'next', assignees: ['kimbiseo:auto'] })], total: 3 } } as never, { asks: {} }, 10);
    expect(o.next?.queue?.rows.map((r) => r.assignees)).toEqual([['person:owner', 'llm:codex'], undefined, ['kimbiseo:auto']]);
    const lines = overviewLines(o).filter((l) => l.includes('priority'));
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain('for an external worker: no KimBiseo run starts (asked: person:owner, llm:codex)');
    expect(lines[1]).toContain('for an external worker: no KimBiseo run starts');
    expect(lines[1]).not.toContain('asked');
    expect(lines[2]).toContain('takes the next free slot');
    expect(lines[2]).not.toContain('asked');
  });
});
