// The module pages of the web (#1969): what each page reads and how rows are shaped. No DOM. Every page shows the same content as one CLI command
// (`cli` lists them; the page prints that line), and reads only contract queries that the CLI also reads, so the web adds no state and no function of its own:
//
//   sessions    kim sessions                      sessions.active
//   dispatcher  kim status                        dispatcher.status, server.info, ledger.find (per state)
//   health      kim health                        health.report
//   tokens      kim tokens status                 tokens.status
//   resources   kim grant list, kim grant directives, kim report away (Machines)
//               resources.resources, resources.leases, resources.directives
//
// `load(key, call)` takes `call(module, op, request)` from the page; a test gives it a fake.

/** The script of the page logic: defines `KimPages` on the root object. */
export const PAGES_LOGIC_SCRIPT = String.raw`
(function (root) {
  'use strict';
  var STATES = ['backlog', 'ready', 'running', 'waiting', 'held'];
  var PAGES = [
    { key: 'resources', title: 'Resources', cli: ['kim grant list', 'kim grant directives', 'kim report away'] },
    { key: 'sessions', title: 'Sessions', cli: ['kim sessions'] },
    { key: 'dispatcher', title: 'Dispatcher', cli: ['kim status'] },
    { key: 'health', title: 'Health', cli: ['kim health'] },
    { key: 'tokens', title: 'Tokens', cli: ['kim tokens status'] }
  ];
  function pageOf(key) { return PAGES.filter(function (p) { return p.key === key; })[0] || null; }

  /**
   * Resources, held leases and waiting requests grouped by machine: the machine named on the resource, else the part of its id before the first dot
   * (the same rule as the "Machines" part of kim report away). Sorted by machine, then resource id; held by grant time; queued by request time.
   */
  function machines(resources, leases) {
    var machineOf = Object.create(null);
    resources.forEach(function (r) { machineOf[r.id] = r.machine !== null && r.machine !== undefined ? r.machine : String(r.id).split('.')[0]; });
    var groups = Object.create(null);
    function group(id) { return groups[id] || (groups[id] = { id: id, resources: [], held: [], queued: [] }); }
    resources.forEach(function (r) { group(machineOf[r.id]).resources.push(r); });
    leases.forEach(function (l) {
      var g = group(machineOf[l.resourceId] || String(l.resourceId).split('.')[0]);
      if (l.state === 'granted') g.held.push(l); else if (l.state === 'requested') g.queued.push(l);
    });
    function byText(f) { return function (a, b) { return String(f(a)).localeCompare(String(f(b))) || String(a.id).localeCompare(String(b.id)); }; }
    return Object.keys(groups).sort(function (a, b) { return a.localeCompare(b); }).map(function (k) {
      var g = groups[k];
      g.resources.sort(byText(function (r) { return r.id; }));
      g.held.sort(byText(function (l) { return l.grantedAt || ''; }));
      g.queued.sort(byText(function (l) { return l.requestedAt || ''; }));
      return g;
    });
  }

  /** True when a lease is past its expiry at the given time (ms). */
  function overdue(lease, nowMs) { var t = Date.parse(lease.expiresAt); return lease.expiresAt !== null && lease.expiresAt !== undefined && isFinite(t) && t < nowMs; }

  /** The tone of a health level (the widgets' badge tones). */
  function levelTone(level) { return level === 'green' ? 'ok' : level === 'yellow' ? 'warn' : level === 'red' ? 'bad' : 'muted'; }

  /** Percent as text: one decimal, or a dash. */
  function pct(x) { return x === null || x === undefined ? '-' : (Math.round(x * 10) / 10) + '%'; }

  /** Reads what a page shows. call(module, op, request) answers like a contract query. A part that cannot be read is null, so one failing query does not blank the page. */
  async function load(key, call) {
    function soft(p) { return p.then(function (v) { return v; }, function () { return null; }); }
    if (key === 'sessions') return { runs: await call('sessions', 'active', {}) };
    if (key === 'health') return { report: await call('health', 'report', {}) };
    if (key === 'tokens') return { accounts: await call('tokens', 'status', {}) };
    if (key === 'dispatcher') {
      var parts = await Promise.all([call('dispatcher', 'status', {}), soft(call('server', 'info', {})), Promise.all(STATES.map(function (s) { return call('ledger', 'find', { states: [s], limit: 1000 }).then(function (r) { return r.length; }); }))]);
      var counts = {}; STATES.forEach(function (s, i) { counts[s] = parts[2][i]; });
      return { dispatcher: parts[0], server: parts[1], tasks: counts };
    }
    if (key === 'resources') {
      // the live leases only (granted, requested), as the machines part of kim report away reads them
      var all = await Promise.all([call('resources', 'resources', {}), call('resources', 'leases', { state: 'granted' }), call('resources', 'leases', { state: 'requested' }), soft(call('resources', 'directives', {}))]);
      return { machines: machines(all[0], all[1].concat(all[2])), directives: all[3] || [], directivesRead: all[3] !== null };
    }
    throw new Error('no such page: ' + key);
  }

  root.KimPages = { PAGES: PAGES, pageOf: pageOf, machines: machines, overdue: overdue, levelTone: levelTone, pct: pct, load: load };
})(typeof window !== 'undefined' ? window : globalThis);
`;
