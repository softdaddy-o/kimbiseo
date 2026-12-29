import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderProgress } from '@kimbiseo/reports';
import { REPORT_LOGIC_SCRIPT } from '../src/web/report-logic.js';

// The report page model alone: what `kim report progress` prints, section by section, from its JSON document (task 1965). The page adds no count or rule.

const ctx: Record<string, any> = {};
runInNewContext(REPORT_LOGIC_SCRIPT, { window: ctx, globalThis: ctx });
const R = ctx.KimReport;
const L = (rows: unknown[], total = rows.length) => ({ total, rows });
const plain = (x: unknown) => JSON.parse(JSON.stringify(x));
const bySection = (m: any) => Object.fromEntries(m.sections.map((s: any) => [s.key, s]));
const parts = (s: any) => s.parts.map((p: any) => [p.key, p.label && p.label.en, p.list && p.list.total]);

const doc2 = (over: object = {}) => ({
  schema: 'kim.report.progress/2', at: '2026-12-12T11:00:00.000Z', partial: true, warnings: [],
  now: { runs: L([{ runId: 'r1', taskId: '1965', title: 'UX', kind: 'external', worker: { kind: 'session', id: 'declared:bb0c429e-4a56-4d7e-8249-c331e3c3e8fb', actor: 'session:bb0c429e-4a56-4d7e-8249-c331e3c3e8fb' }, machine: null, since: '2026-12-12T10:59:27.719Z', overdue: true },
    { runId: 'r2', taskId: '12', title: 'Build', kind: 'judgment', worker: { kind: 'kimbiseo', id: 'kim', actor: 'kimbiseo:auto' }, machine: 'PC-2', since: '2026-12-12T10:00:00.000Z', overdue: false }], 3), empty: null },
  next: {
    queue: L([{ taskId: '3', title: 'First', priority: 9, project: 'P-1', executor: 'kim', status: 'next', reason: null, detail: null, since: null, notBefore: null },
      { taskId: '4', title: 'Skipped', priority: 5, project: null, executor: 'kim', status: 'skipped', reason: 'machine-full', detail: 'PC-2 is full', since: '2026-12-12T10:30:00.000Z', notBefore: null },
      { taskId: '5', title: 'Odd', priority: 4, project: null, executor: 'kim', status: 'skipped', reason: 'new-code', detail: 'a detail', since: null, notBefore: null },
      { taskId: '6', title: 'Later', priority: 3, project: null, executor: 'kim', status: 'not-due', reason: null, detail: null, since: null, notBefore: '2026-12-13T00:00:00.000Z' },
      { taskId: '3', title: 'First', priority: 1, project: null, executor: 'external', assignees: ['person:owner', 'llm:codex'], status: 'external', reason: null, detail: null, since: null, notBefore: null }], 7),
    wakes: L([{ taskId: '189', title: 'Night build', state: 'held', wakeAt: '2026-12-12T18:00:00.000Z', everySec: 86400, note: 'run it', effect: 'resume', external: true }]),
    waits: L([{ taskId: '9', title: 'Timer', kind: 'build', label: 'a build', until: '2026-12-12T12:00:00.000Z', onExpire: 'escalate_user', escalateAfter: '2026-12-12T13:00:00.000Z' }]),
  },
  owner: { submit: L([{ change: 'CL 73620', description: 'streaming fix', taskId: '8', link: 'https://swarm/73620' }, { change: 'CL 2', description: '', taskId: null, link: null }, { change: 'CL 3', description: 'odd', taskId: '9', link: 'javascript:alert(1)' }]),
    review: L([{ askId: 'a1', taskId: '3', title: 'Check it', state: 'waiting', summary: 'built it', since: '2026-12-12T11:01:38.489Z', options: ['approve', 'changes'] }]),
    decide: L([{ askId: 'b', taskId: '7', title: 'Pick', state: 'held', kind: 'decision', question: 'Which way?', options: ['A', 'B'], since: '2026-12-12T09:00:00.000Z' }]), act: L([]) },
  blocked: L([{ taskId: '30', title: 'Stuck', kind: 'judgment-wait', reason: 'two runs failed', since: '2026-12-12T08:00:00.000Z', next: { code: 'judgment-at', at: '2026-12-12T13:00:00.000Z' } },
    { taskId: '4', title: 'Skipped', kind: 'passed-over', reason: 'The machine is at its limit of live runs.', since: null, next: { code: 'each-round', at: null } }]),
  held: { total: 4, groups: [{ heldBy: 'import', count: 2 }, { heldBy: 'owner', count: 1 }, { heldBy: 'coordinator', count: 1 }],
    rows: L([{ taskId: '1851', title: 'Precompile', priority: 300, heldBy: 'coordinator', by: 'coordinator:1324', reason: 'user', heldAt: '2026-12-12T09:35:41.707Z' }, { taskId: '23', title: 'Split cheats', priority: 500, heldBy: 'owner', by: 'user', reason: '', heldAt: null }]) },
  machines: [],
  ...over,
});

