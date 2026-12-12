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
  var STATES = ['backlog', 'ready', 'running', 'review', 'waiting', 'held', 'done'];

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
    var KIM = { kind: 'kim', name: 'KimBiseo' };

    // 1. now: the running tasks of every project; in this schema a task runs only under a run of the dispatcher, so KimBiseo has it
    var run = across(pr, 'running');
    var now = section('now', run.items.map(function (x) { return taskRow(x.row, { who: x.row.assignee || KIM, lines: [m('{p}', { p: x.project.title })] }); }), run.total, { read: read });

    // 2. next: the dispatcher starts only ready tasks, the higher priority number first. In this schema the candidates of a project are every open task of
    // its current milestone (backlog too) and the list is cut, so only the ready ones shown can be listed; the schema has no start time and no queue.
    var cand = across(pr, 'candidates');
    var cut = cand.total > cand.items.length;
    cand.items = cand.items.filter(function (x) { return x.row.state === 'ready'; });
    cand.total = cand.items.length;
    var nextRows = cand.items.slice().sort(function (a, b) { return prio(a.row, b.row); }).map(function (x, i) {
      return taskRow(x.row, { lines: [m('{p}', { p: x.project.title })], side: m('#{n} in line', { n: i + 1 }) });
    });
    var next = section('next', nextRows, cand.total, { read: read, timed: false, cut: cut });

    // 3. the owner's to-do: CLs to hand in, then the questions by kind (decide, do, review); each category may be missing when it could not be read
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
    [['decide', 'Decide'], ['act', 'Do'], ['review', 'Check a result']].forEach(function (k) {
      var list = o[k[0]];
      if (!list) { ownerRead = false; return; }
      ownerTotal += totalOf(list);
      groups.push({ key: k[0], label: m(k[1]), total: totalOf(list), rows: rowsOf(list).map(function (a) {
        return { id: a.taskId, title: a.title, state: null, who: { kind: 'owner', name: 'Owner' }, lines: [m('{q}', { q: a.question })], side: at(a.createdAt), href: a.taskId ? '#/item/' + encodeURIComponent(a.taskId) : null, isNew: !!a.new };
      }) });
    });
    var owner = section('owner', [], ownerTotal, { groups: groups, read: ownerRead || groups.length > 0 });

    // 4 and 5. the blocked lists of the projects: a task that waits on the owner is blocked; a timed wait is waiting; a hold is held
    var bl = across(pr, 'blocked');
    var blocked = []; var waiting = [];
    bl.items.forEach(function (x) {
      var b = x.row; var proj = m('{p}', { p: x.project.title });
      if (b.why === 'owner') blocked.push(taskRow(b, { lines: [m('Waits for the owner: {k}', { k: b.askKind }), proj], side: null, who: { kind: 'owner', name: 'Owner' } }));
      else if (b.why === 'wait') waiting.push(taskRow(b, { state: 'waiting', lines: [m('Waits for {what}', { what: b.label }), proj], side: at(b.until) }));
      else waiting.push(taskRow(b, { state: 'held', lines: [b.holdUntil ? m('Held until {t}', { t: at(b.holdUntil) }) : m('Held, no end time'), proj], side: null, who: b.heldBy ? { kind: b.heldBy.kind || 'person', name: b.heldBy.name || b.heldBy } : null }));
    });
    var blockedS = section('blocked', blocked, blocked.length, { read: read && rowsOf(pr).every(function (p) { return !!p.blocked; }) });
    var waitingS = section('waiting', waiting, waiting.length, { read: blockedS.read });
    return [now, next, owner, blockedS, waitingS];
  }

  /** The sections of a report document. An unknown schema gives no sections (the view says the page does not know it). */
  function fromDoc(doc) {
    if (doc && doc.schema === 'kim.report.progress/1') return fromProgress1(doc);
    return null;
  }

  /** The KPI strip: one number per section, with a tone when the number asks for attention. */
  function kpis(sections) {
    var by = {}; sections.forEach(function (s) { by[s.key] = s; });
    return [
      { key: 'now', label: 'Running now', n: by.now.total, tone: null },
      { key: 'next', label: 'Next to run', n: by.next.total, more: !!by.next.cut, tone: null },
      { key: 'owner', label: 'For the owner', n: by.owner.total, tone: by.owner.total > 0 ? 'accent' : null },
      { key: 'blocked', label: 'Blocked', n: by.blocked.total, tone: by.blocked.total > 0 ? 'bad' : null },
      { key: 'waiting', label: 'Waiting or held', n: by.waiting.total, tone: by.waiting.total > 0 ? 'warn' : null },
    ];
  }

  /** The status line: what the owner must do, what moves, what is stuck. Parts with strong: true are the ones to read first. */
  function status(sections) {
    var by = {}; sections.forEach(function (s) { by[s.key] = s; });
    var parts = [];
    parts.push(by.owner.total > 0 ? { msg: m('{n} for you', { n: by.owner.total }), strong: true } : { msg: m('Nothing for you') });
    parts.push(by.now.total > 0 ? { msg: m('{n} running', { n: by.now.total }) } : { msg: m('nothing running'), strong: by.next.total > 0 });
    if (by.next.total > 0) parts.push({ msg: m('{n} next in line', { n: by.next.total }) });
    if (by.blocked.total > 0) parts.push({ msg: m('{n} blocked', { n: by.blocked.total }), strong: true });
    if (by.waiting.total > 0) parts.push({ msg: m('{n} waiting or held', { n: by.waiting.total }) });
    return parts;
  }

  /** The page model: { known, at, partial, warnings, sections, kpis, status }. */
  function model(doc) {
    var sections = fromDoc(doc);
    if (!sections) return { known: false, schema: doc && doc.schema, at: doc && doc.at, partial: false, warnings: (doc && doc.warnings) || [], sections: [], kpis: [], status: [] };
    return { known: true, schema: doc.schema, at: doc.at, partial: !!doc.partial, warnings: doc.warnings || [], sections: sections, kpis: kpis(sections), status: status(sections) };
  }

  root.KimReport = { SECTION_KEYS: SECTION_KEYS, model: model };
})(typeof window !== 'undefined' ? window : globalThis);
`;
