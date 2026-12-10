import type { HttpPage } from '@kimbiseo/contracts';

// CH3: the minimal chat page of the http entrance. One page with its style and script inline (no external script, font, image or request); it asks for the
// token, keeps it in this browser only, and talks to the same ledger calls as `kim chat` (`addInbox`, `addThread`, `asks`, `transition`, `recentExchanges`,
// `find`): there is no web-only function. Everything the user or the ledger wrote is put on the page with `textContent`, never as HTML.

/** The script. `KimChat.makeCore` holds all the calls (no DOM), so a test can run it against a real server; the rest wires the page. */
export const CHAT_SCRIPT = `
(function (root) {
  'use strict';
  var AUTHOR = 'user';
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
      if (!task) return 'no such task ' + ask.taskId;
      var r = await call('transition', { commandId: 'chat-answer:' + ask.id, taskId: ask.taskId, event: 'answer', rev: task.rev, actor: AUTHOR, evidence: { askId: ask.id, answer: a.answer, answeredBy: AUTHOR } });
      if (!r.ok) return 'the answer was refused: ' + r.reason;
      var stored = (await call('asks', { taskId: ask.taskId, limit: 200 })).filter(function (x) { return x.id === ask.id; })[0];
      if (stored && stored.status === 'answered' && JSON.stringify(stored.answer) !== JSON.stringify(a.answer)) return 'already answered: ' + JSON.stringify(stored.answer) + ' stands; this answer was not recorded';
      return 'answered: task ' + r.taskId + ' is now ' + r.state;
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
        out.summary = run && run.result && run.result.summary ? String(run.result.summary) : null;
        out.artifacts = all[1].filter(function (a) { return !runId || a.runId === runId || a.runId === null; }).slice(-5).map(function (a) { return { kind: a.kind, path: a.path }; });
      }
      return out;
    }

    /** One task opened up: its state, open questions, the last runs with their result, the last thread lines and its files. */
    async function detail(taskId) {
      var all = await Promise.all([call('get', { id: taskId }), call('asks', { taskId: taskId, status: 'open', limit: 20 }), runsOf(taskId), call('thread', { taskId: taskId, limit: 5, order: 'desc' }), call('artifactsList', { taskId: taskId, limit: 200 })]);
      var runs = all[2].slice(-3).reverse().map(function (r) {
        var res = r.result || {};
        return { id: r.id, status: r.status, outcome: r.outcome, summary: res.summary || null, failure: res.reason ? res.reason + (res.detail ? ': ' + res.detail : '') : null };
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
        call('find', { states: ['done'], limit: 1000 }),
      ]);
      var inbox = results[1].filter(function (e) { return e.by === AUTHOR && e.channel === CHANNEL; });
      var open = results[0].filter(function (a) { return a.taskId !== null; });
      var review = {}; var asked = {};
      open.forEach(function (a) { if (a.kind === 'result_review') review[a.taskId] = true; else asked[a.taskId] = true; });
      var groups = {};
      GROUPS.forEach(function (g) { groups[g] = []; });
      results[3].concat(results[4].slice(-20)).forEach(function (t) {
        var g = review[t.id] ? 'review' : asked[t.id] ? 'asked' : t.state;
        (groups[g] || (groups[g] = [])).push({ id: t.id, title: t.title, project: t.project, state: t.state, updatedAt: t.updatedAt });
      });
      var questions = await Promise.all(open.map(enrich));
      return { questions: questions, waiting: inbox.map(function (e) { return { id: e.id, text: e.text, status: e.status, reply: e.reply }; }), conversation: results[2], tasks: groups };
    }

    return { call: call, send: send, answer: answer, answerFor: answerFor, load: load, detail: detail, MAX_ENTRY_CHARS: MAX_ENTRY_CHARS, STATES: STATES, GROUPS: GROUPS };
  }

  root.KimChat = { makeCore: makeCore };
  if (typeof document === 'undefined') return;

  // ---- the page ----
  var $ = function (id) { return document.getElementById(id); };
  var store = {
    get: function (k) { try { return root.localStorage.getItem(k); } catch (e) { return null; } },
    set: function (k, v) { try { root.localStorage.setItem(k, v); } catch (e) { /* the page works without it */ } },
    del: function (k) { try { root.localStorage.removeItem(k); } catch (e) { /* nothing to remove */ } },
  };
  var core = null;
  var chosenTask = null;
  var timer = null;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined) n.textContent = text;
    return n;
  }
  function note(text, bad) { var n = $('note'); n.textContent = text; n.className = bad ? 'note bad' : 'note'; }

  var KIND_LABEL = { result_review: '결과 확인', direction: '방향 결정', decision: '결정', user_action: '직접 할 일', spec_gap: '명세 보강' };
  var STATE_LABEL = { review: '결과 검토 대기', asked: '답변 대기', running: '진행 중', waiting: '대기', ready: '다음', backlog: '백로그', held: '보류', done: '완료' };
  var COLLAPSED = { backlog: true, held: true, done: true };
  var expanded = {};
  var details = {};
  var drafts = {}; // what the user typed (or opened) on a question card, kept across the refresh that redraws the cards
  function lines(text, n) { var l = String(text).split(/\\r?\\n/).filter(function (x) { return x.trim() !== ''; }); return l.slice(0, n).join('\\n') + (l.length > n ? '\\n...' : ''); }

  function renderQuestions(list) {
    var box = $('questions');
    box.textContent = '';
    $('questions-head').hidden = list.length === 0;
    list.forEach(function (ask) {
      var card = el('li', 'card');
      var review = ask.kind === 'result_review';
      card.appendChild(el('p', 'meta', (KIND_LABEL[ask.kind] || ask.kind) + (ask.project ? ' · ' + ask.project : '')));
      card.appendChild(el('p', 'q', ask.title || ('일감 ' + ask.taskId)));
      if (review) {
        card.appendChild(el('p', '', ask.summary ? lines(ask.summary, 6) : '결과 요약이 없습니다. 일감을 눌러 상세를 보세요.'));
        if (ask.artifacts.length > 0) card.appendChild(el('p', 'meta', '파일: ' + ask.artifacts.slice(0, 3).map(function (a) { return a.path; }).join(', ')));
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
        var ok = el('button', 'primary', '수락'); ok.type = 'button';
        ok.addEventListener('click', function () { press('approve'); });
        var dr = drafts[ask.id] || (drafts[ask.id] = { open: false, text: '' });
        var why = el('textarea'); why.hidden = !dr.open; why.value = dr.text; why.addEventListener('input', function () { dr.text = why.value; }); why.placeholder = '무엇을 고쳐야 하는지 적어 주세요'; why.setAttribute('aria-label', '수정 요청 이유');
        var ch = el('button', '', dr.open ? '수정 요청 보내기' : '수정 요청'); ch.type = 'button';
        ch.addEventListener('click', function () {
          if (why.hidden) { why.hidden = false; dr.open = true; why.focus(); ch.textContent = '수정 요청 보내기'; return; }
          press('changes', why.value);
        });
        actions.appendChild(ok); actions.appendChild(ch);
        card.appendChild(actions);
        card.appendChild(why);
        card.appendChild(el('p', 'meta', '수락: 일감을 완료로 닫습니다. 수정 요청: 적은 내용으로 일감을 다시 작업합니다.'));
      } else if (ask.options.length > 0) {
        ask.options.forEach(function (o) {
          var b = el('button', ask.recommend === o ? 'primary' : '', o);
          b.type = 'button';
          b.addEventListener('click', function () { press(o); });
          actions.appendChild(b);
        });
        card.appendChild(actions);
      } else {
        var input = el('input'); input.type = 'text'; input.placeholder = '답변'; input.value = (drafts[ask.id] || (drafts[ask.id] = { open: false, text: '' })).text; input.addEventListener('input', function () { drafts[ask.id].text = input.value; }); input.setAttribute('aria-label', 'answer to ' + ask.question);
        var go = el('button', 'primary', '답하기'); go.type = 'button';
        go.addEventListener('click', function () { if (input.value.trim() !== '') press(input.value); });
        actions.appendChild(input); actions.appendChild(go);
        card.appendChild(actions);
      }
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
      if (o.taskId) item.appendChild(el('p', 'meta', (o.status === 'created' ? '일감 생성' : o.status === 'routed' ? '일감에 추가' : '버림') + ': ' + o.taskId));
      else if (o.reason) item.appendChild(el('p', 'meta', '버림: ' + o.reason));
      box.appendChild(item);
    });
    state.waiting.forEach(function (w) {
      var item = el('li', 'turn');
      item.appendChild(el('p', 'me', w.text));
      item.appendChild(el('p', w.reply ? 'bot' : 'meta', w.reply ? w.reply : '비서가 읽는 중'));
      box.appendChild(item);
    });
    if (box.lastChild) box.lastChild.scrollIntoView({ block: 'nearest' });
  }

  function renderDetail(box, d) {
    box.textContent = '';
    if (!d) { box.appendChild(el('p', 'meta', '불러오는 중...')); return; }
    box.appendChild(el('p', 'meta', '상태: ' + (STATE_LABEL[d.task.state] || d.task.state) + (d.task.project ? ' · ' + d.task.project : '') + ' · ' + d.task.id));
    d.asks.forEach(function (a) { box.appendChild(el('p', 'q', '열린 질문: ' + a.question)); });
    d.runs.forEach(function (r) {
      var t = r.failure ? '실패: ' + r.failure : r.summary ? lines(r.summary, 6) : (r.outcome || r.status);
      box.appendChild(el('p', '', '실행 ' + r.id.slice(-6) + ' (' + r.status + '): ' + t));
    });
    if (d.artifacts.length > 0) box.appendChild(el('p', 'meta', '파일: ' + d.artifacts.map(function (a) { return a.path; }).join(', ')));
    d.thread.forEach(function (e) { box.appendChild(el('p', 'meta', e.by + ': ' + lines(e.text, 2))); });
    if (d.runs.length === 0 && d.thread.length === 0 && d.asks.length === 0) box.appendChild(el('p', 'meta', '아직 기록이 없습니다.'));
  }

  function loadDetail(id, box) {
    core.detail(id).then(function (d) { details[id] = d; renderDetail(box, d); }, function (e) { box.textContent = ''; box.appendChild(el('p', 'bad', e.message)); });
  }

  function renderTasks(groups) {
    var box = $('tasks');
    box.textContent = '';
    core.GROUPS.forEach(function (g) {
      var list = groups[g] || [];
      if (list.length === 0) return;
      var sec = el('li', 'group');
      var wrap = COLLAPSED[g] ? el('details') : el('div');
      var head = el(COLLAPSED[g] ? 'summary' : 'h3', '', (STATE_LABEL[g] || g) + ' (' + list.length + ')');
      wrap.appendChild(head);
      var ul = el('ul', 'tasklist');
      list.forEach(function (t) {
        var row = el('li');
        var line = el('div', 'row');
        var b = el('button', expanded[t.id] ? 'task open' : 'task', t.title);
        b.type = 'button';
        b.title = t.id;
        var body = el('div', 'detail');
        body.id = 'detail-' + t.id;
        body.hidden = !expanded[t.id];
        if (expanded[t.id]) renderDetail(body, details[t.id] || null);
        b.addEventListener('click', function () {
          expanded[t.id] = !expanded[t.id];
          body.hidden = !expanded[t.id];
          b.className = expanded[t.id] ? 'task open' : 'task';
          if (expanded[t.id]) { renderDetail(body, details[t.id] || null); loadDetail(t.id, body); }
        });
        var c = el('button', chosenTask === t.id ? 'pick chosen' : 'pick', chosenTask === t.id ? '댓글 대상 해제' : '댓글 달기');
        c.type = 'button';
        c.addEventListener('click', function () { chosenTask = chosenTask === t.id ? null : t.id; showTarget(); renderTasks(groups); });
        line.appendChild(b); line.appendChild(c);
        row.appendChild(line);
        row.appendChild(body);
        ul.appendChild(row);
        if (expanded[t.id]) loadDetail(t.id, body);
      });
      wrap.appendChild(ul);
      sec.appendChild(wrap);
      box.appendChild(sec);
    });
    if (!box.firstChild) box.appendChild(el('li', 'meta', '일감이 아직 없습니다'));
  }

  function showTarget() {
    $('target').textContent = chosenTask ? '일감 ' + chosenTask + ' 에 댓글 (해제하면 새 요청)' : '새 요청';
  }

  function refresh() {
    if (!core) return Promise.resolve();
    return core.load().then(function (state) {
      var active = document.activeElement;
      var typing = active && (active.tagName === 'TEXTAREA' || active.tagName === 'INPUT') && $('questions').contains(active);
      if (!typing) renderQuestions(state.questions); // never redraw a card while its text box is being typed in
      renderConversation(state);
      renderTasks(state.tasks);
      $('status').textContent = 'connected';
      $('status').className = 'ok';
    }, function (e) {
      $('status').textContent = e.message;
      $('status').className = 'bad';
      if (/Unauthorized|bearer token/.test(e.message)) signOut('토큰이 받아들여지지 않았습니다.');
    });
  }

  function loop() {
    clearTimeout(timer);
    if (!core) return;
    timer = setTimeout(function () { (document.hidden ? Promise.resolve() : refresh()).then(loop); }, 3000);
  }

  function signIn(token) {
    core = makeCore({ fetch: function (p, i) { return root.fetch(p, i); }, token: token, major: root.KIM_LEDGER_MAJOR, sessionsMajor: root.KIM_SESSIONS_MAJOR, now: Date.now, random: Math.random });
    $('login').hidden = true;
    $('app').hidden = false;
    showTarget();
    refresh().then(loop);
  }
  function signOut(message) {
    core = null;
    clearTimeout(timer);
    store.del('kim.token');
    $('app').hidden = true;
    $('login').hidden = false;
    $('login-note').textContent = message || '';
  }

  $('login-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var token = $('token').value.trim();
    if (token === '') return;
    $('token').value = '';
    if ($('remember').checked) store.set('kim.token', token);
    signIn(token);
  });
  $('forget').addEventListener('click', function () { signOut('로그아웃했고 이 기기의 토큰을 지웠습니다.'); });
  $('send-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var box = $('text');
    var text = box.value;
    if (!core || text.trim() === '') return;
    $('send').disabled = true;
    core.send(text, chosenTask).then(function (r) {
      if (r.ok) { box.value = ''; note(r.entry === 'inbox' ? '보냈습니다' : '댓글로 보냈습니다: ' + r.taskId, false); } else note(r.reason, true);
    }, function (err) { note(err.message, true); }).then(function () { $('send').disabled = false; return refresh(); });
  });
  $('text').addEventListener('keydown', function (e) { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('send-form').requestSubmit(); });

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
main, header { max-width: 40rem; margin: 0 auto; padding: 0 16px; }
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
button.task { width: 100%; text-align: left; margin-bottom: 4px; min-height: 40px; }
button.task { flex: 1 1 12rem; }
button.task.open { border-color: var(--accent); }
button.pick { min-height: 40px; font-size: .85rem; }
button.pick.chosen { border-color: var(--accent); outline: 2px solid var(--accent); }
.detail { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 8px 10px; margin: 0 0 8px; }
summary { cursor: pointer; padding: 8px 0; color: var(--muted); font-size: .9rem; }
input[type=text], input[type=password], textarea { width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid var(--line); background: var(--bg); }
textarea { min-height: 5.5rem; resize: vertical; }
form { display: grid; gap: 8px; }
.row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
.note { min-height: 1.4em; font-size: .9rem; }
.note.bad, .bad { color: var(--bad); }
.ok { color: var(--ok); }
[hidden] { display: none !important; }
`;

