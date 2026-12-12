// The module pages: the shell (title, "Same in the CLI" line, refresh time) and one drawing function per page. Part of the page script (a fragment, put
// inside the page function after the board). Data comes from `KimPages.load` (contract queries the CLI also reads); text goes in with `textContent` only.
// No backslash and no backtick, so it needs no escaping.

/** The pages part of the page script. */
export const PAGES_VIEW_SCRIPT = `
  // ---- module pages ----
  var PG = root.KimPages;
  var PAGE_TITLE = { roadmap: T('Roadmap'), resources: T('Resources'), sessions: T('Sessions'), dispatcher: T('Dispatcher'), health: T('Health'), tokens: T('Tokens') };
  function taskLink(id) {
    if (id === null || id === undefined) return '-';
    var a = el('a', '', ref(id)); a.href = '#/item/' + encodeURIComponent(id); return a;
  }
  function timeCell(iso) { if (!iso) return '-'; var s = el('span', '', when(iso)); s.title = iso; return s; }
  function yesNo(v) { return v === null || v === undefined ? '-' : v ? T('yes') : T('no'); }
  function panel(title) { var p = el('section', 'kw-panel'); if (title) p.appendChild(el('h3', '', title)); return p; }


  function milestoneTable(p) {
    return UI.table([{ label: '#' }, { label: T('State') }, { label: T('Milestone') }, { label: T('Goal') }, { label: T('Deliverable') }, { label: T('Success') }, { label: T('Tasks') }],
      p.milestones.map(function (m) {
        var title = el('span', '', m.title); title.title = m.id;
        if (m.dependsOn.length > 0) title.appendChild(el('div', 'meta', T('depends on') + ' ' + m.dependsOn.join(', ')));
        var tasks = m.tasks.total === 0 ? '-' : T('{n} tasks', { n: m.tasks.total }) + ': ' + PG.TASK_STATES.filter(function (s) { return (m.tasks.byState[s] || 0) > 0; }).map(function (s) { return m.tasks.byState[s] + ' ' + s; }).join(', ');
        return [String(m.order), UI.badge(m.status, m.status === 'done' ? 'ok' : m.status === 'active' ? 'warn' : 'muted'), title, m.goal || '-', m.deliverable || '-', m.success || '-', tasks];
      }), T('No milestones'));
  }

  function drawRoadmap(box, d) {
    if (d.projects.length === 0) box.appendChild(UI.emptyState(T('No project'), ''));
    d.projects.forEach(function (p) {
      var panel_ = panel('');
      var h = el('h3', ''); var a = el('a', '', p.id + ' ' + p.title); a.href = '#/roadmap/' + encodeURIComponent(p.id); h.appendChild(a); h.appendChild(document.createTextNode(' ')); h.appendChild(UI.badge(p.status, p.status === 'active' ? 'ok' : 'muted'));
      panel_.appendChild(h);
      panel_.appendChild(el('p', 'meta', T('{n} milestones', { n: p.milestones.length }) + ', ' + (p.tasks.total === 0 ? T('no tasks') : T('{n} tasks', { n: p.tasks.total }) + ': ' + PG.TASK_STATES.filter(function (s) { return (p.tasks.byState[s] || 0) > 0; }).map(function (s) { return p.tasks.byState[s] + ' ' + s; }).join(', '))));
      if (p.goal) { var g = el('pre', 'kw-goal', p.goal); panel_.appendChild(g); }
      panel_.appendChild(milestoneTable(p));
      if (p.milestones.length > 0 && p.unassigned.total > 0) panel_.appendChild(el('p', 'meta', T('Without a milestone') + ': ' + T('{n} tasks', { n: p.unassigned.total })));
      box.appendChild(panel_);
    });
  }

  function drawResources(box, d) {
    if (d.machines.length === 0) box.appendChild(UI.emptyState(T('No resources are defined'), ''));
    var now = Date.now();
    d.machines.forEach(function (m) {
      var p = panel(m.id);
      p.appendChild(el('p', 'meta', T('{n} resources, {h} held, {q} waiting', { n: m.resources.length, h: m.held.length, q: m.queued.length })));
      p.appendChild(el('h4', '', T('Resources')));
      p.appendChild(UI.table([{ label: T('Resource') }, { label: T('Kind') }, { label: T('Present') }, { label: T('Available') }, { label: T('Busy because') }, { label: T('Seen') }],
        m.resources.map(function (r) { return [r.id, r.kind, yesNo(r.present), yesNo(r.available), r.busyReason || '-', timeCell(r.observedAt)]; }), T('none')));
      p.appendChild(el('h4', '', T('Held leases')));
      p.appendChild(UI.table([{ label: T('Resource') }, { label: T('Holder') }, { label: T('Task') }, { label: T('Granted') }, { label: T('Expires') }],
        m.held.map(function (l) { var exp = el('span', '', l.expiresAt ? when(l.expiresAt) : '-'); if (l.expiresAt) exp.title = l.expiresAt; if (PG.overdue(l, now)) exp.appendChild(UI.badge(T('overdue'), 'bad')); return [l.resourceId, l.holder, taskLink(l.taskId), timeCell(l.grantedAt), exp]; }), T('none')));
      p.appendChild(el('h4', '', T('Waiting requests')));
      p.appendChild(UI.table([{ label: T('Resource') }, { label: T('Holder') }, { label: T('Task') }, { label: T('Asked') }, { label: T('Blocked because') }, { label: T('Estimate') }],
        m.queued.map(function (l) { return [l.resourceId, l.holder, taskLink(l.taskId), timeCell(l.requestedAt), l.blockedReason || '-', l.etaMin === null || l.etaMin === undefined ? '-' : T('{n} min', { n: l.etaMin })]; }), T('none')));
      box.appendChild(p);
    });
    var dp = panel(T('Release directives'));
    if (!d.directivesRead) dp.appendChild(el('p', 'bad', T('Not read.')));
    else dp.appendChild(UI.table([{ label: T('State') }, { label: T('Resource') }, { label: T('Since') }, { label: T('Lease') }, { label: T('Question') }, { label: T('Reason') }], d.directives.map(function (x) { return [x.state, x.resourceId, timeCell(x.requestedAt), x.leaseId || '-', x.questionId || '-', x.reason]; }), T('none')));
    box.appendChild(dp);
  }

  function drawSessions(box, d) {
    var p = panel(T('Active runs'));
    p.appendChild(UI.table([{ label: T('Run') }, { label: T('Task') }, { label: T('Status') }, { label: T('Provider') }, { label: T('Where') }, { label: T('Started') }, { label: T('Last sign of life') }],
      d.runs.map(function (r) {
        var where = r.machine ? T('on {m}', { m: r.machine }) + (r.step ? ' [' + r.step + ']' : '') : T('local');
        var status = el('span', '', r.status);
        if (r.pendingCancel) status.appendChild(UI.badge(T('cancel pending'), 'warn'));
        if (r.linkState === 'unreachable') status.appendChild(UI.badge(T('machine unreachable'), 'bad'));
        return [r.id, taskLink(r.taskId), status, r.provider + '/' + r.model + (r.account ? ' (' + r.account + ')' : ''), where, timeCell(r.startedAt || r.reservedAt), timeCell(r.heartbeatAt)];
      }), T('No run is active')));
    box.appendChild(p);
  }

  function drawDispatcher(box, d) {
    var s = d.server;
    var sp = panel(T('Server'));
    sp.appendChild(s ? UI.kv([[T('State'), s.draining ? T('up, draining: no new runs') : T('up')], [T('Process'), 'pid ' + s.pid + ', ' + T('version') + ' ' + s.version], [T('Started'), timeCell(s.startedAt)], [T('Rounds'), s.rounds + ' (' + s.roundErrors + ' ' + T('failed') + '), ' + T('last') + ' ' + (s.lastRoundMs === null || s.lastRoundMs === undefined ? '-' : s.lastRoundMs + ' ms') + ', p95 ' + (s.roundP95Ms === null || s.roundP95Ms === undefined ? '-' : s.roundP95Ms + ' ms')]].concat(s.lastRoundError ? [[T('Last round error'), s.lastRoundError]] : []))
      : el('p', 'bad', T('The server information could not be read.')));
    box.appendChild(sp);
    var dp = panel(T('Dispatcher'));
    dp.appendChild(UI.kv([[T('Active runs'), String(d.dispatcher.activeRuns)], [T('Ready'), String(d.dispatcher.ready)], [T('Running'), String(d.dispatcher.running)]]));
    box.appendChild(dp);
    var tp = panel(T('Tasks per state'));
    tp.appendChild(UI.kv(Object.keys(d.tasks).map(function (k) { return [k, String(d.tasks[k])]; })));
    box.appendChild(tp);
    var ip = panel(T('Inconsistencies'));
    ip.appendChild(UI.table([{ label: T('Row') }, { label: T('Task') }, { label: T('Run') }, { label: T('Age') }], d.dispatcher.inconsistencies.map(function (i) { return [i.row, i.taskId ? taskLink(i.taskId) : (i.assignmentId || '-'), i.runId || '-', T('{n} s', { n: Math.round(i.ageSec) })]; }), T('none')));
    box.appendChild(ip);
  }

  function drawHealth(box, d) {
    var r = d.report;
    var op = panel(T('Overall'));
    var lv = UI.badge(r.overall.level, PG.levelTone(r.overall.level));
    op.appendChild(UI.kv([[T('Level'), lv], [T('Score'), r.overall.score === null ? '-' : String(Math.round(r.overall.score))], [T('Computed'), timeCell(r.computedAt)]]));
    box.appendChild(op);
    Object.keys(r.modules).forEach(function (name) {
      var m = r.modules[name];
      var p = panel(name);
      p.appendChild(UI.kv([[T('Level'), UI.badge(m.level, PG.levelTone(m.level))], [T('Score'), m.score === null ? '-' : String(Math.round(m.score))]]));
      p.appendChild(UI.table([{ label: T('Signal') }, { label: T('Level') }, { label: T('Value') }], m.signals.map(function (s) { return [s.id, UI.badge(s.level, PG.levelTone(s.level)), s.value === null ? (s.note || '-') : (Math.round(s.value * 100) / 100) + ' ' + s.unit]; }), T('none')));
      box.appendChild(p);
    });
  }

  function drawTokens(box, d) {
    if (d.accounts.length === 0) box.appendChild(UI.emptyState(T('No accounts in the settings'), T('Every reservation is an unmeasured permit.')));
    d.accounts.forEach(function (a) {
      var p = panel(a.account);
      p.appendChild(el('p', 'meta', a.provider + ', ' + a.status + ', ' + T('ceiling') + ' ' + a.ceilingPct + '%'));
      p.appendChild(UI.table([{ label: T('Window') }, { label: T('State') }, { label: T('Used') }, { label: T('Held') }, { label: T('Headroom') }, { label: T('Resets') }, { label: T('Source') }, { label: T('Measured') }],
        a.windows.map(function (w) { return [w.kind, w.state, PG.pct(w.usedPct), PG.pct(w.heldPct), PG.pct(w.headroomPct), timeCell(w.resetAt), w.source || '-', timeCell(w.observedAt)]; }), T('none')));
      box.appendChild(p);
    });
  }

  var DRAW = { roadmap: drawRoadmap, resources: drawResources, sessions: drawSessions, dispatcher: drawDispatcher, health: drawHealth, tokens: drawTokens };
  var pageShown = { key: null, sig: '' };
  /** data is what KimPages.load gave, or { pageError } when the page's query failed (the page then shows the reason under its own title, never the previous page). */
  function renderPage(key, data, arg) {
    var box = $('page');
    var sig = key + ':' + (arg || '') + JSON.stringify(data);
    var same = pageShown.key === key && pageShown.sig === sig;
    // nothing changed: only the time is refreshed; the user's focus, selection and scroll stay. While the focus is inside the page a changed page waits for the next refresh without it.
    if (same) { var u = $('page-updated'); if (u) u.textContent = T('Updated {t}', { t: new Date().toLocaleTimeString() }); return; }
    if (pageShown.key === key && box.contains(document.activeElement)) return;
    box.textContent = '';
    var page = PG.pageOf(key);
    var head = el('div', 'kw-pagehead');
    head.appendChild(el('h2', '', PAGE_TITLE[key] || key));
    var upd = el('span', 'meta', T('Updated {t}', { t: new Date().toLocaleTimeString() })); upd.id = 'page-updated';
    head.appendChild(upd);
    box.appendChild(head);
    box.appendChild(UI.cliLine(T('Same in the CLI:'), arg ? [page.cli[0] + ' ' + arg] : page.cli));
    if (data.pageError) { var bad = panel(''); bad.appendChild(el('p', 'bad', data.pageError)); box.appendChild(bad); pageShown = { key: key, sig: sig }; return; }
    DRAW[key](box, data);
    pageShown = { key: key, sig: sig }; // set only after the page was drawn: a draw that throws is tried again at the next refresh
  }
`;
