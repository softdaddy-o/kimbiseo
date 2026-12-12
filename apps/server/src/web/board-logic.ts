// The data handling of the task board: search, filter, sort and grouping. No DOM and no request: the script below is put into the page next to the
// widgets, and a test runs it alone (`runInNewContext`). It reads task rows `{id, title, project, state, group, priority, updatedAt, createdAt}`
// (`group` is `review` or `asked` for a task that waits for the user's word, else the task state) and a view `{q, groupBy, sortBy, dir, states,
// project, minPriority, layout}`, and writes nothing.
//
// A higher priority number is more urgent (the dispatcher takes the larger number first), so the priority groups and the priority sort start at the top.

/** The script of the board logic: defines `KimBoard` on the root object. */
export const BOARD_LOGIC_SCRIPT = String.raw`
(function (root) {
  'use strict';
  // The columns of the state grouping, in the order they are shown. 'mine' holds the tasks that wait for the user (a result to check or a question).
  var STATE_KEYS = ['mine', 'ready', 'running', 'waiting', 'held', 'backlog', 'done'];
  var GROUP_BY = ['state', 'project', 'priority', 'none'];
  var SORT_BY = ['updated', 'priority', 'id', 'title'];
  var LAYOUTS = ['columns', 'list'];
  var NO_PROJECT = '';
  /** The states the board reads in full, and how many of the most recently changed done tasks it reads (the page loads exactly these). */
  var OPEN_KEYS = ['backlog', 'ready', 'running', 'waiting', 'held'];
  var DONE_LOADED = 20;
  var NOPRIO = -1e15; // a task without a priority number stands below every task with one

  function defaults() {
    return { q: '', groupBy: 'state', sortBy: 'updated', dir: 'desc', states: [], project: null, minPriority: null, layout: 'columns' };
  }
  function oneOf(list, v, d) { return list.indexOf(v) >= 0 ? v : d; }

  /** A view read from storage or a link: every field is checked, so a stale or damaged value falls back to the default instead of breaking the board. */
  function normalize(raw) {
    var d = defaults();
    var r = raw && typeof raw === 'object' ? raw : {};
    var states = Array.isArray(r.states) ? r.states.filter(function (s, i, a) { return STATE_KEYS.indexOf(s) >= 0 && a.indexOf(s) === i; }) : [];
    var min = r.minPriority === null || r.minPriority === undefined || r.minPriority === '' ? null : Number(r.minPriority);
    return {
      q: typeof r.q === 'string' ? r.q.slice(0, 200) : d.q,
      groupBy: oneOf(GROUP_BY, r.groupBy, d.groupBy),
      sortBy: oneOf(SORT_BY, r.sortBy, d.sortBy),
      dir: r.dir === 'asc' ? 'asc' : 'desc',
      states: states,
      project: typeof r.project === 'string' ? r.project : null,
      minPriority: min !== null && isFinite(min) ? Math.trunc(min) : null,
      layout: oneOf(LAYOUTS, r.layout, d.layout)
    };
  }

  /** The column a task stands in when grouped by state. */
  function stateKey(t) { return t.group === 'review' || t.group === 'asked' ? 'mine' : t.state; }

  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }
  function time(v) { var t = Date.parse(v); return isFinite(t) ? t : 0; }
  function idNum(id) { return /^[0-9]+$/.test(String(id)) ? Number(id) : null; }

  /** Words are all required (case does not matter) in the id (with or without the #), the title or the project. */
  function matchesText(t, q) {
    var words = String(q || '').toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return true;
    var hay = ('#' + t.id + ' ' + t.id + ' ' + (t.title || '') + ' ' + (t.project || '')).toLowerCase();
    return words.every(function (w) { return hay.indexOf(w) >= 0; });
  }

  function matches(t, view) {
    if (view.states.length > 0 && view.states.indexOf(stateKey(t)) < 0) return false;
    if (view.project !== null && (t.project || NO_PROJECT) !== view.project) return false;
    if (view.minPriority !== null && !((num(t.priority) === null ? NOPRIO : t.priority) >= view.minPriority)) return false;
    return matchesText(t, view.q);
  }

  /** True when something narrows the list: the board then hides the columns that are empty only because of the narrowing. */
  function isFiltered(view) { return view.q.trim() !== '' || view.states.length > 0 || view.project !== null || view.minPriority !== null; }

  function compareBy(view) {
    var sign = view.dir === 'asc' ? 1 : -1;
    return function (a, b) {
      var c = 0;
      if (view.sortBy === 'updated') c = time(a.updatedAt) - time(b.updatedAt);
      else if (view.sortBy === 'priority') c = (num(a.priority) === null ? NOPRIO : a.priority) - (num(b.priority) === null ? NOPRIO : b.priority);
      else if (view.sortBy === 'title') c = String(a.title || '').localeCompare(String(b.title || ''), undefined, { sensitivity: 'base', numeric: true });
      else { var x = idNum(a.id); var y = idNum(b.id); c = x !== null && y !== null ? x - y : String(a.id).localeCompare(String(b.id)); }
      if (c !== 0 && isFinite(c)) return c * sign;
      // equal (or both missing): the same order every time, oldest task number first
      var p = idNum(a.id); var q = idNum(b.id);
      return p !== null && q !== null ? p - q : String(a.id).localeCompare(String(b.id));
    };
  }

  function keyOf(t, groupBy) {
    if (groupBy === 'state') return stateKey(t);
    if (groupBy === 'project') return t.project || NO_PROJECT;
    if (groupBy === 'priority') return num(t.priority) === null ? 'none' : String(t.priority);
    return 'all';
  }
  function compareKeys(groupBy) {
    if (groupBy === 'state') return function (a, b) { return STATE_KEYS.indexOf(a) - STATE_KEYS.indexOf(b); };
    if (groupBy === 'project') return function (a, b) { return a === b ? 0 : a === NO_PROJECT ? 1 : b === NO_PROJECT ? -1 : a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }); };
    if (groupBy === 'priority') return function (a, b) { return a === b ? 0 : a === 'none' ? 1 : b === 'none' ? -1 : Number(b) - Number(a); };
    return function () { return 0; };
  }

  /**
   * The board for a view: the tasks that match, sorted inside each group. Groups come in a fixed order (state: the column order; project: by name, no project
   * last; priority: most urgent first). With the state grouping and nothing narrowing the list the columns of the board stay even when empty (except the
   * backlog), so the board keeps its shape; every other empty group is left out.
   */
  function apply(tasks, view) {
    var v = normalize(view);
    var kept = tasks.filter(function (t) { return matches(t, v); }).sort(compareBy(v));
    var byKey = Object.create(null); // no inherited names: a project called constructor is a project
    kept.forEach(function (t) { var k = keyOf(t, v.groupBy); (byKey[k] || (byKey[k] = [])).push(t); });
    var keys = Object.keys(byKey);
    if (v.groupBy === 'state' && !isFiltered(v)) STATE_KEYS.forEach(function (k) { if (k !== 'backlog' && keys.indexOf(k) < 0) keys.push(k); });
    keys.sort(compareKeys(v.groupBy));
    return { groups: keys.map(function (k) { return { key: k, tasks: byKey[k] || [] }; }), total: tasks.length, shown: kept.length };
  }

  /** What the controls offer: the projects and priorities that exist, and how many tasks stand in each state column (before any narrowing). */
  function facets(tasks) {
    var projects = Object.create(null); var priorities = Object.create(null); var states = Object.create(null);
    STATE_KEYS.forEach(function (k) { states[k] = 0; });
    tasks.forEach(function (t) {
      projects[t.project || NO_PROJECT] = true;
      if (num(t.priority) !== null) priorities[t.priority] = true;
      states[stateKey(t)] = (states[stateKey(t)] || 0) + 1;
    });
    return {
      projects: Object.keys(projects).sort(compareKeys('project')),
      priorities: Object.keys(priorities).map(Number).sort(function (a, b) { return b - a; }),
      states: states
    };
  }

  /**
   * The one-glance head of the board, from every task loaded (a search or filter does not change it): the key numbers by state column and a status
   * line that says first what waits for the user. Texts are message keys ({ en, vals }) for the page's T. The same words as the report page.
   * owner: the owner's number from the progress report ({ n, more }; the same number as the report page). undefined: still loading, the number is '?' and the
   * status line does not speak for the owner yet; null or { n: null } (failed, or the report could not give it): '?' and the line says so. The board never shows a smaller count of its own.
   */
  var HEAD_KEYS = [['mine', 'For you', 'accent'], ['running', 'Running', null], ['ready', 'Next', null], ['waiting', 'Waiting', 'warn'], ['held', 'Held', 'warn']];
  function summary(tasks, owner) {
    var s = facets(tasks).states;
    var on = owner && typeof owner.n === 'number' ? owner.n : null;
    var ownerText = on === null ? '?' : owner.more ? on + '+' : on;
    var kpis = HEAD_KEYS.map(function (k) { return k[0] === 'mine' ? { key: 'mine', label: k[1], n: ownerText, tone: on ? k[2] : null } : { key: k[0], label: k[1], n: s[k[0]], tone: s[k[0]] ? k[2] : null }; });
    var status = [];
    if (owner === undefined) { /* still loading: nothing said for the owner yet */ }
    else if (on === null) status.push({ en: 'your to-do could not be read', vals: {}, strong: true }); // failed, or the report could not give the number
    else status.push(on ? { en: '{n} for you', vals: { n: ownerText }, strong: true } : { en: 'Nothing for you', vals: {} });
    status.push(s.running ? { en: '{n} running', vals: { n: s.running } } : { en: 'nothing running', vals: {}, strong: s.ready > 0 });
    if (s.ready) status.push({ en: '{n} next in line', vals: { n: s.ready } });
    if (s.waiting + s.held) status.push({ en: '{n} waiting or held', vals: { n: s.waiting + s.held } });
    return { kpis: kpis, status: status };
  }

  /** Quotes a value for the command line only when it needs it. */
  function arg(v) { return /^[A-Za-z0-9_.:@\/-]+$/.test(v) ? v : "'" + v.replace(/'/g, "'\\''") + "'"; }

  /**
   * The command line that lists the same tasks: kim ls with the view's filters and order. Grouping and layout only change how the list is drawn, so they
   * are not in it. The "For you" column is --asked; chosen together with other states it is a second command (the filters are OR in the board, AND on the line).
   */
  function cliCommands(view) {
    var v = normalize(view);
    var base = [];
    var plain = v.states.filter(function (s) { return s !== 'mine'; });
    var mine = v.states.indexOf('mine') >= 0;
    var tail = [];
    if (v.project === NO_PROJECT) tail.push('--without-project');
    else if (v.project !== null) tail.push('--project ' + arg(v.project));
    if (v.q.trim() !== '') tail.push('--search ' + arg(v.q.trim()));
    if (v.minPriority !== null) tail.push('--min-priority ' + v.minPriority);
    if (v.sortBy !== 'updated') tail.push('--sort ' + v.sortBy);
    if (v.dir === 'asc') tail.push('--asc');
    function line(extra) { return ['kim ls'].concat(extra, tail).join(' '); }
    // What the board read: every open task, and only the 20 most recently changed done ones (the board never loads more).
    var OPEN = OPEN_KEYS.join(',');
    // A plain state column holds the tasks without an open question or result to check (those are in "For you"), so a plain choice adds --unasked.
    if (plain.length > 0) {
      var open = plain.filter(function (s) { return s !== 'done'; });
      if (open.length > 0) base.push(line(['--state ' + open.join(','), '--unasked', '--limit 1000']));
      if (plain.indexOf('done') >= 0) base.push(line(['--state done', '--unasked', '--recent ' + DONE_LOADED]));
    }
    if (mine) base.push(line(['--state ' + OPEN, '--asked', '--limit 1000']));
    if (base.length === 0) { base.push(line(['--state ' + OPEN, '--limit 1000'])); base.push(line(['--state done', '--recent ' + DONE_LOADED])); }
    return base;
  }

  root.KimBoard = { cliCommands: cliCommands, OPEN_KEYS: OPEN_KEYS, DONE_LOADED: DONE_LOADED, STATE_KEYS: STATE_KEYS, GROUP_BY: GROUP_BY, SORT_BY: SORT_BY, LAYOUTS: LAYOUTS, NO_PROJECT: NO_PROJECT, defaults: defaults, normalize: normalize, stateKey: stateKey, matches: matches, isFiltered: isFiltered, apply: apply, facets: facets, summary: summary };
})(typeof window !== 'undefined' ? window : globalThis);
`;
