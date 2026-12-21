import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { BOARD_LOGIC_SCRIPT } from '../src/web/board-logic.js';
import { WIDGETS_SCRIPT } from '../src/web/widgets.js';
import { BOARD_VIEW_SCRIPT } from '../src/web/board-view.js';
import { PAGE_STYLE } from '../src/web/style.js';
import { CHAT_SCRIPT } from '../src/chat-page.js';

// The pure part of the board: search, filter, sort, grouping. Run alone, without a page.

interface Row { id: string; title: string; project: string | null; state: string; group: string; priority?: number; updatedAt?: string; createdAt?: string }
interface Board {
  defaults(): any; normalize(v: unknown): any; stateKey(t: Row): string; isFiltered(v: any): boolean;
  apply(tasks: Row[], v: any): { groups: Array<{ key: string; tasks: Row[] }>; total: number; shown: number };
  facets(tasks: Row[]): { projects: string[]; priorities: number[]; states: Record<string, number> };
}
const ctx: Record<string, unknown> = {};
runInNewContext(BOARD_LOGIC_SCRIPT, { window: ctx, globalThis: ctx });
const B = ctx.KimBoard as Board;

const row = (id: string, title: string, o: Partial<Row> = {}): Row => ({ id, title, project: null, state: 'ready', group: 'ready', priority: 0, updatedAt: '2026-12-01T00:00:00.000Z', ...o });
const tasks: Row[] = [
  row('1', 'Fix login page', { project: 'web', state: 'running', group: 'running', priority: 5, updatedAt: '2026-12-10T10:00:00.000Z' }),
  row('2', 'Write the Docs', { project: 'docs', state: 'ready', group: 'ready', priority: 9, updatedAt: '2026-12-09T10:00:00.000Z' }),
  row('3', 'Deploy server', { project: 'web', state: 'waiting', group: 'waiting', priority: 5, updatedAt: '2026-12-11T10:00:00.000Z' }),
  row('10', 'Check result', { project: 'web', state: 'running', group: 'review', priority: 1, updatedAt: '2026-12-08T10:00:00.000Z' }),
  row('11', 'Loose idea', { project: null, state: 'backlog', group: 'backlog', priority: 0, updatedAt: '2026-11-01T10:00:00.000Z' }),
  row('12', 'Old work', { project: 'docs', state: 'done', group: 'done', priority: 2, updatedAt: '2026-12-02T10:00:00.000Z' }),
];
const ids = (r: { groups: Array<{ tasks: Row[] }> }) => r.groups.map((g) => g.tasks.map((t) => t.id));

describe('board logic: view', () => {
  it('has a plain default and repairs a damaged stored view instead of failing', () => {
    expect(B.defaults()).toMatchObject({ groupBy: 'state', sortBy: 'updated', dir: 'desc', layout: 'columns', states: [], project: null, minPriority: null, q: '' });
    expect(B.normalize(null)).toEqual(B.defaults());
    expect(B.normalize('x')).toEqual(B.defaults());
    const bad = B.normalize({ groupBy: 'owner', sortBy: 'luck', dir: 'up', layout: 'tiles', states: ['mine', 'nope', 'mine'], project: 7, minPriority: 'abc', q: 5 });
    expect(bad).toEqual({ ...B.defaults(), states: ['mine'] });
    expect(B.normalize({ minPriority: '3.9' }).minPriority).toBe(3);
    expect(B.normalize({ q: 'x'.repeat(500) }).q).toHaveLength(200);
  });
});

