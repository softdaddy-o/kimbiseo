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
    async function call(op, req) {
      var res = await env.fetch('/api/ledger/v' + env.major + '/' + op, {
        method: 'POST',
        headers: { authorization: 'Bearer ' + env.token, 'content-type': 'application/json' },
        body: JSON.stringify(req || {}),
      });
      var msg = null;
      try { msg = await res.json(); } catch (e) { msg = null; }
      if (res.ok && msg && msg.ok) return msg.res;
      throw new Error((msg && msg.error && msg.error.message) || ('the server answered ' + res.status));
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
    function answerFor(ask, typed) {
      var text = String(typed).trim();
      if (text === '') return { ok: false, reason: 'an answer is empty' };
      if (ask.options.length === 0) return { ok: true, answer: { text: text } };
      var n = /^\\d+$/.test(text) ? Number(text) : 0;
      var choice = n >= 1 && n <= ask.options.length ? ask.options[n - 1] : ask.options.filter(function (o) { return o.toLowerCase() === text.toLowerCase(); })[0];
      if (choice === undefined) return { ok: false, reason: 'pick one of the options' };
      return { ok: true, answer: { choice: choice } };
    }

    /** One V14 answer. The command id is the question (the same as the command line), so a second press or the same answer from the terminal writes nothing. */
    async function answer(ask, typed) {
      var a = answerFor(ask, typed);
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

    /** Everything the page shows: open questions, the conversation (what became of each entry, and what the assistant said) and the tasks by state. */
    async function load() {
      var results = await Promise.all([
        call('asks', { status: 'open', limit: 200 }),
        call('inbox', { statuses: ['new', 'clarifying'], limit: 50 }),
        call('recentExchanges', { by: AUTHOR, channel: CHANNEL, limit: 20 }),
        call('find', { limit: 200 }),
      ]);
      var inbox = results[1].filter(function (e) { return e.by === AUTHOR && e.channel === CHANNEL; });
      var groups = {};
      STATES.forEach(function (s) { groups[s] = []; });
      results[3].forEach(function (t) { (groups[t.state] || (groups[t.state] = [])).push({ id: t.id, title: t.title, project: t.project }); });
      return {
        questions: results[0].filter(function (a) { return a.taskId !== null; }),
        waiting: inbox.map(function (e) { return { id: e.id, text: e.text, status: e.status, reply: e.reply }; }),
        conversation: results[2],
        tasks: groups,
      };
    }

    return { call: call, send: send, answer: answer, answerFor: answerFor, load: load, MAX_ENTRY_CHARS: MAX_ENTRY_CHARS, STATES: STATES };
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

  function renderQuestions(list) {
    var box = $('questions');
    box.textContent = '';
    $('questions-head').hidden = list.length === 0;
    list.forEach(function (ask) {
      var card = el('li', 'card');
      card.appendChild(el('p', 'q', ask.question));
      card.appendChild(el('p', 'meta', 'task ' + ask.taskId + ' (' + ask.kind + ')'));
      var actions = el('div', 'actions');
      var press = function (typed) {
        Array.prototype.forEach.call(actions.querySelectorAll('button'), function (b) { b.disabled = true; });
        core.answer(ask, typed).then(function (m) { note(m, /refused|already|pick|empty|no such|cannot/.test(m)); refresh(); }, function (e) { note(e.message, true); refresh(); });
      };
      if (ask.options.length > 0) {
        ask.options.forEach(function (o) {
          var b = el('button', ask.recommend === o ? 'primary' : '', o);
          b.type = 'button';
          b.addEventListener('click', function () { press(o); });
          actions.appendChild(b);
        });
      } else {
        var input = el('input'); input.type = 'text'; input.placeholder = 'your answer'; input.setAttribute('aria-label', 'answer to ' + ask.question);
        var go = el('button', 'primary', 'Answer'); go.type = 'button';
        go.addEventListener('click', function () { if (input.value.trim() !== '') press(input.value); });
        actions.appendChild(input); actions.appendChild(go);
      }
      card.appendChild(actions);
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
      if (o.taskId) item.appendChild(el('p', 'meta', (o.status === 'created' ? 'created' : o.status === 'routed' ? 'added to' : 'dropped:') + ' task ' + o.taskId));
      else if (o.reason) item.appendChild(el('p', 'meta', 'dropped: ' + o.reason));
      box.appendChild(item);
    });
    state.waiting.forEach(function (w) {
      var item = el('li', 'turn');
      item.appendChild(el('p', 'me', w.text));
      item.appendChild(el('p', w.reply ? 'bot' : 'meta', w.reply ? w.reply : 'waiting for the assistant'));
      box.appendChild(item);
    });
    if (box.lastChild) box.lastChild.scrollIntoView({ block: 'nearest' });
  }

  function renderTasks(groups) {
    var box = $('tasks');
    box.textContent = '';
    core.STATES.forEach(function (s) {
      var list = groups[s] || [];
      if (list.length === 0) return;
      var sec = el('li', 'group');
      sec.appendChild(el('h3', '', s + ' (' + list.length + ')'));
      var ul = el('ul', 'tasklist');
      list.forEach(function (t) {
        var row = el('li');
        var b = el('button', chosenTask === t.id ? 'task chosen' : 'task', t.title);
        b.type = 'button';
        b.title = t.id;
        b.addEventListener('click', function () { chosenTask = chosenTask === t.id ? null : t.id; showTarget(); renderTasks(groups); });
        row.appendChild(b);
        ul.appendChild(row);
      });
      sec.appendChild(ul);
      box.appendChild(sec);
    });
    if (!box.firstChild) box.appendChild(el('li', 'meta', 'no tasks yet'));
  }

  function showTarget() {
    $('target').textContent = chosenTask ? 'comment on task ' + chosenTask + ' (tap it again for a new request)' : 'a new request';
  }

  function refresh() {
    if (!core) return Promise.resolve();
    return core.load().then(function (state) {
      renderQuestions(state.questions);
      renderConversation(state);
      renderTasks(state.tasks);
      $('status').textContent = 'connected';
      $('status').className = 'ok';
    }, function (e) {
      $('status').textContent = e.message;
      $('status').className = 'bad';
      if (/Unauthorized|bearer token/.test(e.message)) signOut('The token was not accepted.');
    });
  }

  function loop() {
    clearTimeout(timer);
    if (!core) return;
    timer = setTimeout(function () { (document.hidden ? Promise.resolve() : refresh()).then(loop); }, 3000);
  }

  function signIn(token) {
    core = makeCore({ fetch: function (p, i) { return root.fetch(p, i); }, token: token, major: root.KIM_LEDGER_MAJOR, now: Date.now, random: Math.random });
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
  $('forget').addEventListener('click', function () { signOut('Signed out; the token is forgotten on this device.'); });
  $('send-form').addEventListener('submit', function (e) {
    e.preventDefault();
    var box = $('text');
    var text = box.value;
    if (!core || text.trim() === '') return;
    $('send').disabled = true;
    core.send(text, chosenTask).then(function (r) {
      if (r.ok) { box.value = ''; note(r.entry === 'inbox' ? 'sent' : 'sent as a comment on ' + r.taskId, false); } else note(r.reason, true);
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
h3 { font-size: .9rem; margin: 12px 0 4px; color: var(--muted); text-transform: capitalize; }
ul { list-style: none; margin: 0; padding: 0; }
p { margin: 0 0 4px; overflow-wrap: anywhere; }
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
button.task.chosen { border-color: var(--accent); outline: 2px solid var(--accent); }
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
    <h2>Sign in</h2>
    <p class="meta">Enter the access token of this server. It stays in this browser only and is sent only to this server.</p>
    <form id="login-form" autocomplete="off">
      <input id="token" type="password" placeholder="access token" aria-label="access token" autocomplete="off">
      <label class="row"><input id="remember" type="checkbox"> <span>Remember on this device</span></label>
      <button class="primary" type="submit">Connect</button>
    </form>
    <p id="login-note" class="note bad" role="alert"></p>
  </section>
  <div id="app" hidden>
    <h2 id="questions-head" hidden>Questions for you</h2>
    <ul id="questions"></ul>
    <h2>Conversation</h2>
    <ul id="log"></ul>
    <form id="send-form">
      <p class="meta">Sending: <span id="target"></span></p>
      <textarea id="text" aria-label="your sentence" placeholder="What do you want done?" maxlength="4000"></textarea>
      <div class="row"><button id="send" class="primary" type="submit">Send</button><button id="forget" type="button">Sign out</button></div>
      <p id="note" class="note" role="status"></p>
    </form>
    <h2>Tasks</h2>
    <ul id="tasks"></ul>
  </div>
</main>`;

/** The page, with the contract major of the ledger put in and the nonce of this response on its inline style and script. */
export function chatPageHtml(nonce: string, ledgerMajor: number): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>KimBiseo chat</title>
<style nonce="${nonce}">${STYLE}</style></head><body>${BODY}
<script nonce="${nonce}">window.KIM_LEDGER_MAJOR = ${Number(ledgerMajor)};</script>
<script nonce="${nonce}">${CHAT_SCRIPT}</script></body></html>`;
}

/** What the server gives the http transport: the page at `/`. */
export const chatPages: Record<string, HttpPage> = {
  '/': { contentType: 'text/html; charset=utf-8', body: (ctx) => chatPageHtml(ctx.nonce, ctx.contractMajor('ledger') ?? 1) },
};
