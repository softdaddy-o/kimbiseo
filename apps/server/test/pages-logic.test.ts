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
      ['roadmap', ['kim roadmap show']],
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

describe('module pages: roadmap', () => {
  const PROJECTS = [{ id: 'P-1', title: 'One', status: 'active', goal: { text: 'goal: x' }, settings: {} }, { id: 'P-2', title: 'Two', status: 'done', goal: {}, settings: {} }];
  const MS: Record<string, any[]> = {
    'P-1': [{ id: 'P-1/M2', order: 2, status: 'pending', goal: { title: 'Second' }, dependsOn: ['P-1/M1'] }, { id: 'P-1/M1', order: 1, status: 'done', goal: { title: 'First', goal: 'g', deliverable: 'd', success: 's' }, dependsOn: [] }],
    'P-2': [],
  };
  const TS: Record<string, any[]> = { 'P-1': [{ state: 'done', milestone: 'P-1/M1' }, { state: 'ready', milestone: 'P-1/M1' }, { state: 'held', milestone: null }], 'P-2': [] };
  const fake = (seen: string[]) => async (m: string, op: string, req: any) => {
    seen.push(`${m}.${op}:${JSON.stringify(req)}`);
    if (op === 'projects') return req.id ? PROJECTS.filter((p) => p.id === req.id) : PROJECTS;
    if (op === 'milestones') return MS[req.projectId];
    return TS[req.project];
  };

  it('reads ledger.projects, ledger.milestones and ledger.find (every state) per project, the same three queries as kim roadmap show', async () => {
    const seen: string[] = [];
    const one = await P.load('roadmap', fake(seen), 'P-2');
    expect(one.project).toBe('P-2');
    expect(one.projects.map((p: any) => p.id)).toEqual(['P-2']);
    expect(seen[0]).toBe('ledger.projects:{"id":"P-2"}');
    seen.length = 0;
    await expect(P.load('roadmap', fake(seen), 'P-9')).rejects.toThrow('no project P-9');
    seen.length = 0;
    const all = await P.load('roadmap', fake(seen), '');
    expect(all.projects).toHaveLength(2);
    expect(seen.sort()).toEqual([
      'ledger.find:{"states":["backlog","ready","running","waiting","held","done"],"project":"P-1","order":"updated_desc","limit":1000}',
      'ledger.find:{"states":["backlog","ready","running","waiting","held","done"],"project":"P-2","order":"updated_desc","limit":1000}',
      'ledger.milestones:{"projectId":"P-1"}',
      'ledger.milestones:{"projectId":"P-2"}',
      'ledger.projects:{}',
    ]);
  });

  it('shapes rows like the CLI: milestones by order, goal keys, task counts by state, tasks without a milestone', async () => {
    const [p1, p2] = (await P.load('roadmap', fake([]), '')).projects;
    expect(p1.milestones.map((m: any) => m.id)).toEqual(['P-1/M1', 'P-1/M2']);
    expect(p1.milestones[0]).toMatchObject({ title: 'First', goal: 'g', deliverable: 'd', success: 's', tasks: { total: 2, open: 1, done: 1, byState: { done: 1, ready: 1 } } });
    expect(p1.goal).toBe('goal: x');
    expect(p1.unassigned.total).toBe(1);
    expect(P.countText(p1.milestones[0].tasks)).toBe('2 task(s): 1 ready, 1 done');
    expect(P.countText(p2.tasks)).toBe('no tasks');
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
