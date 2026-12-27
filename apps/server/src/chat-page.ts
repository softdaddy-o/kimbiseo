import { ACTION_KINDS, ACTION_OF_ASK } from '@kimbiseo/contracts';
import { reportSlots, sameAnswer } from '@kimbiseo/contracts';
import type { HttpPage } from '@kimbiseo/contracts';
import { BOARD_LOGIC_SCRIPT } from './web/board-logic.js';
import { BOARD_VIEW_SCRIPT } from './web/board-view.js';
import { MARKDOWN_SCRIPT } from './web/markdown.js';
import { PAGES_LOGIC_SCRIPT } from './web/pages-logic.js';
import { PAGES_VIEW_SCRIPT } from './web/pages-view.js';
import { TODO_LOGIC_SCRIPT } from './web/todo-logic.js';
import { TODO_VIEW_SCRIPT } from './web/todo-view.js';
import { REPORT_LOGIC_SCRIPT } from './web/report-logic.js';
import { PAGE_STYLE } from './web/style.js';
import { THEME_SCRIPT } from './web/theme.js';
import { WIDGETS_SCRIPT } from './web/widgets.js';

// CH3: the minimal chat page of the http entrance. One page with its style and script inline (no external script, font, image or request); it asks for the
// token, keeps it in this browser only, and talks to the same ledger calls as `kim chat` (`addInbox`, `addThread`, `asks`, `transition`, `recentExchanges`,
// `find`): there is no web-only function. Everything the user or the ledger wrote is put on the page with `textContent`, never as HTML.

/** The label of a question by its stored kind, from the label of the kind of act it asks for (`ACTION_KINDS`): one table, not a copy in the page. */
const ASK_KIND_LABELS = JSON.stringify(Object.fromEntries(Object.entries(ACTION_OF_ASK).map(([askKind, action]) => [askKind, ACTION_KINDS[action].label])));

/** The kind of act of each stored kind of question (`ACTION_OF_ASK`): the page asks "is this a review" of this table, it never tests a stored kind itself. */
const ASK_ACTIONS = JSON.stringify(ACTION_OF_ASK);

