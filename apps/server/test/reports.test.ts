import { describe, expect, it } from 'vitest';
import { ContractError, serverContract } from '@kimbiseo/contracts';
import type { OverviewSettings } from '@kimbiseo/contracts';
import type { ReportSource } from '@kimbiseo/reports';
import { guardSource, overviewHandler, reportHandlers } from '../src/reports.js';

const empty: ReportSource = {
  ledger: {
    projects: async () => [],
    milestones: async () => [],
    find: async () => [],
    asks: async () => [],
    submitRequests: async () => [],
    todo: async () => [],
    waits: async () => [],
    transitions: async () => [],
    thread: async () => [],
    threadSince: async () => [],
    inbox: async () => [],
    holds: async () => ({ total: 0, rows: [] }),
    artifactsList: async () => [],
    counts: async () => ({ rows: [] }),
  },
  sessions: { active: async () => [] },
  resources: { machines: async () => [] },
  dispatcher: { queue: async () => ({ total: 0, rows: [] }), placement: async () => ({ providers: [], machines: [] }), changeLink: async ({ items }: { items: Array<{ ref: string }> }) => ({ rows: items.map((i) => ({ ref: i.ref, link: null })) }), status: async () => ({ activeRuns: 0, ready: 0, running: 0, inconsistencies: [], oldestInconsistencyAgeSec: null }) as never },
} as never;

describe('the report queries of the server module', () => {
  const NOW = new Date('2029-06-10T12:00:00.000Z');
  const h = reportHandlers(() => empty, () => NOW);
  const ctx = {} as never;

  it('answer the documents of kim report, at the time asked for or now', async () => {
    const a = (await h.reportProgress({}, ctx)) as Record<string, unknown>;
    expect(a).toMatchObject({ schema: 'kim.report.progress/2', at: NOW.toISOString(), partial: false });
    const b = (await h.reportAway({ at: '2029-06-10T13:00:00Z', since: '2029-06-10T08:00:00Z' }, ctx)) as Record<string, unknown>;
    expect(b).toMatchObject({ schema: 'kim.report.away/1', at: '2029-06-10T13:00:00.000Z', since: { at: '2029-06-10T08:00:00.000Z', basis: 'option' } });
  });

  it('ownerCards answers the card of each open item of the owner by item id, and a source that fails is a note, not a failure', async () => {
    const item = { id: 'ask:rv1', kind: 'review', actors: ['person:owner'], taskId: '7', title: 'Task seven', targets: [], input: { type: 'none' }, since: '2029-06-09T00:00:00.000Z', priority: 1, origin: { source: 'ask', askId: 'rv1', askKind: 'result_review', ownerKind: null, ownerId: null, question: 'A run finished', options: ['approve', 'changes', 'continue'] }, dueAt: null, onDue: null, defaultOption: null, reversible: true, projectId: null };
    const ask = { id: 'rv1', taskId: '7', kind: 'result_review', subject: 'result-review:run1', question: 'A run finished', options: ['approve', 'changes', 'continue'], recommend: 'approve', createdAt: '2029-06-09T00:00:00.000Z', items: null };
    const src = { ...empty, ledger: { ...empty.ledger, todo: async () => [item], asks: async () => [ask], attention: async () => { throw new Error('boom'); } }, sessions: { active: async () => [], get: async () => ({ result: { text: '## Conclusion\nDone.\n\n## Evidence\n- report 1' } }) } } as never;
    const r = (await reportHandlers(() => src, () => NOW).ownerCards({}, ctx)) as { cards: Record<string, { kind: string; rows: Array<{ key: string; text?: string }>; answerWith: string[]; missing: string[] }>; notes: Array<{ source: string }> };
    expect(Object.keys(r.cards)).toEqual(['ask:rv1']);
    expect(r.cards['ask:rv1']!.kind).toBe('review');
    expect(r.cards['ask:rv1']!.rows.find((x) => x.key === 'conclusion')?.text).toBe('Done.');
    expect(r.cards['ask:rv1']!.answerWith[0]).toContain('kim todo answer ask:rv1 approve');
    expect(r.notes.map((n) => n.source)).toEqual(['ledger.attention']);
    // an empty list is an empty document
    expect(await reportHandlers(() => empty, () => NOW).ownerCards({}, ctx)).toEqual({ cards: {}, notes: [] });
    // the list itself failing is a note and no cards, never a failed query
    const broken = { ...empty, ledger: { ...empty.ledger, todo: async () => { throw new Error('no list'); } } } as never;
    expect(await reportHandlers(() => broken, () => NOW).ownerCards({}, ctx)).toEqual({ cards: {}, notes: [{ source: 'ledger.todo', message: 'no list' }] });
  });

  it('refuse a time that is no time and a window that is in the future', async () => {
    await expect(h.reportProgress({ at: 'tomorrow-ish' }, ctx)).rejects.toBeInstanceOf(ContractError);
    await expect(h.reportAway({ since: '2030-01-01T00:00:00Z' }, ctx)).rejects.toThrow(/future/);
    await expect(h.reportAway({ since: 'soon' }, ctx)).rejects.toThrow(/^since needs/);
    await expect(h.reportProgress({ at: '2029' }, ctx)).rejects.toThrow(/ISO time/);
  });

  it('guardSource tells a failure of a read in fixed words, keeps the text of a contract error, and logs the cause', async () => {
    const logged: string[] = [];
    const src = guardSource({ ...empty, ledger: { ...empty.ledger, asks: async () => { throw new Error('ENOENT: secret/path/db'); }, waits: async () => { throw new ContractError('no such thing'); } } } as never, (what, cause) => logged.push(`${what}: ${(cause as Error).message}`));
    await expect(src.ledger.asks({} as never)).rejects.toThrow('the query failed on the server');
    await expect(src.ledger.waits({} as never)).rejects.toThrow('no such thing');
    expect(logged).toEqual(['ledger.asks: ENOENT: secret/path/db']);
    expect(await src.ledger.projects({} as never)).toEqual([]);
  });
});

describe('server.overview', () => {
  const NOW = new Date('2029-06-10T12:00:00.000Z');
  const ask = (req: unknown, groups: () => OverviewSettings | null = () => null) => overviewHandler(() => empty as never, groups, () => NOW).overview(serverContract.queries.overview.req.parse(req), {} as never) as Promise<unknown>;

  it('needs no time and no view: without them it is the whole overview of now', async () => {
    for (const req of [undefined, {}]) expect(await ask(req)).toMatchObject({ schema: 'kim.overview/1', at: NOW.toISOString(), view: 'all', ready: true, decide: [], roadmaps: [], machines: [] });
    expect(await ask({ at: '2029-06-09T00:00:00Z' })).toMatchObject({ at: '2029-06-09T00:00:00.000Z' });
    await expect(ask({ at: 'yesterday' })).rejects.toThrow(ContractError);
  });

  it('reads the company groups at each call', async () => {
    let groups: OverviewSettings | null = null;
    const ready = async () => ((await ask({ company: true }, () => groups)) as { ready: boolean }).ready;
    expect(await ready()).toBe(false);
    groups = { companyGroups: ['Work'], personalGroups: [] };
    expect(await ready()).toBe(true);
  });
});
