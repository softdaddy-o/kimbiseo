// The report page model (#/report): the document of `kim report progress --json` turned into what the CLI text prints, section by section and line by line
// (packages/core/reports: overviewLines and renderProgress). The page adds nothing: no count, order or rule of its own. No DOM, no request, no translation:
// text comes out as `{ en, vals }` messages that the view translates with T, and times stay ISO strings marked `{ at }` that the view formats.
//
// The document shape belongs to the server (kim-web). This file is the only place that knows it: a new schema changes this file, the view stays.

/** The script of the report model: defines `KimReport` on the root object. */
export const REPORT_LOGIC_SCRIPT = String.raw`
(function (root) {
  'use strict';
  var SECTION_KEYS = ['now', 'next', 'owner', 'blocked', 'held'];
  var STATES = ['review', 'running', 'waiting', 'held', 'ready', 'backlog', 'done'];

  function m(en, vals) { return { en: en, vals: vals || {} }; }
  function at(iso) { return iso ? { at: iso } : null; }
  function rowsOf(list) { return list && Array.isArray(list.rows) ? list.rows : []; }
  function totalOf(list) { return list && typeof list.total === 'number' ? list.total : rowsOf(list).length; }
  function stateOf(s) { return STATES.indexOf(s) >= 0 ? s : null; }
  function itemHref(id) { return id ? '#/item/' + encodeURIComponent(id) : null; }
  function oneLine(s, max) { var t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > max ? t.slice(0, max - 3) + '...' : t; }

  /** One row: a task (or a change list) with the lines the CLI prints after its title and one time on the right. */
  function row(id, title, o) { return { id: id ? String(id) : '', title: title || '', state: stateOf(o.state), who: o.who || null, lines: o.lines || [], side: o.side || null, href: o.href === undefined ? itemHref(id) : o.href, isNew: false, cl: o.cl, link: o.link || null }; }
  /** A list of the document mapped to rows: { rows, total }; an absent list is null (the CLI prints "not read (see warnings)"). */
  function mapList(list, fn) { return list ? { rows: rowsOf(list).map(fn), total: totalOf(list) } : null; }
  /** A labelled list of a section, as the CLI prints "label (total):" and its rows. label null: the section's only list. */
  function part(key, label, list) { return { key: key, label: label ? m(label) : null, list: list }; }
  function sec(key, title, parts, extra) { var s = { key: key, title: title, parts: parts, lead: null, emptyNote: null, read: parts.some(function (p) { return !!p.list; }) }; Object.keys(extra || {}).forEach(function (k) { s[k] = extra[k]; }); return s; }

  /** What each pass-over code of the dispatcher means (a copy of PASS_OVER in overview.ts, so the texts the server writes are known and translated). */
  var PASS_OVER = { 'workspace-unmapped': 'The project has no workspace on this machine (machines file).', 'machine-full': 'The machine is at its limit of live runs.', 'workspace-busy': 'The workspace is in use by another holder (grant).', 'workspace-queued': 'An earlier task for the same workspace asked first and is waiting for it.', 'resource-check': 'A machine it needs is being checked; the next round decides.', 'workspace-config': 'The workspace names a resource that no resource file defines (machines file).', 'no-profile': 'No worker profile exists for the tier of the task.', 'no-provider-with-required-capabilities': 'No provider offers what the profile needs.', 'provider-at-limit': 'Every fitting provider is at its limit of live runs (machines file).', 'task-has-live-run': 'The task already has a live run.', 'start-failed': 'The run did not start.', 'task-changed': 'The task changed while the run was starting.' };
  /** A text of the server: a known English text is a message to translate, any other text is shown as it is. */
  var SERVER_TEXT = ['Held by the system.', 'The round passed the task over.'];
  function known(text) { var k = SERVER_TEXT.indexOf(text) >= 0 || Object.keys(PASS_OVER).some(function (c) { return PASS_OVER[c] === text; }); return k ? m(text) : m('{r}', { r: text || '' }); }

  var WORKER = { kimbiseo: 'kim', session: 'session', person: 'person', llm: 'llm', owner: 'owner' };
  var HELD_BY = { owner: { kind: 'owner', name: 'Owner' }, coordinator: { kind: 'session', name: 'Coordinator', fixed: true }, session: { kind: 'session', name: 'Session', fixed: true }, system: { kind: 'kim', name: 'KimBiseo' }, import: { kind: 'person', name: 'Import', fixed: true } };
  var WAKE_TEXT = { resume: 'The held task resumes.', promote: 'The task is promoted through the gate.', reopen: 'The task is reopened.', note: 'A note is added to the task.' };
  var STUCK_NEXT = { 'each-round': 'Tried again every round; it starts when the reason is gone.', 'owner-resume': 'Waits for the owner or a coordinator to resume it.' };

  // 1. Running now: every live run, the worker, the machine, since when, OVERDUE
  function nowSection(doc) {
    var runs = doc.now ? mapList(doc.now.runs, function (r) {
      var kind = WORKER[r.worker && r.worker.kind] || 'kim';
      var who = kind === 'kim' ? { kind: 'kim', name: 'KimBiseo' } : { kind: kind, name: oneLine(r.worker.actor || r.worker.id, 64) };
      var lines = [];
      if (r.machine) lines.push(m('on {m}', { m: r.machine }));
      if (r.overdue) lines.push(m('OVERDUE'));
      return row(r.taskId, r.title, { who: who, lines: lines, side: at(r.since) });
    }) : null;
    return sec('now', 'Running now', [part('runs', null, runs)], { emptyNote: doc.now && doc.now.empty === 'no-live-run' ? 'No KimBiseo run is live. Work that a session does without claiming a task is not recorded here.' : null });
  }

  // 2. Next: the ready queue in the dispatcher's order with each task's status, the scheduled wakes, the waits
  function nextSection(doc) {
    var nx = doc.next || {};
    var queue = mapList(nx.queue, function (q) {
      var status = q.status === 'next' ? m('takes the next free slot')
        : q.status === 'external' ? m('for an external worker: no KimBiseo run starts')
        : q.status === 'not-due' ? m('not before {t}', { t: at(q.notBefore) })
        : q.since ? m('passed over since {t}: {why}', { t: at(q.since), why: PASS_OVER[q.reason] ? m(PASS_OVER[q.reason]) : q.detail || q.reason || 'unknown' })
        : m('passed over: {why}', { why: PASS_OVER[q.reason] ? m(PASS_OVER[q.reason]) : q.detail || q.reason || 'unknown' });
      var lines = [m('priority {p}', { p: q.priority }), status];
      if (q.status === 'external' && q.assignees && q.assignees.length) lines.push(m('asked: {who}', { who: { who: q.assignees } }));
      if (q.noEligibleReviewer) lines.push(m('No one can review this result: add an assignee.'));
      return row(q.taskId, q.title, { lines: lines });
    });
    var wakes = mapList(nx.wakes, function (w) {
      var lines = [m(WAKE_TEXT[w.effect] || '{e}', { e: w.effect })];
      if (w.everySec) lines.push(m('every {s} s', { s: w.everySec }));
      if (w.external) lines.push(m('No KimBiseo run starts: the task is for an external worker.'));
      return row(w.taskId, w.title, { lines: lines, side: at(w.wakeAt) });
    });
    var waits = mapList(nx.waits, function (w) {
      var then = w.onExpire === 'judgment' ? m('A judgment run decides again at {t}.', { t: at(w.until) })
        : w.onExpire === 'recheck_extend' ? m('Rechecked at {t}.', { t: at(w.until) })
        : w.onExpire === 'escalate_user' ? m('The owner is asked at {t}.', { t: at(w.escalateAfter) })
        : m('The task fails at {t}.', { t: at(w.until) });
      return row(w.taskId, w.title, { lines: [m('{kind} wait: {label}', { kind: { word: 'wait', of: w.kind }, label: oneLine(w.label, 80) }), then], side: at(w.until) });
    });
    return sec('next', 'Next', [part('queue', 'Ready queue', queue), part('wakes', 'Scheduled wakes', wakes), part('waits', 'Waits', waits)]);
  }

  // 3. Waiting on the owner: the change lists registered as ready, the results, the questions, the things only the owner can do
  function ownerSection(doc) {
    var o = doc.owner || {};
    function change(c) { return row(c.taskId, c.change + (c.description ? ' ' + oneLine(c.description, 80) : ''), { href: null, cl: c.change, link: c.link ? { href: /^https?:[/][/]/i.test(c.link) ? c.link : null, text: c.link } : null }); }
    // a question shows the line the CLI prints; never its options or the state of its task (the text has neither)
    function review(a) { var lines = a.summary ? [m('{q}', { q: oneLine(a.summary, 100) })] : []; lines.push(m('waiting since {t}', { t: at(a.since) })); return row(a.taskId, a.title, { lines: lines }); }
    function question(a) { return row(a.taskId, a.title, { lines: [m('{q}', { q: oneLine(a.question, 100) })] }); }
    return sec('owner', 'Waiting on the owner', [
      part('submit', 'Change lists registered as ready', mapList(o.submit, change)),
      part('review', 'Results waiting for the owner', mapList(o.review, review)),
      part('decide', 'Questions waiting for the owner', mapList(o.decide, question)),
      part('act', 'Things only the owner can do', mapList(o.act, question)),
    ]);
  }

  // 4. Stuck: why (the server's words), since when, what happens next
  function stuckSection(doc) {
    var bl = mapList(doc.blocked, function (b) {
      var code = b.next && b.next.code;
      var next = code === 'judgment-at' ? m('A judgment run decides again at {t}.', { t: at(b.next.at) }) : m(STUCK_NEXT[code] || '{c}', { c: code || '' });
      return row(b.taskId, b.title, { lines: [known(b.reason), next], side: at(b.since) });
    });
    return sec('blocked', 'Stuck', [part('stuck', null, bl)]);
  }

  // 5. Held: how many and by whom, then the tasks held on purpose
  function heldSection(doc) {
    var h = doc.held;
    if (!h) return sec('held', 'Held', [part('rows', 'Held on purpose', null)]);
    var by = (h.groups || []).map(function (g) { return g.heldBy === 'import' ? m('{n} imported from Song, not sorted yet', { n: g.count }) : m('{n} held by {who}', { n: g.count, who: { by: g.heldBy } }); });
    var rows = mapList(h.rows, function (x) { return row(x.taskId, x.title, { who: HELD_BY[x.heldBy] || { kind: 'person', name: x.by }, lines: x.reason ? [m('{r}', { r: oneLine(x.reason, 60) })] : [], side: at(x.heldAt) }); });
    return sec('held', 'Held', [part('rows', 'Held on purpose', rows)], { lead: { total: h.total, by: by } });
  }

  /** The sections of a report document. An unknown schema gives no sections (the view says the page does not know it). */
  function fromDoc(doc) {
    if (!doc || doc.schema !== 'kim.report.progress/2') return null;
    return [nowSection(doc), nextSection(doc), ownerSection(doc), stuckSection(doc), heldSection(doc)];
  }

  /** The page model: { known, schema, at, partial, warnings, sections }. */
  function model(doc) {
    var sections = fromDoc(doc);
    return { known: !!sections, schema: doc && doc.schema, at: doc && doc.at, partial: !!(doc && doc.partial), warnings: (doc && doc.warnings) || [], sections: sections || [] };
  }

  /**
   * The owner's number for the board head: the lists of "Waiting on the owner" added up, { n, more }. more: a list was not read, so the number is a lower
   * bound; n is null when none was read or the document is not known.
   */
  function ownerCount(doc) {
    var s = (fromDoc(doc) || []).filter(function (x) { return x.key === 'owner'; })[0];
    if (!s || !s.read) return { n: null, more: false };
    var n = 0; var more = false;
    s.parts.forEach(function (p) { if (p.list) n += p.list.total; else more = true; });
    return { n: n, more: more };
  }

  /** "Projects (n of total)": the busiest projects in detail, as the CLI prints them. null when the document has no projects. */
  function projectsOf(doc) {
    var pr = doc && doc.projects; if (!pr) return null;
    function task(t) { return row(t.id, t.title, { state: t.state, lines: [m('priority {p}', { p: t.priority })] }); }
    function blocked(b) {
      // the CLI prints the one wording of the state (stateLabel); the page puts the same label in words from its locale key and values
      var why = b.why === 'owner' ? m('waits on the owner ({k})', { k: { kind: b.askKind } }) : b.words ? m('{r}', { r: { label: b.words } }) : m('{r}', { r: oneLine(b.text, 120) });
      return row(b.id, b.title, { state: b.state, lines: [m('priority {p}', { p: b.priority }), why] });
    }
    function recent(e) { return row(e.taskId, oneLine(e.text, 80), { lines: [m('{kind} by {by}', { kind: { word: 'entry', of: e.kind }, by: { who: [e.by] } })], side: at(e.at) }); }
    function ms(x) { return x ? m('{id} {title} ({status})', { id: x.id, title: oneLine(x.title, 60), status: { word: 'milestone', of: x.status } }) : m('none'); }
    return { total: totalOf(pr), rows: rowsOf(pr).map(function (p) {
      return { id: p.id, title: p.title, milestones: p.milestones || null, now: p.current !== undefined ? ms(p.current) : null, next: p.current !== undefined ? ms(p.next) : null,
        parts: [part('running', 'Running', mapList(p.running, task)), part('candidates', 'Candidates', mapList(p.candidates, task)), part('blocked', 'Blocked', mapList(p.blocked, blocked)), part('recent', 'Recent', mapList(p.recent, recent))] };
    }) };
  }

  /** "All projects (total)": every project in the server's order (group first by groupRank, the no-project row last), with its group, counts and top tasks. */
  function allProjectsOf(doc) {
    var pp = doc && doc.projectProgress; if (!pp) return null;
    return { total: totalOf(pp), rows: rowsOf(pp).map(function (p) {
      var top = p.top || { total: 0, rows: [] };
      return { id: p.id, title: p.title || '', status: p.status || null, group: p.group || '-', rank: typeof p.rank === 'number' ? p.rank : null, milestones: p.milestones || null, current: p.current ? p.current.title : null, counts: p.counts || null,
        top: { total: totalOf(top), rows: rowsOf(top).map(function (t) { return { id: String(t.taskId), title: t.title, state: stateOf(t.state), label: t.stateLabel || null }; }) } };
    }) };
  }

  root.KimReport = { SECTION_KEYS: SECTION_KEYS, model: model, ownerCount: ownerCount, projectsOf: projectsOf, allProjectsOf: allProjectsOf, passOverText: function (code) { return PASS_OVER[code]; } };
})(typeof window !== 'undefined' ? window : globalThis);
`;
