import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { PAGES_LOGIC_SCRIPT } from '../src/web/pages-logic.js';
import { PAGES_VIEW_SCRIPT } from '../src/web/pages-view.js';

// The module pages without a page: what each one reads (only the queries the CLI reads, #1969), how machines are grouped, and the shapes of the rows.

const ctx: Record<string, any> = {};
runInNewContext(PAGES_LOGIC_SCRIPT, { window: ctx, globalThis: ctx });
const P = ctx.KimPages;


describe('module pages: what each reads', () => {
  it('lists the pages with the CLI commands that show the same content', () => {
    expect(P.PAGES.map((p: any) => [p.key, p.cli])).toEqual([
      ['resources', ['kim machines', 'kim grant directives', 'kim grant list']],
      ['sessions', ['kim sessions']],
      ['dispatcher', ['kim status']],
      ['health', ['kim health']],
      ['tokens', ['kim tokens status']],
    ]);
    expect(P.pageOf('nope')).toBeNull();
  });

  it('reads each page with contract queries only (module, op), the ones the CLI uses', async () => {
    const seen: string[] = [];
    const call = async (m: string, op: string, req: any) => {
      seen.push(`${m}.${op}`);
      if (m === 'ledger') return [{}, {}];
      if (m === 'dispatcher') return { activeRuns: 1, ready: 2, running: 3, inconsistencies: [] };
      return [];
    };
    await P.load('sessions', call);
    await P.load('tokens', call);
    await P.load('health', async (m: string, op: string) => { seen.push(`${m}.${op}`); return {}; });
    const d = await P.load('dispatcher', call);
    await P.load('resources', call);
    expect(seen.sort()).toEqual([
      'dispatcher.status', 'health.report', 'ledger.find', 'ledger.find', 'ledger.find', 'ledger.find', 'ledger.find', 'resources.directives', 'resources.machines', 'server.info', 'sessions.active', 'tokens.status',
    ]);
    expect(d.tasks).toEqual({ backlog: 2, ready: 2, running: 2, waiting: 2, held: 2 });
    await expect(P.load('x', call)).rejects.toThrow('no such page');
  });

  it('keeps a page when a part cannot be read (server info, directives), and fails when the main query fails', async () => {
    const call = async (m: string, op: string) => {
      if (m === 'server' || op === 'directives') throw new Error('nope');
      if (m === 'dispatcher') return { activeRuns: 0, ready: 0, running: 0, inconsistencies: [] };
      return [];
    };
    expect((await P.load('dispatcher', call)).server).toBeNull();
    expect(await P.load('resources', call)).toMatchObject({ directives: [], directivesRead: false });
    await expect(P.load('sessions', async () => { throw new Error('down'); })).rejects.toThrow('down');
  });
});

describe('module pages: leases', () => {
  it('says a lease is overdue only with a real expiry in the past', () => {
    const now = Date.parse('2026-12-10T00:00:00Z');
    expect(P.overdue({ expiresAt: '2026-12-09T00:00:00Z' }, now)).toBe(true);
    expect(P.overdue({ expiresAt: '2026-12-11T00:00:00Z' }, now)).toBe(false);
    expect(P.overdue({ expiresAt: null }, now)).toBe(false);
    expect(P.overdue({ expiresAt: 'garbage' }, now)).toBe(false);
  });
});

describe('module pages: rows', () => {
  it('gives a tone to every health level and prints percents with one decimal', () => {
    expect(['green', 'yellow', 'red', 'unknown'].map(P.levelTone)).toEqual(['ok', 'warn', 'bad', 'muted']);
    expect(P.pct(12.34)).toBe('12.3%');
    expect(P.pct(null)).toBe('-');
  });
  it('the drawing code builds no markup from text', () => {
    expect(PAGES_VIEW_SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  });
});