describe('the report page: the CLI sections of kim report progress', () => {
  it('has the five CLI sections in order, with the lists each one prints, and no web-only KPI or status line', () => {
    const m = plain(R.model(doc2()));
    expect(m.known).toBe(true);
    expect(m.sections.map((s: any) => [s.key, s.title])).toEqual([['now', 'Running now'], ['next', 'Next'], ['owner', 'Waiting on the owner'], ['blocked', 'Stuck'], ['held', 'Held']]);
    const by = bySection(m);
    expect(parts(by.now)).toEqual([['runs', null, 3]]);
    expect(parts(by.next)).toEqual([['queue', 'Ready queue', 7], ['wakes', 'Scheduled wakes', 1], ['waits', 'Waits', 1]]);
    expect(parts(by.owner)).toEqual([['submit', 'Change lists registered as ready', 3], ['review', 'Results waiting for the owner', 1], ['decide', 'Questions waiting for the owner', 1], ['act', 'Things only the owner can do', 0]]);
    expect(parts(by.blocked)).toEqual([['stuck', null, 2]]);
    expect(parts(by.held)).toEqual([['rows', 'Held on purpose', 2]]);
    expect(m.kpis).toBeUndefined();
    expect(m.status).toBeUndefined();
  });

  it('keeps every count and row the document sends: a task in two sections shows in both, and no row is renumbered', () => {
    const by = bySection(plain(R.model(doc2())));
    expect(by.next.parts[0].list.rows.map((r: any) => r.id)).toEqual(['3', '4', '5', '6', '3']);
    expect(by.blocked.parts[0].list.rows.map((r: any) => r.id)).toEqual(['30', '4']);
    expect(by.owner.parts[1].list.rows[0].id).toBe('3');
    expect(JSON.stringify(by.next)).not.toMatch(/in line/);
  });

  it('prints a run as the CLI does: the worker (as stored: the page names them), the machine, since when, OVERDUE', () => {
    const rows = bySection(plain(R.model(doc2()))).now.parts[0].list.rows;
    expect(rows.map((r: any) => [r.id, r.who, r.lines.map((l: any) => l.en), r.side])).toEqual([
      ['1965', { kind: 'session', name: 'session:bb0c429e-4a56-4d7e-8249-c331e3c3e8fb' }, ['OVERDUE'], { at: '2026-12-12T10:59:27.719Z' }],
      ['12', { kind: 'kim', name: 'KimBiseo' }, ['on {m}'], { at: '2026-12-12T10:00:00.000Z' }],
    ]);
    const empty = bySection(plain(R.model(doc2({ now: { runs: L([]), empty: 'no-live-run' } })))).now;
    expect(empty.emptyNote).toBe('No KimBiseo run is live. Work that a session does without claiming a task is not recorded here.');
  });

  it('prints the queue status the CLI prints for each row, with the priority', () => {
    const rows = bySection(plain(R.model(doc2()))).next.parts[0].list.rows;
    expect(rows.map((r: any) => r.lines.map((l: any) => l.en))).toEqual([
      ['priority {p}', 'takes the next free slot'],
      ['priority {p}', 'passed over since {t}: {why}'],
      ['priority {p}', 'passed over: {why}'],
      ['priority {p}', 'not before {t}'],
      ['priority {p}', 'for an external worker: no KimBiseo run starts', 'asked: {who}'],
    ]);
    expect(rows[4].lines[2].vals.who).toEqual({ who: ['person:owner', 'llm:codex'] });
    expect(rows[1].lines[1].vals.why).toEqual({ en: 'The machine is at its limit of live runs.', vals: {} });
    expect(rows[2].lines[1].vals.why).toBe('a detail');
  });

  it('prints wakes and waits with the CLI texts', () => {
    const nx = bySection(plain(R.model(doc2()))).next;
    expect(nx.parts[1].list.rows[0].lines.map((l: any) => l.en)).toEqual(['The held task resumes.', 'every {s} s', 'No KimBiseo run starts: the task is for an external worker.']);
    expect(nx.parts[2].list.rows[0].lines).toEqual([{ en: '{kind} wait: {label}', vals: { kind: { word: 'wait', of: 'build' }, label: 'a build' } }, { en: 'The owner is asked at {t}.', vals: { t: { at: '2026-12-12T13:00:00.000Z' } } }]);
  });

  it('prints a change list as change, description, task and its link (none when the document has none), and an ask without its state or options', () => {
    const o = bySection(plain(R.model(doc2()))).owner;
    // the row itself is no link: its task number links to the task, its submit link (http or https only) is a line of its own
    expect(o.parts[0].list.rows.map((r: any) => [r.id, r.title, r.href, r.lines, r.link])).toEqual([
      ['8', 'CL 73620 streaming fix', null, [], { href: 'https://swarm/73620', text: 'https://swarm/73620' }],
      ['', 'CL 2', null, [], null],
      ['9', 'CL 3 odd', null, [], { href: null, text: 'javascript:alert(1)' }],
    ]);
    expect(o.parts[1].list.rows[0]).toMatchObject({ state: null, lines: [{ en: '{q}', vals: { q: 'built it' } }, { en: 'waiting since {t}' }] });
    expect(o.parts[2].list.rows[0]).toMatchObject({ state: null, lines: [{ en: '{q}', vals: { q: 'Which way?' } }] });
    expect(JSON.stringify(o)).not.toMatch(/approve|changes|"A"|"B"|Not registered|files/);
  });

  it('prints why a task is stuck in the server words (a known text is translated) and what happens next', () => {
    const rows = bySection(plain(R.model(doc2()))).blocked.parts[0].list.rows;
    expect(rows[0].lines).toEqual([{ en: '{r}', vals: { r: 'two runs failed' } }, { en: 'A judgment run decides again at {t}.', vals: { t: { at: '2026-12-12T13:00:00.000Z' } } }]);
    expect(rows[1].lines.map((l: any) => l.en)).toEqual(['The machine is at its limit of live runs.', 'Tried again every round; it starts when the reason is gone.']);
  });

  it('prints the held line (how many, by whom) and the tasks held on purpose', () => {
    const h = bySection(plain(R.model(doc2()))).held;
    expect(h.lead).toEqual({ total: 4, by: [{ en: '{n} imported from Song, not sorted yet', vals: { n: 2 } }, { en: '{n} held by {who}', vals: { n: 1, who: { by: 'owner' } } }, { en: '{n} held by {who}', vals: { n: 1, who: { by: 'coordinator' } } }] });
    expect(h.parts[0].list.rows.map((r: any) => [r.id, r.who.kind, r.lines])).toEqual([['1851', 'session', [{ en: '{r}', vals: { r: 'user' } }]], ['23', 'owner', []]]);
  });

  it('marks an absent answer as not read, and refuses a schema it does not know', () => {
    const by = bySection(plain(R.model(doc2({ now: undefined, blocked: undefined, owner: undefined, held: undefined, next: { wakes: L([]) } }))));
    expect([by.now.read, by.blocked.read, by.owner.read, by.held.read, by.next.read]).toEqual([false, false, false, false, true]);
    expect(parts(by.next)).toEqual([['queue', 'Ready queue', null], ['wakes', 'Scheduled wakes', 0], ['waits', 'Waits', null]]);
    expect(plain(R.model({ schema: 'kim.report.progress/1' }))).toMatchObject({ known: false, sections: [] });
  });

  it('knows every pass-over text the server writes, so each one is translated', () => {
    const src = readFileSync(new URL('../../../packages/core/reports/src/overview.ts', import.meta.url), 'utf8');
    const table = src.slice(src.indexOf('export const PASS_OVER'), src.indexOf('};', src.indexOf('export const PASS_OVER')));
    const server = [...table.matchAll(/'([a-z-]+)': '([^']+)'/g)].map((x) => [x[1], x[2]]);
    expect(server.length).toBeGreaterThan(0);
    for (const [code, text] of server) expect(R.passOverText(code), code).toBe(text);
  });
});

