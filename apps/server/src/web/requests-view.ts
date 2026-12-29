// The page side of requests.ts: the fields and buttons of an item, the line about the last press, and the box above every page. A field or a button holds nothing of its
// own; it is bound to the item and shows what the mechanism says, wherever and however often it is drawn. Part of the page script (a fragment put inside the page function,
// after the to-do logic is there). No backslash and no backtick, so it needs no escaping.

export const REQUESTS_VIEW_SCRIPT = `
  /** The storage of the browser, or of the tab alone when the token is not remembered on this device. Both are read; a value is only ever in one. */
  function place(tabOnly) { return tabOnly ? root.sessionStorage : root.localStorage; }
  function tabOnly() { return store.get('kim.token') === null; }
  function keptKey(k) { return k !== null && (k.indexOf('kim.words:') === 0 || k.indexOf('kim.sent:') === 0); }
  var keep = {
    all: function () {
      try { return [true, false].reduce(function (out, t) { var s = place(t); for (var i = 0; i < s.length; i++) { var k = s.key(i); if (keptKey(k)) out.push([k, s.getItem(k)]); } return out; }, []); } catch (e) { return null; }
    },
    set: function (k, v) { var t = tabOnly(); place(t).setItem(k, v); place(!t).removeItem(k); },
    del: function (k) { try { root.localStorage.removeItem(k); root.sessionStorage.removeItem(k); } catch (e) { /* nothing is kept then */ } },
    old: function () { return root.sessionStorage.getItem('kim.answers'); },
    dropOld: function () { try { root.sessionStorage.removeItem('kim.answers'); } catch (e) { /* nothing is kept then */ } }
  };
  var answers = makeRequests({
    newId: function () { return core.newCommandId(); },
    now: function () { return Date.now(); },
    asked: function (id) { return core ? core.call('commandStored', { commandId: id }).then(function (r) { return r.stored; }) : Promise.resolve(null); },
    send: function (op, body) { return core.call(op, body); },
    stands: function (item, stands) { if (stands && item.id.indexOf('ask:') === 0) return root.KimTodo.standing(item, [{ id: item.id.slice(4), status: stands.status, answer: stands.answer }]); var r = root.KimTodo.readOf(item); return r ? core.call(r.call, r.req).then(function (got) { return root.KimTodo.standing(item, got); }) : Promise.resolve(null); },
    later: function (fn, ms) { setTimeout(fn, ms); },
    storage: keep,
    changed: function () { drawAnswers(); },
    refresh: function () { refresh(); },
    say: {
      stored: function (rec, res) { return T('Stored: {what}', { what: rec.item.entry ? head(rec.shown) : rec.shown }) + (!rec.item.entry && res.state && STATE_LABEL[res.state] ? '. ' + T('Task {id}', { id: ref(res.taskId) }) + ': ' + STATE_LABEL[res.state] : ''); },
      closed: function (s) {
        var out = [T('This item was closed before, so this press was not stored.')];
        if (s && s.answer !== null) out.push(T('What stands is: {answer}', { answer: s.answer }));
        else if (s) {
          out.push(T('No answer is stored.'));
          if (s.closed) out.push([s.closed === 'dismissed' ? T('Dismissed') : T('Withdrawn'), s.reason].filter(Boolean).join(': '));
        }
        return out.join(' ');
      },
      refused: function (reason) { return T(root.KimTodo.reasonText(reason)); },
      // A browser says in its own words that the connection ended (a TypeError of fetch); the reader gets it in the words of the page.
      lost: function (e) { return T('No answer came ({why}). It is not known whether this was stored. With "Send exactly this again" it is stored once.', { why: e.late ? T('nothing for 30 seconds') : e.name === 'TypeError' ? T('the connection ended') : e.message || String(e) }); }
    }
  });
  window.addEventListener('beforeunload', function (e) { if (answers.unkept() || (tabOnly() && answers.any())) { e.preventDefault(); e.returnValue = ''; } });
  window.addEventListener('storage', function (e) { if (keptKey(e.key) && e.storageArea === root.localStorage) fromOutside(function () { answers.taken(e.key, e.newValue); }); });

  /** What another tab did is drawn also in a field that has the focus: words that were sent there must not be sent from here again. */
  var outside = false;
  function fromOutside(fn) { outside = true; try { fn(); } finally { outside = false; } }
  var HEAD_CHARS = 120;
  /** The beginning of the words, in one line. */
  function head(text) { var t = String(text).split(String.fromCharCode(10)).join(' ').trim(); return t.length > HEAD_CHARS ? t.slice(0, HEAD_CHARS) + '...' : t; }
  /** A moment as day and clock time here: the box is not drawn again every minute, so no time that runs. */
  function moment(ms) { var d = new Date(ms); var two = function (n) { return (n < 10 ? '0' : '') + n; }; return d.getFullYear() + '-' + two(d.getMonth() + 1) + '-' + two(d.getDate()) + ' ' + two(d.getHours()) + ':' + two(d.getMinutes()); }
  /** What the reader must know about the keeping of these words, or nothing. x: { mark, back, had }: the time of the text that is kept. */
  function keptLine(x) {
    if (x.back) return T('This is an earlier text, from {time}. What you typed after that could not be kept.', { time: moment(x.had) });
    if (x.mark === 'older') return T('This browser could not keep your last changes. If you close or reload the page, only the text from {time} is left.', { time: moment(x.had) });
    return x.mark === 'unkept' ? T('This browser cannot keep these words. If you close or reload the page, they are lost.') : '';
  }
  /**
   * Binds a text field to the draft of an item: every field of the same draft shows the same words. item: the item, or a function that gives the one the field is for now (null: none);
   * empty(): what the field shows without a draft.
   */
  function answerField(node, item, field, empty) {
    var now = typeof item === 'function' ? item : function () { return item; };
    var shown = null; var line = null;
    node.setAttribute('data-field', field); node.setAttribute('data-answer', ''); // drawn from now on, also when there is no item yet
    node.kwSync = function () {
      var it = now(); if (!it) return;
      node.setAttribute('data-answer', it.id);
      var d = answers.draft(it, field); var shut = answers.busy(it.id); var text = d ? d.text : empty ? empty() : '';
      // never under the hand that types; another item, a shut field and a change from another tab are drawn
      if ((shut || outside || shown !== it.id || node !== document.activeElement) && node.value !== text) node.value = text;
      shown = it.id;
      node.disabled = shut;
      var says = d ? keptLine({ mark: d.mark, back: d.back, had: d.had && d.had.at }) : '';
      if (says === '') { if (line) { line.remove(); line = null; } } else if (node.parentNode) {
        if (!line) line = el('p', 'note bad kw-kept', '');
        if (line.textContent !== says) line.textContent = says;
        if (node.nextSibling !== line) node.parentNode.insertBefore(line, node.nextSibling);
      }
    };
    node.kwRead = function () { var it = now(); if (it && shown === it.id && !node.disabled) answers.type(it, field, empty && node.value === empty() ? '' : node.value); }; // also text that a browser put there without an input event
    node.addEventListener('input', node.kwRead);
    node.kwSync();
    return node;
  }
  /** Binds a button to its item: shut while a request of the item is on its way. allows: what else must hold. */
  function answerButton(node, item, allows) {
    var now = typeof item === 'function' ? item : function () { return item; };
    node.setAttribute('data-answer', '');
    node.kwSync = function () { var it = now(); if (!it) return; node.setAttribute('data-answer', it.id); node.disabled = answers.busy(it.id) || (allows ? !allows() : false); };
    node.kwSync();
    return node;
  }
  /** Before every press, a first tap included: the line about an earlier one goes, and the typing ends (a phone keeps the focus in the field, and a focused field holds back the drawing). */
  function answerTap() {
    var a = document.activeElement;
    if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA')) a.blur();
    answers.clear(); note('', false);
  }

  var saidDrawn = '[]'; var boxDrawn = '';
  function drawAnswers() {
    if (todoState.armed && answers.busy(todoState.armed.itemId)) todoLeave(); // stored meanwhile by an earlier request: a second tap would be a new answer
    Array.prototype.forEach.call(document.querySelectorAll('[data-answer]'), function (n) { n.kwSync(); });
    drawSaid();
    drawAnswerBox();
  }
  /** One line for each request, so that no result takes the place of another one. */
  function drawSaid() {
    var lines = answers.said(); var sig = JSON.stringify(lines);
    if (sig === saidDrawn) return;
    saidDrawn = sig;
    note('', false);
    var box = $('flash'); var bad = false;
    lines.forEach(function (s) {
      var row = el('div', s.bad ? 'note bad' : 'note', s.title + ': ' + s.text); box.appendChild(row);
      bad = bad || s.bad;
      if (s.since.length === 0) return;
      row.appendChild(el('p', '', T('This was written after the question you answered:')));
      var list = el('ul', 'kw-card-list');
      s.since.forEach(function (x) { var li = el('li', ''); var a = el('a', '', ref(x.taskId)); a.href = '#/item/' + encodeURIComponent(x.taskId); li.appendChild(a); li.appendChild(document.createTextNode(' ' + x.text)); list.appendChild(li); });
      row.appendChild(list);
    });
    if (bad) box.scrollIntoView({ block: 'nearest' }); // the pressed button can be far down
  }
  /** The first tap on "Delete this": it belongs to one entry of the box in one state. */
  var delArm = null; // { key, timer }
  function disarmDelete() { if (delArm) { clearTimeout(delArm.timer); delArm = null; } }
  function boxKey(x) { return (x.key || x.id) + ' ' + x.state + ' ' + x.text; }
  function boxText(x) {
    if (x.state === 'left') return T('You typed this for an item that is not in your list now. It is not known to be stored.');
    if (x.state === 'draft') return T('You typed this and did not send it.');
    if (x.state === 'refused') return T('This was not stored.') + (x.why ? ' ' + x.why : '');
    return x.asked ? T('No answer came. KimBiseo looked at {time}: this is not stored so far.', { time: moment(x.asked) }) : T('No answer came. It is not known whether this was stored.');
  }
  /** Requests and words that would be out of sight otherwise. Above every page, and drawn from what the page keeps: no read is needed. */
  function drawAnswerBox() {
    var box = $('answers-open'); var view = $('view-' + route().name);
    var drawn = function (id, field) { return Array.prototype.some.call(view.querySelectorAll('[data-field]'), function (n) { return n.getAttribute('data-answer') === id && n.getAttribute('data-field') === field; }); };
    var rows = answers.box(drawn);
    rows.forEach(function (x) { if (x.asked) x.asked -= x.asked % 60000; }); // asked again with every read: drawn once a minute
    if (delArm && !rows.some(function (x) { return boxKey(x) === delArm.key; })) disarmDelete();
    box.hidden = rows.length === 0;
    var sig = JSON.stringify([rows, delArm && delArm.key, tabOnly()]);
    if (sig === boxDrawn) return; // drawn as it is: a selection to copy stays
    boxDrawn = sig;
    var wide = {}; Array.prototype.forEach.call(box.querySelectorAll('details'), function (d) { if (d.open) wide[d.getAttribute('data-key')] = true; });
    box.textContent = '';
    rows.forEach(function (x) {
      var card = el('li', 'card'); var acts = el('div', 'actions'); var key = boxKey(x);
      card.appendChild(el('p', 'q', x.item.title));
      card.appendChild(el('p', '', boxText(x)));
      if (head(x.text) === x.text) card.appendChild(el('p', 'kw-own-answer', x.text));
      else {
        var more = el('details', ''); more.setAttribute('data-key', key); more.open = wide[key] === true;
        more.appendChild(el('summary', '', head(x.text))); more.appendChild(el('p', 'kw-own-answer', x.text)); card.appendChild(more);
      }
      var says = keptLine(x);
      card.appendChild(el('p', says === '' ? 'meta' : 'note bad', says !== '' ? says : tabOnly() ? T('This is kept in this tab only.') : T('This browser keeps it until {date}.', { date: moment(x.until).slice(0, 10) })));
      if (x.state === 'unanswered' || x.state === 'resending') {
        var again = el('button', 'primary', T('Send exactly this again')); again.type = 'button'; again.disabled = x.busy;
        again.addEventListener('click', function () { disarmDelete(); answerTap(); answers.resend(x.id); });
        acts.appendChild(again);
      }
      var armed = delArm !== null && delArm.key === key;
      var del = el('button', '', armed ? T('Tap again to confirm') + ': ' + T('Delete this') : T('Delete this')); del.type = 'button'; del.disabled = x.state === 'resending';
      del.addEventListener('click', function () {
        disarmDelete();
        if (!armed) { answers.clear(); delArm = { key: key, timer: setTimeout(function () { delArm = null; drawAnswerBox(); }, root.KimTodo.ARM_MS) }; drawAnswerBox(); return; }
        if (x.key) answers.removeDraft(x.key); else answers.remove(x.id, !drawn(x.item.id, x.field));
      });
      acts.appendChild(del); card.appendChild(acts);
      box.appendChild(card);
    });
  }

  // ---- the entries: a comment, a new request, a title ----
  function entryItem(kind, taskId, title) { return { id: taskId === null ? kind : kind + ':' + taskId, title: title, taskId: taskId, kind: kind, entry: true }; }
  /** The words of a field that has one button. now(): the item; request(item, text): { op, body } or { bad }. The line under the field repeats what was stored. */
  function wireEntry(formId, textId, sendId, noteId, now, request) {
    var box = answerField($(textId), now, 'text'); var send = answerButton($(sendId), now); var line = $(noteId);
    var sync = send.kwSync;
    send.kwSync = function () {
      sync();
      var it = now(); var said = it && answers.said().filter(function (s) { return s.item === it.id && !s.bad; }).pop();
      line.textContent = said ? said.text : ''; line.className = 'note';
    };
    $(formId).addEventListener('submit', function (e) {
      e.preventDefault();
      var it = now();
      if (!core || !it || send.disabled) return;
      box.kwRead();
      var text = answers.text(it, 'text');
      if (text === '') return;
      disarmDelete(); answerTap();
      var q = request(it, text);
      if (q.bad) { note(it.title + ': ' + q.bad, true); $('flash').scrollIntoView({ block: 'nearest' }); return; }
      answers.press(it, q.op, q.body, 'text', true, text);
    });
    box.addEventListener('keydown', function (e) { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $(formId).requestSubmit(); });
  }
  function tooLong(text, max) { return text.length > max ? T('The text has {n} characters; at most {max} can be sent at once. Nothing was sent.', { n: text.length, max: max }) : null; }
`;
