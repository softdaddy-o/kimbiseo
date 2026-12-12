// The module pages of the web (#1969): what each page reads and how rows are shaped. No DOM. Every page shows the same content as one CLI command
// (`cli` lists them; the page prints that line), and reads only contract queries that the CLI also reads, so the web adds no state and no function of its own:
//
//   sessions    kim sessions                      sessions.active
//   dispatcher  kim status                        dispatcher.status, server.info, ledger.find (per state)
//   health      kim health                        health.report
//   tokens      kim tokens status                 tokens.status
//   roadmap     kim roadmap show [project]        ledger.projects, ledger.milestones, ledger.find (per project, every state)
//   resources   kim machines (= the Machines part of kim report away), kim grant directives
//               resources.machines, resources.directives
//
// `load(key, call)` takes `call(module, op, request)` from the page; a test gives it a fake.

/** The script of the page logic: defines `KimPages` on the root object. */
export const PAGES_LOGIC_SCRIPT = String.raw`
(function (root) {
  'use strict';
  var STATES = ['backlog', 'ready', 'running', 'waiting', 'held'];
  var TASK_STATES = ['backlog', 'ready', 'running', 'waiting', 'held', 'done'];
  var PAGES = [
    { key: 'roadmap', title: 'Roadmap', cli: ['kim roadmap show'] },
    { key: 'resources', title: 'Resources', cli: ['kim machines', 'kim grant directives', 'kim grant list'] },
    { key: 'sessions', title: 'Sessions', cli: ['kim sessions'] },
    { key: 'dispatcher', title: 'Dispatcher', cli: ['kim status'] },
    { key: 'health', title: 'Health', cli: ['kim health'] },
    { key: 'tokens', title: 'Tokens', cli: ['kim tokens status'] }
  ];
  function pageOf(key) { return PAGES.filter(function (p) { return p.key === key; })[0] || null; }


  function text(v) { return typeof v === 'string' ? v : ''; }
  function countOf(tasks) {
    var byState = {}; tasks.forEach(function (t) { byState[t.state] = (byState[t.state] || 0) + 1; });
    var done = byState.done || 0;
    return { total: tasks.length, open: tasks.length - done, done: done, byState: byState };
  }
  /** The same shaping as buildRoadmap of the CLI (kim roadmap show): milestones by order, goal keys as text, linked tasks counted by state. */
  function buildRoadmap(projects, milestones, tasks) {
    return projects.map(function (p) {
      var mine = tasks[p.id] || [];
      var rows = (milestones[p.id] || []).slice().sort(function (a, b) { return a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); }).map(function (m) {
        var g = m.goal && typeof m.goal === 'object' ? m.goal : {};
        return { id: m.id, order: m.order, status: m.status, title: text(g.title) || m.id, goal: text(g.goal), deliverable: text(g.deliverable), success: text(g.success), dependsOn: m.dependsOn, tasks: countOf(mine.filter(function (t) { return t.milestone === m.id; })) };
      });
      var owned = {}; rows.forEach(function (r) { owned[r.id] = true; });
      var pg = p.goal && typeof p.goal === 'object' ? p.goal : {};
      return { id: p.id, title: p.title, status: p.status, goal: text(pg.text), milestones: rows, unassigned: countOf(mine.filter(function (t) { return t.milestone === null || t.milestone === undefined || !owned[t.milestone]; })), tasks: countOf(mine), truncated: mine.length >= FIND_LIMIT };
    });
  }
  /** The states part of a count line, as the CLI prints it: "1 ready, 2 done". */
  function statesText(c) { return TASK_STATES.filter(function (s) { return (c.byState[s] || 0) > 0; }).map(function (s) { return c.byState[s] + ' ' + s; }).join(', '); }
  function resetRoadmapCache() { roadmapCache = { key: '', at: 0, rows: null }; }
  var FIND_LIMIT = 1000;
  var roadmapCache = { key: '', at: 0, rows: null };

  /** True when a lease is past its expiry at the given time (ms). */
  function overdue(lease, nowMs) { var t = Date.parse(lease.expiresAt); return lease.expiresAt !== null && lease.expiresAt !== undefined && isFinite(t) && t < nowMs; }

  /** The tone of a health level (the widgets' badge tones). */
  function levelTone(level) { return level === 'green' ? 'ok' : level === 'yellow' ? 'warn' : level === 'red' ? 'bad' : 'muted'; }

  /** Percent as text: one decimal, or a dash. */
  function pct(x) { return x === null || x === undefined ? '-' : (Math.round(x * 10) / 10) + '%'; }

  /** Reads what a page shows. call(module, op, request) answers like a contract query. A part that cannot be read is null, so one failing query does not blank the page. */
  async function load(key, call, arg) {
    function soft(p) { return p.then(function (v) { return v; }, function () { return null; }); }
    if (key === 'roadmap') {
      // the same three queries as kim roadmap show; the roadmap changes rarely, so an answer is reused for 15 seconds (one refresh costs a query pair per project)
      var ck = key + ':' + (arg || '');
      if (roadmapCache.key === ck && Date.now() - roadmapCache.at < 15000) return { project: arg || null, projects: roadmapCache.rows };
      var projects = await call('ledger', 'projects', arg ? { id: arg } : {});
      if (arg && projects.length === 0) throw new Error('no project ' + arg);
      var ms = {}, ts = {};
      await Promise.all(projects.map(function (p) {
        return Promise.all([call('ledger', 'milestones', { projectId: p.id }), call('ledger', 'find', { states: TASK_STATES, project: p.id, order: 'updated_desc', limit: FIND_LIMIT })]).then(function (r) { ms[p.id] = r[0]; ts[p.id] = r[1]; });
      }));
      var rows = buildRoadmap(projects, ms, ts);
      roadmapCache = { key: ck, at: Date.now(), rows: rows };
      return { project: arg || null, projects: rows };
    }
    if (key === 'sessions') return { runs: await call('sessions', 'active', {}) };
    if (key === 'health') return { report: await call('health', 'report', {}) };
    if (key === 'tokens') return { accounts: await call('tokens', 'status', {}) };
    if (key === 'dispatcher') {
      var parts = await Promise.all([call('dispatcher', 'status', {}), soft(call('server', 'info', {})), Promise.all(STATES.map(function (s) { return call('ledger', 'find', { states: [s], limit: 1000 }).then(function (r) { return r.length; }); }))]);
      var counts = {}; STATES.forEach(function (s, i) { counts[s] = parts[2][i]; });
      return { dispatcher: parts[0], server: parts[1], tasks: counts };
    }
    if (key === 'resources') {
      // the machines come grouped by the resources module (resources.machines): the same answer as kim machines and the report
      var all = await Promise.all([call('resources', 'machines', {}), soft(call('resources', 'directives', {}))]);
      return { machines: all[0], directives: all[1] || [], directivesRead: all[1] !== null };
    }
    throw new Error('no such page: ' + key);
  }

  root.KimPages = { PAGES: PAGES, pageOf: pageOf, overdue: overdue, TASK_STATES: TASK_STATES, buildRoadmap: buildRoadmap, statesText: statesText, FIND_LIMIT: FIND_LIMIT, resetRoadmapCache: resetRoadmapCache, levelTone: levelTone, pct: pct, load: load };
})(typeof window !== 'undefined' ? window : globalThis);
`;