describe('the owner number of the board head', () => {
  it('adds up the lists of Waiting on the owner; an unread list makes it a lower bound, none read gives no number', () => {
    expect(plain(R.ownerCount(doc2()))).toEqual({ n: 5, more: false });
    expect(plain(R.ownerCount(doc2({ owner: { submit: L([], 2), decide: L([]) } })))).toEqual({ n: 2, more: true });
    expect(plain(R.ownerCount(doc2({ owner: undefined })))).toEqual({ n: null, more: false });
    expect(plain(R.ownerCount({ schema: 'x' }))).toEqual({ n: null, more: false });
  });
});

describe('Projects and All projects', () => {
  it('prints the busiest projects as the CLI does: milestones, now and next, and the four lists', () => {
    const t = (id: string, state: string) => ({ id, title: 'T' + id, state, priority: 5 });
    const pm = plain(R.projectsOf({ projects: L([{ id: 'P-1', title: 'One', milestones: { done: 1, total: 3 }, current: { id: 'M1', order: 1, title: 'First', status: 'active' }, next: null,
      running: L([t('7', 'running')]), candidates: L([t('3', 'ready')], 4), blocked: L([{ ...t('8', 'waiting'), why: 'owner', askId: 'a', askKind: 'decision' }]) }], 6) }));
    expect(pm.total).toBe(6);
    expect(pm.rows[0]).toMatchObject({ id: 'P-1', milestones: { done: 1, total: 3 }, now: { en: '{id} {title} ({status})' }, next: { en: 'none' } });
    expect(parts(pm.rows[0])).toEqual([['running', 'Running', 1], ['candidates', 'Candidates', 4], ['blocked', 'Blocked', 1], ['recent', 'Recent', null]]);
    expect(pm.rows[0].parts[2].list.rows[0].lines[1]).toEqual({ en: 'waits on the owner ({k})', vals: { k: { kind: 'decision' } } });
    expect(R.projectsOf({})).toBeNull();
  });

  it('keeps All projects in the order of the document, with every count and the top tasks with their label', () => {
    const row = (id: string | null, group: string, rank: number | null) => ({ id, title: id ?? '', status: 'active', group, groupRank: 0, rank, milestones: { done: 0, total: 2 }, current: { id: 'M', order: 1, title: 'Now', status: 'active' },
      counts: { backlog: 4, ready: 1, running: 0, waiting: 0, held: 1, done: 3 }, top: { total: 6, rows: [{ taskId: '1', title: 'a', priority: 1, state: 'held', stateLabel: 'Held' }] } });
    const pm = plain(R.allProjectsOf({ projectProgress: L([row('P-z', 'Work', 2), row('P-a', 'Work', 1), row(null, '-', null)]) }));
    expect(pm.rows.map((p: any) => p.id)).toEqual(['P-z', 'P-a', null]);
    expect(pm.rows[0]).toMatchObject({ group: 'Work', rank: 2, current: 'Now', counts: { backlog: 4, ready: 1, running: 0, waiting: 0, held: 1, done: 3 }, top: { total: 6, rows: [{ id: '1', title: 'a', state: 'held', label: 'Held' }] } });
    expect(R.allProjectsOf({})).toBeNull();
  });
});

