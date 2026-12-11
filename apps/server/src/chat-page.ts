import type { HttpPage } from '@kimbiseo/contracts';

// CH3: the minimal chat page of the http entrance. One page with its style and script inline (no external script, font, image or request); it asks for the
// token, keeps it in this browser only, and talks to the same ledger calls as `kim chat` (`addInbox`, `addThread`, `asks`, `transition`, `recentExchanges`,
// `find`): there is no web-only function. Everything the user or the ledger wrote is put on the page with `textContent`, never as HTML.

/** The script. `KimChat.makeCore` holds all the calls (no DOM), so a test can run it against a real server; the rest wires the page. */
export const CHAT_SCRIPT = `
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

  function makeCore(env) {
    async function callMod(mod, major, op, req) {
      var res = await env.fetch('/api/' + mod + '/v' + major + '/' + op, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + env.token, 'content-type': 'application/json' },
        body: JSON.stringify(req || {}),
      });
      var msg = null;
      try { msg = await res.json(); } catch (e) { msg = null; }
      if (res.ok && msg && msg.ok) return msg.res;
      throw new Error((msg && msg.error && msg.error.message) || ('the server answered ' + res.status));
    }
    function call(op, req) { return callMod('ledger', env.major, op, req); }
    /** The runs of a task (the result summary lives there). The page works without it when the sessions major is not given. */
    async function runsOf(taskId) {
      if (!env.sessionsMajor) return [];
      try { return await callMod('sessions', env.sessionsMajor, 'byTask', { taskId: taskId }); } catch (e) { return []; }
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

    /** The answer a pressed option or typed words stand for (as in the command line). */
    function answerFor(ask, typed, reason) {
      var text = String(typed).trim();
      if (text === '') return { ok: false, reason: 'an answer is empty' };
      if (ask.options.length === 0) return { ok: true, answer: { text: text } };
      var n = /^\\d+$/.test(text) ? Number(text) : 0;
      var choice = n >= 1 && n <= ask.options.length ? ask.options[n - 1] : ask.options.filter(function (o) { return o.toLowerCase() === text.toLowerCase(); })[0];
      if (choice === undefined) return { ok: false, reason: 'pick one of the options' };
      var why = reason === undefined ? '' : String(reason).trim();
      return { ok: true, answer: why !== '' ? { choice: choice, text: why } : { choice: choice } };
    }

    /** One V14 answer. The command id is the question (the same as the command line), so a second press or the same answer from the terminal writes nothing. */
    async function answer(ask, typed, reason) {
      var a = answerFor(ask, typed, reason);
      if (!a.ok) return a.reason;
      if (ask.taskId === null) return 'this question belongs to a milestone and cannot be answered here';
      var task = await call('get', { id: ask.taskId });
      if (!task) return 'no such task ' + ref(ask.taskId);
      var r = await call('transition', { commandId: 'chat-answer:' + ask.id, taskId: ask.taskId, event: 'answer', rev: task.rev, actor: AUTHOR, evidence: { askId: ask.id, answer: a.answer, answeredBy: AUTHOR } });
      if (!r.ok) return 'the answer was refused: ' + r.reason;
      var stored = (await call('asks', { taskId: ask.taskId, limit: 200 })).filter(function (x) { return x.id === ask.id; })[0];
      if (stored && stored.status === 'answered' && JSON.stringify(stored.answer) !== JSON.stringify(a.answer)) return 'already answered: ' + JSON.stringify(stored.answer) + ' stands; this answer was not recorded';
      return 'answered: task ' + ref(r.taskId) + ' is now ' + r.state;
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
      var out = { id: ask.id, taskId: ask.taskId, kind: ask.kind, question: ask.question, options: ask.options, recommend: ask.recommend, subject: ask.subject, createdAt: ask.createdAt, title: task ? task.title : null, project: task ? task.project : null, state: task ? task.state : null, summary: null, artifacts: [] };
      if (ask.kind === 'result_review') {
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
      var all = await Promise.all([call('get', { id: taskId }), call('asks', { taskId: taskId, status: 'open', limit: 20 }), runsOf(taskId), call('thread', { taskId: taskId, limit: 5, order: 'desc' }), call('artifactsList', { taskId: taskId, limit: 200 })]);
      var runs = all[2].slice(-3).reverse().map(function (r) {
        var res = r.result || {};
        return { id: r.id, status: r.status, outcome: r.outcome, summary: cleanSummary(res.summary || null), failure: res.reason ? res.reason + (res.detail ? ': ' + res.detail : '') : null };
      });
      return { task: all[0], asks: all[1], runs: runs, thread: all[3].reverse(), artifacts: all[4].slice(-5).map(function (a) { return { kind: a.kind, path: a.path }; }) };
    }

    /** Everything the page shows: open questions (each with its task and result), the conversation and the tasks in groups (a task that waits for the user's word on a result or a question has its own group). */
    async function load() {
      var results = await Promise.all([
        call('asks', { status: 'open', limit: 200 }),
        call('inbox', { statuses: ['new', 'clarifying'], limit: 50 }),
        call('recentExchanges', { by: AUTHOR, channel: CHANNEL, limit: 20 }),
        call('find', { states: ['running', 'waiting', 'ready', 'backlog', 'held'], limit: 1000 }),
        call('find', { states: ['done'], order: 'updated_desc', limit: 20 }),
        call('submitRequests', { limit: 50 }).catch(function () { return []; }), // a server without the query shows none
      ]);
      var inbox = results[1].filter(function (e) { return isHuman(e.by) && e.channel === CHANNEL; });
      var open = results[0].filter(function (a) { return a.taskId !== null; });
      var review = {}; var asked = {};
      open.forEach(function (a) { if (a.kind === 'result_review') review[a.taskId] = true; else asked[a.taskId] = true; });
      var groups = {};
      GROUPS.forEach(function (g) { groups[g] = []; });
      results[3].concat(results[4]).forEach(function (t) {
        var g = review[t.id] ? 'review' : asked[t.id] ? 'asked' : t.state;
        (groups[g] || (groups[g] = [])).push({ id: t.id, title: t.title, project: t.project, state: t.state, updatedAt: t.updatedAt });
      });
      var questions = await Promise.all(open.map(enrich));
      return { questions: questions, waiting: inbox.map(function (e) { return { id: e.id, text: e.text, status: e.status, reply: e.reply }; }), conversation: results[2], tasks: groups, handIn: results[5] };
    }

    return { call: call, send: send, answer: answer, answerFor: answerFor, load: load, detail: detail, cleanSummary: cleanSummary, MAX_ENTRY_CHARS: MAX_ENTRY_CHARS, STATES: STATES, GROUPS: GROUPS };
  }

  root.KimChat = { makeCore: makeCore, T: T };
  if (typeof document === 'undefined') return;

  // ---- the page ----
  var $ = function (id) { return document.getElementById(id); };
  /** The fixed text of the page, translated once: text nodes and the placeholder, aria-label and title attributes. */
  (function translateStatic() {
    document.title = T(document.title);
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

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function note(text, bad) { var n = $('flash'); n.textContent = text; n.className = bad ? 'note bad' : 'note'; }

  var KIND_LABEL = { result_review: T('Result check'), direction: T('Direction'), decision: T('Decision'), user_action: T('Your action'), spec_gap: T('Specification gap') };
  var STATE_LABEL = { review: T('Result waiting for review'), asked: T('Waiting for your answer'), running: T('Running'), waiting: T('Waiting'), ready: T('Next'), backlog: T('Backlog'), held: T('Held'), done: T('Done') };
  var drafts = {}; // what the user typed (or opened) on a question card, kept across the refresh that redraws the cards
  function lines(text, n) { var l = String(text).split(/\\r?\\n/).filter(function (x) { return x.trim() !== ''; }); return l.slice(0, n).join('\\n') + (l.length > n ? '\\n...' : ''); }

  function renderQuestions(list, box) {
    box.textContent = '';
    list.forEach(function (ask) {
      var card = el('li', 'card');
      var review = ask.kind === 'result_review';
      card.appendChild(el('p', 'meta', (KIND_LABEL[ask.kind] || ask.kind) + (ask.project ? ' · ' + ask.project : '')));
      card.appendChild(el('p', 'q', ask.title || T('Task {id}', { id: ref(ask.taskId) })));
      if (review) {
        card.appendChild(el('p', '', ask.summary ? lines(ask.summary, 6) : T('There is no result summary. Open the task for details.')));
        if (ask.artifacts.length > 0) card.appendChild(el('p', 'meta', T('Files: ') + ask.artifacts.slice(0, 3).map(function (a) { return a.path; }).join(', ')));
      } else {
        card.appendChild(el('p', '', ask.question));
      }
      var actions = el('div', 'actions');
      var lock = function () { Array.prototype.forEach.call(card.querySelectorAll('button'), function (b) { b.disabled = true; }); };
      var press = function (typed, reason) {
        lock();
        core.answer(ask, typed, reason).then(function (m) { note(m, /refused|already|pick|empty|no such|cannot/.test(m)); refresh(); }, function (e) { note(e.message, true); refresh(); });
      };
      if (review) {
        var ok = el('button', 'primary', T('Accept')); ok.type = 'button';
        ok.addEventListener('click', function () { press('approve'); });
        var dr = drafts[ask.id] || (drafts[ask.id] = { open: false, text: '' });
        var why = el('textarea'); why.hidden = !dr.open; why.value = dr.text; why.addEventListener('input', function () { dr.text = why.value; }); why.placeholder = T('Say what must change'); why.setAttribute('aria-label', T('Reason for the change request'));
        var ch = el('button', '', dr.open ? T('Send change request') : T('Request changes')); ch.type = 'button';
        ch.addEventListener('click', function () {
          if (why.hidden) { why.hidden = false; dr.open = true; why.focus(); ch.textContent = T('Send change request'); return; }
          press('changes', why.value);
        });
        actions.appendChild(ok); actions.appendChild(ch);
        card.appendChild(actions);
        card.appendChild(why);
        card.appendChild(el('p', 'meta', T('Accept closes the task as done. Request changes sends the task back to work with your text.')));
      } else if (ask.options.length > 0) {
        ask.options.forEach(function (o) {
          var b = el('button', ask.recommend === o ? 'primary' : '', o);
          b.type = 'button';
          b.addEventListener('click', function () { press(o); });
          actions.appendChild(b);
        });
        card.appendChild(actions);
      } else {
        var input = el('input'); input.type = 'text'; input.placeholder = T('Answer'); input.value = (drafts[ask.id] || (drafts[ask.id] = { open: false, text: '' })).text; input.addEventListener('input', function () { drafts[ask.id].text = input.value; }); input.setAttribute('aria-label', 'answer to ' + ask.question);
        var go = el('button', 'primary', T('Reply')); go.type = 'button';
        go.addEventListener('click', function () { if (input.value.trim() !== '') press(input.value); });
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

  var COLS = [
    { key: 'mine', label: T('For you'), groups: ['review', 'asked'], always: true },
    { key: 'ready', label: T('Next'), groups: ['ready'], always: true },
    { key: 'running', label: T('Running'), groups: ['running'], always: true },
    { key: 'waiting', label: T('Waiting'), groups: ['waiting'], always: true },
    { key: 'held', label: T('Held'), groups: ['held'], always: true },
    { key: 'backlog', label: T('Backlog'), groups: ['backlog'], always: false },
    { key: 'done', label: T('Done (recent)'), groups: ['done'], always: true }
  ];
  var activeCol = 'mine';

  function when(iso) {
    var t = Date.parse(iso);
    if (!isFinite(t)) return '';
    var m = Math.round((Date.now() - t) / 60000);
    if (m < 1) return T('just now');
    if (m < 60) return T('{n} min ago', { n: m });
    if (m < 1440) return T('{n} h ago', { n: Math.round(m / 60) });
    return T('{n} d ago', { n: Math.round(m / 1440) });
  }

  function renderBoard(groups) {
    var tabs = $('tabs');
    var board = $('board');
    tabs.textContent = '';
    board.textContent = '';
    var shown = COLS.filter(function (c) { return c.always || c.groups.some(function (g) { return (groups[g] || []).length > 0; }); });
    if (!shown.some(function (c) { return c.key === activeCol; })) activeCol = shown[0].key;
    shown.forEach(function (c) {
      var list = [];
      c.groups.forEach(function (g) { (groups[g] || []).forEach(function (t) { list.push({ t: t, g: g }); }); });
      var tab = el('button', c.key === activeCol ? 'tab on' : 'tab', c.label + ' ' + list.length);
      tab.type = 'button';
      tab.addEventListener('click', function () { activeCol = c.key; renderBoard(groups); });
      tabs.appendChild(tab);
      var col = el('section', 'col' + (c.key === 'mine' ? ' mine' : '') + (c.key === activeCol ? ' show' : ''));
      col.appendChild(el('h3', '', c.label + ' (' + list.length + ')'));
      if (list.length === 0) col.appendChild(el('p', 'meta', T('none')));
      list.forEach(function (x) {
        var a = el('a', 'card link');
        a.href = '#/item/' + encodeURIComponent(x.t.id);
        a.appendChild(el('span', 'ct', ref(x.t.id) + ' ' + x.t.title));
        var meta = (x.t.project ? x.t.project + ' · ' : '') + when(x.t.updatedAt);
        a.appendChild(el('span', 'meta', meta));
        if (x.g === 'review') a.appendChild(el('span', 'tag', T('Result waiting for review')));
        if (x.g === 'asked') a.appendChild(el('span', 'tag', T('Waiting for your answer')));
        col.appendChild(a);
      });
      board.appendChild(col);
    });
  }

  function renderItem(box, d, asks) {
    box.textContent = '';
    if (!d.task) { box.appendChild(el('p', 'bad', T('There is no such task.'))); return; }
    var t = d.task;
    var review = asks.some(function (a) { return a.kind === 'result_review'; });
    box.appendChild(el('h2', 'item-title', ref(t.id) + ' ' + t.title));
    box.appendChild(el('p', 'meta', T('State: ') + (review && t.state === 'running' ? STATE_LABEL.review : (STATE_LABEL[t.state] || t.state)) + (t.project ? T(' · project ') + t.project : '') + (typeof t.priority === 'number' ? T(' · priority ') + t.priority : '') + T(' · updated ') + when(t.updatedAt) + ' · ' + ref(t.id)));
    var abox = el('ul', 'asklist'); abox.id = 'item-asks';
    box.appendChild(abox);
    box.appendChild(el('h3', '', T('Recent runs')));
    if (d.runs.length === 0) box.appendChild(el('p', 'meta', T('No run yet.')));
    d.runs.forEach(function (r) {
      var txt = r.failure ? T('Failed: ') + r.failure : r.summary ? r.summary : (r.outcome || r.status);
      var c = el('div', 'card');
      c.appendChild(el('p', 'meta', T('Run ') + r.id.slice(-6) + ' · ' + r.status + (r.outcome ? ' / ' + r.outcome : '')));
      c.appendChild(el('p', '', txt));
      box.appendChild(c);
    });
    if (d.artifacts.length > 0) {
      box.appendChild(el('h3', '', T('Files')));
      d.artifacts.forEach(function (a) { box.appendChild(el('p', 'meta', a.kind + ' · ' + a.path)); });
    }
    box.appendChild(el('h3', '', T('Thread (latest {n})', { n: d.thread.length })));
    if (d.thread.length === 0) box.appendChild(el('p', 'meta', T('No comments.')));
    d.thread.forEach(function (e) {
      var c = el('div', 'card');
      c.appendChild(el('p', 'meta', e.by + ' · ' + when(e.at)));
      c.appendChild(el('p', '', e.text));
      box.appendChild(c);
    });
    renderQuestions(asks, abox);
  }

  function route() {
    var h = location.hash || '#/board';
    var m = /^#\\/item\\/(.+)$/.exec(h);
    if (m) { try { return { name: 'item', id: decodeURIComponent(m[1]) }; } catch (e) { return { name: 'board' }; } }
    return { name: h === '#/chat' ? 'chat' : 'board' };
  }

  function showView(r) {
    ['board', 'item', 'chat'].forEach(function (n) { $('view-' + n).hidden = r.name !== n; });
    $('nav-board').className = r.name === 'chat' ? 'navlink' : 'navlink on';
    $('nav-chat').className = r.name === 'chat' ? 'navlink on' : 'navlink';
  }

  function typingIn(id) {
    var a = document.activeElement;
    return !!(a && (a.tagName === 'TEXTAREA' || a.tagName === 'INPUT') && $(id) && $(id).contains(a));
  }

  var seq = 0; // the newest refresh: an older answer that arrives late is dropped
  var shownItem = null;
  function refresh() {
    if (!core) return Promise.resolve();
    var r = route();
    var ticket = ++seq;
    showView(r);
    if (r.name === 'item' && shownItem !== r.id) {
      shownItem = r.id;
      $('item').textContent = '';
      $('comment-text').value = '';
      $('comment-note').textContent = '';
    }
    var pending = core.load();
    var itemP = r.name === 'item' ? core.detail(r.id).catch(function (e) { if (/Unauthorized|bearer token/.test(e.message)) throw e; return { task: null }; }) : null;
    return Promise.all([pending, itemP]).then(function (res) {
      if (ticket !== seq) return;
      var state = res[0];
      var mine = state.questions.length;
      $('nav-badge').textContent = mine > 0 ? String(mine) : '';
      $('nav-badge').hidden = mine === 0;
      if (r.name === 'board') {
        $('questions-head').hidden = mine === 0;
        renderHandIn(state.handIn || []);
        if (!typingIn('questions')) renderQuestions(state.questions, $('questions'));
        renderBoard(state.tasks);
      } else if (r.name === 'item') {
        if (!typingIn('item-asks')) renderItem($('item'), res[1], state.questions.filter(function (a) { return a.taskId === r.id; }));
      } else {
        renderConversation(state);
      }
      $('status').textContent = T('Connected');
      $('status').className = 'ok';
    }, function (e) {
      if (ticket !== seq) return;
      $('status').textContent = e.message;
      $('status').className = 'bad';
      if (/Unauthorized|bearer token/.test(e.message)) signOut(T('The token was not accepted.'));
    });
  }

  function loop() {
    clearTimeout(timer);
    if (!core) return;
    timer = setTimeout(function () { (document.hidden ? Promise.resolve() : refresh()).then(loop, loop); }, 3000);
  }

  function signIn(token) {
    core = makeCore({ fetch: function (p, i) { return root.fetch(p, i); }, token: token, major: root.KIM_LEDGER_MAJOR, sessionsMajor: root.KIM_SESSIONS_MAJOR, now: Date.now, random: Math.random });
    $('login').hidden = true;
    $('app').hidden = false;
    refresh().then(loop, loop);
  }
  function signOut(message) {
    core = null;
    shownItem = null;
    clearTimeout(timer);
    store.del('kim.token');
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
    signIn(token);
  });
  $('forget').addEventListener('click', function () { signOut(T('Signed out; the token is forgotten on this device.')); });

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
  if (saved) signIn(saved);
})(typeof window !== 'undefined' ? window : globalThis);
`;

