// The board screen: the toolbar (search, group, sort, filters) built from the widgets and the groups of cards drawn from `KimBoard.apply`.
// It runs inside the page script, after `KimUI` (widgets) and `KimBoard` (logic) are defined, and uses the page's `T`, `ref`, `when`, `store` and `el`.
// Text from the ledger goes in with `textContent` only. The toolbar is built once and updated in place, so a refresh every few seconds never takes the
// focus out of the search box or closes an open list.

/** The board part of the page script (a fragment: it is put inside the page function, not run alone). No backslash and no backtick, so it needs no escaping. */
export const BOARD_VIEW_SCRIPT = `
  // ---- the board: toolbar and groups ----
  var UI = root.KimUI;
  var BD = root.KimBoard;
  var PAGE = 40; // cards drawn in a group before "Show more"
  var VIEW_KEY = 'kim.boardView';
  var view = (function () { try { var v = BD.normalize(JSON.parse(store.get(VIEW_KEY) || 'null')); v.q = ''; v.states = []; v.project = null; v.minPriority = null; return v; } catch (e) { return BD.defaults(); } })();
  var boardUi = { collapsed: {}, shown: {}, filtersOpen: false, built: null, lastTasks: [], optionKeys: {} };

  var GROUP_LABEL = { mine: T('For you'), ready: T('Next'), running: T('Running'), waiting: T('Waiting'), held: T('Held'), backlog: T('Backlog'), done: T('Done (recent)') };
  function groupLabel(key) {
    if (view.groupBy === 'state') return GROUP_LABEL[key] || key;
    if (view.groupBy === 'project') return key === BD.NO_PROJECT ? T('No project') : key;
    if (view.groupBy === 'priority') return key === 'none' ? T('No priority') : T('Priority {n}', { n: key });
    return T('All tasks');
  }
  function stateTone(t) { return 'state-' + (BD.stateKey(t) === 'mine' ? 'mine' : t.state); }
  function stateName(t) { var k = BD.stateKey(t); return GROUP_LABEL[k] || t.state; }
  // Only the way the board is shown is kept (layout, grouping, sort). A search or filter is not: a link from a notice must never open a board that hides its task.
  function saveView() { store.set(VIEW_KEY, JSON.stringify({ layout: view.layout, groupBy: view.groupBy, sortBy: view.sortBy, dir: view.dir })); }
  function changed(patch) {
    Object.keys(patch).forEach(function (k) { view[k] = patch[k]; });
    view = BD.normalize(view);
    boardUi.shown = {};
    saveView();
    syncToolbar();
    drawBoardHead(boardUi.lastTasks);
    drawBoard();
  }

  function buildToolbar() {
    var b = {};
    b.search = UI.searchBox({ label: T('Search tasks'), placeholder: T('Number, title or project'), clearLabel: T('Clear search'), value: view.q, onInput: function (q) { changed({ q: q }); } });
    b.layout = UI.segmented({ label: T('Layout'), value: view.layout, options: [{ value: 'columns', label: T('Columns'), icon: 'columns' }, { value: 'list', label: T('List'), icon: 'list' }], onChange: function (v) { changed({ layout: v }); } });
    b.group = UI.select({ label: T('Group by'), value: view.groupBy, options: [{ value: 'state', label: T('State') }, { value: 'project', label: T('Project') }, { value: 'priority', label: T('Priority') }, { value: 'none', label: T('No grouping') }], onChange: function (v) { changed({ groupBy: v }); } });
    b.sort = UI.select({ label: T('Sort by'), value: view.sortBy, options: [{ value: 'updated', label: T('Last change') }, { value: 'priority', label: T('Priority') }, { value: 'id', label: T('Task number') }, { value: 'title', label: T('Title') }], onChange: function (v) { changed({ sortBy: v }); } });
    b.dir = UI.segmented({ label: T('Sort direction'), value: view.dir, options: [{ value: 'desc', label: T('High to low'), icon: 'down', title: T('Newest or highest first') }, { value: 'asc', label: T('Low to high'), icon: 'up', title: T('Oldest or lowest first') }], onChange: function (v) { changed({ dir: v }); } });
    b.project = UI.select({ label: T('Project'), value: '', options: [{ value: '', label: T('All projects') }], onChange: function (v) { changed({ project: v === '' ? null : v === '-' ? BD.NO_PROJECT : v.slice(1) }); } });
    b.prio = UI.select({ label: T('Priority at least'), value: '', options: [{ value: '', label: T('Any priority') }], onChange: function (v) { changed({ minPriority: v === '' ? null : Number(v) }); } });
    b.states = UI.chipGroup({ label: T('States'), values: view.states, options: BD.STATE_KEYS.map(function (k) { return { value: k, label: GROUP_LABEL[k], tone: 'state-' + k }; }), onChange: function (v) { changed({ states: v }); } });
    b.count = UI.h('p', { cls: 'kw-count', attrs: { role: 'status', 'aria-live': 'polite' } });
    b.cli = UI.h('div', { cls: 'kw-cliwrap' });
    b.reset = UI.button({ label: T('Clear filters'), icon: 'reset', variant: 'ghost', onClick: function () { changed({ q: '', states: [], project: null, minPriority: null }); b.search.input.focus(); } });
    b.more = UI.button({ label: T('Filters'), icon: 'filter', onClick: function () { boardUi.filtersOpen = !boardUi.filtersOpen; syncToolbar(); } });
    b.more.classList.add('kw-toolbar__toggle');
    var advanced = UI.h('div', { cls: 'kw-toolbar__more', attrs: { id: 'board-filters' } }, [b.group.el, b.sort.el, b.dir.el, b.project.el, b.prio.el, b.states.el]);
    var top = UI.h('div', { cls: 'kw-toolbar__top' }, [b.search.el, b.layout.el, b.more]);
    var foot = UI.h('div', { cls: 'kw-toolbar__foot' }, [b.count, b.reset]);
    b.root = UI.h('div', { cls: 'kw-toolbar', attrs: { role: 'search', 'aria-label': T('Task board controls') } }, [top, advanced, foot, b.cli]);
    b.more.setAttribute('aria-controls', 'board-filters');
    return b;
  }

  /** The options of a select are rebuilt only when the list of values changed (a refresh must not close an open list). */
  function syncOptions(sel, name, opts, value) {
    var key = opts.map(function (o) { return o.value; }).join('|');
    if (boardUi.optionKeys[name] !== key) { boardUi.optionKeys[name] = key; sel.setOptions(opts, value); } else sel.set(value);
  }

  function syncToolbar() {
    var b = boardUi.built;
    if (!b) return;
    var f = BD.facets(boardUi.lastTasks);
    b.layout.set(view.layout); b.group.set(view.groupBy); b.sort.set(view.sortBy); b.dir.set(view.dir); b.states.set(view.states); b.states.setCounts(f.states);
    if (b.search.input.value !== view.q) b.search.set(view.q);
    var projects = [{ value: '', label: T('All projects') }].concat(f.projects.map(function (p) { return p === BD.NO_PROJECT ? { value: '-', label: T('No project') } : { value: '+' + p, label: p }; }));
    var cur = view.project === null ? '' : view.project === BD.NO_PROJECT ? '-' : '+' + view.project;
    if (cur !== '' && !projects.some(function (o) { return o.value === cur; })) projects.push({ value: cur, label: view.project === BD.NO_PROJECT ? T('No project') : view.project });
    syncOptions(b.project, 'project', projects, cur);
    var prios = [{ value: '', label: T('Any priority') }].concat(f.priorities.map(function (p) { return { value: String(p), label: String(p) }; }));
    var pcur = view.minPriority === null ? '' : String(view.minPriority);
    if (pcur !== '' && !prios.some(function (o) { return o.value === pcur; })) prios.push({ value: pcur, label: pcur });
    syncOptions(b.prio, 'prio', prios, pcur);
    var active = (view.q.trim() !== '' ? 1 : 0) + (view.states.length > 0 ? 1 : 0) + (view.project !== null ? 1 : 0) + (view.minPriority !== null ? 1 : 0);
    b.reset.hidden = active === 0;
    b.more.lastChild.textContent = active > 0 ? T('Filters') + ' (' + active + ')' : T('Filters');
    b.more.setAttribute('aria-expanded', boardUi.filtersOpen ? 'true' : 'false');
    b.root.className = boardUi.filtersOpen ? 'kw-toolbar kw-toolbar--open' : 'kw-toolbar';
  }

  function taskCard(t, withState) {
    var a = el('a', 'card link kw-task kw-task--' + stateTone(t).slice(6));
    a.href = '#/item/' + encodeURIComponent(t.id);
    a.setAttribute('data-fk', 'c:' + t.id);
    a.appendChild(el('span', 'ct', ref(t.id) + ' ' + t.title));
    var bits = [];
    if (t.project) bits.push(t.project);
    if (typeof t.priority === 'number') bits.push(T('priority {n}', { n: t.priority }));
    var w = when(t.updatedAt); if (w) bits.push(w);
    if (t.worker) bits.push(T('by {who}', { who: W.person(t.worker) }));
    var wk = wakeText(t, false); if (wk) bits.push(T('wake') + ' ' + wk);
    var st = statusText(t.status); if (st) bits.push(st);
    a.appendChild(el('span', 'meta', bits.join(' · ')));
    var tags = el('span', 'kw-task__tags');
    if (withState) tags.appendChild(UI.badge(stateName(t), stateTone(t)));
    if (t.group === 'review') tags.appendChild(UI.badge(T('Result waiting for review'), 'accent'));
    if (t.group === 'asked') tags.appendChild(UI.badge(T('Waiting for your answer'), 'accent'));
    if (tags.firstChild) a.appendChild(tags);
    return a;
  }

  function drawBoard() {
    var box = $('board');
    var b = boardUi.built;
    var res = BD.apply(boardUi.lastTasks, view);
    // the board is redrawn every few seconds: what had the focus (a group header, "Show more", a card) gets it back on its new node
    var fk = document.activeElement && box.contains(document.activeElement) ? document.activeElement.getAttribute('data-fk') : null;
    box.textContent = '';
    box.className = 'kw-board kw-board--' + view.layout;
    var countText = BD.isFiltered(view) ? T('Showing {shown} of {total} tasks', { shown: res.shown, total: res.total }) : T('{total} tasks', { total: res.total });
    var cliKey = BD.cliCommands(view).join('|');
    if (b.cliKey !== cliKey) { b.cliKey = cliKey; b.cli.textContent = ''; b.cli.appendChild(UI.cliLine(T('Same in the CLI:'), BD.cliCommands(view))); }
    if (b.count.textContent !== countText) b.count.textContent = countText; // an unchanged text is not written again (a screen reader would repeat it)
    if (res.total === 0) { box.appendChild(UI.emptyState(T('No tasks yet'), T('Send a request in Chat and it appears here.'))); return; }
    if (res.shown === 0) { box.appendChild(UI.emptyState(T('No task matches'), T('Change the search or clear the filters.'))); return; }
    res.groups.forEach(function (g) {
      var id = view.groupBy + ':' + g.key;
      var open = !boardUi.collapsed[id];
      var sec = el('section', 'kw-group kw-group--' + view.groupBy + (view.groupBy === 'state' && g.key === 'mine' ? ' mine' : ''));
      var head = UI.h('button', { cls: 'kw-group__head', attrs: { type: 'button', 'aria-expanded': open ? 'true' : 'false', 'data-fk': 'h:' + id } }, [UI.icon(open ? 'chevdown' : 'right'), UI.h('span', { cls: 'kw-group__name', text: groupLabel(g.key) }), UI.h('span', { cls: 'kw-group__n', text: String(g.tasks.length) })]);
      head.addEventListener('click', function () { boardUi.collapsed[id] = open; drawBoard(); });
      sec.appendChild(head);
      if (open) {
        if (g.tasks.length === 0) sec.appendChild(el('p', 'meta kw-group__none', T('none')));
        var limit = boardUi.shown[id] || PAGE;
        g.tasks.slice(0, limit).forEach(function (t) { sec.appendChild(taskCard(t, view.groupBy !== 'state' || view.layout === 'list')); });
        if (g.tasks.length > limit) {
          var more = UI.button({ label: T('Show {n} more', { n: Math.min(PAGE, g.tasks.length - limit) }), onClick: function () { boardUi.shown[id] = limit + PAGE; drawBoard(); } });
          more.classList.add('kw-group__more'); more.setAttribute('data-fk', 'm:' + id);
          sec.appendChild(more);
        }
      }
      box.appendChild(sec);
    });
    if (fk) { var again = Array.prototype.filter.call(box.querySelectorAll('[data-fk]'), function (n) { return n.getAttribute('data-fk') === fk; })[0]; if (!again && fk.charAt(0) === 'm') again = Array.prototype.filter.call(box.querySelectorAll('[data-fk]'), function (n) { return n.getAttribute('data-fk') === 'h:' + fk.slice(2); })[0]; if (again) again.focus({ preventScroll: true }); }
  }

  /** The one-glance head: the status line and the key numbers. A number is a toggle that shows only its column (pressed when that is the only state shown). */
  function drawBoardHead(tasks) {
    var box = $('board-head'); if (!box) return;
    var sum = BD.summary(tasks, boardUi.owner);
    var sig = JSON.stringify([sum, view.states]);
    if (sig === boardUi.headSig) return; // unchanged: not written again (a screen reader would repeat it)
    boardUi.headSig = sig;
    // a pressed number is rebuilt with the head: the focus goes back to the same number
    var kp = Array.prototype.slice.call(box.querySelectorAll('button.kw-kpi')); var fi = kp.indexOf(document.activeElement);
    box.textContent = '';
    box.appendChild(UI.statusLine(sum.status.map(function (p, i) { var t = T(p.en, p.vals); if (i === 0) t = t.charAt(0).toUpperCase() + t.slice(1); return { text: t + (i === sum.status.length - 1 ? '.' : ''), strong: !!p.strong }; })));
    box.appendChild(UI.kpiStrip(sum.kpis.map(function (k) {
      // the owner's number counts what the report lists (change lists too), so it opens the report; the other numbers show their column
      if (k.key === 'mine') return { label: T(k.label), n: k.n, tone: k.tone, onClick: function () { location.hash = '#/report'; } };
      var alone = view.states.length === 1 && view.states[0] === k.key;
      return { label: T(k.label), n: k.n, tone: k.tone, pressed: alone, onClick: function () { changed({ states: alone ? [] : [k.key] }); } };
    }), T('Board at a glance')));
    if (fi >= 0) { var nb = box.querySelectorAll('button.kw-kpi')[fi]; if (nb) nb.focus({ preventScroll: true }); }
  }

  /** The owner's number of the head, from the report's progress document (one source); asked at most every 20 seconds. A failure shows '?'. */
  function loadOwner() {
    if (boardUi.ownerBusy || !core || Date.now() - (boardUi.ownerAt || 0) < 20000) return;
    boardUi.ownerBusy = true;
    var gen = boardUi.ownerGen || 0; // a sign-out in between makes the answer stale: it is dropped
    root.KimPages.progressDoc(core.mod).then(function (doc) { return root.KimReport.ownerCount(doc); }, function () { return null; }).then(function (owner) {
      boardUi.ownerBusy = false;
      if (gen !== (boardUi.ownerGen || 0)) return;
      boardUi.owner = owner; boardUi.ownerAt = Date.now();
      if (boardUi.built) drawBoardHead(boardUi.lastTasks);
    });
  }

  /** Sign-out: the owner's number of the last account is not shown to the next one. */
  function resetBoardOwner() { boardUi.ownerGen = (boardUi.ownerGen || 0) + 1; boardUi.owner = undefined; boardUi.ownerAt = 0; boardUi.ownerBusy = false; boardUi.headSig = ''; }

  function renderBoard(tasks) {
    boardUi.lastTasks = tasks;
    loadOwner();
    if (!boardUi.built) { boardUi.built = buildToolbar(); $('board-controls').appendChild(boardUi.built.root); }
    syncToolbar();
    drawBoardHead(tasks);
    drawBoard();
  }
`;
