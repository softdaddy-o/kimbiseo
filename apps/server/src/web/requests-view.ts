// The page side of requests.ts: the fields and buttons of an item, the line about the last press, and the box above every page. A field or a button holds nothing of its
// own; it is bound to the item and shows what the mechanism says, wherever and however often it is drawn. Part of the page script (a fragment put inside the page function,
// after the to-do logic is there). No backslash and no backtick, so it needs no escaping.

export const REQUESTS_VIEW_SCRIPT = `
  var ANSWERS_KEY = 'kim.answers';
  var tab = {
    get: function () { try { return root.sessionStorage.getItem(ANSWERS_KEY); } catch (e) { return null; } },
    set: function (v) { try { root.sessionStorage.setItem(ANSWERS_KEY, v); } catch (e) { /* the memory of the page still has it */ } },
    del: function () { try { root.sessionStorage.removeItem(ANSWERS_KEY); } catch (e) { /* nothing to remove */ } }
  };
  var answers = makeRequests({
    newId: function () { return core.newCommandId(); },
    send: function (op, body) { return core.call(op, body); },
    stands: function (item, stands) { if (stands && item.id.indexOf('ask:') === 0) return root.KimTodo.standing(item, [{ id: item.id.slice(4), status: stands.status, answer: stands.answer }]); var r = root.KimTodo.readOf(item); return r ? core.call(r.call, r.req).then(function (got) { return root.KimTodo.standing(item, got); }) : Promise.resolve(null); },
    later: function (fn, ms) { setTimeout(fn, ms); },
    storage: tab,
    changed: function () { drawAnswers(); },
    refresh: function () { refresh(); },
    say: {
      stored: function (what, res) { return T('Stored: {what}', { what: what }) + (res.state && STATE_LABEL[res.state] ? '. ' + T('Task {id}', { id: ref(res.taskId) }) + ': ' + STATE_LABEL[res.state] : ''); },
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
  window.addEventListener('beforeunload', function (e) { if (answers.unsaved()) { e.preventDefault(); e.returnValue = ''; } });

  /** Binds a text field to the draft of an item: every field of the same draft shows the same words. */
  function answerField(node, item, field) {
    node.setAttribute('data-answer', item.id); node.setAttribute('data-field', field);
    node.kwSync = function () {
      var shut = answers.busy(item.id); var text = answers.text(item, field);
      if ((shut || node !== document.activeElement) && node.value !== text) node.value = text; // never under the hand that types
      node.disabled = shut;
    };
    node.kwRead = function () { if (!node.disabled) answers.type(item, field, node.value); }; // also text that a browser put there without an input event
    node.addEventListener('input', node.kwRead);
    node.kwSync();
    return node;
  }
  /** Binds a button to its item: shut while a request of the item is on its way. allows: what else must hold. */
  function answerButton(node, item, allows) {
    node.setAttribute('data-answer', item.id);
    node.kwSync = function () { node.disabled = answers.busy(item.id) || (allows ? !allows() : false); };
    node.kwSync();
    return node;
  }
  /** Before every press, a first tap included: the line about an earlier one goes, and the typing ends (a phone keeps the focus in the field, and a focused field holds back the drawing). */
  function answerTap() {
    var a = document.activeElement;
    if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA')) a.blur();
    answers.clear(); note('', false);
  }

  var saidDrawn = 'null'; var boxDrawn = '';
  function drawAnswers() {
    Array.prototype.forEach.call(document.querySelectorAll('[data-answer]'), function (n) { n.kwSync(); });
    drawSaid();
    drawAnswerBox();
  }
  function drawSaid() {
    var s = answers.said(); var sig = JSON.stringify(s);
    if (sig === saidDrawn) return;
    saidDrawn = sig;
    if (!s) { note('', false); return; }
    note(s.title + ': ' + s.text, s.bad);
    if (s.since.length > 0) {
      var box = $('flash');
      box.appendChild(el('p', '', T('This was written after the question you answered:')));
      var list = el('ul', 'kw-card-list');
      s.since.forEach(function (x) { var li = el('li', ''); var a = el('a', '', ref(x.taskId)); a.href = '#/item/' + encodeURIComponent(x.taskId); li.appendChild(a); li.appendChild(document.createTextNode(' ' + x.text)); list.appendChild(li); });
      box.appendChild(list);
    }
    if (s.bad) $('flash').scrollIntoView({ block: 'nearest' }); // the pressed button can be far down
  }
  /** Requests and words that would be out of sight otherwise. Above every page, and drawn from what the page keeps: no read is needed. */
  function drawAnswerBox() {
    var box = $('answers-open'); var view = $('view-' + route().name);
    var drawn = function (id, field) { return Array.prototype.some.call(view.querySelectorAll('[data-field]'), function (n) { return n.getAttribute('data-answer') === id && n.getAttribute('data-field') === field; }); };
    var rows = answers.box(drawn);
    box.hidden = rows.length === 0;
    var sig = JSON.stringify(rows);
    if (sig === boxDrawn) return; // drawn as it is: a selection to copy stays
    boxDrawn = sig;
    box.textContent = '';
    rows.forEach(function (x) {
      var card = el('li', 'card'); var acts = el('div', 'actions');
      card.appendChild(el('p', 'q', x.item.title));
      card.appendChild(el('p', '', x.state === 'left' ? T('You typed this for an item that is not in your list now. It is not known to be stored.') : x.state === 'refused' ? T('This was not stored.') : T('No answer came. It is not known whether this was stored.')));
      card.appendChild(el('p', 'kw-own-answer', x.text));
      if (x.state === 'unanswered' || x.state === 'resending') {
        var again = el('button', 'primary', T('Send exactly this again')); again.type = 'button'; again.disabled = x.busy;
        again.addEventListener('click', function () { answerTap(); answers.resend(x.id); });
        acts.appendChild(again);
      }
      var del = el('button', '', T('Delete this')); del.type = 'button'; del.disabled = x.state === 'resending';
      del.addEventListener('click', function () { if (x.state === 'left') answers.removeDraft(x.key); else answers.remove(x.id, !drawn(x.item.id, x.field)); });
      acts.appendChild(del); card.appendChild(acts);
      box.appendChild(card);
    });
  }
`;