const STYLE = `
:root { color-scheme: light dark; --bg: #fff; --fg: #1b1f24; --muted: #5b6573; --card: #f3f5f8; --line: #d5dae1; --accent: #1f5fd1; --accent-fg: #fff; --bad: #b3261e; --ok: #1a7f37; }
@media (prefers-color-scheme: dark) { :root { --bg: #14171b; --fg: #e6e9ee; --muted: #9aa5b4; --card: #1e2329; --line: #333b45; --accent: #6fa0f5; --accent-fg: #0b1220; --bad: #ff8a80; --ok: #6fd08c; } }
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--fg); font: 16px/1.45 system-ui, sans-serif; overflow-x: hidden; }
main, header { max-width: 72rem; margin: 0 auto; padding: 0 16px; }
header { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-top: 12px; padding-bottom: 8px; }
h1 { font-size: 1.1rem; margin: 0; }
h2 { font-size: 1rem; margin: 20px 0 8px; }
h3 { font-size: .9rem; margin: 12px 0 4px; color: var(--muted); }
ul { list-style: none; margin: 0; padding: 0; }
p { margin: 0 0 4px; overflow-wrap: anywhere; white-space: pre-line; }
.meta { color: var(--muted); font-size: .85rem; }
.card, .turn { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 10px 12px; margin-bottom: 8px; overflow-wrap: anywhere; }
.me { font-weight: 600; }
.bot { color: var(--accent); }
.q { font-weight: 600; }
.actions { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
button, input, textarea, select { font: inherit; color: inherit; max-width: 100%; }
button { min-height: 44px; padding: 8px 14px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); cursor: pointer; overflow-wrap: anywhere; }
button.primary { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
button:disabled { opacity: .5; cursor: default; }
input[type=text], input[type=password], textarea { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); }
textarea { min-height: 5.5rem; resize: vertical; }
form { display: grid; gap: 8px; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.note { min-height: 1.4em; font-size: .9rem; }
.note.bad, .bad { color: var(--bad); }
.ok { color: var(--ok); }
[hidden] { display: none !important; }
nav { display: flex; gap: 4px; align-items: center; overflow-x: auto; white-space: nowrap; }
.navlink { padding: 8px 12px; border-radius: 8px; color: var(--fg); text-decoration: none; min-height: 40px; display: inline-flex; align-items: center; gap: 6px; }
.navlink.on { background: var(--accent); color: var(--accent-fg); }
.badge { background: var(--bad); color: #fff; border-radius: 999px; padding: 0 7px; font-size: .75rem; }
.board { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 8px; align-items: start; }
.col { background: var(--card); border: 1px solid var(--line); border-radius: 10px; padding: 8px; min-width: 0; }
.col.mine { border: 2px solid var(--accent); }
.col h3 { margin: 0 0 6px; }
.card.link { display: block; text-decoration: none; color: inherit; background: var(--bg); padding: 8px 10px; margin-bottom: 6px; }
.card.link .ct { display: block; font-weight: 600; overflow-wrap: anywhere; }
.card.link .meta { display: block; }
.tag { display: inline-block; font-size: .72rem; border: 1px solid var(--accent); color: var(--accent); border-radius: 6px; padding: 0 6px; margin-top: 2px; }
.tabs { display: none; gap: 6px; overflow-x: auto; margin: 8px 0; }
.tab { white-space: nowrap; min-height: 40px; }
.tab.on { background: var(--accent); color: var(--accent-fg); border-color: var(--accent); }
.item-title { margin-top: 8px; }
.back { display: inline-block; margin-top: 8px; color: var(--accent); }
@media (max-width: 700px) { .board { grid-template-columns: 1fr; } .col { display: none; } .col.show { display: block; } .tabs { display: flex; } }

`;