describe('board logic: grouping', () => {
  it('groups by state in column order; a review or question task stands in "mine"; empty columns stay (not the backlog) when nothing is narrowed', () => {
    const r = B.apply(tasks.filter((t) => t.id !== '11'), B.defaults());
    expect(r.groups.map((g) => g.key)).toEqual(['mine', 'ready', 'running', 'waiting', 'held', 'done']);
    expect(ids(r)).toEqual([['10'], ['2'], ['1'], ['3'], [], ['12']]);
    expect(B.apply(tasks, B.defaults()).groups.map((g) => g.key)).toContain('backlog');
  });

  it('drops groups that are empty once a filter is on', () => {
    const r = B.apply(tasks, { ...B.defaults(), q: 'web' });
    expect(r.groups.map((g) => g.key)).toEqual(['mine', 'running', 'waiting']);
  });

  it('groups by project by name with "no project" last, and by priority with the most urgent first', () => {
    const p = B.apply(tasks, { ...B.defaults(), groupBy: 'project' });
    expect(p.groups.map((g) => g.key)).toEqual(['docs', 'web', '']);
    const pr = B.apply(tasks, { ...B.defaults(), groupBy: 'priority' });
    expect(pr.groups.map((g) => g.key)).toEqual(['9', '5', '2', '1', '0']);
    expect(pr.groups.find((g) => g.key === '5')!.tasks.map((t) => t.id).sort()).toEqual(['1', '3']);
  });

  it('puts a task without a priority number in a last group', () => {
    const r = B.apply([row('1', 'a', { priority: 3 }), { ...row('2', 'b'), priority: undefined }], { ...B.defaults(), groupBy: 'priority' });
    expect(r.groups.map((g) => g.key)).toEqual(['3', 'none']);
  });

  it('with no grouping gives one group of every match', () => {
    const r = B.apply(tasks, { ...B.defaults(), groupBy: 'none' });
    expect(r.groups).toHaveLength(1);
    expect(r.groups[0]!.tasks).toHaveLength(6);
  });
});

describe('board logic: sorting', () => {
  const one = (sortBy: string, dir: string) => B.apply(tasks, { ...B.defaults(), groupBy: 'none', sortBy, dir }).groups[0]!.tasks.map((t) => t.id);
  it('sorts by last change, newest first by default and the other way on request', () => {
    expect(one('updated', 'desc')).toEqual(['3', '1', '2', '10', '12', '11']);
    expect(one('updated', 'asc')).toEqual(['11', '12', '10', '2', '1', '3']);
  });
  it('sorts by priority with the number as the key and the task number as the tie-break (always oldest number first)', () => {
    expect(one('priority', 'desc')).toEqual(['2', '1', '3', '12', '10', '11']);
    expect(one('priority', 'asc')).toEqual(['11', '10', '12', '1', '3', '2']);
  });
  it('sorts task numbers as numbers (10 comes after 3, not after 1)', () => {
    expect(one('id', 'asc')).toEqual(['1', '2', '3', '10', '11', '12']);
    expect(one('id', 'desc')).toEqual(['12', '11', '10', '3', '2', '1']);
  });
  it('sorts titles without regard to case', () => {
    expect(B.apply([row('1', 'b'), row('2', 'A'), row('3', 'c')], { ...B.defaults(), groupBy: 'none', sortBy: 'title', dir: 'asc' }).groups[0]!.tasks.map((t) => t.id)).toEqual(['2', '1', '3']);
  });
  it('keeps a task with a missing or broken time last when newest first', () => {
    const r = B.apply([row('1', 'a', { updatedAt: 'garbage' }), row('2', 'b'), { ...row('3', 'c'), updatedAt: undefined }], { ...B.defaults(), groupBy: 'none' });
    expect(r.groups[0]!.tasks.map((t) => t.id)).toEqual(['2', '1', '3']);
  });
  it('sorts inside each group, not across them', () => {
    const r = B.apply(tasks, { ...B.defaults(), groupBy: 'project', sortBy: 'priority' });
    expect(ids(r)).toEqual([['2', '12'], ['1', '3', '10'], ['11']]);
  });
});

