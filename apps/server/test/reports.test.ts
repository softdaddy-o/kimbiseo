import { describe, expect, it } from 'vitest';
import { ContractError } from '@kimbiseo/contracts';
import type { ReportSource } from '@kimbiseo/reports';
import { guardSource, reportHandlers } from '../src/reports.js';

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