describe('the page against the CLI text', () => {
  // every list the CLI prints ("label (n):", "label: none", "label: not read") is a list of the page with the same total, and every row the CLI prints is a row of it
  const LABEL: Record<string, string> = { 'ready queue': 'queue', 'scheduled wakes': 'wakes', waits: 'waits', 'change lists registered as ready': 'submit', 'results waiting for the owner': 'review',
    'questions waiting for the owner': 'decide', 'things only the owner can do': 'act', stuck: 'stuck', 'held on purpose': 'rows' };
  function check(d: any) {
    const lines: string[] = renderProgress(d).flatMap((l: string) => l.split('\n'));
    const m = plain(R.model(d));
    const partsByKey: Record<string, any> = {}; m.sections.forEach((s: any) => s.parts.forEach((p: any) => { partsByKey[p.key] = p; }));
    let seen = 0;
    lines.forEach((l, i) => {
      const x = /^ {2}([a-z ]+?)(?: \((\d+)\):|: (none|not read \(see warnings\)))$/.exec(l);
      if (!x || !LABEL[x[1]]) return;
      seen++;
      const p = partsByKey[LABEL[x[1]]];
      if (x[3] === 'none') { expect(p.list.total, x[1]).toBe(0); return; }
      if (x[3]) { expect(p.list, x[1]).toBeNull(); return; }
      expect(p.list.total, x[1]).toBe(Number(x[2]));
      // a row is a line at four spaces; a line at six under it is the link the CLI prints for a change list
      const rows: Array<{ text: string; link: string | null }> = [];
      for (let j = i + 1; j < lines.length && lines[j].startsWith('    '); j++) {
        if (/^ {4}and \d+ more$/.test(lines[j])) continue;
        if (/^ {6}/.test(lines[j])) rows[rows.length - 1].link = lines[j].trim(); else rows.push({ text: lines[j], link: null });
      }
      expect(rows.length, x[1]).toBe(p.list.rows.length);
      rows.forEach((r, k) => { expect(r.text, x[1]).toContain(p.list.rows[k].title.slice(0, 40)); expect(r.link, x[1]).toBe(p.list.rows[k].link ? p.list.rows[k].link.text : null); });
    });
    expect(seen).toBe(9);
    const run = lines.slice(lines.indexOf('1. Running now') + 1, lines.indexOf('2. Next') - 1);
    const now = m.sections[0].parts[0].list;
    if (now) run.filter((l) => !/^ {2}(and \d+ more|none\.)/.test(l)).forEach((l, k) => expect(l).toContain(now.rows[k].title));
    const held = lines.find((l) => /^ {2}\d+ held: /.test(l));
    if (held) expect(held).toMatch(new RegExp('^  ' + m.sections[4].lead.total + ' held: ' + (m.sections[4].lead.by.length ? '' : 'none')));
  }
  it('matches kim report progress for a full document', () => check(doc2()));
  it('matches kim report progress when parts were not read or are empty', () => check(doc2({ now: { runs: L([]), empty: null }, blocked: undefined, owner: { submit: L([]) }, held: { total: 0, groups: [], rows: L([]) }, next: { wakes: L([]) } })));
});

