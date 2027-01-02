// The module pages of the web (#1969): what each page reads and how rows are shaped. No DOM. Every page shows the same content as one CLI command
// (`cli` lists them; the page prints that line), and reads only contract queries that the CLI also reads, so the web adds no state and no function of its own:
//
//   overview    kim overview                      server.overview: the document of the command (#/overview)
//   sessions    kim sessions                      sessions.active
//   dispatcher  kim status, kim placement         dispatcher.status, dispatcher.placement, server.info, ledger.counts
//   health      kim health                        health.report
//   tokens      kim tokens status                 tokens.status
//   roadmap     kim roadmap, kim roadmap show <id>  ledger.projects, ledger.milestones, ledger.counts: the list (#/roadmap) and one project (#/roadmap/<id>)
//   feedback    kim feedback show <id>            ledger.feedback: one feedback request (#/feedback/<id>)
//   report      kim report progress, kim report away  server.reportProgress, server.reportAway: the document of the command (#/report, #/report/away)
//   resources   kim machines (= the Machines part of kim report away), kim grant directives
//               resources.machines, resources.directives
//
// `load(key, call)` takes `call(module, op, request)` from the page; a test gives it a fake.

import { ANY_PERSON } from '@kimbiseo/contracts';

/** The script of the page logic: defines `KimPages` on the root object. */
export const PAGES_LOGIC_SCRIPT = String.raw`
(function (root) {
  'use strict';
  var ANY_PERSON = ${JSON.stringify(ANY_PERSON)};
  var STATES = ['backlog', 'ready', 'running', 'waiting', 'held'];
  var TASK_STATES = ['backlog', 'ready', 'running', 'waiting', 'held', 'done'];
  var PAGES = [
    { key: 'overview', title: 'Overview', cli: ['kim overview'] },
    { key: 'todo', title: 'To do', cli: ['kim todo'] },
    { key: 'roadmap', title: 'Roadmap', cli: ['kim roadmap'] },
    { key: 'report', title: 'Report', cli: ['kim report progress', 'kim report away'] },
    { key: 'resources', title: 'Resources', cli: ['kim machines', 'kim grant directives', 'kim grant list'] },
    { key: 'sessions', title: 'Sessions', cli: ['kim sessions'] },
    { key: 'dispatcher', title: 'Dispatcher', cli: ['kim status', 'kim placement'] },
    { key: 'health', title: 'Health', cli: ['kim health'] },
    { key: 'tokens', title: 'Tokens', cli: ['kim tokens status'] }
  ];
  function pageOf(key) { return PAGES.filter(function (p) { return p.key === key; })[0] || null; }


  function text(v) { return typeof v === 'string' ? v : ''; }
  function strs(v) { return Array.isArray(v) ? v.filter(function (x) { return typeof x === 'string' && x.trim() !== ''; }) : []; }
  /** The effective group, tags and rank of a project: the same reading as attrsOf of the CLI (roadmap-view.md 1). */
  function attrsOf(p) {
    var g = p.goal && typeof p.goal === 'object' ? p.goal : {};
    return { group: text(g.group).trim() || text(g.track).trim() || '-', tags: strs(g.tags), rank: typeof g.order === 'number' && isFinite(g.order) && Math.floor(g.order) === g.order ? g.order : null };
  }
  var OPEN_TASK_STATES = ['backlog', 'ready', 'running', 'waiting'];
  var ENDED = ['retired', 'done'];
  function byId(a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; }
  /** One row per project (buildList of the CLI): group, tags, rank, milestones done/total (dropped left out), the current milestone, open tasks. */
  function buildList(projects, milestones, counts) {
    var open = {};
    counts.forEach(function (c) { if (c.project !== null && OPEN_TASK_STATES.indexOf(c.state) >= 0) open[c.project] = (open[c.project] || 0) + c.n; });
    return projects.map(function (p) {
      var ms = (milestones[p.id] || []).slice().sort(function (a, b) { return a.order - b.order || byId(a, b); });
      var live = ms.filter(function (m) { return m.status !== 'dropped'; });
      var cur = ms.filter(function (m) { return m.status === 'pending' || m.status === 'active'; })[0];
      var cg = cur && cur.goal && typeof cur.goal === 'object' ? cur.goal : {};
      var a = attrsOf(p);
      return { id: p.id, title: p.title, status: p.status, group: a.group, tags: a.tags, rank: a.rank,
        done: live.filter(function (m) { return m.status === 'done'; }).length, total: live.length, current: cur ? (text(cg.title) || cur.id) : null,
        openTasks: open[p.id] || 0 };
    });
  }
  function byRank(a, b) { return (a.rank === null ? (b.rank === null ? 0 : 1) : b.rank === null ? -1 : a.rank - b.rank) || byId(a, b); }
  function progressOf(r) { return r.total === 0 ? -1 : r.done / r.total; }
  var ROADMAP_DEFAULTS = { groupBy: 'group', sort: 'rank', status: [], q: '', group: '', tag: '' };
  var ROADMAP_GROUP_BY = ['group', 'tag', 'status', 'none'];
  var ROADMAP_SORT = ['rank', 'title', 'progress', 'tasks'];
  var ROADMAP_STATUS = ['planned', 'active', 'parked', 'retired', 'done'];
  /** Filters, sorts and groups (arrangeList of the CLI). o = { groupBy, sort, status, q, group, tag }; no status chosen hides the ended ones. */
  function arrangeList(rows, o) {
    var words = (o.q || '').toLowerCase().split(/\s+/).filter(Boolean);
    var hidden = 0;
    var kept = rows.filter(function (r) {
      if (o.status.length > 0 ? o.status.indexOf(r.status) < 0 : ENDED.indexOf(r.status) >= 0) { if (o.status.length === 0) hidden++; return false; }
      if (o.group && r.group !== o.group) return false;
      if (o.tag && r.tags.indexOf(o.tag) < 0) return false;
      var hay = (r.id + ' ' + r.title + ' ' + r.group + ' ' + r.tags.join(' ') + ' ' + (r.current || '')).toLowerCase();
      return words.every(function (w) { return hay.indexOf(w) >= 0; });
    });
    var cmp = function (a, b) {
      var c = o.sort === 'title' ? a.title.localeCompare(b.title, undefined, { sensitivity: 'base', numeric: true }) : o.sort === 'progress' ? progressOf(b) - progressOf(a) : o.sort === 'tasks' ? b.openTasks - a.openTasks : 0;
      return c !== 0 ? c : byRank(a, b);
    };
    var sorted = kept.slice().sort(cmp);
    var map = Object.create(null); var order = [];
    sorted.forEach(function (r) {
      var keys = o.groupBy === 'group' ? [r.group] : o.groupBy === 'status' ? [r.status] : o.groupBy === 'tag' ? (r.tags.length > 0 ? r.tags : ['-']) : [''];
      keys.forEach(function (k) { if (!map[k]) { map[k] = []; order.push(k); } map[k].push(r); });
    });
    function best(rs) { return Math.min.apply(null, rs.map(function (r) { return r.rank === null ? 9007199254740991 : r.rank; })); }
    var groups = order.map(function (k) { return { name: k, rows: map[k] }; }).sort(function (a, b) { return a.name === '-' ? 1 : b.name === '-' ? -1 : (best(a.rows) - best(b.rows)) || a.name.localeCompare(b.name); });
    return { groups: groups, shown: kept.length, hidden: hidden };
  }
  function shq(v) { return /^[A-Za-z0-9_.:@\/-]+$/.test(v) ? v : "'" + v.replace(/'/g, "'\\''") + "'"; }
  /** The command that lists the same projects as the view (the options differing from the defaults). */
  function roadmapCli(o) {
    var parts = ['kim roadmap'];
    if (o.groupBy !== 'group') parts.push('--group-by ' + o.groupBy);
    if (o.sort !== 'rank') parts.push('--sort ' + o.sort);
    if (o.status.length > 0) parts.push('--status ' + o.status.join(','));
    if (o.group) parts.push('--group ' + shq(o.group));
    if (o.tag) parts.push('--tag ' + shq(o.tag));
    if ((o.q || '').trim() !== '') parts.push('--search ' + shq(o.q.trim()));
    return parts.join(' ');
  }
  function overviewCli(company, tag, sort, showTags) {
    var parts = ['kim overview'];
    if (company) parts.push('--company');
    if (tag) parts.push('--tag ' + shq(tag));
    if (sort !== 'activity') parts.push('--sort ' + sort);
    if (showTags) parts.push('--show-tags');
    return parts.join(' ');
  }
  function countOf(tasks) {
    var byState = {}; tasks.forEach(function (t) { byState[t.state] = (byState[t.state] || 0) + 1; });
    var done = byState.done || 0;
    return { total: tasks.length, open: tasks.length - done, done: done, byState: byState };
  }
  /** The same shaping as buildRoadmap of the CLI (kim roadmap show): milestones by order, goal keys as text, linked tasks counted by state. */
  function reportOf(list) {
    var rows = (list || []).filter(function (a) { return a && a.kind === 'report'; }).slice().sort(function (a, b) { return Date.parse(b.registeredAt || '') - Date.parse(a.registeredAt || '') || String(b.id).localeCompare(String(a.id)); });
    var a = rows[0]; if (!a) return null;
    var meta = a.meta && typeof a.meta === 'object' ? a.meta : {};
    function isoOf(v) { if (typeof v !== 'string') return null; var ms = Date.parse(v); return Number.isFinite(ms) ? new Date(ms).toISOString() : v; }
    var modifiedAt = isoOf(meta.modifiedAt);
    var attachedAt = isoOf(a.registeredAt);
    return { id: a.id, taskId: a.taskId || null, path: a.path, modifiedAt: modifiedAt, attachedAt: attachedAt, stale: !!(modifiedAt && attachedAt && Date.parse(modifiedAt) > Date.parse(attachedAt)) };
  }
  function buildRoadmap(projects, milestones, tasks, reports) {
    return projects.map(function (p) {
      var mine = tasks[p.id] || [];
      var rows = (milestones[p.id] || []).slice().sort(function (a, b) { return a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0); }).map(function (m) {
        var g = m.goal && typeof m.goal === 'object' ? m.goal : {};
        var milestoneTasks = mine.filter(function (t) { return t.milestone === m.id; });
        var report = null; milestoneTasks.forEach(function (t) { var candidate = reportOf((reports || {})[t.id]); if (candidate && (!report || Date.parse(candidate.attachedAt || '') > Date.parse(report.attachedAt || ''))) report = candidate; });
        if (report && report.id && report.taskId) report.href = '#/doc/' + encodeURIComponent(report.taskId) + '/' + encodeURIComponent(report.id);
        return { id: m.id, order: m.order, status: m.status, title: text(g.title) || m.id, titleStored: text(g.title), goal: text(g.goal), deliverable: text(g.deliverable), success: text(g.success), dependsOn: m.dependsOn, tasks: countOf(milestoneTasks), report: report };
      });
      var owned = {}; rows.forEach(function (r) { owned[r.id] = true; });
      var pg = p.goal && typeof p.goal === 'object' ? p.goal : {};
      return { id: p.id, title: p.title, status: p.status, goal: text(pg.text), group: attrsOf(p).group, tags: attrsOf(p).tags, rank: attrsOf(p).rank, milestones: rows, unassigned: countOf(mine.filter(function (t) { return t.milestone === null || t.milestone === undefined || !owned[t.milestone]; })), tasks: countOf(mine), truncated: mine.length >= FIND_LIMIT };
    });
  }
  /** The states part of a count line, as the CLI prints it: "1 ready, 2 done". */
  function statesText(c) { return TASK_STATES.filter(function (s) { return (c.byState[s] || 0) > 0; }).map(function (s) { return c.byState[s] + ' ' + s; }).join(', '); }
  /** The command of the report tab: the same text as the command line (a --since text is quoted for a shell). */
  // The progress tab asks for every project and longer lists than the command's defaults (2 rows per list, 5 projects), so its five sections are whole;
  // the CLI line names the same options.
  var REPORT_PROGRESS_OPTS = { limit: 50, projects: 100 };
  function reportCli(tab, since) { return tab === 'away' ? 'kim report away' + (since ? " --since '" + since.replace(/'/g, "'\\''") + "'" : '') : 'kim report progress --limit ' + REPORT_PROGRESS_OPTS.limit + ' --projects ' + REPORT_PROGRESS_OPTS.projects; }
  var reportSince = '';
  var reportCache = { key: '', at: 0, doc: null };
  var reportNotice = '';
  function setReportSince(v) { reportSince = String(v || '').trim(); reportNotice = ''; reportCache = { key: '', at: 0, doc: null }; }
  // bumped at sign-out: an answer asked before it (still on its way) is not written into the caches after it
  var cacheGen = 0;
  function resetRoadmapCache() { cacheGen++; resetOverview(); reportCache = { key: '', at: 0, doc: null }; reportSince = ''; roadmapCache = { key: '', at: 0, rows: null }; }
  var FIND_LIMIT = 1000;
  var roadmapCache = { key: '', at: 0, rows: null };

  /** True when a lease is past its end at the given time (ms). dueAt is the server's one derived end (leaseDueAt); this only compares it with the clock. */
  function overdue(lease, nowMs) { var t = lease.dueAt ? Date.parse(lease.dueAt) : NaN; return isFinite(t) && t < nowMs; }

  /** The tone of a health level (the widgets' badge tones). */
  function levelTone(level) { return level === 'green' ? 'ok' : level === 'yellow' ? 'warn' : level === 'red' ? 'bad' : 'muted'; }

  /** Percent as text: one decimal, or a dash. */
  function pct(x) { return x === null || x === undefined ? '-' : (Math.round(x * 10) / 10) + '%'; }

  /** Whose items the todo page lists: me (the owner), all (every actor; the owner and a coordinator may) or any person (the ready tasks open to any person that do not name the owner). */
  var todoActor = 'me';
  var OPEN_WORK = { actor: ANY_PERSON, kinds: ['work'], limit: 1000 };
  function setTodoActor(a) { todoActor = a === 'all' || a === ANY_PERSON ? a : 'me'; }

  /** The overview: whose work it shows, and the last document. Building one reads every active roadmap, so it is used for 20 seconds; leaving the page or another choice drops it. */
  var overview = { company: false, tag: '', sort: 'activity', at: 0, doc: null, gen: 0 };
  function resetOverview() { overview = { company: overview.company, tag: overview.tag, sort: overview.sort, at: 0, doc: null, gen: overview.gen + 1 }; }
  function setOverviewCompany(on) { overview.company = on === true; overview.tag = ''; resetOverview(); }
  function setOverviewRoads(tag, sort) { overview.tag = tag; overview.sort = sort; resetOverview(); }

  /** Reads what a page shows. call(module, op, request) answers like a contract query. A part that cannot be read is null, so one failing query does not blank the page. */
  async function load(key, call, arg) {
    var gen = cacheGen;
    function soft(p) { return p.then(function (v) { return v; }, function () { return null; }); }
    if (key === 'overview') {
      var mine = overview;
      if (mine.doc && Date.now() - mine.at < 20000) return { doc: mine.doc };
      var req = { company: mine.company };
      if (mine.tag) req.tag = mine.tag;
      if (mine.sort !== 'activity') req.sort = mine.sort;
      var got = await call('server', 'overview', req);
      if (overview.gen === mine.gen) { overview.doc = got; overview.at = Date.now(); }
      return { doc: got };
    }
    if (key === 'roadmap') {
      // the same three queries as kim roadmap show; the roadmap changes rarely, so an answer is reused for 15 seconds (one refresh costs a query pair per project)
      var ck = key + ':' + (arg || '');
      var wantList = !arg;
      if (roadmapCache.key === ck && Date.now() - roadmapCache.at < 15000) return wantList ? { project: null, list: roadmapCache.rows } : { project: arg, projects: roadmapCache.rows };
      var projects = await call('ledger', 'projects', arg ? { id: arg } : {});
      if (wantList) {
        // the same calls as kim roadmap: the projects, every milestone in one call, the task counts in one call
        var lr = await Promise.all([call('ledger', 'milestones', { summary: true }), call('ledger', 'counts', { states: OPEN_TASK_STATES })]);
        var lm = {};
        lr[0].forEach(function (m) { (lm[m.projectId] = lm[m.projectId] || []).push(m); });
        var list = buildList(projects, lm, lr[1].rows);
        if (gen === cacheGen) roadmapCache = { key: ck, at: Date.now(), rows: list };
        return { project: null, list: list };
      }
      if (arg && projects.length === 0) throw new Error('no project ' + arg);
      var ms = {}, ts = {};
      await Promise.all(projects.map(function (p) {
        return Promise.all([call('ledger', 'milestones', { projectId: p.id }), call('ledger', 'find', { states: TASK_STATES, project: p.id, order: 'updated_desc', limit: FIND_LIMIT })]).then(function (r) { ms[p.id] = r[0]; ts[p.id] = r[1]; });
      }));
      var reports = {};
      await Promise.all(Object.keys(ts).flatMap(function (projectId) { return ts[projectId].map(function (t) { return call('ledger', 'artifactsList', { taskId: t.id, kind: 'report', limit: 1000 }).then(function (a) { reports[t.id] = a; }); }); }));
      var rows = buildRoadmap(projects, ms, ts, reports);
      if (gen === cacheGen) roadmapCache = { key: ck, at: Date.now(), rows: rows };
      return { project: arg || null, projects: rows };
    }
    if (key === 'report') {
      // the document of the command, built by the server with the code of kim report; building it reads the whole ledger, so an answer is reused for 20 seconds
      var tab = arg === 'away' ? 'away' : 'progress';
      var rk = tab + ':' + reportSince;
      if (reportCache.key === rk && Date.now() - reportCache.at < 20000) return { tab: tab, since: reportSince, doc: reportCache.doc, notice: tab === 'away' ? reportNotice : '' };
      var doc;
      var asked = reportSince;
      try {
        doc = tab === 'away' ? await call('server', 'reportAway', reportSince ? { since: reportSince } : {}) : await call('server', 'reportProgress', REPORT_PROGRESS_OPTS);
      } catch (e) {
        // a since text the server refuses is not asked again every refresh: the page goes back to the last-input window and says why, until the next try
        if (tab !== 'away' || !asked) throw e;
        if (gen === cacheGen) { reportNotice = e.message; reportSince = ''; reportCache = { key: '', at: 0, doc: null }; } // a refusal that comes after a sign-out is not left for the next account
        doc = await call('server', 'reportAway', {});
        if (gen === cacheGen) reportCache = { key: 'away:', at: Date.now(), doc: doc };
        return { tab: tab, since: '', doc: doc, notice: gen === cacheGen ? reportNotice : '', refused: asked };
      }
      if (gen === cacheGen) reportCache = { key: rk, at: Date.now(), doc: doc };
      return { tab: tab, since: reportSince, doc: doc, notice: tab === 'away' ? reportNotice : '' };
    }
    if (key === 'feedback') return { feedback: await call('ledger', 'feedback', { id: arg }) };
    if (key === 'todo') {
      // The page of one item is the owner's: a question or a decision is answered there also while the work open to any person is the chosen list.
      var who = arg && todoActor === ANY_PERSON ? 'me' : todoActor;
      var tdata = { items: await call('ledger', 'todo', who === ANY_PERSON ? OPEN_WORK : { actor: who, limit: 1000 }), actor: who };
      // Ready tasks open to any person are not on the owner's list: the page says how many there are, and opens them as the list of any person.
      var open = who === ANY_PERSON ? tdata.items : arg ? null : await soft(call('ledger', 'todo', OPEN_WORK));
      tdata.anyone = open ? open.length : null;
      // the page of one decision (#/decision/<id>) also reads the stored decision: it shows the options and, once decided, how it ended (the call kim decision show makes)
      if (arg && arg.indexOf('decision:') === 0) tdata.decision = await soft(call('ledger', 'artifactsGet', { id: arg.slice(9) }));
      var reports = {};
      await Promise.all(tdata.items.map(function (item) { var key = item.taskId || item.projectId; if (!key) return null; var req = item.taskId ? { taskId: item.taskId, kind: 'report', limit: 1000 } : { projectId: item.projectId, kind: 'report', limit: 1000 }; return call('ledger', 'artifactsList', req).then(function (a) { reports[key] = a; }); }));
      tdata.reports = reports;
      // The owner cards (owner-card.md 6b) of the owner's own items: the rows kim todo --full prints, built by the server with the code of the command. A server that cannot answer shows the items without cards.
      if (who === 'me') { var oc = await soft(call('server', 'ownerCards', {})); tdata.cards = oc && oc.cards ? oc.cards : null; tdata.cardNotes = oc && oc.notes ? oc.notes : []; }
      return tdata;
    }
    if (key === 'sessions') return { runs: await call('sessions', 'active', {}) };
    if (key === 'health') return { report: await call('health', 'report', {}) };
    if (key === 'tokens') return { accounts: await call('tokens', 'status', {}) };
    if (key === 'dispatcher') {
      var parts = await Promise.all([call('dispatcher', 'status', {}), soft(call('server', 'info', {})), call('ledger', 'counts', { states: STATES })]);
      var counts = {}; STATES.forEach(function (s) { counts[s] = 0; });
      parts[2].rows.forEach(function (r) { if (r.state in counts) counts[r.state] += r.n; });
      // the placement (limits and workspace keys) is what kim placement prints; a server without the query shows none
      return { dispatcher: parts[0], server: parts[1], tasks: counts, placement: await soft(call('dispatcher', 'placement', {})) };
    }
    if (key === 'resources') {
      // the machines come grouped by the resources module (resources.machines): the same answer as kim machines and the report
      var all = await Promise.all([call('resources', 'machines', {}), soft(call('resources', 'directives', {}))]);
      return { machines: all[0], directives: all[1] || [], directivesRead: all[1] !== null };
    }
    throw new Error('no such page: ' + key);
  }

  /** The progress document for another screen (the board's head): the report page's answer when it is fresh, else a new one kept in the same cache, so the
   * owner's number has one source and the server builds it once per 20 seconds. */
  async function progressDoc(call) {
    if (reportCache.key.indexOf('progress:') === 0 && Date.now() - reportCache.at < 20000) return reportCache.doc;
    var gen = cacheGen;
    var doc = await call('server', 'reportProgress', REPORT_PROGRESS_OPTS);
    if (gen === cacheGen) reportCache = { key: 'progress:' + reportSince, at: Date.now(), doc: doc };
    return doc;
  }
  root.KimPages = { resetOverview: resetOverview, setOverviewCompany: setOverviewCompany, setOverviewRoads: setOverviewRoads, ANY_PERSON: ANY_PERSON, setTodoActor: setTodoActor, PAGES: PAGES, pageOf: pageOf, overdue: overdue, TASK_STATES: TASK_STATES, buildRoadmap: buildRoadmap, buildList: buildList, arrangeList: arrangeList, roadmapCli: roadmapCli, overviewCli: overviewCli, reportCli: reportCli, setReportSince: setReportSince, ROADMAP_DEFAULTS: ROADMAP_DEFAULTS, ROADMAP_GROUP_BY: ROADMAP_GROUP_BY, ROADMAP_SORT: ROADMAP_SORT, ROADMAP_STATUS: ROADMAP_STATUS, statesText: statesText, FIND_LIMIT: FIND_LIMIT, resetRoadmapCache: resetRoadmapCache, levelTone: levelTone, pct: pct, load: load, progressDoc: progressDoc };
})(typeof window !== 'undefined' ? window : globalThis);
`;

