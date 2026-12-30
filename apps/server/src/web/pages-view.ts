// The module pages: the shell (title, "Same in the CLI" line, refresh time) and one drawing function per page. Part of the page script (a fragment, put
// inside the page function after the board). Data comes from `KimPages.load` (contract queries the CLI also reads); text goes in with `textContent` only.
// No backslash and no backtick, so it needs no escaping.

/** The pages part of the page script. */
export const PAGES_VIEW_SCRIPT = `
  // ---- module pages ----
  var PG = root.KimPages;
  var PAGE_TITLE = { overview: T('Overview'), todo: T('To do'), report: T('Report'), roadmap: T('Roadmap'), resources: T('Resources'), sessions: T('Sessions'), dispatcher: T('Dispatcher'), health: T('Health'), tokens: T('Tokens') };
  function taskLink(id) {
    if (id === null || id === undefined) return el('span', '', '-');
    var a = el('a', '', ref(id)); a.href = '#/item/' + encodeURIComponent(id); return a;
  }
  function timeCell(iso) { if (!iso) return el('span', '', '-'); var s = el('span', '', when(iso)); s.title = W.full(iso); return s; }
  function yesNo(v) { return v === null || v === undefined ? '-' : v ? T('yes') : T('no'); }
  function panel(title) { var p = el('section', 'kw-panel'); if (title) p.appendChild(el('h3', '', title)); return p; }


  function taskText(c) { return c.total === 0 ? T('no tasks') : T('{n} tasks', { n: c.total }) + ': ' + PG.TASK_STATES.filter(function (k) { return (c.byState[k] || 0) > 0; }).map(function (k) { return W.word('task', k) + ' ' + c.byState[k]; }).join(', '); }
  // ---- inline text edit (web-edit.md): one helper for every editable text of the roadmap and of a task ----
  var EDITS = {}; // key -> { draft, base, current }: an open editor keeps its draft over a redraw
  /** o: key, label, value (the stored text), multiline, max, shown (node), save(next, base) -> Promise of { ok } or { ok: false, reason, stale, current }. Nothing is written on blur; Save and Cancel (or Escape) end the editor. */
  function editable(o) {
    var box = el('div', 'kw-editable');
    function focusInput() { var i = box.querySelector('.kw-edit'); if (i) { i.focus(); } }
    function show() {
      box.textContent = '';
      var s = EDITS[o.key];
      if (!s) {
        box.appendChild(o.shown);
        var b = UI.button({ variant: 'ghost', label: T('Edit'), onClick: function () { EDITS[o.key] = { draft: o.value, base: o.value, current: null }; show(); focusInput(); } });
        b.setAttribute('aria-label', T('Edit {what}', { what: o.label }));
        box.appendChild(b);
        return;
      }
      var form = el('form', 'kw-editform');
      var input = el(o.multiline ? 'textarea' : 'input', 'kw-select kw-edit');
      if (!o.multiline) input.type = 'text'; else input.rows = 6;
      input.value = s.draft; if (o.max) input.maxLength = o.max;
      input.setAttribute('aria-label', o.label); input.setAttribute('autocomplete', 'off');
      var save = UI.button({ variant: 'primary', label: T('Save') }); save.type = 'submit';
      var cancel = UI.button({ variant: 'ghost', label: T('Cancel'), onClick: function () { delete EDITS[o.key]; show(); } });
      var note = el('span', 'note', ''); note.setAttribute('role', 'status');
      if (s.current !== null) {
        form.appendChild(el('p', 'note bad', T('Changed meanwhile. The stored text is below; Save again replaces it with yours.')));
        form.appendChild(el('pre', 'kw-goal', s.current === '' ? T('(empty)') : s.current));
      }
      input.addEventListener('input', function () { s.draft = input.value; });
      input.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') { delete EDITS[o.key]; show(); } });
      form.appendChild(input); form.appendChild(save); form.appendChild(cancel); form.appendChild(note);
      form.addEventListener('submit', function (ev) {
        ev.preventDefault();
        var next = input.value;
        if (next === s.base) { delete EDITS[o.key]; show(); return; }
        save.disabled = true;
        Promise.resolve(o.save(next, s.base)).then(function (r) {
          if (r.ok) { delete EDITS[o.key]; if (document.activeElement && document.activeElement.blur) document.activeElement.blur(); PG.resetRoadmapCache(); return refresh(); }
          if (r.stale && typeof r.current === 'string') { s.base = r.current; s.current = r.current; show(); focusInput(); return; }
          note.textContent = T('Refused: {r}', { r: r.reason }); note.className = 'note bad'; save.disabled = false;
        }, function (err) { note.textContent = err.message; note.className = 'note bad'; save.disabled = false; });
      });
      box.appendChild(form);
    }
    show();
    return box;
  }
  /** The answer of an edit command as the editor reads it; key is the field whose stored value a stale answer carries in current. */
  function editAnswer(r, key) {
    if (r.ok) return { ok: true };
    if (r.reason === 'stale') return { ok: false, reason: 'stale', stale: true, current: r.current && typeof r.current[key] === 'string' ? r.current[key] : undefined };
    return { ok: false, reason: r.reason };
  }
  function editProjectText(p, key, field) { return function (next, base) { var e = {}; var s = {}; e[key] = base; s[key] = next; return core.call('editProject', { commandId: core.newCommandId(), id: p.id, actor: 'user', expect: e, set: s }).then(function (r) { return editAnswer(r, key); }); }; }
  function editMilestoneText(m, key) { return function (next, base) { var e = {}; var s = {}; e[key] = base; s[key] = next; return core.call('editMilestone', { commandId: core.newCommandId(), id: m.id, actor: 'user', expect: e, set: s }).then(function (r) { return editAnswer(r, key); }); }; }
  function textShown(v) { return v ? el('span', 'kw-text', v) : el('span', 'meta', '-'); }
  function milestoneTable(p) {
    return UI.table([{ label: '#' }, { label: T('State') }, { label: T('Milestone') }, { label: T('Goal') }, { label: T('Deliverable') }, { label: T('Success') }, { label: T('Tasks') }, { label: T('Report') }],
      p.milestones.map(function (m) {
        var title = el('span', '', m.title); title.title = m.id;
        if (m.dependsOn.length > 0) title.appendChild(el('div', 'meta', T('depends on') + ' ' + m.dependsOn.join(', ')));
        function cell(key, label, shown, max, multi) { return editable({ key: 'm:' + m.id + ':' + key, label: label + ' ' + m.id, value: key === 'title' ? m.titleStored : m[key], multiline: multi, max: max, shown: shown, save: editMilestoneText(m, key) }); }
        var reportCell = '-'; if (m.report) { reportCell = el('span', ''); if (m.report.href) { var link = el('a', '', T('Report')); link.href = m.report.href; reportCell.appendChild(link); } else reportCell.appendChild(document.createTextNode(T('Report'))); if (m.report.stale) reportCell.appendChild(UI.badge(T('attached after file update'), 'warn')); reportCell.appendChild(document.createTextNode(' ')); reportCell.appendChild(timeCell(m.report.modifiedAt)); reportCell.appendChild(document.createTextNode(' / ')); reportCell.appendChild(timeCell(m.report.attachedAt)); }
        return [String(m.order), UI.badge(W.word('milestone', m.status), m.status === 'done' ? 'ok' : m.status === 'active' ? 'warn' : 'muted'), cell('title', T('milestone title'), title, 200, false), cell('goal', T('milestone goal'), textShown(m.goal), 20000, true), cell('deliverable', T('milestone deliverable'), textShown(m.deliverable), 20000, true), cell('success', T('milestone success'), textShown(m.success), 20000, true), taskText(m.tasks), reportCell];
      }), T('No milestones'));
  }

  // ---- the roadmap: the list (#/roadmap) and one project (#/roadmap/<id>) ----
  var RM_STATUS = { active: 'ok', planned: 'muted', parked: 'warn', retired: 'muted', done: 'ok' };
  var rmUi = { view: JSON.parse(JSON.stringify(PG.ROADMAP_DEFAULTS)), built: false, list: [], groupsSig: '', collapsed: {}, open: false };
  function rmView() { try { var v = JSON.parse(store.get('kim.roadmapView') || 'null'); if (v && typeof v === 'object') { if (PG.ROADMAP_GROUP_BY.indexOf(v.groupBy) >= 0) rmUi.view.groupBy = v.groupBy; if (PG.ROADMAP_SORT.indexOf(v.sort) >= 0) rmUi.view.sort = v.sort; } } catch (e) {} }
  rmView();
  function rmSave() { store.set('kim.roadmapView', JSON.stringify({ groupBy: rmUi.view.groupBy, sort: rmUi.view.sort })); }
  function rmChanged(patch) { Object.keys(patch).forEach(function (k) { rmUi.view[k] = patch[k]; }); rmSave(); rmSyncTools(); rmDrawGroups(true); }
  /** The filter panel opens with the Filters button; the button counts the choices that differ from the defaults. */
  function rmSyncTools() {
    var b = rmUi.built; if (!b || !b.tools) return;
    var v = rmUi.view; var d = PG.ROADMAP_DEFAULTS;
    var active = (v.groupBy !== d.groupBy ? 1 : 0) + (v.sort !== d.sort ? 1 : 0) + (v.group !== '' ? 1 : 0) + (v.tag !== '' ? 1 : 0) + (v.status.length > 0 ? 1 : 0);
    b.toggle.lastChild.textContent = active > 0 ? T('Filters') + ' (' + active + ')' : T('Filters');
    b.toggle.setAttribute('aria-expanded', rmUi.open ? 'true' : 'false');
    b.toggle.setAttribute('aria-controls', 'rm-filters');
    b.tools.className = rmUi.open ? 'kw-toolbar kw-toolbar--open' : 'kw-toolbar';
  }
  function rmRow(r) {
    var a = el('a', 'kw-rmrow'); a.href = '#/roadmap/' + encodeURIComponent(r.id);
    a.appendChild(el('span', 'kw-rmrow__rank', r.rank === null ? '-' : String(r.rank)));
    var main = el('span', 'kw-rmrow__main');
    main.appendChild(el('span', 'kw-rmrow__title', r.title));
    var meta = el('span', 'kw-rmrow__meta', r.id + (r.tags.length > 0 ? '  #' + r.tags.join(' #') : ''));
    main.appendChild(meta);
    main.appendChild(el('span', 'kw-rmrow__now', r.current ? T('Now') + ': ' + r.current : T('No open milestone')));
    a.appendChild(main);
    var side = el('span', 'kw-rmrow__side');
    side.appendChild(UI.badge(W.word('project', r.status), RM_STATUS[r.status] || 'muted'));
    side.appendChild(el('span', 'kw-rmrow__num', r.total === 0 ? T('no milestones') : r.done + '/' + r.total));
    if (r.openTasks > 0) side.appendChild(el('span', 'kw-rmrow__num', T('{n} open', { n: r.openTasks })));
    a.appendChild(side);
    return a;
  }
  function rmDrawGroups(force) {
    var box = $('rm-groups'); if (!box) return;
    var v = rmUi.view;
    var a = PG.arrangeList(rmUi.list, v);
    var sig = JSON.stringify([v, a.groups.map(function (g) { return [g.name, g.rows.map(function (r) { return [r.id, r.title, r.status, r.rank, r.done, r.total, r.current, r.openTasks, r.tags, r.group]; })]; }), a.hidden]);
    if (!force && sig === rmUi.groupsSig) return;
    if (!force && box.contains(document.activeElement)) return;
    rmUi.groupsSig = sig;
    box.textContent = '';
    $('rm-count').textContent = T('{n} projects', { n: a.shown }) + (a.hidden > 0 ? ', ' + T('{n} ended hidden', { n: a.hidden }) : '');
    var cli = $('rm-cli'); if (cli) { cli.textContent = ''; cli.appendChild(UI.cliLine(T('Same in the CLI:'), [PG.roadmapCli(v)])); }
    if (a.shown === 0) { box.appendChild(UI.emptyState(rmUi.list.length === 0 ? T('No project') : T('No project matches'), a.hidden > 0 ? T('Ended projects are hidden.') : '')); return; }
    a.groups.forEach(function (g) {
      var d = el('details', 'kw-rmgroup'); d.open = !rmUi.collapsed[g.name];
      d.addEventListener('toggle', function () { rmUi.collapsed[g.name] = !d.open; });
      var s = el('summary', '', ''); s.appendChild(el('span', 'kw-rmgroup__name', g.name === '' ? T('All projects') : g.name === '-' ? T('No group') : v.groupBy === 'status' ? W.word('project', g.name) : g.name)); s.appendChild(el('span', 'kw-rmgroup__n', String(g.rows.length)));
      d.appendChild(s);
      g.rows.forEach(function (r) { d.appendChild(rmRow(r)); });
      box.appendChild(d);
    });
  }
  function rmBuild(box) {
    var v = rmUi.view;
    var head = el('div', 'kw-pagehead'); head.appendChild(el('h2', '', PAGE_TITLE.roadmap));
    var upd = el('span', 'meta', ''); upd.id = 'page-updated'; head.appendChild(upd); box.appendChild(head);
    var cli = el('div', 'kw-cliwrap'); cli.id = 'rm-cli'; box.appendChild(cli);
    var search = UI.searchBox({ label: T('Search projects'), placeholder: T('Name, group, tag or milestone'), clearLabel: T('Clear search'), value: v.q, onInput: function (q) { rmChanged({ q: q }); } });
    var group = UI.segmented({ label: T('Group by'), value: v.groupBy, options: [{ value: 'group', label: T('Group') }, { value: 'tag', label: T('Tag') }, { value: 'status', label: T('Status') }, { value: 'none', label: T('None') }], onChange: function (x) { rmChanged({ groupBy: x }); } });
    var sort = UI.select({ label: T('Sort by'), value: v.sort, options: [{ value: 'rank', label: T('Rank') }, { value: 'title', label: T('Title') }, { value: 'progress', label: T('Progress') }, { value: 'tasks', label: T('Open tasks') }], onChange: function (x) { rmChanged({ sort: x }); } });
    var groupSel = UI.select({ label: T('Group'), value: v.group, options: [{ value: '', label: T('All groups') }], onChange: function (x) { rmChanged({ group: x }); } });
    var tagSel = UI.select({ label: T('Tag'), value: v.tag, options: [{ value: '', label: T('All tags') }], onChange: function (x) { rmChanged({ tag: x }); } });
    var status = UI.chipGroup({ label: T('Status'), values: v.status, options: PG.ROADMAP_STATUS.map(function (k) { return { value: k, label: W.word('project', k), tone: RM_STATUS[k] || 'muted' }; }), onChange: function (x) { rmChanged({ status: x }); } });
    var count = el('p', 'kw-count', ''); count.id = 'rm-count'; count.setAttribute('role', 'status'); count.setAttribute('aria-live', 'polite');
    var tools = el('div', 'kw-toolbar'); tools.setAttribute('role', 'search'); tools.setAttribute('aria-label', T('Roadmap controls'));
    var toggle = UI.button({ label: T('Filters'), icon: 'filter', onClick: function () { rmUi.open = !rmUi.open; rmSyncTools(); } });
    toggle.classList.add('kw-toolbar__toggle');
    var top = el('div', 'kw-toolbar__top'); top.appendChild(search.el); top.appendChild(toggle);
    var more = el('div', 'kw-toolbar__more kw-rmmore'); more.id = 'rm-filters'; [group.el, sort.el, groupSel.el, tagSel.el, status.el].forEach(function (x) { more.appendChild(x); });
    tools.appendChild(top); tools.appendChild(more); tools.appendChild(count);
    box.appendChild(tools);
    var groups = el('div', 'kw-rmgroups'); groups.id = 'rm-groups'; box.appendChild(groups);
    rmUi.built = { tools: tools, toggle: toggle, groupSel: groupSel, tagSel: tagSel, groupVals: '', tagVals: '' };
    rmSyncTools();
  }
  function rmOptions() {
    var b = rmUi.built; var v = rmUi.view;
    var gs = {}, ts = {};
    rmUi.list.forEach(function (r) { gs[r.group] = true; r.tags.forEach(function (t) { ts[t] = true; }); });
    var gk = Object.keys(gs).sort().join('|'), tk = Object.keys(ts).sort().join('|');
    if (gk !== b.groupVals) { b.groupVals = gk; b.groupSel.setOptions([{ value: '', label: T('All groups') }].concat(Object.keys(gs).sort().map(function (x) { return { value: x, label: x === '-' ? T('No group') : x }; })), v.group); }
    if (tk !== b.tagVals) { b.tagVals = tk; b.tagSel.setOptions([{ value: '', label: T('All tags') }].concat(Object.keys(ts).sort().map(function (x) { return { value: x, label: x }; })), v.tag); }
  }
  /** The list page keeps its controls between refreshes (focus and an open list stay); only the groups are redrawn, and only when the rows changed. */
  function renderRoadmapList(data) {
    var box = $('page');
    if (pageShown.key !== 'roadmap' || pageShown.arg !== '' || !rmUi.built || !$('rm-groups')) { box.textContent = ''; rmBuild(box); rmUi.groupsSig = ''; pageShown = { key: 'roadmap', arg: '', sig: 'list' }; }
    rmUi.list = data.list;
    rmOptions();
    rmDrawGroups(false);
    var u = $('page-updated'); if (u) u.textContent = T('Updated {t}', { t: W.now() });
  }

  function drawRoadmap(box, d) {
    var back = el('a', 'kw-back', '< ' + T('Roadmap')); back.href = '#/roadmap'; box.appendChild(back);
    if (d.projects.length === 0) box.appendChild(UI.emptyState(T('No project'), ''));
    d.projects.forEach(function (p) {
      var panel_ = panel('');
      var h = el('h3', '', p.id + ' ' + p.title); h.appendChild(document.createTextNode(' ')); h.appendChild(UI.badge(W.word('project', p.status), RM_STATUS[p.status] || 'muted'));
      panel_.appendChild(editable({ key: 'p:' + p.id + ':title', label: T('project title') + ' ' + p.id, value: p.title, multiline: false, max: 200, shown: h, save: editProjectText(p, 'title') }));
      panel_.appendChild(el('p', 'meta', T('Group') + ': ' + (p.group === '-' ? T('No group') : p.group) + '; ' + T('Tags') + ': ' + (p.tags.length > 0 ? p.tags.join(', ') : '-') + '; ' + T('Rank') + ': ' + (p.rank === null ? '-' : p.rank)));
      panel_.appendChild(el('p', 'meta', T('{n} milestones', { n: p.milestones.length }) + ', ' + taskText(p.tasks)));
      if (p.truncated) panel_.appendChild(el('p', 'meta', T('The project has {n} or more tasks; the counts cover the {n} most recently changed.', { n: PG.FIND_LIMIT })));
      panel_.appendChild(editable({ key: 'p:' + p.id + ':text', label: T('project text') + ' ' + p.id, value: p.goal, multiline: true, max: 20000, shown: p.goal ? el('pre', 'kw-goal', p.goal) : el('p', 'meta', T('No text')), save: editProjectText(p, 'text') }));
      panel_.appendChild(milestoneTable(p));
      if (p.milestones.length > 0 && p.unassigned.total > 0) panel_.appendChild(el('p', 'meta', T('Without a milestone') + ': ' + taskText(p.unassigned)));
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
        m.resources.map(function (r) { return [r.id, W.word('resource', r.kind), yesNo(r.present), yesNo(r.available), r.busyReason || '-', timeCell(r.observedAt)]; }), T('none')));
      p.appendChild(el('h4', '', T('Held leases')));
      p.appendChild(UI.table([{ label: T('Resource') }, { label: T('Holder') }, { label: T('Task') }, { label: T('Granted') }, { label: T('Expires') }],
        m.held.map(function (l) { var due = l.dueAt; var exp = el('span', '', due ? rpTime(due) : '-'); if (due) exp.title = W.full(due); if (PG.overdue(l, now)) exp.appendChild(UI.badge(T('overdue'), 'bad')); return [l.resourceId, W.person(l.holder), taskLink(l.taskId), timeCell(l.grantedAt), exp]; }), T('none')));
      p.appendChild(el('h4', '', T('Waiting requests')));
      p.appendChild(UI.table([{ label: T('Resource') }, { label: T('Holder') }, { label: T('Task') }, { label: T('Asked') }, { label: T('Blocked because') }, { label: T('Estimate') }],
        m.queued.map(function (l) { return [l.resourceId, W.person(l.holder), taskLink(l.taskId), timeCell(l.requestedAt), l.blockedReason || '-', l.etaMin === null || l.etaMin === undefined ? '-' : T('{n} min', { n: l.etaMin })]; }), T('none')));
      box.appendChild(p);
    });
    var dp = panel(T('Release directives'));
    if (!d.directivesRead) dp.appendChild(el('p', 'bad', T('Not read.')));
    else dp.appendChild(UI.table([{ label: T('State') }, { label: T('Resource') }, { label: T('Since') }, { label: T('Lease') }, { label: T('Question') }, { label: T('Reason') }], d.directives.map(function (x) { return [W.word('directive', x.state), x.resourceId, timeCell(x.requestedAt), x.leaseId || '-', x.questionId || '-', x.reason]; }), T('none')));
    box.appendChild(dp);
  }

  function drawSessions(box, d) {
    var p = panel(T('Active runs'));
    p.appendChild(UI.table([{ label: T('Run') }, { label: T('Task') }, { label: T('Status') }, { label: T('Provider') }, { label: T('Where') }, { label: T('Started') }, { label: T('Last sign of life') }],
      d.runs.map(function (r) {
        var where = r.machine ? T('on {m}', { m: r.machine }) + (r.step ? ' [' + W.word('step', r.step) + ']' : '') : T('local');
        var status = el('span', '', W.word('run', r.status));
        if (r.pendingCancel) status.appendChild(UI.badge(T('cancel pending'), 'warn'));
        if (r.linkState === 'unreachable') status.appendChild(UI.badge(T('machine unreachable'), 'bad'));
        return [r.id, taskLink(r.taskId), status, r.provider + '/' + r.model + (r.account ? ' (' + r.account + ')' : ''), where, timeCell(r.startedAt || r.reservedAt), timeCell(r.heartbeatAt)];
      }), T('No run is active')));
    box.appendChild(p);
  }

  function drawDispatcher(box, d) {
    var s = d.server;
    var sp = panel(T('Server'));
    sp.appendChild(s ? UI.kv([[T('State'), s.draining ? T('up, draining: no new runs') : T('up')], [T('Process'), T('number {n}', { n: s.pid }) + ', ' + T('version') + ' ' + s.version], [T('Started'), timeCell(s.startedAt)], [T('Rounds'), s.rounds + ' (' + s.roundErrors + ' ' + T('failed') + '), ' + T('last') + ' ' + (s.lastRoundMs === null || s.lastRoundMs === undefined ? '-' : s.lastRoundMs + ' ms') + ', ' + T('95 of 100 within {t}', { t: s.roundP95Ms === null || s.roundP95Ms === undefined ? '-' : s.roundP95Ms + ' ms' })]].concat(s.lastRoundError ? [[T('Last round error'), s.lastRoundError]] : []))
      : el('p', 'bad', T('The server information could not be read.')));
    box.appendChild(sp);
    var dp = panel(T('Dispatcher'));
    dp.appendChild(UI.kv([[T('Active runs'), String(d.dispatcher.activeRuns)], [T('Ready'), String(d.dispatcher.ready)], [T('Running'), String(d.dispatcher.running)]]));
    box.appendChild(dp);
    var pl = d.placement;
    var pp = panel(T('Sessions per provider'));
    if (!pl) pp.appendChild(el('p', 'meta', T('Not read.')));
    else {
      pp.appendChild(UI.table([{ label: T('Provider') }, { label: T('Live') }, { label: T('Limit') }], pl.providers.map(function (x) { return [x.id, String(x.live), x.maxRuns === null ? T('no limit') : String(x.maxRuns)]; }), T('none')));
      var mp = panel(T('Sessions per machine'));
      mp.appendChild(UI.table([{ label: T('Machine') }, { label: T('Via') }, { label: T('Live') }, { label: T('Limit') }, { label: T('Workspaces') }],
        pl.machines.map(function (m) { return [m.id + (m.local ? ' (' + T('this machine') + ')' : ''), m.via || '-', String(m.live), m.effectiveMax === null ? T('no limit') : m.effectiveMax + (m.maxRuns === null ? ' (' + T('default') + ')' : ''), m.workspaces.length === 0 ? '-' : m.workspaces.map(function (w) { return (w.key === '*' ? T('(no project)') : w.key) + ' -> ' + w.plugin; }).join(', ')]; }), T('none')));
    }
    box.appendChild(pp);
    if (pl) box.appendChild(mp);
    var tp = panel(T('Tasks per state'));
    tp.appendChild(UI.kv(Object.keys(d.tasks).map(function (k) { return [W.word('task', k), String(d.tasks[k])]; })));
    box.appendChild(tp);
    var ip = panel(T('Inconsistencies'));
    ip.appendChild(UI.table([{ label: T('Row') }, { label: T('Task') }, { label: T('Run') }, { label: T('Age') }], d.dispatcher.inconsistencies.map(function (i) { return [W.word('mismatch', i.row), i.taskId ? taskLink(i.taskId) : (i.assignmentId || '-'), i.runId || '-', T('{n} s', { n: Math.round(i.ageSec) })]; }), T('none')));
    box.appendChild(ip);
  }

  function drawHealth(box, d) {
    var r = d.report;
    var op = panel(T('Overall'));
    var lv = UI.badge(W.word('level', r.overall.level), PG.levelTone(r.overall.level));
    op.appendChild(UI.kv([[T('Level'), lv], [T('Score'), r.overall.score === null ? '-' : String(Math.round(r.overall.score))], [T('Computed'), timeCell(r.computedAt)]]));
    box.appendChild(op);
    Object.keys(r.modules).forEach(function (name) {
      var m = r.modules[name];
      var p = panel(W.word('module', name));
      p.appendChild(UI.kv([[T('Level'), UI.badge(W.word('level', m.level), PG.levelTone(m.level))], [T('Score'), m.score === null ? '-' : String(Math.round(m.score))]]));
      p.appendChild(UI.table([{ label: T('Signal') }, { label: T('Level') }, { label: T('Value') }], m.signals.map(function (s) { return [s.id, UI.badge(W.word('level', s.level), PG.levelTone(s.level)), s.value === null ? (s.note || '-') : (Math.round(s.value * 100) / 100) + ' ' + s.unit]; }), T('none')));
      box.appendChild(p);
    });
  }

  function drawTokens(box, d) {
    if (d.accounts.length === 0) box.appendChild(UI.emptyState(T('No accounts in the settings'), T('Every reservation is an unmeasured permit.')));
    d.accounts.forEach(function (a) {
      var p = panel(a.account);
      p.appendChild(el('p', 'meta', a.provider + ', ' + W.word('account', a.status) + ', ' + T('ceiling') + ' ' + a.ceilingPct + '%'));
      p.appendChild(UI.table([{ label: T('Window') }, { label: T('State') }, { label: T('Used') }, { label: T('Held') }, { label: T('Headroom') }, { label: T('Resets') }, { label: T('Source') }, { label: T('Measured') }],
        a.windows.map(function (w) { return [w.kind, W.word('measure', w.state), PG.pct(w.usedPct), PG.pct(w.heldPct), PG.pct(w.headroomPct), timeCell(w.resetAt), w.source || '-', timeCell(w.observedAt)]; }), T('none')));
      box.appendChild(p);
    });
  }

  // ---- the report (#/report: kim report progress, #/report/away: kim report away); one document of the server, drawn field by field ----
  function rpList(title, list, rowText) {
    var p = panel(title);
    if (list === undefined) { p.appendChild(el('p', 'meta', T('Not read (see warnings)'))); return p; }
    if (list === null) { p.appendChild(el('p', 'meta', T('Not available without a server'))); return p; }
    p.querySelector('h3').textContent = title + ' (' + list.rows.length + (list.total > list.rows.length ? ' ' + T('of') + ' ' + list.total : '') + ')';
    if (list.rows.length === 0) { p.appendChild(el('p', 'meta', T('None'))); return p; }
    var ul = el('ul', 'kw-rplist');
    list.rows.forEach(function (r) { var li = el('li', ''); var t = rowText(r); if (typeof t === 'string') li.textContent = t; else li.appendChild(t); ul.appendChild(li); });
    p.appendChild(ul);
    return p;
  }
  function rpTask(t) { var s = el('span', ''); s.appendChild(taskLink(t.id)); s.appendChild(document.createTextNode(' ' + t.title + ' (' + W.word('task', t.state) + ')')); return s; }
  function rpTaskText(t, tail) { var s = rpTask(t); if (tail) s.appendChild(document.createTextNode(' - ' + tail)); return s; }
  function rpThread(e) { return when(e.at) + ' ' + T('{kind} by {by}', { kind: W.word('entry', e.kind), by: W.person(e.by) }) + ' - ' + (e.title || e.taskId) + ': ' + e.text; }
  function rpAsk(a) { var s = el('span', ''); if (a.taskId !== null) { s.appendChild(taskLink(a.taskId)); s.appendChild(document.createTextNode(' ')); } s.appendChild(document.createTextNode((a.new ? T('New') + ' ' : '') + a.title + ': ' + a.question)); return s; }
  function rpOwner(box, o) {
    box.appendChild(rpList(T('Hand in'), o.submit, function (s) { return (s.new ? T('New') + ' ' : '') + s.ref + ' ' + s.description + ' - ' + s.title; }));
    box.appendChild(rpList(T('Decide'), o.decide, rpAsk));
    box.appendChild(rpList(T('Do'), o.act, rpAsk));
    box.appendChild(rpList(T('Review'), o.review, rpAsk));
  }
  /** One machine as kim report prints it (machineLines): each resource, then the held leases and the queued ones, each list with its count. */
  function rpMachineLines(m) {
    var h = el('h4', '', m.id || '-');
    var ul = el('ul', 'kw-rplist');
    if (!m.disks) ul.appendChild(el('li', '', T('disk: not measured')));
    (m.disks || []).forEach(function (d) { ul.appendChild(el('li', '', T('disk') + ' ' + d.drive + ': ' + (d.freeGiB === null ? T('unknown') : Math.round(d.freeGiB * 10) / 10 + ' GiB ' + T('free')) + ' (' + W.word('level', d.level) + (d.sampledAt ? ', ' + T('sampled') + ' ' + rpTime(d.sampledAt) : '') + ')' + (d.level === 'unknown' && d.note ? ' - ' + d.note : ''))); });
    m.resources.rows.forEach(function (r) { ul.appendChild(el('li', '', r.id + ' (' + W.word('resource', r.kind) + '): ' + (r.present === false ? T('absent') : r.observedAt === null ? T('not observed') : r.available === null ? T('unknown') : r.available ? T('free') : T('busy') + (r.busyReason ? ': ' + r.busyReason : '')))); });
    if (m.resources.total > m.resources.rows.length) ul.appendChild(el('li', 'meta', T('and {n} more', { n: m.resources.total - m.resources.rows.length })));
    function workerText(w) { return w ? ' - ' + T('worked by') + ' ' + W.person(w.kind === 'kimbiseo' ? w.kind : w.actor || w.kind + ':' + w.id) : ''; }
    function list(label, l, text) {
      if (l.total === 0) { ul.appendChild(el('li', 'meta', T('{label}: none', { label: label }))); return; }
      ul.appendChild(el('li', 'meta', T('{label} ({n}):', { label: label, n: l.total })));
      l.rows.forEach(function (x) { ul.appendChild(el('li', '', text(x))); });
      if (l.total > l.rows.length) ul.appendChild(el('li', 'meta', T('and {n} more', { n: l.total - l.rows.length })));
    }
    list(T('held'), m.held, function (x) { return x.leaseId + ' ' + x.resourceId + ' ' + T('by') + ' ' + W.person(x.holder) + (x.title ? ' - ' + x.title : '') + workerText(x.worker) + (x.overdue ? ' ' + T('OVERDUE since') + ' ' + rpTime(x.dueAt) : x.dueAt ? ' ' + T('until') + ' ' + rpTime(x.dueAt) : ''); });
    list(T('queued'), m.queued, function (x) { return x.leaseId + ' ' + x.resourceId + ' ' + T('by') + ' ' + W.person(x.holder) + (x.title ? ' - ' + x.title : '') + ', ' + T('asked') + ' ' + rpTime(x.requestedAt) + (x.blockedReason ? ', ' + x.blockedReason : '') + (x.etaMin !== null ? ', ' + T('eta {n} min', { n: x.etaMin }) : '') + ' (' + T('not approved') + ')'; });
    return [h, ul];
  }
  function rpMachines(box, machines) {
    var p = panel(T('Machines'));
    if (!machines) { p.appendChild(el('p', 'meta', T('Not read (see warnings)'))); box.appendChild(p); return; }
    if (machines.length === 0) p.appendChild(el('p', 'meta', T('None')));
    machines.forEach(function (m) { rpMachineLines(m).forEach(function (n) { p.appendChild(n); }); });
    box.appendChild(p);
  }
  // ---- the progress report (#/report): what kim report progress prints, section by section, drawn with the hierarchy widgets ----
  var RPM = root.KimReport;
  var RP_TONE = { owner: 'accent', blocked: 'bad', held: 'warn' };
  var RP_WHO = { owner: T('Owner'), kim: T('KimBiseo'), session: T('Session'), person: T('Person') };
  var RP_HELD_BY = { owner: T('the owner'), coordinator: T('Coordinator'), session: T('Session'), system: T('KimBiseo') };
  function rpOpenState() { try { var v = JSON.parse(store.get('kim.reportOpen') || 'null'); return v && typeof v === 'object' ? v : {}; } catch (e) { return {}; } }
  function rpSetOpen(key, open) { var v = rpOpenState(); v[key] = open; store.set('kim.reportOpen', JSON.stringify(v)); }
  /** A time of the document: a clock when it is still to come, an age when it is past. */
  function rpTime(iso) { return !iso ? '' : Date.parse(iso) > Date.now() ? W.clock(iso) : when(iso); }
  /** A message of the model in the reader's language; a value { at } is a time (a clock in the future, an age in the past), a value { en } a message, { by } who held, { word } a stored value of a set, { who } people. */
  function rpMsg(msg) {
    if (!msg) return '';
    if (msg.at) return rpTime(msg.at);
    var vals = {};
    Object.keys(msg.vals || {}).forEach(function (k) {
      var v = msg.vals[k];
      vals[k] = v === null || v === undefined ? '' : typeof v !== 'object' ? v : v.at ? rpMsg(v) : 'label' in v ? statusText(v.label) : 'en' in v ? rpMsg(v) : 'by' in v ? RP_HELD_BY[v.by] || v.by : 'kind' in v ? KIND_LABEL[v.kind] || v.kind : 'word' in v ? W.word(v.word, v.of) : 'who' in v ? W.people(v.who) : '';
    });
    return T(msg.en, vals);
  }
  function rpWho(w) { if (!w) return null; var name = !w.name || w.name === 'Owner' || w.name === 'KimBiseo' ? RP_WHO[w.kind] || w.name || w.kind || '' : w.fixed ? T(w.name) : W.person(w.name); return UI.who(w.kind, name, w.kind === 'session' ? '>' : name.charAt(0)); }
  function rpRow(r) {
    return UI.row({ href: r.href || undefined, lead: r.state ? UI.pill(r.state, W.word('task', r.state)) : null, ref: r.id && /^[0-9]+$/.test(r.id) ? ref(r.id) : '', refHref: r.id && /^[0-9]+$/.test(r.id) ? '#/item/' + encodeURIComponent(r.id) : undefined, links: r.link ? [{ href: r.link.href || undefined, text: r.link.text }] : [], mark: r.isNew ? T('New') : '', title: r.title, lines: r.lines.map(rpMsg), who: rpWho(r.who), side: rpMsg(r.side), sideTitle: r.side && r.side.at ? W.full(r.side.at) : undefined });
  }
  /** A list shows at most RP_SHOW rows; the rest open in place with one button. Rows the server did not send are counted only (and N more). */
  var RP_SHOW = 5;
  function rpRows(box, rows, total) {
    rows.slice(0, RP_SHOW).forEach(function (r) { box.appendChild(rpRow(r)); });
    if (rows.length > RP_SHOW) {
      var rest = rows.slice(RP_SHOW); var more = el('div', 'kw-more');
      more.appendChild(UI.button({ variant: 'ghost', label: T('Show {n} more', { n: rest.length }), onClick: function () { rest.forEach(function (r) { box.insertBefore(rpRow(r), more); }); box.removeChild(more); } }));
      box.appendChild(more);
    }
    if (total > rows.length) box.appendChild(el('p', 'kw-sec__empty', T('and {n} more', { n: total - rows.length })));
  }
  /** A closed disclosure; its content is built when it is opened. Its open state is kept under key (the page is redrawn on every new report). */
  function rpFoldWith(text, key, opened, build) {
    var d = el('details', 'kw-fold'); d.appendChild(el('summary', 'kw-fold__sum', text));
    var built = false;
    function fill() { if (!d.open || built) return; built = true; build(d); }
    if (opened[key]) { d.open = true; fill(); }
    d.addEventListener('toggle', function () { fill(); if (!!opened[key] !== d.open) { opened[key] = d.open; rpSetOpen(key, d.open); } });
    return d;
  }
  /** One list of a section as the CLI prints it: "label (total)" and its rows; an absent list is not read; an empty one says none. */
  function rpPart(box, p) {
    if (p.label) box.appendChild(UI.subhead(rpMsg(p.label), p.list ? p.list.total : '?'));
    if (!p.list) { box.appendChild(el('p', 'kw-sec__empty', T('Not read (see warnings)'))); return; }
    if (p.list.total === 0) { if (p.label) box.appendChild(el('p', 'kw-sec__empty', T('None'))); return; }
    rpRows(box, p.list.rows, p.list.total);
  }
  function rpSection(s, opened) {
    var alone = s.parts.length === 1 && !s.parts[0].label ? s.parts[0] : null;
    var empty = s.parts.every(function (p) { return p.list && p.list.total === 0; }) && (!s.lead || s.lead.total === 0);
    var count = !s.read ? '?' : s.lead ? s.lead.total : alone ? alone.list.total : '';
    var open = !s.read ? false : opened[s.key] === undefined ? !empty : !!opened[s.key];
    var sec = UI.section({ id: 'rp-' + s.key, title: T(s.title), count: count, summary: '', open: open, quiet: empty || !s.read, tone: empty ? null : RP_TONE[s.key], onToggle: function (o) { rpSetOpen(s.key, o); } });
    if (!s.read) { sec.body.appendChild(el('p', 'kw-sec__empty', T('Not read (see warnings)'))); return sec.el; }
    if (s.lead) sec.body.appendChild(el('p', 'kw-sec__empty', T('{n} held: {by}', { n: s.lead.total, by: s.lead.by.map(rpMsg).join('; ') || T('none') })));
    if (alone && alone.list.total === 0) sec.body.appendChild(el('p', 'kw-sec__empty', T('None.') + (s.emptyNote ? ' ' + T(s.emptyNote) : '')));
    else s.parts.forEach(function (p) { rpPart(sec.body, p); });
    return sec.el;
  }
  /** Projects: the busiest projects in detail (kim report progress: "Projects (n of total)"), each with its milestones and its four lists in a disclosure. */
  function rpBusy(d, opened) {
    var pm = RPM.projectsOf(d);
    var ps = UI.section({ id: 'rp-busy', title: T('Projects'), count: pm ? T('{a} of {b}', { a: pm.rows.length, b: pm.total }) : '?', summary: '', open: !!opened.busy, quiet: !pm || pm.total === 0, onToggle: function (o) { rpSetOpen('busy', o); } });
    if (!pm) { ps.body.appendChild(el('p', 'kw-sec__empty', T('Not read (see warnings)'))); return ps.el; }
    if (pm.total === 0) ps.body.appendChild(el('p', 'kw-sec__empty', T('None active')));
    pm.rows.forEach(function (p) {
      var lines = [p.id].concat(p.now ? [T('Now: {m}', { m: rpMsg(p.now) }), T('Next: {m}', { m: rpMsg(p.next) })] : []);
      ps.body.appendChild(UI.row({ href: '#/roadmap/' + encodeURIComponent(p.id), title: p.title, lines: lines, side: p.milestones ? T('Milestones {a}/{b}', { a: p.milestones.done, b: p.milestones.total }) : '' }));
      var text = p.parts.map(function (x) { return rpMsg(x.label) + ' ' + (x.list ? x.list.total : '?'); }).join(', ');
      ps.body.appendChild(rpFoldWith(text, 'pb:' + p.id, opened, function (f) { p.parts.forEach(function (x) { rpPart(f, x); }); }));
    });
    if (pm.total > pm.rows.length) ps.body.appendChild(el('p', 'kw-sec__empty', T('and {n} more projects', { n: pm.total - pm.rows.length })));
    return ps.el;
  }
  /** One project of All projects: its row (to its roadmap) with the CLI's fields, then its first open tasks with the server's label. */
  function rpProject(box, p) {
    var lines = [(p.rank === null ? '-' : T('Rank {n}', { n: p.rank })) + '  ' + (p.id || T('(no project)')) + ' - ' + p.group];
    if (p.current) lines.push(T('Now: {m}', { m: p.current }));
    if (p.counts) lines.push(T('Backlog {a}, ready {b}, running {c}, waiting {d}, held {e}, done {f}', { a: p.counts.backlog, b: p.counts.ready, c: p.counts.running, d: p.counts.waiting, e: p.counts.held, f: p.counts.done }));
    box.appendChild(UI.row({ href: p.id ? '#/roadmap/' + encodeURIComponent(p.id) : undefined, title: p.title, mark: p.status ? W.word('project', p.status) : '', lines: lines, side: p.milestones ? T('Milestones {a}/{b}', { a: p.milestones.done, b: p.milestones.total }) : '' }));
    if (!p.top.rows.length) return; // no open task: no empty box
    var sub = el('div', 'kw-subrows');
    // the server's label says more than the state when a question is open (In review, Question open)
    p.top.rows.forEach(function (t) { sub.appendChild(UI.row({ href: '#/item/' + encodeURIComponent(t.id), lead: t.state ? UI.pill(t.label === 'In review' ? 'review' : t.state, t.label ? T(t.label) : W.word('task', t.state)) : null, ref: ref(t.id), title: t.title })); });
    if (p.top.total > p.top.rows.length) sub.appendChild(el('p', 'kw-sec__empty', T('and {n} more tasks that are not done', { n: p.top.total - p.top.rows.length })));
    box.appendChild(sub);
  }
  /** All projects as the CLI prints them: one row per project in the document's order (group first), its group on the row; ten rows, then the rest in place. */
  var RP_ALL_SHOW = 10;
  function rpAll(d, opened) {
    var pm = RPM.allProjectsOf(d); if (!pm) return null;
    var ps = UI.section({ id: 'rp-projects', title: T('All projects'), count: pm.total, summary: '', open: opened.projects === undefined ? true : !!opened.projects, onToggle: function (o) { rpSetOpen('projects', o); } });
    pm.rows.slice(0, RP_ALL_SHOW).forEach(function (p) { rpProject(ps.body, p); });
    if (pm.rows.length > RP_ALL_SHOW) {
      var rest = pm.rows.slice(RP_ALL_SHOW); var more = el('div', 'kw-more');
      more.appendChild(UI.button({ variant: 'ghost', label: T('Show {n} more', { n: rest.length }), onClick: function () { var f = document.createDocumentFragment(); rest.forEach(function (p) { rpProject(f, p); }); ps.body.insertBefore(f, more); ps.body.removeChild(more); } }));
      ps.body.appendChild(more);
    }
    return ps.el;
  }
  function rpMachineSection(d, opened) {
    var ms = UI.section({ id: 'rp-machines', title: T('Machines'), count: d.machines ? d.machines.length : '?', summary: T('memory: not measured'), open: !!opened.machines, quiet: !d.machines, onToggle: function (o) { rpSetOpen('machines', o); } });
    if (!d.machines) ms.body.appendChild(el('p', 'kw-sec__empty', T('Not read (see warnings)')));
    else if (d.machines.length === 0) ms.body.appendChild(el('p', 'kw-sec__empty', T('None')));
    else d.machines.forEach(function (m) { rpMachineLines(m).forEach(function (n) { ms.body.appendChild(n); }); });
    return ms.el;
  }
  function rpProgress(box, d) {
    var mdl = RPM.model(d);
    if (!mdl.known) { var bad = panel(''); bad.appendChild(el('p', 'bad', T('This page does not know the report schema {s}.', { s: String(mdl.schema) }))); box.appendChild(bad); return; }
    var opened = rpOpenState();
    var secs = el('div', 'kw-secs');
    mdl.sections.forEach(function (s) { secs.appendChild(rpSection(s, opened)); });
    secs.appendChild(rpBusy(d, opened));
    var all = rpAll(d, opened); if (all) secs.appendChild(all);
    secs.appendChild(rpMachineSection(d, opened));
    box.appendChild(secs);
  }
  function rpAway(box, d) {
    box.appendChild(el('p', 'meta', T('Window starts') + ' ' + when(d.since.at) + ' (' + (d.since.basis === 'option' ? T('from the since field') : d.since.basis === 'last-input' ? T('the last input of the owner') : T('fallback: 24 hours')) + ')'));
    box.appendChild(rpList(T('Decided for the owner'), d.decisions, rpThread));
    box.appendChild(rpList(T('Finished'), d.done, function (x) { return rpTaskText(x, T('at') + ' ' + when(x.doneAt) + ' ' + T('by') + ' ' + W.person(x.actor) + (x.result ? ': ' + x.result.text : '')); }));
    rpOwner(box, d.owner);
    box.appendChild(rpList(T('Running'), d.running, function (x) { return rpTaskText(x, x.startedAt ? T('started') + ' ' + when(x.startedAt) + (x.startedInWindow ? ' (' + T('in the window') + ')' : '') : ''); }));
    box.appendChild(rpList(T('Stalled'), d.stalled, function (s) {
      if (s.reason === 'no-run') return rpTaskText(s, T('running with no run'));
      if (s.reason === 'silent') return rpTaskText(s, T('no entry or transition for {n} min', { n: s.silentMin }));
      if (s.reason === 'held') return rpTaskText(s, T('held') + (s.heldFrom ? ' ' + T('from') + ' ' + W.word('task', s.heldFrom) : '') + (s.note ? ': ' + s.note : ''));
      return T('inconsistency') + ': ' + W.word('mismatch', s.row) + (s.taskId ? ' ' + T('task') + ' ' + s.taskId : '') + (s.runId ? ' ' + T('run') + ' ' + s.runId : '') + ' ' + T('for {n} s', { n: s.ageSec });
    }));
    box.appendChild(rpList(T('Waiting'), d.waiting, function (w) { return rpTaskText(w, w.waits.map(function (x) { return W.word('wait', x.kind) + ' ' + x.label + ' ' + T('until') + ' ' + when(x.until); }).join('; ')); }));
    rpMachines(box, d.machines);
    box.appendChild(rpList(T('Problems'), d.problems, function (p) { return W.word('level', p.level) + ' ' + p.id + (p.value !== null ? ' = ' + Math.round(p.value * 100) / 100 + ' ' + p.unit : '') + (p.note ? ' - ' + p.note : ''); }));
  }
  function drawReport(box, data) {
    var tabs = el('nav', 'kw-rptabs'); tabs.setAttribute('aria-label', T('Report'));
    [['progress', T('Progress'), '#/report'], ['away', T('While away'), '#/report/away']].forEach(function (t) {
      var a = el('a', 'kw-rptab' + (data.tab === t[0] ? ' on' : ''), t[1]); a.href = t[2]; if (data.tab === t[0]) a.setAttribute('aria-current', 'page'); tabs.appendChild(a);
    });
    box.appendChild(tabs);
    if (data.tab === 'away') {
      var form = el('form', 'kw-rpsince');
      var input = el('input', 'kw-select'); input.type = 'text'; input.id = 'rp-since'; input.value = data.since; input.placeholder = '07:30'; input.setAttribute('autocomplete', 'off');
      var go = UI.button({ label: T('Show'), variant: 'primary' }); go.type = 'submit';
      form.appendChild(UI.field(T('Since (a date, a time of day, or an ISO time with a zone; empty: the last input of the owner)'), input, 'rp-since')); form.appendChild(go);
      form.addEventListener('submit', function (ev) { ev.preventDefault(); PG.setReportSince(input.value); pageShown = { key: null, arg: '', sig: '' }; refresh(); });
      box.appendChild(form);
      if (data.notice) { var nt = panel(''); nt.appendChild(el('p', 'bad', T('The since text was not accepted:') + ' ' + data.notice)); box.appendChild(nt); }
    }
    var d = data.doc;
    box.appendChild(el('p', 'meta', T('Built') + ' ' + when(d.at) + (d.partial ? '  ' + T('PARTIAL') : '')));
    if (d.warnings.length > 0) { var w = panel(T('Warnings')); var ul = el('ul', 'kw-rplist'); d.warnings.forEach(function (x) { ul.appendChild(el('li', 'bad', x.source + ': ' + x.message)); }); w.appendChild(ul); box.appendChild(w); }
    if (data.tab === 'away') rpAway(box, d); else rpProgress(box, d);
  }

  var DRAW = { report: drawReport, roadmap: drawRoadmap, resources: drawResources, sessions: drawSessions, dispatcher: drawDispatcher, health: drawHealth, tokens: drawTokens };
  var pageShown = { key: null, arg: '', sig: '' };
  /** data is what KimPages.load gave, or { pageError } when the page's query failed (the page then shows the reason under its own title, never the previous page). */
  function renderPage(key, data, arg) {
    if (key === 'overview') { renderOverview(data); return; } // its own redraw rule (overview-view.ts)
    if (key === 'feedback') { pageShown = { key: 'feedback', arg: arg || '', sig: '' }; renderFeedback(data, arg); return; } // its parts are changed in place (feedback-view.ts)
    if (key === 'todo') { pageShown = { key: 'todo', arg: arg || '', sig: '' }; renderTodo(data, arg); return; } // its own state table and redraw rule (todo-view.ts)
    var box = $('page');
    if (key === 'roadmap' && !arg && !data.pageError) { renderRoadmapList(data); return; }
    var sig = key + ':' + (arg || '') + JSON.stringify(data);
    var same = pageShown.key === key && pageShown.sig === sig;
    // nothing changed: only the time is refreshed; the user's focus, selection and scroll stay. While the focus is inside the page a changed page waits for the next refresh without it.
    if (same) { var u = $('page-updated'); if (u) u.textContent = T('Updated {t}', { t: W.now() }); return; }
    if (pageShown.key === key && pageShown.arg === (arg || '') && box.contains(document.activeElement)) return;
    box.textContent = '';
    var page = PG.pageOf(key);
    var head = el('div', 'kw-pagehead');
    head.appendChild(el('h2', '', PAGE_TITLE[key] || key));
    var upd = el('span', 'meta', T('Updated {t}', { t: W.now() })); upd.id = 'page-updated';
    head.appendChild(upd);
    box.appendChild(head);
    box.appendChild(UI.cliLine(T('Same in the CLI:'), key === 'roadmap' ? [arg ? 'kim roadmap show ' + arg : 'kim roadmap'] : key === 'report' ? [PG.reportCli(arg === 'away' ? 'away' : 'progress', data.since)] : page.cli));
    if (data.pageError) { var bad = panel(''); bad.appendChild(el('p', 'bad', data.pageError)); box.appendChild(bad); pageShown = { key: key, arg: arg || '', sig: sig }; return; }
    DRAW[key](box, data);
    pageShown = { key: key, arg: arg || '', sig: sig }; // set only after the page was drawn: a draw that throws is tried again at the next refresh
  }
`;