const BODY = `
<header><h1>KimBiseo</h1><nav id="nav" aria-label="Menu"><a id="nav-board" class="navlink on" href="#/board">Task board <span id="nav-badge" class="badge" hidden></span></a><a id="nav-chat" class="navlink" href="#/chat">Chat</a></nav><div class="row"><span id="status" class="meta" role="status"></span></div></header>
<main>
  <section id="login">
    <h2>Sign in</h2>
    <p class="meta">Enter the access token of this server. It stays in this browser only and is sent only to this server.</p>
    <form id="login-form" autocomplete="off">
      <input id="token" type="password" placeholder="Access token" aria-label="Access token" autocomplete="off">
      <label class="row"><input id="remember" type="checkbox"> <span>Remember on this device</span></label>
      <button class="primary" type="submit">Connect</button>
    </form>
    <p id="login-note" class="note bad" role="alert"></p>
  </section>
  <div id="app" hidden>
    <p id="flash" class="note" role="status"></p>
    <section id="view-board">
      <h2 id="handin-head" hidden>Ready to hand in</h2>
      <ul id="handin"></ul>
      <h2 id="questions-head" hidden>Questions for you</h2>
      <ul id="questions"></ul>
      <h2>Task board</h2>
      <div id="tabs" class="tabs"></div>
      <div id="board" class="board"></div>
    </section>
    <section id="view-item" hidden>
      <a class="back" href="#/board">Back to the board</a>
      <div id="item"></div>
      <form id="comment-form">
        <h3>Comment on this task</h3>
        <textarea id="comment-text" aria-label="Comment" placeholder="Say something about this task" maxlength="4000"></textarea>
        <div class="row"><button id="comment-send" class="primary" type="submit">Add comment</button></div>
        <p id="comment-note" class="note" role="status"></p>
      </form>
    </section>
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
export function chatPageHtml(nonce: string, ledgerMajor: number, sessionsMajor = 0, strings: Record<string, string> = {}): string {
  // The strings go in as JSON inside a script: no angle bracket and no line separator may end it early.
  const json = JSON.stringify(strings).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>KimBiseo</title>
<style nonce="${nonce}">${STYLE}</style></head><body>${BODY}
<script nonce="${nonce}">window.KIM_LEDGER_MAJOR = ${Number(ledgerMajor)};window.KIM_SESSIONS_MAJOR = ${Number(sessionsMajor)};window.KIM_STRINGS = ${json};</script>
<script nonce="${nonce}">${CHAT_SCRIPT}</script></body></html>`;
}

/** What the server gives the http transport: the page at `/`. `strings` is read for each request (the translation file of the config folder), so an edit shows at the next load. */
export function chatPagesFor(strings: () => Record<string, string>): Record<string, HttpPage> {
  return { '/': { contentType: 'text/html; charset=utf-8', body: (ctx) => chatPageHtml(ctx.nonce, ctx.contractMajor('ledger') ?? 1, ctx.contractMajor('sessions') ?? 0, strings()) } };
}

export const chatPages: Record<string, HttpPage> = {
  '/': { contentType: 'text/html; charset=utf-8', body: (ctx) => chatPageHtml(ctx.nonce, ctx.contractMajor('ledger') ?? 1, ctx.contractMajor('sessions') ?? 0) },
};
