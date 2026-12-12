// The report page model (#/report, `kim report progress`): turns the report document of the server into the five sections the owner reads first
// (now running, next to run, the owner's to-do, blocked, waiting and held), the status line and the KPI strip. No DOM, no request, no translation:
// text comes out as `{ en, vals }` messages that the view translates with T, and times stay ISO strings marked `{ at }` that the view formats.
//
// The document shape belongs to the server (kim-web). This file is the only place that knows it: a new schema changes `fromDoc` here, the view stays.
// Today it reads `kim.report.progress/1`, where the five sections are derived from the per-project lists (running, candidates, blocked) and the owner turn.

/** The script of the report model: defines `KimReport` on the root object. */
export const REPORT_LOGIC_SCRIPT = String.raw`
(function (root) {
  'use strict';
  var SECTION_KEYS = ['now', 'next', 'owner', 'blocked', 'waiting'];
  var STATES = ['review', 'running', 'waiting', 'held', 'ready', 'backlog', 'done'];
  var STATE_TITLE = { backlog: 'Backlog', ready: 'Ready', running: 'Running', review: 'In review', waiting: 'Waiting', held: 'Held', done: 'Done' };

  function m(en, vals) { return { en: en, vals: vals || {} }; }
  function at(iso) { return iso ? { at: iso } : null; }
  function rowsOf(list) { return list && Array.isArray(list.rows) ? list.rows : []; }
  function totalOf(list) { return list && typeof list.total === 'number' ? list.total : rowsOf(list).length; }
  function prio(a, b) { return (b.priority || 0) - (a.priority || 0) || String(a.id).localeCompare(String(b.id), undefined, { numeric: true }); }
  function stateOf(s) { return STATES.indexOf(s) >= 0 ? s : null; }

  /** One row of a section: a task (or a CL) with its state, who has it, the lines under the title and one value on the right. */
  function taskRow(t, o) {
    return { id: String(t.id), title: t.title || '', state: stateOf(o.state || t.state), who: o.who || null, lines: o.lines || [], side: o.side || null, href: o.href || '#/item/' + encodeURIComponent(t.id) };
  }

  /**
   * Who has a task (the swappable seam of the assignee proposal, docs of task 1965): the stored assignee { kind, name } when the document carries one
   * (kind: owner, kim, session, person), else the fallback the section knows (a running task in progress/1 runs under KimBiseo).
   */
  function assigneeOf(t, fallback) {
    var a = t && t.assignee;
    if (a && typeof a === 'object' && a.kind) return { kind: a.kind, name: a.name || null };
    return fallback || null;
  }

  /** Flattens one list of every project into one list without repeats, keeping the project title for the row. */
  function across(projects, field) {
    var seen = {}; var out = []; var total = 0;
    rowsOf(projects).forEach(function (p) {
      var list = p[field];
      total += totalOf(list);
      rowsOf(list).forEach(function (r) { if (seen[r.id]) { total -= 1; return; } seen[r.id] = true; out.push({ row: r, project: p }); });
    });
    return { items: out, total: Math.max(total, out.length) };
  }

  function section(key, rows, total, extra) {
    var s = { key: key, rows: rows, total: Math.max(total || 0, rows.length), groups: null, read: true };
    Object.keys(extra || {}).forEach(function (k) { s[k] = extra[k]; });
    return s;
  }

  // ---- kim.report.progress/1 ----
  function fromProgress1(doc) {
    var pr = doc.projects;
    var read = !!pr;
    // the server sends a few projects and a few rows per list (each list keeps its full total); a section built from cut lists says so with cut
    var projCut = !!pr && totalOf(pr) > rowsOf(pr).length;
    var KIM = { kind: 'kim', name: 'KimBiseo' };

    // 4 and 5 first: the blocked lists of the projects. A task that waits on the owner is blocked; a timed wait is waiting; a hold is held.
    var bl = across(pr, 'blocked');
    var blockedIds = {};
    var blocked = []; var waiting = [];
    bl.items.forEach(function (x) {
      var b = x.row; var proj = m('{p}', { p: x.project.title });
      if (b.why === 'owner') { blockedIds[b.id] = true; blocked.push(taskRow(b, { lines: [m('Waits for the owner: {k}', { k: { kind: b.askKind } }), proj], side: null, who: assigneeOf(b, { kind: 'owner', name: 'Owner' }) })); }
      else if (b.why === 'wait') waiting.push(taskRow(b, { state: 'waiting', lines: [m('Waits for {what}', { what: b.label }), proj], side: at(b.until), who: assigneeOf(b, null) }));
      else waiting.push(taskRow(b, { state: 'held', lines: [b.holdUntil ? m('Held until {t}', { t: at(b.holdUntil) }) : m('Held, no end time'), proj], side: null, who: assigneeOf(b, b.heldBy ? { kind: b.heldBy.kind || 'person', name: b.heldBy.name || b.heldBy } : null) }));
    });
    var blRead = read && rowsOf(pr).every(function (p) { return !!p.blocked; });
    var blCut = projCut || bl.total > bl.items.length;

    // 1. now: the running tasks of every project; in this schema a task runs only under a run of the dispatcher, so KimBiseo has it
    var run = across(pr, 'running');
    var now = section('now', run.items.map(function (x) { return taskRow(x.row, { who: assigneeOf(x.row, KIM), lines: [m('{p}', { p: x.project.title })] }); }), run.total, { read: read, cut: projCut });

    // 2. next: the dispatcher starts only ready tasks, the higher priority number first, and not one that waits on the owner. In this schema the
    // candidates of a project are every open task of its current milestone (backlog too) and the list is cut, so only the ready ones shown can be
    // listed; the schema has no start time and no queue.
    var cand = across(pr, 'candidates');
    var cut = projCut || cand.total > cand.items.length;
    cand.items = cand.items.filter(function (x) { return x.row.state === 'ready' && !blockedIds[x.row.id]; });
    var nextRows = cand.items.slice().sort(function (a, b) { return prio(a.row, b.row); }).map(function (x, i) {
      return taskRow(x.row, { lines: [m('{p}', { p: x.project.title })], side: m('#{n} in line', { n: i + 1 }) });
    });
    var next = section('next', nextRows, nextRows.length, { read: read, timed: false, cut: cut });

    // 3. the owner's to-do (ownerTasks): CLs to hand in, then the owner's tasks
    var ot = ownerTasks(doc);
    var groups = ot.groups; var ownerTotal = ot.total; var ownerRead = ot.read;
    var owner = section('owner', [], ownerTotal, { groups: groups, read: groups.length > 0, cut: !ownerRead && groups.length > 0 });

    var blockedS = section('blocked', blocked, blocked.length, { read: blRead, cut: blCut });
    var waitingS = section('waiting', waiting, waiting.length, { read: blRead, cut: blCut });
    return [now, next, owner, blockedS, waitingS];
  }

  /**
   * The owner's to-do (the swappable seam of the state and assignee proposal): CLs to hand in first, then
   *  - with the proposal: the tasks assigned to the owner, grouped by state in the order of STATES (doc.owner.tasks: rows with state),
   *  - today: the open questions by kind (decide, do, check a result).
   * Each category may be missing when it could not be read; then read is false and the count is a lower bound.
   */
  function ownerTasks(doc) {
    var o = doc.owner || {};
    var groups = [];
    var ownerTotal = 0;
    var ownerRead = true;
    if (o.submit) {
      groups.push({ key: 'submit', label: m('Hand in'), total: totalOf(o.submit), rows: rowsOf(o.submit).map(function (s) {
        return { id: s.taskId, title: s.ref + (s.description ? ' ' + s.description : ''), state: null, who: null, lines: [m('#{id} {t}', { id: s.taskId, t: s.title })], side: s.registeredAt ? at(s.registeredAt) : null, href: s.url || '#/item/' + encodeURIComponent(s.taskId), isNew: !!s.new, cl: s.ref };
      }) });
      ownerTotal += totalOf(o.submit);
    } else ownerRead = false;
    if (o.tasks) {
      var byState = {};
      rowsOf(o.tasks).forEach(function (t) { var st = stateOf(t.state) || 'backlog'; (byState[st] = byState[st] || []).push(t); });
      STATES.forEach(function (st) {
        var rows = byState[st]; if (!rows) return;
        groups.push({ key: 'state:' + st, label: m(STATE_TITLE[st]), total: rows.length, rows: rows.slice().sort(prio).map(function (t) { return taskRow(t, { who: assigneeOf(t, { kind: 'owner', name: 'Owner' }), lines: t.why ? [m('{w}', { w: t.why })] : [] }); }) });
        ownerTotal += rows.length;
      });
      var hidden = totalOf(o.tasks) - rowsOf(o.tasks).length;
      if (hidden > 0) ownerRead = false; // a cut list: the count is a lower bound
      return { groups: groups, total: ownerTotal + Math.max(0, hidden), read: ownerRead };
    }
    [['decide', 'Decide'], ['act', 'Do'], ['review', 'Check a result']].forEach(function (k) {
      var list = o[k[0]];
      if (!list) { ownerRead = false; return; }
      ownerTotal += totalOf(list);
      groups.push({ key: k[0], label: m(k[1]), total: totalOf(list), rows: rowsOf(list).map(function (a) {
        return { id: a.taskId, title: a.title, state: null, who: { kind: 'owner', name: 'Owner' }, lines: [m('{q}', { q: a.question })], side: at(a.createdAt), href: a.taskId ? '#/item/' + encodeURIComponent(a.taskId) : null, isNew: !!a.new };
      }) });
    });
    return { groups: groups, total: ownerTotal, read: ownerRead };
  }

  /** The sections of a report document. An unknown schema gives no sections (the view says the page does not know it). */
  function fromDoc(doc) {
    if (doc && doc.schema === 'kim.report.progress/1') return fromProgress1(doc);
    return null;
  }

  /** A count as shown: null when the section could not be read, else the number and more: true when it is a lower bound. */
  function count(s) { return { n: s.read ? s.total : null, more: s.read && !!s.cut }; }

  /** The KPI strip: one number per section, with a tone when the number asks for attention. */
  function kpis(sections) {
    var by = {}; sections.forEach(function (s) { by[s.key] = s; });
    function k(key, label, tone) { var c = count(by[key]); return { key: key, label: label, n: c.n, more: c.more, tone: c.n ? tone : null }; }
    return [k('now', 'Running now', null), k('next', 'Next to run', null), k('owner', 'For the owner', 'accent'), k('blocked', 'Blocked', 'bad'), k('waiting', 'Waiting or held', 'warn')];
  }

  /** The status line: what the owner must do, what moves, what is stuck. Parts with strong: true are the ones to read first. A part whose section
   * could not be read says so instead of saying "nothing". n is a number, or a text like 2+ when the count is a lower bound. */
  function status(sections) {
    var by = {}; sections.forEach(function (s) { by[s.key] = s; });
    function n(key) { var c = count(by[key]); return c.more ? c.n + '+' : c.n; }
    function has(key) { return by[key].read && by[key].total > 0; }
    var parts = [];
    if (!by.owner.read || (by.owner.cut && by.owner.total === 0)) parts.push({ msg: m('your to-do could not be read'), strong: true });
    else parts.push(has('owner') ? { msg: m('{n} for you', { n: n('owner') }), strong: true } : { msg: m('Nothing for you') });
    if (!by.now.read) parts.push({ msg: m('what runs could not be read'), strong: true });
    else parts.push(has('now') ? { msg: m('{n} running', { n: n('now') }) } : { msg: m('nothing running'), strong: has('next') });
    if (has('next')) parts.push({ msg: m('{n} next in line', { n: n('next') }) });
    if (has('blocked')) parts.push({ msg: m('{n} blocked', { n: n('blocked') }), strong: true });
    if (has('waiting')) parts.push({ msg: m('{n} waiting or held', { n: n('waiting') }) });
    return parts;
  }

  /** The page model: { known, at, partial, warnings, sections, kpis, status }. */
  function model(doc) {
    var sections = fromDoc(doc);
    if (!sections) return { known: false, schema: doc && doc.schema, at: doc && doc.at, partial: false, warnings: (doc && doc.warnings) || [], sections: [], kpis: [], status: [] };
    return { known: true, schema: doc.schema, at: doc.at, partial: !!doc.partial, warnings: doc.warnings || [], sections: sections, kpis: kpis(sections), status: status(sections) };
  }

  root.KimReport = { SECTION_KEYS: SECTION_KEYS, model: model, assigneeOf: assigneeOf, ownerTasks: ownerTasks };
})(typeof window !== 'undefined' ? window : globalThis);
`;
