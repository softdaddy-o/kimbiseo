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
      // the state line is the report's one wording (stateLabel: a locale key and its values); an older document without it keeps the old lines
      else if (b.why === 'wait') waiting.push(taskRow(b, { state: 'waiting', lines: [b.status ? m(b.status.key, b.status.vals) : m('Waits for {what}', { what: b.label }), proj], side: at(b.until), who: assigneeOf(b, null) }));
      else waiting.push(taskRow(b, { state: 'held', lines: [b.status ? m(b.status.key, b.status.vals) : b.holdUntil ? m('Held until {t}', { t: at(b.holdUntil) }) : m('Held, no end time'), proj], side: null, who: assigneeOf(b, b.heldBy ? { kind: b.heldBy.kind || 'person', name: b.heldBy.name || b.heldBy } : null) }));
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

  // ---- kim.report.progress/2 (docs/architecture/reports.md section 6): the server answers the five questions; this maps them to sections ----
  var WORKER = { kimbiseo: 'kim', session: 'session', person: 'person', owner: 'owner' };
  var HELD_BY = { owner: { kind: 'owner', name: 'Owner' }, coordinator: { kind: 'session', name: 'Coordinator', fixed: true }, session: { kind: 'session', name: 'Session', fixed: true }, system: { kind: 'kim', name: 'KimBiseo' }, import: { kind: 'person', name: 'Import', fixed: true } };
  /** A list mapped to rows: { rows, total, cut }; an absent list gives null (not read). A /2 total is exact even when the rows are shortened, so cut stays false (the view says how many more). */
  function mapList(list, fn) { if (!list) return null; var rows = rowsOf(list).map(fn); return { rows: rows, total: totalOf(list), cut: false }; }
  function itemHref(id) { return id ? '#/item/' + encodeURIComponent(id) : null; }
  function row2(id, title, o) { return { id: id ? String(id) : '', title: title || '', state: stateOf(o.state), who: o.who || null, lines: o.lines || [], side: o.side || null, href: o.href === undefined ? itemHref(id) : o.href, isNew: false, cl: o.cl }; }
  var PASS_OVER = { 'workspace-unmapped': 'The project has no workspace on this machine (machines file).', 'machine-full': 'The machine is at its limit of live runs.', 'no-profile': 'No worker profile exists for the tier of the task.', 'no-provider-with-required-capabilities': 'No provider offers what the profile needs.', 'provider-at-limit': 'Every fitting provider is at its limit of live runs (machines file).', 'task-has-live-run': 'The task already has a live run.', 'start-failed': 'The run did not start.', 'task-changed': 'The task changed while the run was starting.' };
  function passOver(text) { var known = Object.keys(PASS_OVER).some(function (k) { return PASS_OVER[k] === text; }); return known ? m(text) : m('{r}', { r: text || '' }); }
  function shortId(id) { var s = String(id || ''); var i = s.lastIndexOf(':'); s = i >= 0 ? s.slice(i + 1) : s; return s.length > 12 ? s.slice(0, 8) : s; }
  /** Groups of one section: each { key, label, list } with a mapped list; absent lists make the section a lower bound, all absent make it unread. */
  function grouped(key, parts, extra) {
    var groups = []; var total = 0; var missing = 0; var cut = false;
    parts.forEach(function (p) {
      if (!p.list) { missing++; return; }
      groups.push({ key: p.key, label: p.label, total: p.list.total, listed: p.list.listed === undefined ? p.list.total : p.list.listed, rows: p.list.rows, note: p.note || null, uncounted: !!p.uncounted });
      if (!p.uncounted) total += p.list.total; if (p.list.cut) cut = true;
    });
    var s = section(key, [], total, { groups: groups, read: groups.length > 0, cut: groups.length > 0 && (missing > 0 || cut), partRead: groups.length > 0 && missing > 0 });
    Object.keys(extra || {}).forEach(function (k) { s[k] = extra[k]; });
    return s;
  }

  function fromProgress2(doc) {
    // 1. now: the live runs of every kind; a session or a person shows by its id
    var now;
    if (!doc.now) now = section('now', [], 0, { read: false });
    else {
      var runs = mapList(doc.now.runs, function (r) {
        var kind = WORKER[r.worker && r.worker.kind] || 'kim';
        var who = assigneeOf(r, kind === 'kim' ? { kind: 'kim', name: 'KimBiseo' } : { kind: kind, name: kind === 'session' ? shortId(r.worker.id) : String(r.worker.id || '') });
        var lines = [];
        if (r.kind === 'judgment') lines.push(m('A judgment run'));
        if (r.machine) lines.push(m('on {m}', { m: r.machine }));
        if (r.overdue) lines.push(m('Past its due time'));
        return row2(r.taskId, r.title, { state: 'running', who: who, lines: lines, side: at(r.since) });
      });
      now = section('now', runs.rows, runs.total, { read: true, cut: runs.cut, emptyNote: doc.now.empty === 'no-live-run' ? 'No live run. Work a session does without claiming a task is not recorded.' : null });
    }

    // 2. next: the dispatcher queue in its order, then the scheduled wakes
    var nx = doc.next || {};
    var pos = 0;
    var queue = mapList(nx.queue, function (q) {
      var lines = []; var side = null;
      if (q.status === 'next') { pos++; side = m('#{n} in line', { n: pos }); }
      else if (q.status === 'not-due') side = m('not before {t}', { t: at(q.notBefore) });
      else if (q.status === 'external') lines.push(m('For an external worker: no KimBiseo run starts'));
      else lines.push(PASS_OVER[q.reason] ? m(PASS_OVER[q.reason]) : m('Passed over: {why}', { why: q.detail || q.reason || '' }));
      if (q.project) lines.push(m('{p}', { p: q.project }));
      return row2(q.taskId, q.title, { state: 'ready', lines: lines, side: side, who: q.executor === 'external' ? null : { kind: 'kim', name: 'KimBiseo' } });
    });
    var wakes = mapList(nx.wakes, function (w) {
      var EFFECT = { resume: 'The held task resumes', promote: 'The task is promoted', reopen: 'The task is reopened', note: 'A note is added' };
      var lines = [m(EFFECT[w.effect] || w.effect)];
      if (w.external) lines.push(m('For an external worker: no KimBiseo run starts'));
      if (w.note) lines.push(m('{n}', { n: String(w.note).replace(/\s+/g, ' ').slice(0, 160) }));
      return row2(w.taskId, w.title, { state: w.state, lines: lines, side: at(w.wakeAt) });
    });
    var next = grouped('next', [{ key: 'queue', label: m('Queue'), list: queue }, { key: 'wakes', label: m('Scheduled wakes'), list: wakes }], { timed: true });

    // 3. the owner: change lists to hand in first, then the questions, named by the state of their task
    var o = doc.owner || {};
    function change(c) { return row2(c.taskId, c.change + (c.description ? ' ' + c.description : ''), { href: c.link || itemHref(c.taskId), cl: c.change, side: typeof c.files === 'number' ? m(c.files === 1 ? '1 file' : '{n} files', { n: c.files }) : null, lines: [!c.registered ? m('Not registered: made outside KimBiseo') : c.taskId ? m('#{id}', { id: c.taskId }) : m('Registered')].concat(c.notReady ? [m('Missing: {what}', { what: c.notReady.join(', ') })] : []) }); }
    // an ask shows the state of its task (the row's state; without one, the state its list implies) and its question (or the result's first line); never its options
    function ask(state) { return function (a) { var q = a.summary || a.question; return row2(a.taskId, a.title, { state: a.state || state, who: { kind: 'owner', name: 'Owner' }, lines: q ? [m('{q}', { q: q })] : [], side: at(a.since) }); }; }
    // submit: the ledger's change lists ready to hand in; outside: every other pending change list that passes the P4 check (never cut)
    var ownerGroups = [{ key: 'submit', label: m('Registered CLs ready to submit'), list: mapList(o.submit, change) }, { key: 'outside', label: m('My CLs that passed the P4 check'), list: mapList(o.outside, change) }];
    if (o.tasks) ownerGroups = ownerGroups.concat(ownerTasks(doc).groups.filter(function (g) { return g.key !== 'submit'; }).map(function (g) { return { key: g.key, label: g.label, list: { rows: g.rows, total: g.total, cut: false } }; }));
    else ownerGroups = ownerGroups.concat([
      { key: 'review', label: m('Result waiting for review'), list: mapList(o.review, ask('review')) },
      { key: 'decide', label: m('Waiting for your answer'), list: mapList(o.decide, ask('waiting')) },
      { key: 'act', label: m('Your action'), list: mapList(o.act, ask('waiting')) },
    ]);
    if (o.notReady) ownerGroups.push({ key: 'notReady', label: m('CLs not ready'), list: mapList(o.notReady, change), uncounted: true });
    var owner = grouped('owner', ownerGroups);

    // 4. blocked: why, since when, what happens next
    var blocked;
    var bl = mapList(doc.blocked, function (b) {
      var NEXT = { 'judgment-at': 'A judgment run decides again at {t}', 'each-round': 'Tried again every round', 'owner-resume': 'Waits for the owner or a coordinator to resume it' };
      return row2(b.taskId, b.title, { lines: [passOver(b.reason), b.next && b.next.code === 'judgment-at' && !b.next.at ? m('A judgment run decides again') : m(NEXT[b.next && b.next.code] || '{c}', { t: at(b.next && b.next.at), c: b.next && b.next.code })], side: at(b.since) });
    });
    blocked = bl ? section('blocked', bl.rows, bl.total, { read: true, cut: bl.cut }) : section('blocked', [], 0, { read: false });

    // 5. waiting and held: the timed waits, then the holds made on purpose (who and why); the import's bulk holds are counted, not listed
    var waits = mapList(nx.waits, function (w) {
      var ON = { judgment: 'Then a judgment run decides', recheck_extend: 'Then it is checked again', escalate_user: 'Then the owner is asked', fail: 'Then the task fails' };
      return row2(w.taskId, w.title, { state: 'waiting', lines: [m('Waits for {what}', { what: w.label }), m(ON[w.onExpire] || '{c}', { c: w.onExpire })], side: at(w.until) });
    });
    var held = null; var heldNote = null;
    if (doc.held) {
      held = mapList(doc.held.rows, function (h) { return row2(h.taskId, h.title, { state: 'held', who: assigneeOf(h, HELD_BY[h.heldBy] || { kind: 'person', name: h.by }), lines: [!h.reason || h.reason === 'user' ? m('Held by hand') : m('{r}', { r: h.reason })], side: at(h.heldAt) }); });
      held.listed = held.total;
      held.total = Math.max(doc.held.total, held.listed);
      var imp = (doc.held.groups || []).filter(function (g) { return g.heldBy === 'import'; })[0];
      if (imp && imp.count > 0) heldNote = m('{n} held by the import are counted, not listed', { n: imp.count });
    }
    var waiting = grouped('waiting', [{ key: 'waits', label: m('Waiting'), list: waits }, { key: 'held', label: m('Held'), list: held, note: heldNote }]);
    oneSectionEach([owner, blocked, now, next, waiting]);
    // the queue position counts only the rows that stayed in next
    var n = 0; next.groups.forEach(function (g) { g.rows.forEach(function (x) { if (x.side && x.side.en === '#{n} in line') x.side = m('#{n} in line', { n: ++n }); }); });
    return [now, next, owner, blocked, waiting];
  }

  /** One task, one row: a task shows only in the most urgent section it is in (owner, blocked, now, next, waiting), once (its first group), and the counts drop
   * the rows taken out. TEMPORARY: the server should apply this rule in progress/2; remove this when it does. Only listed rows can be matched. A change-list row is about the change list, not its task: every one stays and none hides a task row. */
  function oneSectionEach(order) {
    var seen = {};
    function keep(rows) { var out = rows.filter(function (x) { if (!x.id || x.cl) return true; if (seen[x.id]) return false; seen[x.id] = true; return true; }); return { rows: out, dropped: rows.length - out.length }; }
    order.forEach(function (sec) {
      if (sec.groups) sec.groups.forEach(function (g) { var k = keep(g.rows); g.rows = k.rows; g.total -= k.dropped; g.listed -= k.dropped; if (!g.uncounted) sec.total -= k.dropped; });
      else { var k = keep(sec.rows); sec.rows = k.rows; sec.total -= k.dropped; }
    });
  }

  /** The sections of a report document. An unknown schema gives no sections (the view says the page does not know it). */
  function fromDoc(doc) {
    if (doc && doc.schema === 'kim.report.progress/1') return fromProgress1(doc);
    if (doc && doc.schema === 'kim.report.progress/2') return fromProgress2(doc);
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

  /**
   * Project progress: every project of the report, by group, so a project whose tasks are all held or in the backlog still shows. Groups come in the
   * server's order (groupRank, from its configuration; without it the order the rows came in); the first one is shown open. Inside a group active projects
   * come first, then by roadmap rank. Fields a server does not send yet are left out: counts (open tasks by state), top (the first open tasks), group,
   * groupRank, status, rank. Without top the running and ready rows stand in.
   * The document's projectProgress (every project of any status, with counts and top) is read when it is there, else its projects (active ones only).
   * Returns null when the document has neither.
   */
  var OPEN_STATES = ['running', 'waiting', 'held', 'ready', 'backlog'];
  function projectsOf(doc) {
    var pr = doc && (doc.projectProgress || doc.projects); if (!pr) return null;
    var byGroup = Object.create(null); var order = [];
    rowsOf(pr).forEach(function (p) {
      var counts = p.counts && typeof p.counts === 'object' ? p.counts : null;
      var open = counts ? OPEN_STATES.reduce(function (a, k) { return a + (typeof counts[k] === 'number' ? counts[k] : 0); }, 0) : null;
      var top;
      // top is a list ({ total, rows }) or, in projectProgress, an array of at most three; its total is then the open tasks of the counts
      var topRows = Array.isArray(p.top) ? p.top : p.top ? rowsOf(p.top) : null;
      if (topRows) top = { rows: topRows.slice(0, 3).map(function (t) { return { id: String(t.taskId), title: t.title, state: stateOf(t.state), label: t.stateLabel || null }; }), total: Array.isArray(p.top) ? Math.max(open === null ? 0 : open, topRows.length) : totalOf(p.top) };
      else {
        var some = rowsOf(p.running).concat(rowsOf(p.candidates)).slice(0, 3);
        top = some.length ? { rows: some.map(function (t) { return { id: String(t.id || t.taskId), title: t.title, state: stateOf(t.state) }; }), total: some.length } : null;
      }
      var row = { id: p.id, title: p.title || p.id || '', status: p.status || null, rank: typeof p.rank === 'number' ? p.rank : null, milestones: p.milestones || null, current: p.current ? p.current.title : null, counts: counts, open: open, top: top };
      var g = p.group === undefined ? '' : p.group || '-';
      if (!byGroup[g]) { byGroup[g] = []; order.push({ name: g, rank: typeof p.groupRank === 'number' ? p.groupRank : null, seen: order.length }); }
      byGroup[g].push(row);
    });
    var groups = order.slice().sort(function (a, b) { return (a.rank === null ? 1e9 : a.rank) - (b.rank === null ? 1e9 : b.rank) || a.seen - b.seen; }).map(function (g) {
      var rows = byGroup[g.name].slice().sort(function (a, b) { return (a.status === 'active' ? 0 : 1) - (b.status === 'active' ? 0 : 1) || (a.rank === null ? 1e9 : a.rank) - (b.rank === null ? 1e9 : b.rank); });
      return { name: g.name, projects: rows };
    });
    return { total: totalOf(pr), listed: rowsOf(pr).length, groups: groups };
  }

  /** The owner's number of a report document, as the report's KPI shows it: { n, more }; n is null when the document cannot give it. */
  function ownerCount(doc) {
    var mdl = model(doc);
    var k = mdl.known ? mdl.kpis.filter(function (x) { return x.key === 'owner'; })[0] : null;
    return k ? { n: k.n, more: !!k.more } : { n: null, more: false };
  }

  root.KimReport = { SECTION_KEYS: SECTION_KEYS, model: model, ownerCount: ownerCount, projectsOf: projectsOf, assigneeOf: assigneeOf, ownerTasks: ownerTasks, passOverText: function (code) { return PASS_OVER[code]; } };
})(typeof window !== 'undefined' ? window : globalThis);
`;