/** The script. `KimChat.makeCore` holds all the calls (no DOM), so a test can run it against a real server; the rest wires the page. */
export const CHAT_SCRIPT = `
${reportSlots.toString()}
${sameAnswer.toString()}
(function (root) {
  'use strict';
  var STR = root.KIM_STRINGS || {};
  /** The text of the page in the reader's language: the English text is the key; a file in the config folder maps it (the repository holds no other language). {x} marks a value. */
  function T(en, vals) {
    var t = Object.prototype.hasOwnProperty.call(STR, en) ? String(STR[en]) : en;
    if (vals) Object.keys(vals).forEach(function (k) { t = t.split('{' + k + '}').join(String(vals[k])); });
    return t;
  }
  // A task is shown as #123 (docs/architecture/task-ids.md); a value that is not a task number is shown as it is.
  function ref(id) { return /^[1-9][0-9]{0,17}$/.test(String(id)) ? '#' + id : String(id); }
  var AUTHOR = 'user';
  // The ledger stores the caller's principal as the author (the same rule as isHumanActor of the contracts): the owner, a session or an unknown caller is a person here.
  function isHuman(by) { return by === 'user' || by === 'unknown' || /^(coordinator|session|declared|worker):./.test(by); }
  var CHANNEL = 'cli'; // the same conversation as the command line: one user, one thread of entries, whatever the entrance
  var MAX_ENTRY_CHARS = 4000;
  var STATES = ['running', 'waiting', 'ready', 'backlog', 'held', 'done'];

  var ASK_ACTION = ${ASK_ACTIONS};
  function isReview(ask) { return ASK_ACTION[ask.kind] === 'review'; }
  function makeCore(env) {
    // The last answer of each query with its tag: the server answers 304 when nothing changed, so an unchanged page costs no body.
    var held = {};
    var changed = false; // an answer since the last takeChanged() differed from the one before
    async function callMod(mod, major, op, req) {
      var path = '/api/' + mod + '/v' + major + '/' + op;
      var body = JSON.stringify(req || {});
      var key = path + ' ' + body;
      var had = held[key];
      var headers = { authorization: 'Bearer ' + env.token, 'content-type': 'application/json' };
      if (had) headers['if-none-match'] = had.etag;
      var res = await env.fetch(path, { method: 'POST', headers: headers, body: body });
      // the held text is parsed again for each use, so a caller that changes its answer never changes the next one
      if (res.status === 304 && had) return JSON.parse(had.text).res;
      var msg = null; var text = '';
      try { if (res.text) { text = await res.text(); msg = JSON.parse(text); } else { msg = await res.json(); text = JSON.stringify(msg); } } catch (e) { msg = null; }
      if (res.ok && msg && msg.ok) {
        var etag = res.headers && res.headers.get ? res.headers.get('etag') : null;
        if (etag) held[key] = { etag: etag, text: text };
        changed = true;
        return msg.res;
      }
      throw new Error((msg && msg.error && msg.error.message) || ('the server answered ' + res.status));
    }
    function call(op, req) { return callMod('ledger', env.major, op, req); }
    /** The address of a document that is shown in a frame (the frame cannot send the token, so the server signs an address that works for a few minutes). */
    async function frameAddress(key) {
      var res = await env.fetch('/frame-ticket', { method: 'POST', headers: { authorization: 'Bearer ' + env.token, 'content-type': 'application/json' }, body: JSON.stringify({ key: key }) });
      var msg = null;
      try { msg = await res.json(); } catch (e) { msg = null; }
      if (res.ok && msg && msg.ok && msg.res && typeof msg.res.url === 'string') return msg.res.url;
      throw new Error((msg && msg.error && msg.error.message) || ('the server answered ' + res.status));
    }
    /**
     * A signed address of one media object, asked for each time it is opened (the address is a credential that works a few minutes). A refusal
     * carries its reason code: 'gone' after a removal.
     */
    async function mediaAddress(taskId, artifactId) {
      var res = await env.fetch('/media-ticket', { method: 'POST', headers: { authorization: 'Bearer ' + env.token, 'content-type': 'application/json' }, body: JSON.stringify({ task: taskId, artifact: artifactId }) });
      var msg = null;
      try { msg = await res.json(); } catch (e) { msg = null; }
      if (res.ok && msg && msg.ok && msg.res && typeof msg.res.url === 'string') return msg.res.url;
      var err = new Error((msg && msg.error && msg.error.message) || ('the server answered ' + res.status));
      err.reason = msg && msg.error ? msg.error.name : '';
      throw err;
    }
    /** One query of any module the page reads (the module pages): the contract major of the module is given by the server. */
    function mod(name, op, req) {
      var major = name === 'ledger' ? env.major : name === 'sessions' ? env.sessionsMajor : (env.majors || {})[name];
      if (!major) return Promise.reject(new Error('this server does not offer the ' + name + ' module'));
      return callMod(name, major, op, req);
    }
    /** The live runs, for the worker of each running task. */
    async function activeRuns() {
      if (!env.sessionsMajor) return [];
      return mod('sessions', 'active', {});
    }
    /** Who works a run: a person or the owner by name, a session by the start of its id, the dispatcher as KimBiseo. */
    function workerLabel(r) {
      if (r.kind !== 'external') return 'KimBiseo';
      if (r.workerKind === 'person' || r.workerKind === 'owner' || r.workerKind === 'llm') return r.workerId || r.workerKind;
      { var g = String(r.claimedBy || '').replace(/^[a-z]+:/, ''); return 'session ' + g.slice(0, 8); }
    }
    /** The runs of a task (the result summary lives there). The page works without it when the sessions major is not given. */
    async function runsOf(taskId) {
      if (!env.sessionsMajor) return [];
      try { return await callMod('sessions', env.sessionsMajor, 'byTask', { taskId: taskId }); } catch (e) { return []; }
    }
    /** The task's work that is not on the base branch; a server without the query shows none. */
    async function landingsOf(taskId) {
      if (!env.sessionsMajor) return [];
      try { return await callMod('sessions', env.sessionsMajor, 'pendingLandings', { taskId: taskId }); } catch (e) { return []; }
    }
    var pending = null; // the last entry whose send did not finish
    function newCommandId() { return 'web:' + env.now().toString(36) + ':' + env.random().toString(36).slice(2, 8); }

    /** One entry: an inbox row, or a comment on a task when one is chosen. The command id makes a repeat write nothing. */
    async function send(text, taskId, commandId) {
      if (text.trim() === '') return { ok: false, reason: 'nothing to send' };
      if (text.length > MAX_ENTRY_CHARS) return { ok: false, reason: 'the text is ' + text.length + ' characters; at most ' + MAX_ENTRY_CHARS + ' are sent as one entry' };
      // After a failed attempt (a network error: the entry may or may not have been written) the same text to the same target is sent again with the same
      // command id, so the ledger writes it once. A new text, another target or a success starts a new id.
      var id = commandId || (pending && pending.text === text && pending.taskId === (taskId || null) ? pending.id : newCommandId());
      pending = commandId ? null : { text: text, taskId: taskId || null, id: id };
      if (taskId) {
        var t = await call('addThread', { commandId: id, taskId: taskId, by: AUTHOR, kind: 'comment', text: text, runId: null, ref: null });
        pending = null;
        return t.ok ? { ok: true, entry: 'thread', taskId: taskId, seq: t.seq } : { ok: false, reason: t.reason };
      }
      var r = await call('addInbox', { commandId: id, by: AUTHOR, text: text, channel: CHANNEL });
      pending = null;
      return { ok: true, entry: 'inbox', id: r.id };
    }

    /**
     * The answer of a pressed button (typed is the option itself) or of the owner's own words (own). The page has buttons for the options, so an option is only ever
     * taken as it is: never as a number in the list, and never as another option that differs in capital letters. Numbers are for the command line, where they are typed.
     */
    function answerFor(ask, typed, reason, own) {
      var text = String(typed).trim();
      var pressed = !own && (ask.options.indexOf(typed) >= 0 || (isReview(ask) && typed === 'continue'));
      if (text === '' && !pressed) return { ok: false, reason: 'an answer is empty' };
      // The owner's own words are the answer as typed; they are never read as an option.
      if (own) return { ok: true, answer: { text: String(typed) } };
      if (ask.options.length === 0) return { ok: true, answer: { text: text } };
      if (!pressed) return { ok: false, reason: 'pick one of the options' };
      if (isReview(ask) && typed === 'continue' && String(reason === undefined ? '' : reason).trim() === '') return { ok: false, reason: 'say what to do next: continue needs your words' };
      var why = reason === undefined ? '' : String(reason).trim();
      return { ok: true, answer: why !== '' ? { choice: typed, text: why } : { choice: typed } };
    }

    /** One V14 answer. The command id is the question (the same as the command line), so a second press or the same answer from the terminal writes nothing. */
    async function answer(ask, typed, reason, own) {
      var a = answerFor(ask, typed, reason, own);
      if (!a.ok) return a.reason;
      if (ask.taskId === null) return 'this question belongs to a milestone and cannot be answered here';
      var task = await call('get', { id: ask.taskId });
      if (!task) return 'no such task ' + ref(ask.taskId);
      var r = await call('transition', { commandId: 'chat-answer:' + ask.id, taskId: ask.taskId, event: 'answer', rev: task.rev, actor: AUTHOR, evidence: { askId: ask.id, answer: a.answer, answeredBy: AUTHOR } });
      if (!r.ok) return 'the answer was refused: ' + r.reason;
      var stored = (await call('asks', { taskId: ask.taskId, limit: 1000 })).filter(function (x) { return x.id === ask.id; })[0];
      if (stored && stored.status === 'answered' && !sameAnswer(stored.answer, a.answer)) return 'already answered: ' + JSON.stringify(stored.answer) + ' stands; this answer was not recorded';
      var since = ask.brief ? await call('writtenSince', { askId: ask.id, seenAt: ask.brief.at }).catch(function () { return []; }) : [];
      return 'answered: task ' + ref(r.taskId) + ' is now ' + r.state + (since.length > 0 ? '\\n' + T('Your answer was taken. This was written after the question you answered:') + since.map(function (s) { return '\\n' + ref(s.taskId) + ' ' + s.text; }).join('') : '');
    }

    /** A result that is only a tool call written out is no summary (older runs kept such text): the page shows none rather than markup. */
    function cleanSummary(text) {
      if (text === null || text === undefined) return null;
      return /^\\s*<\\/?(?:invoke|parameter|function_calls|antml:[a-z_]+)\\b/i.test(String(text)) ? null : String(text);
    }
    var GROUPS = ['review', 'asked', 'running', 'waiting', 'ready', 'backlog', 'held', 'done'];
    var RESULT_PREFIX = 'result-review:';

    /** What an open question is about: its task, and for a result question the run that ended and the files it left. */
    async function enrich(ask) {
      var task = await call('get', { id: ask.taskId });
      var att = await call('attention', { taskId: ask.taskId }).catch(function () { return { items: [] }; });
      var item = (att.items || []).filter(function (i) { return i.askId === ask.id; })[0] || null;
      var out = { id: ask.id, taskId: ask.taskId, kind: ask.kind, decision: ask.decision, headline: item ? item.headline : null, conclusion: item ? item.conclusion : null, brief: ask.brief && ask.brief.state === 'ready' ? ask.brief : null, newer: ask.rereadSince || null, question: ask.question, options: ask.options, recommend: ask.recommend, subject: ask.subject, createdAt: ask.createdAt, title: task ? task.title : null, project: task ? task.project : null, state: task ? task.state : null, summary: null, artifacts: [] };
      if (isReview(ask)) {
        var runId = String(ask.subject || '').indexOf(RESULT_PREFIX) === 0 ? ask.subject.slice(RESULT_PREFIX.length) : null;
        var all = await Promise.all([runsOf(ask.taskId), call('artifactsList', { taskId: ask.taskId, limit: 200 })]);
        var run = all[0].filter(function (r) { return r.id === runId; })[0] || all[0].filter(function (r) { return r.result && r.result.summary; }).pop();
        out.summary = cleanSummary(run && run.result && run.result.summary ? run.result.summary : null);
        out.artifacts = all[1].filter(function (a) { return !runId || a.runId === runId || a.runId === null; }).slice(-5).map(function (a) { return { kind: a.kind, path: a.path }; });
      }
      return out;
    }

    /** One task opened up: its state, open questions, the last runs with their result, the last thread lines and its files. */
    async function detail(taskId) {
      var all = await Promise.all([call('get', { id: taskId }), call('asks', { taskId: taskId, status: 'open', limit: 20 }), runsOf(taskId), call('thread', { taskId: taskId, limit: 5, order: 'desc' }), call('artifactsList', { taskId: taskId, limit: 200 }), landingsOf(taskId)]);
      var runs = all[2].slice(-3).reverse().map(function (r) {
        var res = r.result || {};
        return { id: r.id, status: r.status, outcome: r.outcome, summary: cleanSummary(res.summary || null), text: cleanSummary(res.text || null), failure: res.reason ? res.reason + (res.detail ? ': ' + res.detail : '') : null };
      });
      // The attached reports (an artifact of kind report whose path is a stored file) are listed apart, so a few other files never push them out.
      var isDoc = function (a) { return a.kind === 'report' && /^report:[A-Za-z0-9_-]+\\//.test(a.path); };
      var docOf = function (a) { var m = a.meta || {}; return { id: a.id, title: typeof m.title === 'string' && m.title ? m.title : a.path, format: typeof m.format === 'string' ? m.format : '', bytes: typeof m.bytes === 'number' ? m.bytes : null, at: a.registeredAt }; };
      var docs = reportSlots(all[4].filter(isDoc)).slice(0, 20).map(function (s) { var d = docOf(s.current); d.earlier = s.earlier.map(docOf); return d; });
      var media = all[4].filter(function (a) { return a.kind === 'media'; }).map(function (a) {
        var m = a.meta || {};
        return { id: a.id, title: typeof m.title === 'string' && m.title ? m.title : a.path, name: typeof m.name === 'string' ? m.name : a.id, mime: String(m.mime || ''), bytes: typeof m.bytes === 'number' ? m.bytes : null, state: String(m.state || ''), pinned: m.pinned === true, lost: m.lost === true, capturedBy: String(m.capturedBy || ''), at: a.registeredAt };
      }).filter(function (m) { return m.state !== 'aborted'; });
      return { task: all[0], asks: all[1], landings: all[5], runs: runs, thread: all[3].reverse(), reports: docs, media: media, artifacts: all[4].filter(function (a) { return !isDoc(a) && a.kind !== 'media'; }).slice(-5).map(function (a) { return { kind: a.kind, path: a.path }; }) };
    }

    /** Everything the page shows: open questions (each with its task and result), the conversation and the tasks in groups (a task that waits for the user's word on a result or a question has its own group). */
    async function load() {
      var results = await Promise.all([
        call('asks', { status: 'open', limit: 200, audience: 'owner' }), // without the ones a coordinator still reads for (question-brief.md)
        call('inbox', { statuses: ['new', 'clarifying'], limit: 50 }),
        call('recentExchanges', { by: AUTHOR, channel: CHANNEL, limit: 20 }),
        call('find', { states: ['running', 'waiting', 'ready', 'backlog', 'held'], summary: true, limit: 1000 }),
        call('find', { states: ['done'], summary: true, order: 'updated_desc', limit: 20 }),
        call('submitRequests', { limit: 50 }).catch(function () { return []; }), // a server without the query shows none
        activeRuns().catch(function () { return []; }), // who works each running task (the page works without it)
        call('stateLabels', {}).catch(function () { return []; }), // what each waiting or held task waits for (a server without the query shows none)
        call('todo', { limit: 1000 }), // what the owner must do: the one source of which task sits in the review or asked group
      ]);
      var labels = {};
      (Array.isArray(results[7]) ? results[7] : []).forEach(function (l) { if (l && l.taskId) labels[l.taskId] = { key: l.key, vals: l.vals || {} }; });
      var workers = {};
      (Array.isArray(results[6]) ? results[6] : []).forEach(function (r) { if (r.taskId) workers[r.taskId] = workerLabel(r); });
      var inbox = results[1].filter(function (e) { return isHuman(e.by) && e.channel === CHANNEL; });
      var open = results[0].filter(function (a) { return a.taskId !== null; });
      var review = {}; var asked = {};
      // the group of a task is the kind of the owner's action item (action-items.md): a result to review, or a question to answer
      (Array.isArray(results[8]) ? results[8] : []).forEach(function (i) {
        if (!i.taskId) return;
        if (i.kind === 'review') review[i.taskId] = true; else if (i.kind !== 'submit') asked[i.taskId] = true;
      });
      var groups = {};
      GROUPS.forEach(function (g) { groups[g] = []; });
      var list = [];
      results[3].concat(results[4]).forEach(function (t) {
        var g = review[t.id] ? 'review' : asked[t.id] ? 'asked' : t.state;
        var row = { id: t.id, title: t.title, project: t.project, state: t.state, group: g, priority: t.priority, updatedAt: t.updatedAt, createdAt: t.createdAt, wakeAt: t.wakeAt, wakeEverySec: t.wakeEverySec, wakeNote: t.wakeNote, worker: t.state === 'running' ? workers[t.id] || null : null, status: labels[t.id] || null };
        (groups[g] || (groups[g] = [])).push(row);
        list.push(row);
      });
      var questions = await Promise.all(open.map(enrich));
      return { questions: questions, waiting: inbox.map(function (e) { return { id: e.id, text: e.text, status: e.status, reply: e.reply }; }), conversation: results[2], tasks: groups, taskList: list, handIn: results[5] };
    }

    /** One attached report with its text (the server checks the stored file and says whether it still matches its hash). */
    function reportDoc(taskId, artifactId) { return mod('server', 'reportDocument', { taskId: taskId, artifactId: artifactId }); }
    function takeChanged() { var c = changed; changed = false; return c; }
    /** V36: renames a task (kim task title); the server binds the caller, so only the owner or a coordinator gets ok. */
    function rename(taskId, title) { return call('setTitle', { commandId: newCommandId(), taskId: taskId, actor: 'user', title: title }); }
    return { newCommandId: newCommandId, takeChanged: takeChanged, call: call, mod: mod, reportDoc: reportDoc, frameAddress: frameAddress, mediaAddress: mediaAddress, send: send, rename: rename, answer: answer, answerFor: answerFor, load: load, detail: detail, cleanSummary: cleanSummary, MAX_ENTRY_CHARS: MAX_ENTRY_CHARS, STATES: STATES, GROUPS: GROUPS };
  }

  root.KimChat = { makeCore: makeCore, T: T };
  if (typeof document === 'undefined') return;

  // ---- the page ----
  var $ = function (id) { return document.getElementById(id); };
  var appTitle = 'KimBiseo';
  var titledHash = null;
  /** The browser tab names its page: the heading of what is shown, then the program. */
  function setTitle(name) { document.title = name ? name + ' · ' + appTitle : appTitle; }
  /** The fixed text of the page, translated once: text nodes and the placeholder, aria-label and title attributes. */
  (function translateStatic() {
    document.title = T(document.title);
    appTitle = document.title;
    if (STR['lang']) document.documentElement.lang = STR['lang'];
    var all = document.body.querySelectorAll('*');
    Array.prototype.forEach.call(all, function (n) {
      ['placeholder', 'aria-label', 'title'].forEach(function (a) { if (n.hasAttribute(a)) n.setAttribute(a, T(n.getAttribute(a))); });
      Array.prototype.forEach.call(n.childNodes, function (c) {
        if (c.nodeType !== 3) return;
        var raw = c.nodeValue; var trimmed = raw.trim();
        if (trimmed !== '' && Object.prototype.hasOwnProperty.call(STR, trimmed)) c.nodeValue = raw.replace(trimmed, function () { return T(trimmed); });
      });
    });
  })();
  var store = {
    get: function (k) { try { return root.localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { root.localStorage.setItem(k, v); } catch (e) { /* the page works without it */ } },
    del: function (k) { try { root.localStorage.removeItem(k); } catch (e) { /* nothing to remove */ } },
  };
  var core = null;
  var timer = null;
  // Only the first refresh after a token entered in the login form is an explicit reauthentication attempt.
  // A later 401 can be transient, so it must not erase a token that may still be useful.
  var forgetOnUnauthorized = false;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  /** Written text (a comment, a result, a description) with its line breaks and basic marks: lists, bold, code, links, tables (web/markdown.ts). Never markup. */
  function rich(text) { return root.KimMarkdown.render(text, document); }
  function note(text, bad) { var n = $('flash'); n.textContent = text; n.className = bad ? 'note bad' : 'note'; }

  var KIND_LABEL = {}; (function (labels) { Object.keys(labels).forEach(function (k) { KIND_LABEL[k] = T(labels[k]); }); })(${ASK_KIND_LABELS});
  var STATE_LABEL = { review: T('Result waiting for review'), asked: T('Waiting for your answer'), running: T('Running'), waiting: T('Waiting'), ready: T('Next'), backlog: T('Backlog'), held: T('Held'), done: T('Done') };
  var drafts = {}; // what the user typed (or opened) on a question card, kept across the refresh that redraws the cards
  function lines(text, n) { var l = String(text).split(/\\r?\\n/).filter(function (x) { return x.trim() !== ''; }); return l.slice(0, n).join('\\n') + (l.length > n ? '\\n...' : ''); }

  /** The first n lines that say something, blank lines between them kept (so paragraphs and fences stay whole); more text ends with a line of dots. */
  function clip(text, n) {
    var all = String(text).split(/\\r?\\n/); var out = []; var said = 0;
    for (var i = 0; i < all.length; i++) {
      if (all[i].trim() !== '') { if (said === n) { out.push('...'); break; } said++; }
      out.push(all[i]);
    }
    return out.join('\\n');
  }

  function renderQuestions(list, box) {
    box.textContent = '';
    list.forEach(function (ask) {
      var card = el('li', 'card');
      var review = isReview(ask);
      card.appendChild(el('p', 'meta', (KIND_LABEL[ask.kind] || ask.kind) + (ask.project ? ' · ' + ask.project : '')));
      card.appendChild(el('p', 'q', ask.title || T('Task {id}', { id: ref(ask.taskId) })));
      var labelOf = function (id, other) { var o = ask.brief && ask.brief.options.filter(function (x) { return x.id === id; })[0]; return o ? o.label : other; };
      if (ask.brief) {
        card.appendChild(el('p', '', ask.brief.what));
        if (ask.newer) card.appendChild(el('p', 'meta', T('Something was said after this was written; it is being read for.')));
        var ways = el('ul', 'kw-card-list');
        ask.brief.options.forEach(function (o) { var way = el('li', '', o.label + ': ' + o.effect); if (o.limits) way.appendChild(el('div', 'kw-card-note', T('limits') + ': ' + o.limits)); ways.appendChild(way); });
        var checks = ask.brief.checks || [];
        if (checks.length > 0) {
          var shows = el('ul', 'kw-card-list');
          checks.forEach(function (c) {
            var li = el('li', '', c.text);
            var how = el('div', 'kw-card-note', c.page ? T('open it here') + ': ' : c.state === 'said' ? T('only the result says so') : T('not reached'));
            if (c.page) { var a = el('a', '', c.page.name); a.href = c.page.url; how.appendChild(a); }
            li.appendChild(how); shows.appendChild(li);
          });
          card.appendChild(el('strong', 'kw-card-label', T('What it must show')));
          card.appendChild(shows);
        }
        card.appendChild(el('strong', 'kw-card-label', T('Options')));
        card.appendChild(ways);
        card.appendChild(el('p', '', T('Recommended') + ': ' + labelOf(ask.brief.recommend, '') + '. ' + ask.brief.recommendWhy));
      }
      // The points above say what the result shows; its own summary and files stay with the run below.
      if (review && !(ask.brief && ask.brief.checks && ask.brief.checks.length > 0)) {
        if (ask.summary) card.appendChild(rich(clip(ask.summary, 12))); else card.appendChild(el('p', '', T('There is no result summary. Open the task for details.')));
        if (ask.artifacts.length > 0) card.appendChild(el('p', 'meta', T('Files: ') + ask.artifacts.slice(0, 3).map(function (a) { return a.path; }).join(', ')));
      } else if (!review && !ask.brief) {
        // The headline is rendered from the question's properties (its decision); the producer's own words follow when they say more (a wait's label, a conflict's paths).
        card.appendChild(el('p', '', ask.headline ? (ask.decision === 'run-question' ? ask.headline : T(ask.headline)) : ask.question));
        if (ask.conclusion) card.appendChild(el('p', 'meta', T(ask.conclusion)));
        if (ask.headline && ask.decision !== 'run-question') card.appendChild(el('p', 'meta', ask.question));
      }
      var actions = el('div', 'actions');
      var lock = function () { Array.prototype.forEach.call(card.querySelectorAll('button'), function (b) { b.disabled = true; }); };
      var words = null; // the text field of the card, when it has one beside its buttons
      /** Presses an option. What is typed on the card goes with it, whichever button it is. */
      var press = function (option) { send(option, words === null ? undefined : words.value, false); };
      var send = function (typed, reason, own) {
        lock();
        core.answer(ask, typed, reason, own).then(function (m) { note(m, /refused|already|pick|empty|no such|cannot/.test(m.split('\\n')[0])); refresh(); }, function (e) { note(e.message, true); refresh(); });
      };
      if (review) {
        var ok = el('button', 'primary', labelOf('approve', T('Finish as is'))); ok.type = 'button';
        ok.addEventListener('click', function () { press('approve'); });
        var dr = drafts[ask.id] || (drafts[ask.id] = { open: false, text: '' });
        var why = words = el('textarea'); why.hidden = !dr.open; why.value = dr.text; why.addEventListener('input', function () { dr.text = why.value; }); why.placeholder = T('Say what must change'); why.setAttribute('aria-label', T('Reason for the feedback'));
        var ch = el('button', '', dr.open ? T('Send feedback') : labelOf('changes', T('Give feedback'))); ch.type = 'button';
        ch.addEventListener('click', function () {
          if (why.hidden) { why.hidden = false; dr.open = true; why.focus(); ch.textContent = T('Send feedback'); return; }
          press('changes');
        });
        var go = el('button', '', labelOf('continue', T('Accept and continue'))); go.type = 'button';
        go.addEventListener('click', function () {
          if (why.hidden) { why.hidden = false; dr.open = true; why.placeholder = T('Say what to do next'); why.focus(); ch.textContent = T('Send feedback'); return; }
          if (String(why.value).trim() === '') { note(T('Say what to do next: Accept and continue needs your words.'), true); return; }
          press('continue');
        });
        actions.appendChild(ok); actions.appendChild(go); actions.appendChild(ch);
        card.appendChild(actions);
        card.appendChild(why);
        if (!ask.brief) card.appendChild(el('p', 'meta', T('Finish as is closes the task as done. Accept and continue closes this result and goes on with the words you write as the next step. Give feedback sends the task back to work with your text.')));
      } else if (ask.options.length > 0) {
        ask.options.forEach(function (o) {
          var b = el('button', (ask.brief ? ask.brief.recommend : ask.recommend) === o ? 'primary' : '', labelOf(o, o));
          b.type = 'button';
          b.addEventListener('click', function () { press(o); });
          actions.appendChild(b);
        });
        card.appendChild(actions);
        var od = drafts[ask.id] || (drafts[ask.id] = { open: false, text: '' });
        var own = words = el('textarea'); own.value = od.text; own.placeholder = T('Write your own answer'); own.setAttribute('aria-label', T('Your own answer'));
        var sendOwn = el('button', '', T('Send my own answer')); sendOwn.type = 'button'; sendOwn.disabled = own.value.trim() === '';
        own.addEventListener('input', function () { od.text = own.value; sendOwn.disabled = own.value.trim() === ''; });
        sendOwn.addEventListener('click', function () { send(own.value, undefined, true); });
        card.appendChild(own); card.appendChild(sendOwn);
      } else {
        var input = el('input'); input.type = 'text'; input.placeholder = T('Answer'); input.value = (drafts[ask.id] || (drafts[ask.id] = { open: false, text: '' })).text; input.addEventListener('input', function () { drafts[ask.id].text = input.value; }); input.setAttribute('aria-label', 'answer to ' + ask.question);
        var go = el('button', 'primary', T('Reply')); go.type = 'button';
        go.addEventListener('click', function () { if (input.value.trim() !== '') send(input.value, undefined, true); });
        actions.appendChild(input); actions.appendChild(go);
        card.appendChild(actions);
      }
      box.appendChild(card);
    });
  }

  /** The change lists that are ready to hand in: only those the ledger lists as ready (a deliverable, checked and reviewed). */
  function renderHandIn(list) {
    $('handin-head').hidden = list.length === 0;
    var box = $('handin');
    box.textContent = '';
    list.forEach(function (r) {
      var card = el('li', 'card');
      card.appendChild(el('p', 'q', T('Change list {ref}', { ref: r.ref })));
      if (r.description) card.appendChild(el('p', '', lines(r.description, 3)));
      card.appendChild(el('p', 'meta', T('Checked and reviewed by {who}', { who: (r.checks && r.checks.reviewedBy) || '' })));
      var go = el('a', 'meta', T('Open the task')); go.href = '#/item/' + encodeURIComponent(r.taskId);
      card.appendChild(go);
      box.appendChild(card);
    });
  }

  function renderConversation(state) {
    var box = $('log');
    box.textContent = '';
    state.conversation.forEach(function (x) {
      var item = el('li', 'turn');
      item.appendChild(el('p', 'me', x.text));
      if (x.assistant) item.appendChild(el('p', 'bot', x.assistant));
      var o = x.outcome;
      if (o.taskId) item.appendChild(el('p', 'meta', (o.status === 'created' ? T('Task created') : o.status === 'routed' ? T('Added to task') : T('Dropped')) + ': ' + ref(o.taskId)));
      else if (o.reason) item.appendChild(el('p', 'meta', T('Dropped: ') + o.reason));
      box.appendChild(item);
    });
    state.waiting.forEach(function (w) {
      var item = el('li', 'turn');
      item.appendChild(el('p', 'me', w.text));
      item.appendChild(el('p', w.reply ? 'bot' : 'meta', w.reply ? w.reply : T('Being read by the assistant')));
      box.appendChild(item);
    });
    if (box.lastChild) box.lastChild.scrollIntoView({ block: 'nearest' });
  }

  // The wake of a task, in the words of kim wake / kim ls: local time YYYY-MM-DD HH:MM, then  every 1d and the note. Empty when the task has no wake.
  /** The one wording of a waiting or held task (the ledger's stateLabels): the English key through the locale; a time value is shown as local HH:MM, or MM-DD HH:MM past the next 24 hours. */
  function statusText(st) {
    if (!st || !st.key) return '';
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    var vals = {};
    Object.keys(st.vals || {}).forEach(function (k) {
      var v = st.vals[k];
      if (v && typeof v === 'object' && v.at) {
        var d = new Date(v.at); var ms = d.getTime(); var now = Date.now();
        var hm = p(d.getHours()) + ':' + p(d.getMinutes());
        vals[k] = !isFinite(ms) ? String(v.at) : ms >= now && ms - now < 86400000 ? hm : p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + hm;
      } else vals[k] = v === null || v === undefined ? '' : String(v);
    });
    return T(st.key, vals);
  }

  function wakeText(t, withNote) {
    if (!t || !t.wakeAt) return '';
    var d = new Date(t.wakeAt);
    if (!isFinite(d.getTime())) return '';
    var p = function (n) { return (n < 10 ? '0' : '') + n; };
    var s = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    var e = t.wakeEverySec;
    if (e) { var u = [['w', 604800], ['d', 86400], ['h', 3600], ['m', 60]].filter(function (x) { return e % x[1] === 0; })[0]; s += ' ' + T('every') + ' ' + (u ? e / u[1] + u[0] : e + 's'); }
    if (withNote && t.wakeNote) s += ' - ' + t.wakeNote;
    return s;
  }

  function when(iso) {
    var t = Date.parse(iso);
    if (!isFinite(t)) return '';
    var m = Math.round((Date.now() - t) / 60000);
    if (m < 1) return T('just now');
    if (m < 60) return T('{n} min ago', { n: m });
    if (m < 1440) return T('{n} h ago', { n: Math.round(m / 60) });
    return T('{n} d ago', { n: Math.round(m / 1440) });
  }

${BOARD_VIEW_SCRIPT}
${PAGES_VIEW_SCRIPT}
${TODO_VIEW_SCRIPT}
  /** The task being renamed (its id), so a refresh keeps the form open; null when no title is being edited. */
  var titleEdit = null;
  /** What was typed in the rename form, kept across a redraw. */
  var titleDraft = null;
  /** The rename form of the task page: the same command as kim task title. */
  function titleForm(t) {
    var form = el('form', 'item-titleform'); form.id = 'item-title-form';
    var input = el('input', 'kw-select'); input.id = 'item-title-input'; input.type = 'text'; input.value = titleDraft !== null ? titleDraft : t.title; input.maxLength = 200; input.setAttribute('aria-label', T('Task title')); input.setAttribute('autocomplete', 'off');
    var save = UI.button({ variant: 'primary', label: T('Save') }); save.type = 'submit';
    var cancel = UI.button({ variant: 'ghost', label: T('Cancel'), onClick: function () { titleEdit = null; titleDraft = null; refresh(); } });
    var note = el('span', 'note', ''); note.setAttribute('role', 'status');
    input.addEventListener('input', function () { titleDraft = input.value; });
    form.appendChild(input); form.appendChild(save); form.appendChild(cancel); form.appendChild(note);
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var title = input.value.trim();
      if (title === '' || title.length > 200) { note.textContent = T('The title must be 1 to 200 characters.'); note.className = 'note bad'; return; }
      save.disabled = true;
      core.rename(t.id, title).then(function (r) {
        if (r.ok) { input.blur(); titleEdit = null; titleDraft = null; return refresh(); }
        note.textContent = T('Refused: {r}', { r: r.reason }); note.className = 'note bad'; save.disabled = false;
      }, function (err) { note.textContent = err.message; note.className = 'note bad'; save.disabled = false; });
    });
    input.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') { input.blur(); titleEdit = null; titleDraft = null; refresh(); } });
    return form;
  }
  var BODY_PARTS = [['description', ''], ['purpose', 'Purpose'], ['successDefinition', 'Definition of success'], ['detail', 'Detail'], ['prompt', ''], ['userWords', 'Original words']];
  /** The written parts of a task body, each once: a part that another part already holds is dropped, and a prompt's first line that repeats the title is cut. */
  function bodyTexts(body, title) {
    var out = [];
    if (!body || typeof body !== 'object') return out;
    BODY_PARTS.forEach(function (p) {
      var v = body[p[0]];
      if (typeof v !== 'string' || v.trim() === '') return;
      v = v.trim();
      if (title && v === title) return;
      if (title && v.indexOf(title + '\\n') === 0) v = v.slice(title.length).trim();
      if (v === '' || out.some(function (x) { return x.text.indexOf(v) >= 0; })) return;
      out = out.filter(function (x) { return v.indexOf(x.text) < 0; });
      out.push({ label: p[1], text: v });
    });
    return out;
  }
  /** The line labels the ledger writes into a description (originDescription), in the reader's language. */
  function localLabels(text) {
    return text.replace(/^(Purpose|Success|Origin|Request): /gm, function (m, k) { return T(k + ':') + ' '; }).replace('not stated by the requester', function (m) { return T(m); });
  }
  function renderItem(box, d, asks) {
    // an open rename form stays in place (its focus, typed text, pending call and refusal); everything around it is drawn again
    var kept = d.task && titleEdit === d.task.id ? $('item-head') : null;
    if (kept && kept.parentNode === box && kept.querySelector('#item-title-form')) {
      while (kept.previousSibling) box.removeChild(kept.previousSibling);
      while (kept.nextSibling) box.removeChild(kept.nextSibling);
    } else { kept = null; box.textContent = ''; }
    if (!d.task) { box.appendChild(el('p', 'bad', T('There is no such task.'))); return; }
    var t = d.task;
    setTitle(ref(t.id) + ' ' + t.title);
    var review = asks.some(isReview);
    if (!kept) {
      var head = el('div', 'item-head'); head.id = 'item-head';
      if (titleEdit === t.id) head.appendChild(titleForm(t));
      else {
        head.appendChild(el('h2', 'item-title', ref(t.id) + ' ' + t.title));
        head.appendChild(UI.button({ variant: 'ghost', label: T('Rename'), onClick: function () { titleEdit = t.id; titleDraft = null; renderItem(box, d, asks); var i = $('item-title-input'); if (i) { i.focus(); i.select(); } } }));
      }
      box.appendChild(head);
    }
    var wakeLine = wakeText(t, true);
    if (wakeLine) box.appendChild(el('p', 'meta', T('Wake: ') + wakeLine));
    box.appendChild(el('p', 'meta', T('State: ') + (review && t.state === 'running' ? STATE_LABEL.review : (STATE_LABEL[t.state] || t.state)) + (t.project ? T(' · project ') + t.project : '') + (typeof t.priority === 'number' ? T(' · priority ') + t.priority : '') + T(' · updated ') + when(t.updatedAt) + ' · ' + ref(t.id)));
    box.appendChild(UI.cliLine(T('Same in the CLI:'), titleEdit === t.id ? ['kim task title ' + t.id + ' <title>'] : ['kim show ' + t.id]));
    var descs = bodyTexts(t.body, t.title);
    box.appendChild(el('h3', '', T('Description')));
    var shownDesc = el('div', '');
    if (descs.length === 0) shownDesc.appendChild(el('p', 'meta', T('No description')));
    descs.forEach(function (x) { var c = el('div', 'card'); if (x.label) c.appendChild(el('p', 'meta', T(x.label))); c.appendChild(rich(localLabels(x.text))); shownDesc.appendChild(c); });
    var bodyBox = el('div', ''); bodyBox.id = 'item-body';
    var storedDesc = t.body && typeof t.body.description === 'string' ? t.body.description : '';
    bodyBox.appendChild(editable({ key: 't:' + t.id + ':description', label: T('task description') + ' ' + t.id, value: storedDesc, multiline: true, max: 20000, shown: shownDesc, save: function (next, base) {
      return core.call('setBody', { commandId: core.newCommandId(), taskId: t.id, actor: 'user', description: next, expect: base }).then(function (r) {
        if (r.ok) return { ok: true };
        if (r.reason !== 'stale') return { ok: false, reason: r.reason };
        return core.detail(t.id).then(function (dd) { var b = dd && dd.task ? dd.task.body : null; return { ok: false, reason: 'stale', stale: true, current: b && typeof b.description === 'string' ? b.description : '' }; });
      });
    } }));
    box.appendChild(bodyBox);
    var abox = el('ul', 'asklist'); abox.id = 'item-asks';
    box.appendChild(abox);
    (d.landings || []).forEach(function (l) {
      var sha = String(l.sha || '').slice(0, 8);
      var at = (l.ref ? l.ref + ' ' : '') + sha;
      var line = l.state === 'fetched' ? T('Code not found on the base branch: ') + at
        : l.state === 'unknown' ? T('Could not check whether code is on the base branch: ') + at + ' (' + l.reasons.join('; ') + ')'
        : T('Code not found on the base branch, the landing was rejected: ') + (sha ? '(' + sha + ') ' : '') + l.reasons.join('; ');
      var c = el('div', 'card'); c.appendChild(el('p', 'landing', line)); box.appendChild(c);
    });
    box.appendChild(el('h3', '', T('Recent runs')));
    if (d.runs.length === 0) box.appendChild(el('p', 'meta', T('No run yet.')));
    d.runs.forEach(function (r) {
      var txt = r.failure ? T('Failed: ') + r.failure : r.summary ? r.summary : (r.outcome || r.status);
      var c = el('div', 'card');
      c.appendChild(el('p', 'meta', T('Run ') + r.id.slice(-6) + ' · ' + r.status + (r.outcome ? ' / ' + r.outcome : '')));
      if (!r.failure && r.text && r.text !== r.summary) c.appendChild(rich(r.text)); else c.appendChild(rich(txt));
      box.appendChild(c);
    });
    if (d.reports && d.reports.length > 0) {
      box.appendChild(el('h3', '', T('Reports')));
      var docLine = function (x, into) {
        var p = el('p', 'meta'); var a = el('a', '', x.title); a.href = '#/doc/' + encodeURIComponent(t.id) + '/' + encodeURIComponent(x.id);
        p.appendChild(a); p.appendChild(document.createTextNode(' · ' + (x.format || 'file') + (x.bytes !== null ? ' · ' + sizeText(x.bytes) : '') + (x.at ? ' · ' + when(x.at) : '')));
        into.appendChild(p);
      };
      d.reports.forEach(function (x) {
        docLine(x, box);
        if (!x.earlier || x.earlier.length === 0) return;
        var old = el('details', 'meta'); old.appendChild(el('summary', '', T('Earlier versions ({n})', { n: x.earlier.length })));
        x.earlier.forEach(function (v) { docLine(v, old); });
        box.appendChild(old);
      });
    }
    if (d.artifacts.length > 0) {
      box.appendChild(el('h3', '', T('Files')));
      d.artifacts.forEach(function (a) { box.appendChild(el('p', 'meta', a.kind + ' · ' + a.path)); });
    }
    box.appendChild(el('h3', '', T('Thread (latest {n})', { n: d.thread.length })));
    if (d.thread.length === 0) box.appendChild(el('p', 'meta', T('No comments.')));
    d.thread.forEach(function (e) {
      var c = el('div', 'card');
      c.appendChild(el('p', 'meta', e.by + ' · ' + when(e.at)));
      c.appendChild(rich(e.text));
      box.appendChild(c);
    });
    renderQuestions(asks, abox);
  }

  function sizeText(n) { return n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : (n / 1048576).toFixed(1) + ' MB'; }
  var DOC_REFUSAL = { 'not-found': 'This report is not on the task.', 'not-a-report': 'This is not an attached report.', unopenable: 'The stored file cannot be opened safely.', 'missing-file': 'The stored file is gone.', 'too-large': 'The report is too large to show.', unavailable: 'The report could not be loaded.' };
  /** An HTML report is shown as the report wrote it, in a frame that can only open a clicked link in a new tab: the server serves it as a page of its own (no script, no form, no top navigation, no origin; the report's own style and the pictures embedded in it as data: addresses only, nothing is requested), so this page's token and policy are out of its reach. */
  function htmlFrame(core, d) {
    var frame = el('iframe', 'htmlframe');
    frame.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.setAttribute('title', d.title);
    var note = el('p', 'note', T('Opening the report...'));
    core.frameAddress('report:' + d.taskId + '/' + d.artifactId).then(function (url) { note.remove(); frame.src = url; }, function (e) { note.className = 'note bad'; note.textContent = e.message; frame.remove(); });
    var box = el('div', 'htmlbox');
    box.appendChild(note);
    box.appendChild(frame);
    return box;
  }
  function renderDoc(box, d, r) {
    box.textContent = '';
    var back = el('a', 'back', T('Back to the task')); back.href = '#/item/' + encodeURIComponent(r.id);
    box.appendChild(back);
    if (!d || d.ok !== true) { box.appendChild(el('p', 'note bad', T(DOC_REFUSAL[d && d.reason] || DOC_REFUSAL.unavailable))); return; }
    box.appendChild(el('h2', '', d.title));
    setTitle(ref(d.taskId) + ' ' + d.title);
    box.appendChild(el('p', 'meta', d.name + ' · ' + d.format + ' · ' + sizeText(d.bytes) + ' · ' + ref(d.taskId) + ' · ' + when(d.registeredAt) + (d.by ? ' · ' + d.by : '')));
    if (!d.hashOk) box.appendChild(el('p', 'note bad', T('The stored file changed after it was attached; what is shown is not what was attached.')));
    if (d.format === 'html') {
      box.appendChild(el('p', 'note', T('An HTML report is shown with its own style, without scripts, and with only the images embedded in it (data: pictures); a picture by file path or web address is not loaded.')));
      box.appendChild(htmlFrame(core, d));
    } else if (d.format === 'txt') {
      var plain = el('pre', 'doc-plain'); plain.textContent = d.text; box.appendChild(plain);
    } else {
      box.appendChild(rich(d.text));
    }
  }

  /**
   * The media of the open task, in its own box: a row is drawn once and left in place while nothing of it changes, so the 3 second
   * refresh never restarts a video that plays.
   */
  var mediaRows = {};
  var mediaOf = null;
  function clearMedia() { mediaRows = {}; mediaOf = null; var box = $('item-media'); if (box) box.textContent = ''; }
  var GONE_TEXT = { evicted: 'Removed to save space.', lost: 'Removed by something outside KimBiseo.', deleted: 'Deleted.', evicting: 'Being removed.', pending: 'Still being uploaded.' };
  function mediaPlayer(core, taskId, m, holder, say) {
    var video = m.mime.indexOf('video/') === 0;
    var node = el(video ? 'video' : 'img', 'mediaview');
    var again = false; // one new address after a failure: the old one expires while a long video is watched
    var resume = null;
    if (video) { node.setAttribute('controls', ''); node.setAttribute('preload', 'metadata'); node.setAttribute('playsinline', ''); }
    else node.setAttribute('alt', m.title);
    function open() {
      return core.mediaAddress(taskId, m.id).then(function (url) { node.src = url; say(''); }, function (e) {
        holder.textContent = '';
        say(e.reason === 'gone' ? T(GONE_TEXT.evicted) : e.message, true);
      });
    }
    node.addEventListener(video ? 'loadeddata' : 'load', function () {
      again = false;
      if (resume) { node.currentTime = resume.at; if (resume.playing) node.play().catch(function () {}); resume = null; }
    });
    node.addEventListener('error', function () {
      if (again) { holder.textContent = ''; say(T('The media could not be loaded.'), true); return; } // the button opens a new one
      again = true;
      if (video && node.currentTime > 0) resume = { at: node.currentTime, playing: !node.paused };
      open();
    });
    holder.appendChild(node);
    open();
  }
  /** The address is used at once and kept nowhere: no link of the page holds it. */
  function mediaDownload(core, taskId, m, say) {
    core.mediaAddress(taskId, m.id).then(function (url) {
      var a = document.createElement('a');
      a.href = url; a.download = m.name; a.rel = 'noreferrer';
      document.body.appendChild(a); a.click(); a.remove();
      say('');
    }, function (e) { say(e.reason === 'gone' ? T(GONE_TEXT.evicted) : e.message, true); });
  }
  function mediaRow(core, taskId, m) {
    var card = el('div', 'card');
    card.appendChild(el('p', '', m.title));
    card.appendChild(el('p', 'meta', (m.mime.indexOf('video/') === 0 ? T('Video') : T('Image')) + (m.bytes !== null ? ' · ' + sizeText(m.bytes) : '') + (m.at ? ' · ' + when(m.at) : '') + (m.capturedBy ? ' · ' + m.capturedBy : '') + (m.pinned ? ' · ' + T('pinned') : '')));
    var note = el('p', 'note');
    var say = function (text, bad) { note.textContent = text; note.className = bad ? 'note bad' : 'note'; };
    if (m.state !== 'stored') {
      say(T(m.lost ? GONE_TEXT.lost : GONE_TEXT[m.state] || GONE_TEXT.evicted));
      card.appendChild(note);
      return card;
    }
    var holder = el('div', '');
    var row = el('div', 'row');
    var show = UI.button({ variant: 'ghost', label: m.mime.indexOf('video/') === 0 ? T('Play') : T('Show'), onClick: function () { if (holder.firstChild) return; mediaPlayer(core, taskId, m, holder, say); } });
    var save = UI.button({ variant: 'ghost', label: T('Download'), onClick: function () { mediaDownload(core, taskId, m, say); } });
    row.appendChild(show); row.appendChild(save);
    card.appendChild(row); card.appendChild(holder); card.appendChild(note);
    return card;
  }
  function renderMedia(box, taskId, list) {
    if (mediaOf !== taskId) { clearMedia(); mediaOf = taskId; }
    if (!list || list.length === 0) { mediaRows = {}; box.textContent = ''; return; }
    var head = mediaRows[''] || (mediaRows[''] = { node: el('h3', '', T('Media')) });
    var want = [head.node];
    var seen = { '': true };
    list.forEach(function (m) {
      var sign = JSON.stringify([m.state, m.title, m.pinned, m.lost]);
      var have = mediaRows[m.id];
      if (!have || have.sign !== sign) {
        var node = mediaRow(core, taskId, m);
        if (have) box.replaceChild(node, have.node);
        have = mediaRows[m.id] = { sign: sign, node: node };
      }
      seen[m.id] = true;
      want.push(have.node);
    });
    Object.keys(mediaRows).forEach(function (id) { if (!seen[id]) { if (mediaRows[id].node.parentNode === box) box.removeChild(mediaRows[id].node); delete mediaRows[id]; } });
    // Only a node that is not where it belongs is moved: moving one that plays would stop it.
    want.forEach(function (node, i) { if (box.childNodes[i] !== node) box.insertBefore(node, box.childNodes[i] || null); });
  }

  function route() {
    var h = location.hash || '#/board';
    var m = /^#\\/item\\/(.+)$/.exec(h);
    if (m) { try { return { name: 'item', id: decodeURIComponent(m[1]) }; } catch (e) { return { name: 'board' }; } }
    var dm = /^#\\/doc\\/([^/]+)\\/([^/]+)$/.exec(h);
    if (dm) { try { return { name: 'doc', id: decodeURIComponent(dm[1]), doc: decodeURIComponent(dm[2]) }; } catch (e) { return { name: 'board' }; } }
    var rm = /^#\\/roadmap(?:\\/(.*))?$/.exec(h);
    if (rm) { try { return { name: 'page', key: 'roadmap', arg: rm[1] ? decodeURIComponent(rm[1]) : '' }; } catch (e) { return { name: 'board' }; } }
    var td = /^#\\/todo(?:\\/(.+))?$/.exec(h);
    if (td) { try { return { name: 'page', key: 'todo', arg: td[1] ? decodeURIComponent(td[1]) : '' }; } catch (e) { return { name: 'board' }; } }
    var dc = /^#\\/decision\\/(.+)$/.exec(h);
    if (dc) { try { return { name: 'page', key: 'todo', arg: 'decision:' + decodeURIComponent(dc[1]) }; } catch (e) { return { name: 'board' }; } }
    var rp = /^#\\/report(?:\\/(away))?$/.exec(h);
    if (rp) return { name: 'page', key: 'report', arg: rp[1] || '' };
    var pg = /^#\\/(resources|sessions|dispatcher|health|tokens)$/.exec(h);
    if (pg) return { name: 'page', key: pg[1], arg: '' };
    return { name: h === '#/chat' ? 'chat' : 'board' };
  }

  var NAVS = ['board', 'todo', 'chat', 'roadmap', 'report', 'resources', 'sessions', 'dispatcher', 'health', 'tokens'];
  function showView(r) {
    if (!(r.name === 'page' && r.key === 'todo')) todoLeave(); // the todo page's arm and timer end when it is left
    ['board', 'item', 'doc', 'chat', 'page'].forEach(function (n) { $('view-' + n).hidden = r.name !== n; });
    var on = r.name === 'page' ? r.key : r.name === 'chat' ? 'chat' : 'board'; // a report is read from its task, which sits on the board
    NAVS.forEach(function (n) { $('nav-' + n).className = n === on ? 'navlink on' : 'navlink'; });
    // The tab title: a task or a report names itself when it is drawn; its number stands until then.
    if (r.name === 'item' || r.name === 'doc') { if (titledHash !== location.hash) { titledHash = location.hash; setTitle(ref(r.id)); } }
    else { titledHash = null; setTitle(($('nav-' + on).textContent || '').trim() + (r.name === 'page' && r.arg ? ' ' + r.arg : '')); }
  }

  function typingIn(id) {
    var a = document.activeElement;
    return !!(a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') && $(id) && $(id).contains(a));
  }

  var seq = 0; // the newest refresh: an older answer that arrives late is dropped
  var shownItem = null;
  var shownDoc = null;
  var docCache = null; // the report that is open: its text is asked for once, not at each refresh (a stored report does not change; a failed answer is asked again)
  function refresh() {
    if (!core) return Promise.resolve();
    var r = route();
    var ticket = ++seq;
    showView(r);
    if (r.name !== 'item' && mediaOf !== null) clearMedia(); // leaving the task ends its players
    if (r.name === 'item' && shownItem !== r.id) {
      clearMedia();
      shownItem = r.id;
      titleEdit = null; titleDraft = null; // another task is shown: a rename form left open on the last one ends
      $('item').textContent = '';
      $('comment-text').value = '';
      $('comment-note').textContent = '';
    }
    var pending = core.load();
    var pageP = r.name === 'page' ? KimPages.load(r.key, core.mod, r.arg).then(function (d) { return d; }, function (e) { if (/Unauthorized|bearer token/.test(e.message)) throw e; return { pageError: e.message }; }) : null;
    var itemP = r.name === 'item' ? core.detail(r.id).catch(function (e) { if (/Unauthorized|bearer token/.test(e.message)) throw e; return { task: null }; }) : null;
    var docKey = r.name === 'doc' ? r.id + '/' + r.doc : null;
    if (docKey !== null && (docCache ? docCache.key !== docKey : shownDoc !== null && shownDoc.indexOf(docKey + '/') !== 0)) { docCache = null; shownDoc = null; $('doc').textContent = ''; } // another report: the last one is not shown while this one loads
    var docP = docKey === null ? null : docCache ? Promise.resolve(docCache.data) : core.reportDoc(r.id, r.doc).then(function (d) { if (d && d.ok) docCache = { key: docKey, data: d }; return d; }, function (e) { if (/Unauthorized|bearer token/.test(e.message)) throw e; return { ok: false, reason: 'unavailable', message: e.message }; });
    return Promise.all([pending, itemP, pageP, docP]).then(function (res) {
      if (ticket !== seq) return;
      // A successful request completes any explicit reauthentication attempt. Future 401s are transient.
      forgetOnUnauthorized = false;
      var state = res[0];
      var mine = state.questions.length;
      $('nav-badge').textContent = mine > 0 ? String(mine) : '';
      $('nav-badge').hidden = mine === 0;
      if (r.name === 'board') {
        $('questions-head').hidden = mine === 0;
        renderHandIn(state.handIn || []);
        if (!typingIn('questions')) renderQuestions(state.questions, $('questions'));
        renderBoard(state.taskList);
      } else if (r.name === 'page') {
        renderPage(r.key, res[2], r.arg);
      } else if (r.name === 'doc') {
        // drawn again only when another report, or other text, is shown: the 3 second refresh must not reset the reader's scroll
        var dkey = r.id + '/' + r.doc + '/' + (res[3] && res[3].ok ? 'shown' : String(res[3] && res[3].reason));
        if (dkey !== shownDoc) { shownDoc = dkey; renderDoc($('doc'), res[3], r); }
      } else if (r.name === 'item') {
        // renderItem keeps an open rename form in place and redraws the rest; Save, Cancel, Escape or showing another task end the form
        if (!typingIn('item-asks') && !typingIn('item-body')) renderItem($('item'), res[1], state.questions.filter(function (a) { return a.taskId === r.id; }));
        renderMedia($('item-media'), r.id, res[1].media);
      } else {
        renderConversation(state);
      }
      $('status').textContent = T('Connected');
      $('status').className = 'ok';
    }, function (e) {
      if (ticket !== seq) return;
      $('status').textContent = e.message;
      $('status').className = 'bad';
      if (/Unauthorized|bearer token/.test(e.message)) {
        var forget = forgetOnUnauthorized;
        forgetOnUnauthorized = false;
        signOut(T('The token was not accepted.'), forget);
      }
    }).catch(function (e) {
      // a page that failed to draw: say so instead of keeping "Connected"
      if (ticket !== seq) return;
      $('status').textContent = e.message;
      $('status').className = 'bad';
    });
  }

  function loop() {
    clearTimeout(timer);
    if (!core) return;
    // Every 3 seconds while answers change; slower while nothing does (every query answered 304), back to 3 seconds at the first touch or key.
    var wait = idleRounds < 5 ? 3000 : idleRounds < 15 ? 6000 : 12000;
    timer = setTimeout(function () {
      var hidden = document.hidden;
      (hidden ? Promise.resolve() : refresh()).then(function () {
        // a hidden round, a failed round or a changed answer does not count as idle
        var failed = $('status').className === 'bad';
        idleRounds = !hidden && core && !core.takeChanged() && !failed ? idleRounds + 1 : hidden ? idleRounds : 0;
        loop();
      }, loop);
    }, wait);
  }
  var idleRounds = 0;
  /** A touch, a key, a page change or a return to the tab: back to the 3 second rhythm, and the wait that is running is not kept at its slow length. */
  function wake(refreshNow) {
    var was = idleRounds; idleRounds = 0;
    if (!core) return;
    if (refreshNow) { clearTimeout(timer); refresh().then(loop, loop); } else if (was >= 5) loop();
  }
  ['pointerdown', 'keydown', 'hashchange'].forEach(function (n) { window.addEventListener(n, function () { wake(false); }); });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) wake(true); });

  function signIn(token) {
    forgetOnUnauthorized = arguments.length > 1 && arguments[1] === true;
    core = makeCore({ fetch: function (p, i) { return root.fetch(p, i); }, token: token, major: root.KIM_LEDGER_MAJOR, sessionsMajor: root.KIM_SESSIONS_MAJOR, majors: root.KIM_MAJORS, now: Date.now, random: Math.random });
    $('login').hidden = true;
    $('app').hidden = false;
    refresh().then(loop, loop);
  }
  function signOut(message, forgetToken) {
    core = null;
    resetBoardOwner();
    root.KimPages.resetRoadmapCache(); // the report and roadmap answers of the last account go too
    shownItem = null;
    shownDoc = null; docCache = null; $('doc').textContent = '';
    clearMedia(); // the players of the last account go too // the text of the last account's report goes too
    clearTimeout(timer);
    if (forgetToken === true) store.del('kim.token');
    $('app').hidden = true;
    $('login').hidden = false;
    $('login-note').textContent = message || '';
  }

  window.addEventListener('hashchange', function () { if (core) { window.scrollTo(0, 0); refresh(); } });
  $('login-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var token = $('token').value.trim();
    if (token === '') return;
    $('token').value = '';
    if ($('remember').checked) store.set('kim.token', token);
    signIn(token, true);
  });
  $('forget').addEventListener('click', function () { signOut(T('Signed out; the token is forgotten on this device.'), true); });

  /** One sentence: a new request (chat) or a comment on the task that is open (item). */
  function wireSend(formId, textId, sendId, noteId, taskOf) {
    $(formId).addEventListener('submit', function (e) {
      e.preventDefault();
      var box = $(textId);
      var text = box.value;
      var n = $(noteId);
      if (!core || text.trim() === '') return;
      $(sendId).disabled = true;
      core.send(text, taskOf()).then(function (r) {
        if (r.ok) { box.value = ''; n.textContent = r.entry === 'inbox' ? T('Sent') : T('Comment added'); n.className = 'note'; } else { n.textContent = r.reason; n.className = 'note bad'; }
      }, function (err) { n.textContent = err.message; n.className = 'note bad'; }).then(function () { $(sendId).disabled = false; return refresh(); });
    });
    $(textId).addEventListener('keydown', function (e) { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $(formId).requestSubmit(); });
  }
  wireSend('send-form', 'text', 'send', 'note', function () { return null; });
  wireSend('comment-form', 'comment-text', 'comment-send', 'comment-note', function () { var r = route(); return r.name === 'item' ? r.id : null; });

  var saved = store.get('kim.token');
  if (saved) signIn(saved, false);
})(typeof window !== 'undefined' ? window : globalThis);
`;

