// The overview page (#/overview): the document of `kim overview` (docs/architecture/overview-page.md) on one page. Part of the page script (a fragment, put inside
// the page function). It shows and links; nothing is answered, typed or changed here, except the choice of the view, which this browser keeps.
// With company work only, everything on the screen that is not from the filtered document is left out too: see `ovShell`.
// Text goes in with `textContent` only. No backslash and no backtick, so it needs no escaping.

/** The overview part of the page script. */
export const OVERVIEW_VIEW_SCRIPT = `
  // ---- the overview page: what kim overview shows ----
  var ovCompany = store.get('kim.overviewView') === 'company';
  var ovDrawn = ''; // what the page shows now; '' when it shows nothing of a document
  var ovOpen = false; // the fold of the other roadmaps
  PG.setOverviewCompany(ovCompany);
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
      row.appendChild(ovMeta([r.fixed === 'plan' ? T('Plan to approve') : W.word('act', r.kind), W.ago(r.since), words ? r.title : '', r.project ? r.project.title : '']));
      if (r.dueAt) row.appendChild(el('span', r.overdue ? 'bad' : 'meta', r.overdue ? T('Was due {t}', { t: W.clock(r.dueAt) }) : T('Due {t}', { t: W.clock(r.dueAt) })));
      s.appendChild(row);
    });
    return s;
  }
  function ovRoad(r) {
    var row = el('div', 'kw-ov-row');
    var line = el('div', 'kw-ov-line'); line.appendChild(ovLink('#/roadmap/' + encodeURIComponent(r.id), r.title));
    if (r.running) line.appendChild(UI.badge(T('Work is running'), 'state-running'));
    if (r.side === 'unknown') line.appendChild(UI.badge(T('Group unknown'), 'warn'));
    row.appendChild(line);
    row.appendChild(el('span', '', r.current ? T('Now: {t}', { t: r.current.title }) : T('No open step')));
    if (r.steps.total > 0) row.appendChild(el('span', 'meta', T('{a} of {b} steps done', { a: r.steps.done, b: r.steps.total })));
    return row;
  }
  function ovRoads(rows) {
    var s = ovPane(T('Active roadmaps'), rows);
    if (!rows) return s;
    if (rows.length === 0) s.appendChild(el('p', 'kw-ov-row meta', T('No active roadmap.')));
    var rest = rows.filter(function (r) { return r.running === false; });
    rows.forEach(function (r) { if (r.running !== false) s.appendChild(ovRoad(r)); }); // when it is not known what runs, every one is shown
    if (rest.length > 0) {
      var d = el('details', 'kw-ov-rest'); d.open = ovOpen;
      d.appendChild(el('summary', '', T('{n} roadmaps without a recorded run or reservation now', { n: rest.length })));
      rest.forEach(function (r) { d.appendChild(ovRoad(r)); });
      d.addEventListener('toggle', function () { ovOpen = d.open; });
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
  var OV_SOURCES = { 'ledger.todo': T('what you decide'), 'ledger.tasks': T('the tasks'), 'ledger.projects': T('the roadmaps'), 'ledger.milestones': T('the steps of the roadmaps'), 'resources.machines': T('the machines') };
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
    var sig = JSON.stringify([data.pageError ? 'failed' : [doc.ready, doc.partial, doc.warnings, doc.rowsLeftOut, doc.unknownRoadmaps, doc.decide, doc.roadmaps, doc.machines], ovCompany, !!$('answers-open').firstChild, Math.floor(Date.now() / 60000)]);
    if (sig === ovDrawn && $('page-updated')) { if (doc) $('page-updated').textContent = T('Updated {t}', { t: W.clock(doc.at) }); return; }
    var links = function () { return Array.prototype.slice.call(box.querySelectorAll('a, button, summary')); };
    var at = links().indexOf(document.activeElement); var was = at < 0 ? '' : document.activeElement.textContent; var top = root.scrollY;
    box.textContent = '';
    box.appendChild(ovHead(doc));
    if (!doc) box.appendChild(el('p', 'kw-ov-note bad', T('The overview could not be read. It is tried again by itself.')));
    else {
      ovNotes(doc).forEach(function (n) { box.appendChild(n); });
      if (doc.ready) {
        var grid = el('div', 'kw-ov-grid');
        grid.appendChild(ovDecide(doc.decide)); grid.appendChild(ovRoads(doc.roadmaps)); grid.appendChild(ovMachines(doc.machines));
        box.appendChild(grid);
        box.appendChild(el('p', 'meta', T('Not shown here yet: work that has stopped, and work without a roadmap.')));
      }
    }
    box.appendChild(UI.cliLine(T('Same in the CLI:'), [ovCompany ? 'kim overview --company' : 'kim overview']));
    ovDrawn = sig;
    if (at >= 0) { var back = links().filter(function (n) { return n.textContent === was; })[0]; if (back) back.focus({ preventScroll: true }); }
    if (root.scrollY !== top) root.scrollTo(0, top);
  }
`;