describe('board logic: search and filters', () => {
  const found = (v: object) => B.apply(tasks, { ...B.defaults(), groupBy: 'none', sortBy: 'id', dir: 'asc', ...v }).groups.flatMap((g) => g.tasks.map((t) => t.id));
  it('finds by title, project and task number (with or without #), all words required, case ignored', () => {
    expect(found({ q: 'LOGIN' })).toEqual(['1']);
    expect(found({ q: 'docs' })).toEqual(['2', '12']);
    expect(found({ q: '#10' })).toEqual(['10']);
    expect(found({ q: 'web deploy' })).toEqual(['3']);
    expect(found({ q: '   ' })).toHaveLength(6);
    expect(found({ q: 'zzz' })).toEqual([]);
  });
  it('filters by state columns (any of the chosen), by project (including no project) and by the lowest priority', () => {
    expect(found({ states: ['running', 'mine'] })).toEqual(['1', '10']);
    expect(found({ states: ['done'] })).toEqual(['12']);
    expect(found({ project: 'web' })).toEqual(['1', '3', '10']);
    expect(found({ project: '' })).toEqual(['11']);
    expect(found({ minPriority: 5 })).toEqual(['1', '2', '3']);
    expect(found({ minPriority: 0 })).toHaveLength(6);
  });
  it('combines search, state, project and priority with AND, and counts what it shows', () => {
    const r = B.apply(tasks, { ...B.defaults(), q: 'web', project: 'web', states: ['running'], minPriority: 5 });
    expect(r.shown).toBe(1);
    expect(r.total).toBe(6);
    expect(B.isFiltered({ ...B.defaults(), q: ' ' })).toBe(false);
    expect(B.isFiltered({ ...B.defaults(), project: '' })).toBe(true);
  });
  it('a task without a priority number never passes a priority filter', () => {
    expect(B.apply([{ ...row('1', 'a'), priority: undefined }], { ...B.defaults(), minPriority: 0 }).shown).toBe(0);
  });
  it('lists what the controls offer: projects, priorities (high first) and the count in each state column', () => {
    const f = B.facets(tasks);
    expect(f.projects).toEqual(['docs', 'web', '']);
    expect(f.priorities).toEqual([9, 5, 2, 1, 0]);
    expect(f.states).toMatchObject({ mine: 1, ready: 1, running: 1, waiting: 1, backlog: 1, done: 1, held: 0 });
  });
  it('does not change its input', () => {
    const copy = JSON.stringify(tasks);
    B.apply(tasks, { ...B.defaults(), sortBy: 'title' });
    expect(JSON.stringify(tasks)).toBe(copy);
  });
});

describe('board logic: odd project names', () => {
  it('treats a project called like an inherited object member as a project', () => {
    for (const name of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
      const t = [row('1', 'a', { project: name }), row('2', 'b', { project: 'x' })];
      const r = B.apply(t, { ...B.defaults(), groupBy: 'project' });
      expect(r.groups.map((g) => g.key).sort()).toEqual([name, 'x'].sort());
      expect(B.facets(t).projects).toContain(name);
    }
  });
});

describe('the page parts', () => {
  it('build no markup from text: no innerHTML, outerHTML, insertAdjacentHTML, eval or document.write in any part', () => {
    for (const part of [WIDGETS_SCRIPT, BOARD_LOGIC_SCRIPT, BOARD_VIEW_SCRIPT]) expect(part).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
  });
  it('the style sets every state color for both schemes and loads nothing', () => {
    expect(PAGE_STYLE).not.toMatch(/url\(|@import|https?:/i);
    for (const s of ['mine', 'running', 'waiting', 'ready', 'backlog', 'held', 'done']) expect([...PAGE_STYLE.matchAll(new RegExp(`--s-${s}:`, 'g'))]).toHaveLength(2);
    expect(PAGE_STYLE.replace(/:root[\s\S]*?\n}\n:root\[data-theme="dark"\][\s\S]*?\n}\n/, '')).not.toMatch(/#[0-9a-fA-F]{3,8}\b|rgba?\(/);
    expect(PAGE_STYLE).not.toMatch(/prefers-color-scheme/);
    expect(PAGE_STYLE).toMatch(/:root\[data-theme="dark"\]/);
    expect(PAGE_STYLE).toMatch(/prefers-reduced-motion/);
    expect(PAGE_STYLE).toMatch(/:focus-visible/);
  });
});

