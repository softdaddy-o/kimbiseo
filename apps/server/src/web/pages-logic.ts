// The module pages of the web (#1969): what each page reads and how rows are shaped. No DOM. Every page shows the same content as one CLI command
// (`cli` lists them; the page prints that line), and reads only contract queries that the CLI also reads, so the web adds no state and no function of its own:
//
//   sessions    kim sessions                      sessions.active
//   dispatcher  kim status                        dispatcher.status, server.info, ledger.find (per state)
//   health      kim health                        health.report
//   tokens      kim tokens status                 tokens.status
//   resources   kim machines (= the Machines part of kim report away), kim grant directives
//               resources.machines, resources.directives
//
// `load(key, call)` takes `call(module, op, request)` from the page; a test gives it a fake.

/** The script of the page logic: defines `KimPages` on the root object. */
export const PAGES_LOGIC_SCRIPT = String.raw`
(function (root) {
  'use strict';
  var STATES = ['backlog', 'ready', 'running', 'waiting', 'held'];
  var PAGES = [
    { key: 'resources', title: 'Resources', cli: ['kim machines', 'kim grant directives', 'kim grant list'] },
    { key: 'sessions', title: 'Sessions', cli: ['kim sessions'] },
    { key: 'dispatcher', title: 'Dispatcher', cli: ['kim status'] },
    { key: 'health', title: 'Health', cli: ['kim health'] },
    { key: 'tokens', title: 'Tokens', cli: ['kim tokens status'] }
  ];
  function pageOf(key) { return PAGES.filter(function (p) { return p.key === key; })[0] || null; }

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
      // the machines come grouped by the resources module (resources.machines): the same answer as kim machines and the report
      var all = await Promise.all([call('resources', 'machines', {}), soft(call('resources', 'directives', {}))]);
      return { machines: all[0], directives: all[1] || [], directivesRead: all[1] !== null };
    }
    throw new Error('no such page: ' + key);
  }

  root.KimPages = { PAGES: PAGES, pageOf: pageOf, overdue: overdue, levelTone: levelTone, pct: pct, load: load };
})(typeof window !== 'undefined' ? window : globalThis);
`;