describe('the page against the CLI text: Projects and All projects', () => {
  const t = (id: string, state: string) => ({ id, title: 'Task ' + id, state, priority: 5 });
  const ms = (id: string, title: string) => ({ id, order: 1, title, status: 'active' });
  const full = doc2({
    projects: L([
      { id: 'P-1', title: 'One', milestones: { done: 1, total: 3 }, current: ms('P-1/M1', 'First'), next: ms('P-1/M2', 'Second'), running: L([t('7', 'running')]), candidates: L([t('3', 'ready'), t('4', 'backlog')], 4),
        blocked: L([{ ...t('8', 'waiting'), why: 'owner', askId: 'a', askKind: 'decision' }, { ...t('9', 'held'), why: 'held', heldFrom: 'ready', holdUntil: null, decider: 'owner', reason: 'later', text: 'held — decider: owner — later', words: { key: 'held — decider: {who} — {reason}', vals: { who: { who: 'owner' }, reason: 'later' } } }]) },
      { id: 'P-2', title: 'Two', running: L([]), candidates: L([]), blocked: L([]), recent: L([{ taskId: '11', title: 'Task 11', at: '2026-12-12T09:00:00.000Z', by: 'kim', kind: 'note', text: 'did a thing' }]) },
    ], 5),
    projectProgress: L([
      { id: 'P-w', title: 'Work one', status: 'active', group: 'Work', groupRank: 0, rank: 1, milestones: { done: 1, total: 4 }, current: ms('P-w/M2', 'Now one'), counts: { backlog: 3, ready: 1, running: 1, waiting: 0, held: 1, done: 7 },
        top: L([{ taskId: '21', title: 'Top a', priority: 9, state: 'running', stateLabel: 'Running' }, { taskId: '22', title: 'Top b', priority: 8, state: 'waiting', stateLabel: 'In review' }], 6) },
      { id: null, title: 'Tasks of no project', status: 'none', group: '-', groupRank: 1, rank: null, milestones: { done: 0, total: 0 }, current: null, counts: { backlog: 0, ready: 0, running: 0, waiting: 0, held: 0, done: 2 }, top: L([]) },
    ]),
  });
  it('matches Projects: n of total, the milestones, now and next, and the four lists of each project', () => {
    const lines: string[] = renderProgress(full as any).flatMap((l: string) => l.split('\n'));
    const pm = plain(R.projectsOf(full));
    expect(lines).toContain(`Projects (${pm.rows.length} of ${pm.total})`);
    expect(lines).toContain(`  and ${pm.total - pm.rows.length} more projects`);
    // a blocked task prints the one wording of its state: the CLI its text, the page its locale key with the same values
    expect(lines.find((l) => l.startsWith('      #9 '))).toContain('held — decider: owner — later');
    expect(pm.rows[0].parts[2].list.rows[1].lines[1]).toEqual({ en: '{r}', vals: { r: { label: { key: 'held — decider: {who} — {reason}', vals: { who: { who: 'owner' }, reason: 'later' } } } } });
    pm.rows.forEach((p: any) => {
      const i = lines.findIndex((l) => l.startsWith(`  ${p.id} ${p.title}`));
      expect(i, p.id).toBeGreaterThan(0);
      if (p.milestones) expect(lines[i]).toContain(`milestones ${p.milestones.done}/${p.milestones.total}`);
      const block: string[] = []; for (let j = i + 1; j < lines.length && lines[j].startsWith('    '); j++) block.push(lines[j]);
      expect(block.some((l) => l.startsWith('    now: ')), p.id).toBe(p.now !== null);
      if (p.now) expect(block).toContain(`    now: ${p.now.vals.id} ${p.now.vals.title} (${p.now.vals.status.of})`);
      if (p.next) expect(block).toContain(p.next.en === 'none' ? '    next: none' : `    next: ${p.next.vals.id} ${p.next.vals.title} (${p.next.vals.status.of})`);
      p.parts.forEach((x: any) => {
        const label = x.key;
        const k = block.findIndex((l) => new RegExp(`^ {4}${label}( \\(| ?:)`).test(l));
        expect(k, p.id + ' ' + label).toBeGreaterThanOrEqual(0);
        if (!x.list) { expect(block[k]).toBe(`    ${label}: not read (see warnings)`); return; }
        if (x.list.total === 0) { expect(block[k]).toBe(`    ${label}: none`); return; }
        expect(block[k]).toBe(`    ${label} (${x.list.total}):`);
        const rows: string[] = []; for (let j = k + 1; j < block.length && block[j].startsWith('      '); j++) if (!/^ {6}and \d+ more$/.test(block[j])) rows.push(block[j]);
        expect(rows.length, p.id + ' ' + label).toBe(x.list.rows.length);
        rows.forEach((r, n) => expect(r).toContain(label === 'recent' ? x.list.rows[n].title : x.list.rows[n].title));
      });
    });
  });
  it('matches All projects: the order, rank, id, status, group, milestones, now, the six counts and the top tasks', () => {
    const lines: string[] = renderProgress(full as any).flatMap((l: string) => l.split('\n'));
    const pm = plain(R.allProjectsOf(full));
    const start = lines.indexOf(`All projects (${pm.total})`);
    expect(start).toBeGreaterThan(0);
    const heads = lines.map((l, i) => [l, i] as const).filter(([l, i]) => i > start && /^ {2}\S/.test(l) && !/^ {2}and /.test(l));
    pm.rows.forEach((p: any, n: number) => {
      const [l, i] = heads[n];
      const c = p.counts;
      expect(l).toBe(`  ${p.rank === null ? '-' : p.rank}  ${p.id ?? '(no project)'} [${p.status}] ${p.title} - ${p.group}; milestones ${p.milestones.done}/${p.milestones.total}${p.current ? `; now: ${p.current}` : ''}; backlog ${c.backlog}, ready ${c.ready}, running ${c.running}, waiting ${c.waiting}, held ${c.held}, done ${c.done}`);
      const sub: string[] = []; for (let j = i + 1; j < lines.length && lines[j].startsWith('      '); j++) sub.push(lines[j]);
      const rows = sub.filter((s) => !/^ {6}and \d+ more tasks that are not done$/.test(s));
      expect(rows.length).toBe(p.top.rows.length);
      rows.forEach((r, k) => expect(r).toBe(`      #${p.top.rows[k].id} ${p.top.rows[k].title} - ${p.top.rows[k].label}`));
      const more = p.top.total - p.top.rows.length;
      expect(sub.includes(`      and ${more} more tasks that are not done`)).toBe(more > 0);
    });
  });
});
