// The overview page (#/overview): the document of `kim overview` (docs/architecture/overview-page.md) on one page. Part of the page script (a fragment, put inside
// the page function). It shows and links; nothing is answered, typed or changed here, except the choice of the view, which this browser keeps.
// With company work only, everything on the screen that is not from the filtered document is left out too: see `ovShell`.
// Text goes in with `textContent` only. No backslash and no backtick, so it needs no escaping.

/** The overview part of the page script. */
export const OVERVIEW_VIEW_SCRIPT = `
  // ---- the overview page: what kim overview shows ----
  var ovCompany = store.get('kim.overviewView') === 'company';
  var ovTag = '';
  var ovSort = store.get('kim.overviewSort') || 'activity';
  if (['activity', 'running', 'tag'].indexOf(ovSort) === -1) ovSort = 'activity';
  var ovShowTags = store.get('kim.overviewTags') === 'show';
  var ovDrawn = ''; // what the page shows now; '' when it shows nothing of a document
  var ovOpen = {}; // the folds that are open, by their name: a redraw keeps them
  PG.setOverviewCompany(ovCompany);
  PG.setOverviewRoads(ovTag, ovSort);
  function ovOnPage() { var r = route(); return r.name === 'page' && r.key === 'overview'; }
  function ovCompanyOnly() { return ovCompany && ovOnPage(); }

  /** The parts of the page around the view. With company work only they are out of sight: the number in the menu, and the words that were typed on other pages. */
  function ovShell() { document.body.classList.toggle('kw-company', ovCompanyOnly()); }
  /** Called when a view is shown. What stood here before goes at once, so nothing of another page or of the other choice is seen until the document has come. */
  function ovEnter() {
    ovShell();
    if (!ovOnPage()) { if (ovDrawn !== '') { ovDrawn = ''; PG.resetOverview(); } return; }
    if (pageShown.key === 'overview') return;
    pageShown = { key: 'overview', arg: '', sig: '' };
    ovBlank();
  }
  function ovBlank() {
    ovDrawn = 'reading';
    var box = $('page'); box.textContent = '';
    box.appendChild(ovHead(null));
    box.appendChild(el('p', 'meta', T('Reading ...')));
  }
  function ovChoose(value) {
    ovCompany = value === 'company';
    ovTag = '';
    store.set('kim.overviewView', ovCompany ? 'company' : 'all');
    PG.setOverviewCompany(ovCompany);
    ovShell(); ovBlank();
    var b = $('page').querySelector('.kw-seg__btn[aria-pressed="true"]'); if (b) b.focus();
    refresh(); // an answer to the other choice that is still on its way is dropped by its ticket
  }

  function ovHead(doc) {
    var top = el('div', '');
    var head = el('div', 'kw-pagehead'); head.appendChild(el('h2', '', PAGE_TITLE.overview));
    var upd = el('span', 'meta', doc ? T('Updated {t}', { t: W.clock(doc.at) }) : ''); upd.id = 'page-updated'; head.appendChild(upd);
    top.appendChild(head);
    top.appendChild(UI.segmented({ label: T('Show'), value: ovCompany ? 'company' : 'all', options: [{ value: 'all', label: T('All work') }, { value: 'company', label: T('Company work only') }], onChange: ovChoose }).el);
    return top;
  }
  function ovPane(title, rows) {
    var s = el('section', 'kw-ov-pane'); s.appendChild(el('h3', '', title + (rows ? ' ' + rows.length : '')));
    if (!rows) s.appendChild(el('p', 'kw-ov-row bad', T('This part could not be read.')));
    return s;
  }
  function ovLink(href, text) { var a = el('a', 'kw-ov-link', text); a.href = href; return a; }
  function ovMeta(parts) { return el('span', 'meta', parts.filter(function (x) { return x; }).join(' · ')); }

  /** The questions KimBiseo always asks in the same way. */
  var OV_FIXED = { plan: T('The plan is ready. Do you approve it?'), values: T('A plan needs your answers.'), result: T('Do you accept this result?'), wait: T('What the task waited for did not come in time. What should happen with it?') };
  function ovDecide(rows) {
    var s = ovPane(T('Yours to decide'), rows);
    if (rows && rows.length === 0) s.appendChild(el('p', 'kw-ov-row meta', T('Nothing waits for you.')));
    (rows || []).forEach(function (r) {
      var row = el('div', 'kw-ov-row');
      var words = r.question || OV_FIXED[r.fixed];
      row.appendChild(ovLink(root.KimTodo.routeOf(r.id), words || r.title));
      row.appendChild(ovMeta([r.fixed === 'plan' ? T('Plan to approve') : W.word('act', r.kind), W.ago(r.since), words ? r.title : '', r.project && r.project.title !== r.title ? r.project.title : '']));
      if (r.dueAt) row.appendChild(el('span', r.overdue ? 'bad' : 'meta', r.overdue ? T('Was due {t}', { t: W.clock(r.dueAt) }) : T('Due {t}', { t: W.clock(r.dueAt) })));
      s.appendChild(row);
    });
    return s;
  }
  function ovFold(name, words) {
    var d = el('details', 'kw-ov-fold'); d.open = ovOpen[name] === true;
    d.appendChild(el('summary', '', words));
    d.addEventListener('toggle', function () { ovOpen[name] = d.open; });
    return d;
  }
  function ovRoad(r) {
    var row = el('div', 'kw-ov-row');
    var line = el('div', 'kw-ov-line'); line.appendChild(ovLink('#/roadmap/' + encodeURIComponent(r.id), r.title));
    if (r.running) line.appendChild(UI.badge(T('Work is running'), 'state-running'));
    if (r.side === 'unknown') line.appendChild(UI.badge(T('Group unknown'), 'warn'));
    row.appendChild(line);
    if (ovShowTags && (r.tags || []).length) {
      var tags = el('div', 'kw-ov-line kw-ov-tags');
      r.tags.forEach(function (tag) { tags.appendChild(UI.badge(tag, 'muted')); });
      row.appendChild(tags);
    }
    row.appendChild(ovMeta([r.current ? T('Now: {t}', { t: r.current.title }) : T('No open step'), r.steps.total > 0 ? T('{a} of {b} steps done', { a: r.steps.done, b: r.steps.total }) : '']));
    if (r.latest) {
      var now = ovLink('#/item/' + encodeURIComponent(r.latest.taskId), ''); now.className = 'kw-ov-new';
      now.appendChild(el('span', 'kw-ov-new__line', r.latest.line || r.latest.title)); now.appendChild(el('span', 'meta', T('Newest entry {t}', { t: W.ago(r.latest.at) }))); row.appendChild(now);
    }
    if (r.stopped && r.stopped.length > 0) {
      var f = ovFold('stopped ' + r.id, T('Stopped work: {n}', { n: r.stopped.length })); f.classList.add('kw-ov-stopped');
      r.stopped.forEach(function (x) {
        var st = el('div', 'kw-ov-use'); st.appendChild(ovLink('#/item/' + encodeURIComponent(x.taskId), x.title));
        st.appendChild(el('span', 'meta', x.words ? statusText(x.words) : T('The reason is on the page of the task.'))); f.appendChild(st);
      });
      row.appendChild(f);
    }
    return row;
  }
  function ovRoads(doc) {
    var rows = doc.roadmaps;
    var s = ovPane(T('Active roadmaps'), rows); s.classList.add('kw-ov-wide');
    if (!rows) return s;
    var tools = el('div', 'kw-ov-line kw-ov-tools');
    var tags = (doc.roadmapTags || []).slice();
    if (ovTag && tags.indexOf(ovTag) === -1) tags.push(ovTag);
    var tag = UI.select({ label: T('Tag'), value: ovTag, options: [{ value: '', label: T('All tags') }].concat(tags.map(function (x) { return { value: x, label: x }; })), onChange: function (x) {
      ovTag = x; PG.setOverviewRoads(ovTag, ovSort); refresh();
    } });
    var sort = UI.select({ label: T('Sort by'), value: ovSort, options: [{ value: 'activity', label: T('Recent activity') }, { value: 'running', label: T('Running first') }, { value: 'tag', label: T('Tag') }], onChange: function (x) {
      ovSort = x; store.set('kim.overviewSort', x); PG.setOverviewRoads(ovTag, ovSort); refresh();
    } });
    var show = UI.select({ label: T('Roadmap tags'), value: ovShowTags ? 'show' : 'hide', options: [{ value: 'hide', label: T('Hide') }, { value: 'show', label: T('Show') }], onChange: function (x) {
      ovShowTags = x === 'show'; store.set('kim.overviewTags', x); refresh();
    } });
    [[tag, 'tag'], [sort, 'sort'], [show, 'show']].forEach(function (entry) {
      entry[0].input.dataset.ovControl = entry[1]; tools.appendChild(entry[0].el);
    });
    s.appendChild(tools);
    if (rows.length === 0) s.appendChild(el('p', 'kw-ov-row meta', ovTag ? T('No project matches') : T('No active roadmap.')));
    var folded = function (r) { return !ovTag && ovSort !== 'tag' && r.quiet === true && (r.stopped || []).length === 0; }; // when it is not known, or something stands still, it is shown
    var rest = rows.filter(folded);
    var list = el('div', 'kw-ov-roads'); rows.forEach(function (r) { if (!folded(r)) list.appendChild(ovRoad(r)); }); s.appendChild(list);
    if (rest.length > 0) {
      var d = ovFold('rest', T('{n} roadmaps without work or a new entry for a day', { n: rest.length })); d.classList.add('kw-ov-rest');
      var more = el('div', 'kw-ov-roads'); rest.forEach(function (r) { more.appendChild(ovRoad(r)); }); d.appendChild(more);
      s.appendChild(d);
    }
    return s;
  }
  /** What is reserved: the whole machine, or the names of its parts without the name of the machine in front. */
  function ovParts(m, u) {
    if (u.resources.indexOf(m.id) >= 0) return T('the whole machine');
    return u.resources.map(function (x) { return x.indexOf(m.id + '.') === 0 ? x.slice(m.id.length + 1) : x; }).join(', ');
  }
  function ovMachines(rows) {
    var s = ovPane(T('Machines'), rows);
    if (rows && rows.length === 0) s.appendChild(el('p', 'kw-ov-row meta', T('No resources are defined')));
    (rows || []).forEach(function (m) {
      var row = el('div', 'kw-ov-row'); row.appendChild(el('strong', '', m.id));
      m.uses.forEach(function (u) {
        var use = el('div', 'kw-ov-use');
        if (u.taskId) use.appendChild(ovLink('#/item/' + encodeURIComponent(u.taskId), u.title || ref(u.taskId))); else use.appendChild(el('span', '', W.person(u.holder)));
        use.appendChild(ovMeta([u.taskId ? W.person(u.holder) : '', ovParts(m, u)]));
        use.appendChild(el('span', u.overdue ? 'bad' : 'meta', !u.until ? T('No end time was given') : u.overdue ? T('Should have ended {t}', { t: W.clock(u.until) }) : T('Until {t}', { t: W.clock(u.until) })));
        row.appendChild(use);
      });
      if (m.uses.length === 0 && !m.more) row.appendChild(el('span', 'meta', T('No KimBiseo reservation')));
      if (m.more) row.appendChild(el('span', 'meta', T('It has reservations or requests that are not shown here.')));
      if (m.waiting > 0) row.appendChild(el('span', 'meta', T('{n} requests wait for it', { n: m.waiting })));
      s.appendChild(row);
    });
    return s;
  }

  /** What could not be read, by the part it belongs to. The words of an error are for the command line. */
  var OV_SOURCES = { 'ledger.todo': T('what you decide'), 'ledger.tasks': T('the tasks'), 'ledger.projects': T('the roadmaps'), 'ledger.milestones': T('the steps of the roadmaps'), 'ledger.thread': T('the newest entries'), 'ledger.stateLabels': T('why work has stopped'), 'resources.machines': T('the machines') };
  function ovNotes(doc) {
    var out = [];
    function say(text, bad) { out.push(el('p', bad ? 'kw-ov-note bad' : 'kw-ov-note', text)); }
    if (!doc.ready) { say(T('Company work is not set up here, so nothing is shown. The file overview.json of the server names the roadmap groups that are company work.'), true); return out; }
    var parts = doc.warnings.map(function (w) { return OV_SOURCES[w.source] || w.source; }).filter(function (x, i, a) { return a.indexOf(x) === i; });
    if (doc.partial) say(T('Not everything could be read, so rows can be missing: {what}', { what: parts.join(', ') }), true);
    if (doc.view === 'company') {
      if (doc.rowsLeftOut) say(T('Some rows are not shown, because they are personal or their roadmap is not known.'));
      if (doc.unknownRoadmaps) say(T('A roadmap has an unknown group and is not shown. All work shows which one it is.'), true);
      if ($('answers-open').firstChild) say(T('Something you typed is not confirmed as stored. All work shows it.'), true);
      say(T('Only this page is filtered. The pages behind the links show all work.'));
    }
    return out;
  }

  /** data is { doc } or { pageError }. The same content draws nothing again, so the focus, a selection and the scroll stay. */
  function renderOverview(data) {
    var doc = data.doc;
    if (doc && (doc.view === 'company') !== ovCompany) return; // the other choice: never drawn
    var box = $('page');
    var sig = JSON.stringify([data.pageError ? 'failed' : [doc.ready, doc.partial, doc.warnings, doc.rowsLeftOut, doc.unknownRoadmaps, doc.activityRead, doc.decide, doc.roadmaps, doc.roadmapTags, doc.machines], ovCompany, ovTag, ovSort, ovShowTags, !!$('answers-open').firstChild, Math.floor(Date.now() / 60000)]);
    if (sig === ovDrawn && $('page-updated')) { if (doc) $('page-updated').textContent = T('Updated {t}', { t: W.clock(doc.at) }); return; }
    var links = function () { return Array.prototype.slice.call(box.querySelectorAll('a, button, summary')); };
    var at = links().indexOf(document.activeElement); var was = at < 0 ? '' : document.activeElement.textContent; var top = root.scrollY;
    var control = document.activeElement && document.activeElement.dataset.ovControl;
    box.textContent = '';
    box.appendChild(ovHead(doc));
    if (!doc) box.appendChild(el('p', 'kw-ov-note bad', T('The overview could not be read. It is tried again by itself.')));
    else {
      ovNotes(doc).forEach(function (n) { box.appendChild(n); });
      if (doc.ready) {
        var grid = el('div', 'kw-ov-grid');
        grid.appendChild(ovDecide(doc.decide)); grid.appendChild(ovMachines(doc.machines)); grid.appendChild(ovRoads(doc));
        box.appendChild(grid);
        box.appendChild(el('p', 'meta', T('Not shown here: work without an active roadmap.')));
      }
    }
    box.appendChild(UI.cliLine(T('Same in the CLI:'), [PG.overviewCli(ovCompany, ovTag, ovSort, ovShowTags)]));
    ovDrawn = sig;
    if (at >= 0) { var back = links().filter(function (n) { return n.textContent === was; })[0]; if (back) back.focus({ preventScroll: true }); }
    if (control) { var select = box.querySelector('[data-ov-control="' + control + '"]'); if (select) select.focus({ preventScroll: true }); }
    if (root.scrollY !== top) root.scrollTo(0, top);
  }
`;