const BODY = `
<header><h1>KimBiseo</h1><nav id="nav" aria-label="Menu"><a id="nav-board" class="navlink on" href="#/board">Task board <span id="nav-badge" class="badge" hidden></span></a><a id="nav-todo" class="navlink" href="#/todo">To do</a><a id="nav-chat" class="navlink" href="#/chat">Chat</a><a id="nav-roadmap" class="navlink" href="#/roadmap">Roadmap</a><a id="nav-report" class="navlink" href="#/report">Report</a><a id="nav-resources" class="navlink" href="#/resources">Resources</a><a id="nav-sessions" class="navlink" href="#/sessions">Sessions</a><a id="nav-dispatcher" class="navlink" href="#/dispatcher">Dispatcher</a><a id="nav-health" class="navlink" href="#/health">Health</a><a id="nav-tokens" class="navlink" href="#/tokens">Tokens</a></nav><div class="row"><span id="status" class="meta" role="status"></span></div></header>
<main>
  <section id="login">
    <h2>Sign in</h2>
    <p class="meta">Enter the access token of this server. It stays in this browser only and is sent only to this server.</p>
    <form id="login-form" autocomplete="off">
      <input id="token" type="password" placeholder="Access token" aria-label="Access token" autocomplete="off">
      <label class="row"><input id="remember" type="checkbox" checked> <span>Remember on this device</span></label>
      <button class="primary" type="submit">Connect</button>
    </form>
    <p id="login-note" class="note bad" role="alert"></p>
  </section>
  <div id="app" hidden>
    <p id="flash" class="note" role="status"></p>
    <section id="view-board">
      <h2>Task board</h2>
      <div id="board-head" class="kw-board-head"></div>
      <h2 id="handin-head" hidden>Ready to hand in</h2>
      <ul id="handin"></ul>
      <h2 id="questions-head" hidden>Questions for you</h2>
      <ul id="questions"></ul>
      <div id="board-controls"></div>
      <div id="board" class="kw-board"></div>
    </section>
    <section id="view-item" hidden>
      <a class="back" href="#/board">Back to the board</a>
      <div id="item"></div>
      <div id="item-media"></div>
      <form id="comment-form">
        <h3>Comment on this task</h3>
        <textarea id="comment-text" aria-label="Comment" placeholder="Say something about this task" maxlength="4000"></textarea>
        <div class="row"><button id="comment-send" class="primary" type="submit">Add comment</button></div>
        <p id="comment-note" class="note" role="status"></p>
      </form>
    </section>
    <section id="view-doc" hidden><div id="doc"></div></section>
    <section id="view-page" hidden><div id="page"></div></section>
    <section id="view-chat" hidden>
      <h2>Chat</h2>
      <ul id="log"></ul>
      <form id="send-form">
        <textarea id="text" aria-label="New request" placeholder="What do you want done?" maxlength="4000"></textarea>
        <div class="row"><button id="send" class="primary" type="submit">Send</button></div>
        <p id="note" class="note" role="status"></p>
      </form>
    </section>
    <div class="row"><button id="forget" type="button">Sign out</button></div>
  </div>
</main>`;

