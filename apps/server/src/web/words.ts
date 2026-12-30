// The one place where a stored value becomes text on a page: a person, a state or another word of a fixed set, and a time. The pages ask here and nowhere
// else, so no page shows a stored id of a person ("person:owner"), a state name of the ledger, or a time in UTC (raw-words.test.ts reads every page for them).
// `make(T)` takes the translator; a value no table knows is shown as it is stored, and the test over the contracts' value sets keeps the tables complete.
// No backslash and no backtick, so it needs no escaping.
import { ACTION_KINDS } from '@kimbiseo/contracts';

/** What each kind of act is called: the table of the contracts, not a copy. */
const ACTS = JSON.stringify(Object.fromEntries(Object.entries(ACTION_KINDS).map(([kind, row]) => [kind, row.label])));

/** The script: defines `KimWords` on the root object. */
export const WORDS_SCRIPT = `
(function (root) {
  'use strict';
  /** What each value of a fixed set is called. The first level names the set. */
  var WORDS = {
    task: { backlog: 'Backlog', ready: 'Ready', running: 'Running', waiting: 'Waiting', held: 'Held', done: 'Done', review: 'In review' },
    project: { active: 'Active', planned: 'Planned', parked: 'Parked', retired: 'Retired', done: 'Done', none: 'none' },
    milestone: { pending: 'Not begun', active: 'Active', done: 'Done', dropped: 'Dropped' },
    decision: { open: 'open', decided: 'decided', withdrawn: 'withdrawn' },
    act: ${ACTS},
    due: { escalate: 'then it goes on to the next person', 'default': 'then the default answer counts', cancel: 'then the question is withdrawn' },
    target: { change: 'Change list', report: 'Report', artifact: 'File', ask: 'Question', task: 'Task', link: 'Link' },
    file: { result: 'Result', report: 'Report', evidence: 'Evidence', change: 'Change list', review: 'Review', request: 'Roadmap write request', decision: 'Decision', media: 'Media', feedback: 'Feedback request' },
    entry: { comment: 'Comment', note: 'Note', system: 'Record', decision: 'Decision', question: 'Question', answer: 'Answer', result: 'Result' },
    origin: { inbox: 'from a request', create: 'made directly' },
    op: { 'milestone.add': 'add a milestone', 'milestone.set': 'change a milestone', 'project.goal.set': 'change the goal of a project' },
    run: { reserved: 'about to start', launching: 'starting', running: 'running', unknown: 'no sign of life', ended: 'ended', lost: 'lost', cancelled: 'cancelled' },
    outcome: { result: 'gave a result', next: 'goes on in another run', wait: 'waits', ask: 'asked a question', fail: 'failed', invalid: 'gave no usable result', policy: 'stopped by a rule', conflict: 'a conflict of changes' },
    wait: { time: 'Time', task: 'Another task', lease: 'A resource', file: 'A file', external: 'A signal from outside', judgment: 'A judgment run', composite: 'Several things', vcs: 'Version control' },
    level: { green: 'Good', ok: 'Good', yellow: 'Warning', warn: 'Warning', warning: 'Warning', red: 'Serious', critical: 'Serious', unknown: 'unknown' },
    module: { ledger: 'Tasks', dispatcher: 'Dispatcher', sessions: 'Sessions', resources: 'Resources', tokens: 'Tokens', trace: 'Event log', server: 'Server', tracker: 'Issue tracker', media: 'Media', machines: 'Machines' },
    resource: { machine: 'Machine', 'app-editor': 'Editor' },
    directive: { requested: 'asked', acked: 'accepted', done: 'done', failed: 'failed', expired: 'expired', escalated: 'passed on to the owner', cancelled: 'cancelled' },
    account: { available: 'can be used', limited: 'at its limit', disabled: 'switched off' },
    measure: { measured: 'measured', bound: 'old value, at least this much', stale: 'too old', reset: 'started anew', none: 'not measured' },
    mismatch: { 'S1-in-progress': 'a run began and the task does not know it', 'S2-unapplied': 'a result was not taken over', 'S3-cancel': 'a run goes on for a task that stopped it', 'S5-unfinished': 'an assignment was not finished', vanished: 'the run is gone', normal: 'none' },
    step: { staging: 'being prepared', spawning: 'starting', 'awaiting-receipt': 'waits until the start is confirmed', collecting: 'collecting the result', finalizing: 'finishing' }
  };

  function make(T) {
    function two(n) { return (n < 10 ? '0' : '') + n; }
    function dateOf(v) { var d = v instanceof Date ? v : new Date(v); return v === null || v === undefined || v === '' || !isFinite(d.getTime()) ? null : d; }
    function hm(d) { return two(d.getHours()) + ':' + two(d.getMinutes()); }
    function has(set, value) { return Object.prototype.hasOwnProperty.call(WORDS[set], value); }

    /** A stored value of a set as a word of the reader's language. */
    function word(set, value) { return value === null || value === undefined || value === '' ? '-' : has(set, value) ? T(WORDS[set][value]) : String(value); }

    /** Who this is: the stored form of a person, a session or a part of KimBiseo as a name. */
    function person(actor) {
      if (actor === null || actor === undefined || actor === '') return '-';
      var s = String(actor); var i = s.indexOf(':'); var kind = i < 0 ? s : s.slice(0, i); var id = i < 0 ? '' : s.slice(i + 1);
      if (s === 'user' || s === 'owner' || s === 'person:owner') return T('Owner');
      if (kind === 'coordinator' || s === 'person:coordinator') return T('Coordinator');
      if (kind === 'person') return id === '*' ? T('Anyone') : id || T('Person');
      if (kind === 'session' || kind === 'declared') return id === '' || id === '*' ? T('Session') : T('Session {id}', { id: id.slice(0, 8) });
      if (kind === 'task') return T('Task {id}', { id: '#' + id });
      if (kind === 'worker') return T('Worker');
      if (kind === 'llm') return id === '' || id === '*' ? T('AI model') : id;
      if (kind === 'import' || kind === 'audit') return kind === 'import' ? T('Taken over from older records') : T('Check');
      if (kind === 'tracker') return T('Issue tracker');
      if (s === 'unknown') return T('Not known who');
      if (['kimbiseo', 'kim', 'system', 'ledger', 'dispatcher', 'judgment', 'server', 'code', 'sessions', 'resources', 'tokens', 'notify', 'policy', 'run', 'llm-judgment'].indexOf(kind) >= 0) return T('KimBiseo');
      if (s.length === 36 && s.split('-').length === 5) return T('Session {id}', { id: s.slice(0, 8) }); // a session that is named by its id alone
      return s; // a name
    }
    function people(list) { return (list || []).map(person).join(', '); }

    /** How long ago, for a time that is past. */
    function ago(v) {
      var d = dateOf(v); if (!d) return '';
      var m = Math.round((Date.now() - d.getTime()) / 60000);
      if (m < 1) return T('just now');
      if (m < 60) return T('{n} min ago', { n: m });
      if (m < 1440) return T('{n} h ago', { n: Math.round(m / 60) });
      return T('{n} d ago', { n: Math.round(m / 1440) });
    }
    /** Day and clock time where the reader is. */
    function day(v) { var d = dateOf(v); return d ? d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) : ''; }
    function full(v) { var d = dateOf(v); return d ? day(d) + ' ' + hm(d) : ''; }
    /** The clock time alone when it is today (day: the same day) or within the next 24 hours (soon); else with the day. */
    function clock(v) { var d = dateOf(v); return !d ? '' : d.toDateString() === new Date().toDateString() ? hm(d) : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm(d); }
    function soon(v) { var d = dateOf(v); if (!d) return ''; var ms = d.getTime() - Date.now(); return ms >= 0 && ms < 86400000 ? hm(d) : two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + hm(d); }
    /** The clock time now, with seconds: when the page was read last. */
    function now() { var d = new Date(); return hm(d) + ':' + two(d.getSeconds()); }

    return { word: word, person: person, people: people, ago: ago, day: day, full: full, clock: clock, soon: soon, now: now };
  }

  root.KimWords = { WORDS: WORDS, make: make };
})(typeof window !== 'undefined' ? window : globalThis);
`;
