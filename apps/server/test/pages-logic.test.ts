import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { PAGES_LOGIC_SCRIPT } from '../src/web/pages-logic.js';
import { PAGES_VIEW_SCRIPT } from '../src/web/pages-view.js';

// The module pages without a page: what each one reads (only the queries the CLI reads, #1969), how machines are grouped, and the shapes of the rows.

const ctx: Record<string, any> = {};
runInNewContext(PAGES_LOGIC_SCRIPT, { window: ctx, globalThis: ctx });
const P = ctx.KimPages;

const res = (id: string, o: object = {}) => ({ id, kind: 'editor', machine: null, present: true, available: true, busyReason: null, observedAt: null, ...o });
const lease = (id: string, resourceId: string, state: string, o: object = {}) => ({ id, resourceId, state, holder: 'h', taskId: null, grantedAt: null, requestedAt: '2026-12-01T00:00:00Z', expiresAt: null, ...o });

describe('module pages: what each reads', () => {
  it('lists the pages with the CLI commands that show the same content', () => {
    expect(P.PAGES.map((p: any) => [p.key, p.cli])).toEqual([
      ['resources', ['kim grant list', 'kim grant directives', 'kim report away']],
      ['sessions', ['kim sessions']],
      ['dispatcher', ['kim status']],
      ['health', ['kim health']],
      ['tokens', ['kim tokens status']],
    ]);
    expect(P.pageOf('nope')).toBeNull();
  });

  it('reads each page with contract queries only (module, op), the ones the CLI uses', async () => {
    const seen: string[] = [];
    const leaseReqs: string[] = [];
    const call = async (m: string, op: string, req: any) => {
      seen.push(`${m}.${op}`);
      if (m === 'ledger') return [{}, {}];
      if (m === 'dispatcher') return { activeRuns: 1, ready: 2, running: 3, inconsistencies: [] };
      if (op === 'leases') leaseReqs.push(JSON.stringify(req));
      return [];
    };
    await P.load('sessions', call);
    await P.load('tokens', call);
    await P.load('health', async (m: string, op: string) => { seen.push(`${m}.${op}`); return {}; });
    const d = await P.load('dispatcher', call);
    await P.load('resources', call);
    expect(seen.sort()).toEqual([
      'dispatcher.status', 'health.report', 'ledger.find', 'ledger.find', 'ledger.find', 'ledger.find', 'ledger.find', 'resources.directives', 'resources.leases', 'resources.leases', 'resources.resources', 'server.info', 'sessions.active', 'tokens.status',
    ]);
    expect(leaseReqs.sort()).toEqual(['{"state":"granted"}', '{"state":"requested"}']); // live leases only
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

describe('module pages: machines', () => {
  it('groups by the machine of the resource, else the id before the first dot, with held and waiting leases', () => {
    const resources = [res('pc.editor'), res('pc.ubt'), res('render.editor', { machine: 'renderpc' }), res('lone')];
    const leases = [
      lease('l2', 'pc.ubt', 'granted', { grantedAt: '2026-12-02T00:00:00Z' }),
      lease('l1', 'pc.editor', 'granted', { grantedAt: '2026-12-01T00:00:00Z' }),
      lease('q2', 'pc.ubt', 'requested', { requestedAt: '2026-12-03T00:00:00Z' }),
      lease('q1', 'render.editor', 'requested', { requestedAt: '2026-12-01T00:00:00Z' }),
      lease('x', 'pc.ubt', 'released'),
    ];
    const m = P.machines(resources, leases);
    expect(m.map((g: any) => g.id)).toEqual(['lone', 'pc', 'renderpc']);
    const pc = m[1];
    expect(pc.resources.map((r: any) => r.id)).toEqual(['pc.editor', 'pc.ubt']);
    expect(pc.held.map((l: any) => l.id)).toEqual(['l1', 'l2']);
    expect(pc.queued.map((l: any) => l.id)).toEqual(['q2']);
    expect(m[2].queued.map((l: any) => l.id)).toEqual(['q1']);
  });

  it('uses an empty machine name as a name, and only a missing one falls back to the id prefix (as the CLI report does)', () => {
    expect(P.machines([res('pc.a', { machine: '' }), res('pc.b')], []).map((g: any) => g.id)).toEqual(['', 'pc']);
  });

  it('puts a lease of an unknown resource under the id prefix, and survives odd names', () => {
    const m = P.machines([res('constructor.x')], [lease('a', 'ghost.y', 'granted'), lease('b', '__proto__.z', 'requested')]);
    expect(m.map((g: any) => g.id).sort()).toEqual(['__proto__', 'constructor', 'ghost']);
  });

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
