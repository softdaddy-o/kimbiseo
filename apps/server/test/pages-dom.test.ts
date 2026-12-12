import { JSDOM, VirtualConsole } from 'jsdom';
import { afterEach, describe, expect, it } from 'vitest';
import { chatPageHtml } from '../src/chat-page.js';

// The module pages in a DOM with a fake server: routes, the nav, the "Same in the CLI" line, and one table per page.

const ANSWERS: Record<string, unknown> = {
  'sessions.active': [{ id: 'run-0001abcd', taskId: '7', status: 'running', provider: 'claude', model: 'm', account: 'a1', machine: 'mac', step: 'running', startedAt: '2026-12-12T00:00:00Z', reservedAt: '2026-12-12T00:00:00Z', heartbeatAt: null, pendingCancel: true, linkState: 'unreachable' }],
  'dispatcher.status': { activeRuns: 1, ready: 2, running: 3, inconsistencies: [{ row: 'r1', taskId: '9', runId: null, ageSec: 12.4, assignmentId: null }] },
  'server.info': { pid: 42, version: '0.0.0', startedAt: '2026-12-12T00:00:00Z', rounds: 5, roundErrors: 0, lastRoundMs: 100, roundP95Ms: 200, draining: false },
  'health.report': { overall: { level: 'yellow', score: 80 }, computedAt: '2026-12-12T00:00:00Z', modules: { ledger: { level: 'green', score: 100, signals: [{ id: 'ledger.x', level: 'green', value: 1.234, unit: 'n', note: null }] } } },
  'tokens.status': [{ account: 'main', provider: 'claude', status: 'available', ceilingPct: 100, windows: [{ kind: '5h', state: 'measured', usedPct: 10.04, heldPct: 0, headroomPct: 89.96, resetAt: null, source: 'manual' }] }],
  'resources.resources': [{ id: 'pc.editor', kind: 'editor', machine: null, present: true, available: false, busyReason: 'in use', observedAt: null }],
  'resources.leases': [{ id: 'l1', resourceId: 'pc.editor', state: 'granted', holder: 'sess', taskId: '7', grantedAt: '2026-12-12T00:00:00Z', requestedAt: '2026-12-12T00:00:00Z', expiresAt: '2020-01-01T00:00:00Z' }],
  'resources.directives': [{ id: 'd1', resourceId: 'pc.editor', state: 'requested', requestedAt: '2026-12-12T00:00:00Z', reason: 'free it' }],
};
const opened: JSDOM[] = [];
const errors: string[] = [];
afterEach(() => {
  for (const d of opened.splice(0)) d.window.close();
  expect(errors.splice(0)).toEqual([]);
});
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

async function open(hash: string, answers: Record<string, unknown> = ANSWERS, failing: string[] = []) {
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(String(e.message)));
  const calls: string[] = [];
  const dom = new JSDOM(chatPageHtml('N', 2, 1, {}, { dispatcher: 1, tokens: 1, resources: 1, server: 1, health: 1 }), {
    virtualConsole: vc, runScripts: 'dangerously', pretendToBeVisual: true, url: `http://page.invalid/${hash}`,
    beforeParse(win) {
      win.scrollTo = () => {};
      win.Element.prototype.scrollIntoView = () => {};
      (win as any).fetch = async (path: string) => {
        const [, , mod, , op] = path.split('/');
        calls.push(`${mod}.${op}`);
        const key = `${mod}.${op}`;
        if (failing.includes(key)) return { ok: false, status: 500, json: async () => ({ ok: false, error: { message: 'boom ' + key } }) };
        if (key in answers) return { ok: true, status: 200, json: async () => ({ ok: true, res: answers[key] }) };
        return { ok: true, status: 200, json: async () => ({ ok: true, res: mod === 'ledger' && op === 'find' ? [] : [] }) };
      };
    },
  });
  opened.push(dom);
  const d = dom.window.document;
  (d.getElementById('token') as HTMLInputElement).value = 'tok';
  d.getElementById('login-form')!.dispatchEvent(new dom.window.Event('submit', { cancelable: true, bubbles: true }));
  await tick();
  return { dom, d, calls };
}
const text = (d: Document) => d.getElementById('page')!.textContent!;