const BODY = `
<header><h1>KimBiseo</h1><div class="row"><span id="status" class="meta" role="status"></span></div></header>
<main>
  <section id="login">
    <h2>로그인</h2>
    <p class="meta">이 서버의 접속 토큰을 입력하세요. 이 브라우저에만 저장되고 이 서버로만 전송됩니다.</p>
    <form id="login-form" autocomplete="off">
      <input id="token" type="password" placeholder="접속 토큰" aria-label="접속 토큰" autocomplete="off">
      <label class="row"><input id="remember" type="checkbox"> <span>이 기기에 기억</span></label>
      <button class="primary" type="submit">연결</button>
    </form>
    <p id="login-note" class="note bad" role="alert"></p>
  </section>
  <div id="app" hidden>
    <h2 id="questions-head" hidden>의장님 차례: 답을 기다리는 질문</h2>
    <ul id="questions"></ul>
    <h2>대화</h2>
    <ul id="log"></ul>
    <form id="send-form">
      <p class="meta">보내는 곳: <span id="target"></span></p>
      <textarea id="text" aria-label="your sentence" placeholder="무엇을 할까요?" maxlength="4000"></textarea>
      <div class="row"><button id="send" class="primary" type="submit">보내기</button><button id="forget" type="button">로그아웃</button></div>
      <p id="note" class="note" role="status"></p>
    </form>
    <h2>일감</h2>
    <ul id="tasks"></ul>
  </div>
</main>`;

/** The page, with the contract major of the ledger put in and the nonce of this response on its inline style and script. */
export function chatPageHtml(nonce: string, ledgerMajor: number, sessionsMajor = 0): string {
  return `<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>김비서</title>
<style nonce="${nonce}">${STYLE}</style></head><body>${BODY}
<script nonce="${nonce}">window.KIM_LEDGER_MAJOR = ${Number(ledgerMajor)};window.KIM_SESSIONS_MAJOR = ${Number(sessionsMajor)};</script>
<script nonce="${nonce}">${CHAT_SCRIPT}</script></body></html>`;
}

/** What the server gives the http transport: the page at `/`. */
export const chatPages: Record<string, HttpPage> = {
  '/': { contentType: 'text/html; charset=utf-8', body: (ctx) => chatPageHtml(ctx.nonce, ctx.contractMajor('ledger') ?? 1, ctx.contractMajor('sessions') ?? 0) },
};