describe('board logic: the command line of a view', () => {
  const cli = (v: object) => (B as any).cliCommands({ ...B.defaults(), ...v });
  it('names kim ls with the same filters and order; grouping and layout are not in it', () => {
    const ALL = ['kim ls --state backlog,ready,running,waiting,held --limit 1000', 'kim ls --state done --recent 20'];
    expect(cli({})).toEqual(ALL);
    expect(cli({ groupBy: 'project', layout: 'list' })).toEqual(ALL);
    expect(cli({ q: 'login page', project: 'web', minPriority: 5, sortBy: 'priority', dir: 'asc', states: ['running', 'ready'] })).toEqual(["kim ls --state running,ready --unasked --limit 1000 --project web --search 'login page' --min-priority 5 --sort priority --asc"]);
    expect(cli({ states: ['mine'] })).toEqual(['kim ls --state backlog,ready,running,waiting,held --asked --limit 1000']);
    expect(cli({ states: ['mine', 'done'] })).toEqual(['kim ls --state done --unasked --recent 20', 'kim ls --state backlog,ready,running,waiting,held --asked --limit 1000']);
    expect(cli({ project: '' })).toEqual(ALL.map((l) => l + ' --without-project'));
  });

  it('quotes for a shell: single quotes, so a pasted $, backtick, ! or # is text', () => {
    expect(cli({ q: 'say "hi"' })[0]).toContain("--search 'say \"hi\"'");
    expect(cli({ q: "it's" })[0]).toContain("--search 'it'\\''s'");
    expect(cli({ q: '$HOME `id` #12' })[0]).toContain("--search '$HOME `id` #12'");
    expect(cli({ q: '#12' })[0]).toContain("--search '#12'");
  });

  it('names what the page loads: all open states in full, 20 done tasks (chat-page.ts reads exactly these)', () => {
    expect((B as any).OPEN_KEYS).toEqual(['backlog', 'ready', 'running', 'waiting', 'held']);
    expect((B as any).DONE_LOADED).toBe(20);
    expect(CHAT_SCRIPT).toContain("call('find', { states: ['done'], summary: true, order: 'updated_desc', limit: " + (B as any).DONE_LOADED + " })");
    for (const s of (B as any).OPEN_KEYS) expect(CHAT_SCRIPT).toContain("'" + s + "'");
  });
});

describe('board logic: the one-glance head', () => {
  it('counts every loaded task by column and says first what waits for the user', () => {
    const tasks = [row('1', 'a', { state: 'running', group: 'running' }), row('2', 'b', { state: 'review', group: 'review' }), row('3', 'c', { state: 'waiting', group: 'waiting' }), row('4', 'd', { state: 'held', group: 'held' }), row('5', 'e'), row('6', 'f'), row('7', 'g', { state: 'backlog', group: 'backlog' })];
    const s = JSON.parse(JSON.stringify((B as any).summary(tasks, { n: 14, more: false })));
    // the owner's number is the report's (change lists too), not the board's own count of 1
    expect(s.kpis.map((k: any) => [k.key, k.label, k.n, k.tone])).toEqual([['mine', 'For you', 14, 'accent'], ['running', 'Running', 1, null], ['ready', 'Next', 2, null], ['waiting', 'Waiting', 1, 'warn'], ['held', 'Held', 1, 'warn']]);
    expect(s.status).toEqual([{ en: '{n} for you', vals: { n: 14 }, strong: true }, { en: '{n} running', vals: { n: 1 } }, { en: '{n} next in line', vals: { n: 2 } }, { en: '{n} waiting or held', vals: { n: 2 } }]);
  });
  it('says nothing waits for the user, and marks an idle board when work is ready', () => {
    const s = JSON.parse(JSON.stringify((B as any).summary([row('5', 'e')], { n: 0, more: false })));
    expect(s.status).toEqual([{ en: 'Nothing for you', vals: {} }, { en: 'nothing running', vals: {}, strong: true }, { en: '{n} next in line', vals: { n: 1 } }]);
    expect(s.kpis.map((k: any) => k.tone)).toEqual([null, null, null, null, null]);
  });
});

describe('board logic: the owner number of the head', () => {
  it('shows ? and says so when the report could not give the number, and N+ when the report lists only part', () => {
    const loading = JSON.parse(JSON.stringify((B as any).summary([row('5', 'e')], undefined)));
    expect(loading.kpis[0].n).toBe('?');
    expect(loading.status.map((p: any) => p.en)).toEqual(['nothing running', '{n} next in line']); // nothing said for the owner while it loads
    const none = JSON.parse(JSON.stringify((B as any).summary([row('2', 'b', { state: 'review', group: 'review' })], null)));
    expect(none.kpis[0]).toEqual({ key: 'mine', label: 'For you', n: '?', tone: null });
    expect(none.status[0]).toEqual({ en: 'your to-do could not be read', vals: {}, strong: true });
    const unread = JSON.parse(JSON.stringify((B as any).summary([], { n: null, more: false }))); // an unknown schema or an owner section not read
    expect(unread.kpis[0].n).toBe('?');
    expect(unread.status[0]).toEqual({ en: 'your to-do could not be read', vals: {}, strong: true });
    const part = JSON.parse(JSON.stringify((B as any).summary([], { n: 5, more: true })));
    expect(part.kpis[0].n).toBe('5+');
    expect(part.status[0]).toEqual({ en: '{n} for you', vals: { n: '5+' }, strong: true });
  });
});