describe('module pages in a DOM', () => {
  it('each page shows its title and the CLI command that shows the same, and marks its menu entry', async () => {
    for (const [hash, title, cli] of [['resources', 'Resources', 'kim grant list'], ['sessions', 'Sessions', 'kim sessions'], ['dispatcher', 'Dispatcher', 'kim status'], ['health', 'Health', 'kim health'], ['tokens', 'Tokens', 'kim tokens status']] as const) {
      const { d } = await open(`#/${hash}`);
      expect(d.getElementById('view-page')!.hidden).toBe(false);
      expect(d.getElementById('view-board')!.hidden).toBe(true);
      expect(d.querySelector('#page h2')!.textContent).toBe(title);
      expect(d.querySelector('#page .kw-cli')!.textContent).toContain(`Same in the CLI: ${cli}`);
      expect(d.getElementById(`nav-${hash}`)!.className).toBe('navlink on');
      expect(d.getElementById('nav-board')!.className).toBe('navlink');
    }
  });

  it('sessions: one row per active run, with the task link and the warnings', async () => {
    const { d } = await open('#/sessions');
    expect(text(d)).toContain('claude/m (a1)');
    expect(text(d)).toContain('on mac [running]');
    expect(text(d)).toContain('machine unreachable');
    expect(text(d)).toContain('cancel pending');
    expect((d.querySelector('#page a') as HTMLAnchorElement).getAttribute('href')).toBe('#/item/7');
  });

  it('resources: a machine with its resource, the held lease (overdue) and the directive; the same read as the CLI', async () => {
    const { d, calls } = await open('#/resources');
    expect(text(d)).toContain('pc');
    expect(text(d)).toContain('in use');
    expect(text(d)).toContain('overdue');
    expect(text(d)).toContain('free it');
    expect(calls).toEqual(expect.arrayContaining(['resources.resources', 'resources.leases', 'resources.directives']));
  });

  it('dispatcher, health and tokens show their numbers', async () => {
    const a = await open('#/dispatcher');
    expect(text(a.d)).toContain('pid 42');
    expect(text(a.d)).toContain('Active runs');
    expect(text(a.d)).toContain('12 s');
    const b = await open('#/health');
    expect(text(b.d)).toContain('yellow');
    expect(text(b.d)).toContain('ledger.x');
    const c = await open('#/tokens');
    expect(text(c.d)).toContain('main');
    expect(text(c.d)).toContain('10%');
  });

  it('shows an empty state without accounts or runs, and keeps the board and the notifier route working', async () => {
    const e = await open('#/tokens', { ...ANSWERS, 'tokens.status': [] });
    expect(text(e.d)).toContain('No accounts in the settings');
    const s = await open('#/sessions', { ...ANSWERS, 'sessions.active': [] });
    expect(text(s.d)).toContain('No run is active');
    const b = await open('');
    expect(b.d.getElementById('view-board')!.hidden).toBe(false);
    expect(b.d.getElementById('nav-board')!.className).toBe('navlink on');
    const i = await open('#/item/7');
    expect(i.d.getElementById('view-item')!.hidden).toBe(false);
  });

  it('a failed page query shows its reason under the page title, never the page before; a page that did not change keeps the focus', async () => {
    const { dom, d } = await open('#/resources', ANSWERS, ['health.report']);
    expect(d.querySelector('#page h2')!.textContent).toBe('Resources');
    dom.window.location.hash = '#/health';
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(d.querySelector('#page h2')!.textContent).toBe('Health');
    expect(d.querySelector('#page .kw-cli')!.textContent).toContain('kim health');
    expect(text(d)).toContain('boom health.report');
    expect(text(d)).not.toContain('pc.editor');
    // a page that is the same on the next refresh is not redrawn: the focused link stays
    dom.window.location.hash = '#/sessions';
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    const link = d.querySelector('#page a') as HTMLAnchorElement;
    link.focus();
    dom.window.dispatchEvent(new dom.window.Event('hashchange'));
    await tick();
    expect(d.activeElement).toBe(link);
    expect(d.querySelector('#page a')).toBe(link);
  });

  it('tables carry table roles and the full run id is shown', async () => {
    const { d } = await open('#/sessions');
    expect(d.querySelector('#page table')!.getAttribute('role')).toBe('table');
    expect(d.querySelector('#page td')!.getAttribute('role')).toBe('cell');
    expect(text(d)).toContain('run-0001abcd');
  });
});