/** The page, with the contract major of the ledger put in and the nonce of this response on its inline style and script. */
export function chatPageHtml(nonce: string, ledgerMajor: number, sessionsMajor = 0, strings: Record<string, string> = {}, majors: Record<string, number> = {}): string {
  // The strings go in as JSON inside a script: no angle bracket and no line separator may end it early.
  const json = JSON.stringify(strings).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>KimBiseo</title>
<script nonce="${nonce}">${THEME_SCRIPT}</script><style nonce="${nonce}">${PAGE_STYLE}</style></head><body>${BODY}
<script nonce="${nonce}">window.KIM_LEDGER_MAJOR = ${Number(ledgerMajor)};window.KIM_SESSIONS_MAJOR = ${Number(sessionsMajor)};window.KIM_MAJORS = ${JSON.stringify(Object.fromEntries(Object.entries(majors).filter((e) => Number.isInteger(e[1]))))};window.KIM_STRINGS = ${json};</script>
<script nonce="${nonce}">${WIDGETS_SCRIPT}</script>
<script nonce="${nonce}">${BOARD_LOGIC_SCRIPT}</script>
<script nonce="${nonce}">${PAGES_LOGIC_SCRIPT}</script>
<script nonce="${nonce}">${TODO_LOGIC_SCRIPT}</script>
<script nonce="${nonce}">${REPORT_LOGIC_SCRIPT}</script>
<script nonce="${nonce}">${MARKDOWN_SCRIPT}</script>
<script nonce="${nonce}">${CHAT_SCRIPT}</script></body></html>`;
}

/** The contract majors of the modules the module pages read. */
function pageMajors(major: (m: string) => number | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  for (const m of ['dispatcher', 'tokens', 'resources', 'server', 'health']) {
    const v = major(m);
    if (v !== undefined) out[m] = v;
  }
  return out;
}

/** What the server gives the http transport: the page at `/`. `strings` is read for each request (the translation file of the config folder), so an edit shows at the next load. */
export function chatPagesFor(strings: () => Record<string, string>): Record<string, HttpPage> {
  return { '/': { contentType: 'text/html; charset=utf-8', body: (ctx) => chatPageHtml(ctx.nonce, ctx.contractMajor('ledger') ?? 1, ctx.contractMajor('sessions') ?? 0, strings(), pageMajors(ctx.contractMajor)) } };
}

export const chatPages: Record<string, HttpPage> = {
  '/': { contentType: 'text/html; charset=utf-8', body: (ctx) => chatPageHtml(ctx.nonce, ctx.contractMajor('ledger') ?? 1, ctx.contractMajor('sessions') ?? 0) },
};
