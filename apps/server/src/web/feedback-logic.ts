// What the owner types on a feedback request, from the first letter until the ledger has it (docs/architecture/feedback-requests.md 6). Its states and events are the table there; every
// row of it has a test. Part of the page script (a fragment put inside the page function). No DOM; no backslash and no backtick, so it needs no escaping.

export const FEEDBACK_LOGIC_SCRIPT = `
  /**
   * env: call(op, body) asks the ledger; newId() gives a command id; later(fn, ms) starts a timer and cancel(timer) ends it; storage keeps texts on this device: get(key), set(key, text)
   * (throws when it refuses), del(key); changed() runs after each change; refresh() reads the request again.
   * A cell is the field of one item: { text, base, saved, state, other, kept, at }. text: what stands in the field; base: the rev of the item it was typed on; saved: what the ledger has as its
   * draft; state: clean, waiting, saving, sending, failed or conflict; other: the draft of another device, only in conflict; kept: this device could keep the text.
   */
  function makeFeedback(env) {
    var SAVE_MS = 1500; var NO_ANSWER_MS = 20000; var MAX = 10000;
    var doc = null; var cells = {}; var said = null; // said: { text, bad } about the last press

    function keyOf(id) { return 'kim.feedback:' + doc.id + ':' + id; }
    function blank(text) { return text.trim() === ''; }
    function busy(c) { return c.state === 'saving' || c.state === 'sending'; }
    function changed() { env.changed(); }
    function stop(c) { if (c.timer) env.cancel(c.timer); c.timer = null; }
    function keep(id, c) { try { env.storage.set(keyOf(id), JSON.stringify({ text: c.text, rev: c.base })); c.kept = true; } catch (e) { c.kept = false; } }
    function clean(id, c, text, rev, at) { stop(c); c.text = text; c.saved = text; c.base = rev; c.at = at; c.state = 'clean'; c.other = null; c.kept = true; env.storage.del(keyOf(id)); }
    function plan(id, c) { stop(c); c.state = 'waiting'; c.timer = env.later(function () { c.timer = null; save(id); }, SAVE_MS); }

    /** What the ledger has now against what stands in the field. The one place that judges a difference; every failed write ends here with the next read. */
    function judge(item, c) {
      var draft = item.draft || '';
      if (busy(c) || item.rev < c.base) return; // an answer is on its way, or this read is older than the last write
      if (c.text === c.saved && c.state === 'clean') { if (item.rev !== c.base) clean(item.id, c, draft, item.rev, item.draftAt); return; }
      if (item.rev === c.base) { if (c.state === 'failed') plan(item.id, c); return; }
      var last = item.texts[item.texts.length - 1];
      if (c.text === draft || blank(c.text)) { clean(item.id, c, draft, item.rev, item.draftAt); return; }
      if (draft === '' && last && last.text === c.text) { clean(item.id, c, '', item.rev, null); return; } // it was sent; only the answer was lost
      if (draft === '') { c.base = item.rev; c.saved = ''; c.other = null; keep(item.id, c); plan(item.id, c); return; } // nobody else's words are there
      stop(c); c.state = 'conflict'; c.other = { text: draft, rev: item.rev, at: item.draftAt };
    }
    function load(next) {
      if (!doc || doc.id !== next.id) { Object.keys(cells).forEach(function (k) { stop(cells[k]); }); cells = {}; said = null; }
      doc = next;
      doc.request.items.forEach(function (item) {
        var c = cells[item.id];
        if (!c) {
          c = cells[item.id] = { text: item.draft || '', saved: item.draft || '', base: item.rev, at: item.draftAt, state: 'clean', other: null, kept: true, timer: null, attempt: 0 };
          var old = null;
          try { old = JSON.parse(env.storage.get(keyOf(item.id)) || 'null'); } catch (e) { old = null; }
          // Typed on another page before this request was made: it is treated like a copy of this device, so it is saved as the owner's draft. Later the rev is not 0, and it is never taken again.
          if (!old && doc.request.state === 'open' && item.rev === 0 && item.typedBefore) old = { text: item.typedBefore, rev: 0 };
          if (!old || typeof old.text !== 'string' || typeof old.rev !== 'number') return;
          c.text = old.text; c.base = old.rev; c.state = 'failed'; // typed here and not known to be saved
        }
        if (doc.request.state === 'open') judge(item, c);
      });
    }

    function type(id, text) {
      var c = cells[id]; if (!c || c.state === 'sending') return;
      c.text = text; keep(id, c);
      if (c.state !== 'conflict' && c.state !== 'saving') plan(id, c);
      changed();
    }
    /** One answer of the ledger, or false when none came in time. */
    function ask(op, body) {
      return new Promise(function (done) {
        var timer = env.later(function () { done(false); }, NO_ANSWER_MS);
        function end(v) { env.cancel(timer); done(v); }
        try { env.call(op, body).then(function (r) { end(r && typeof r === 'object' ? r : false); }, function () { end(false); }); } catch (e) { end(false); }
      });
    }
    function save(id) {
      var c = cells[id]; var of = doc;
      if (!c || busy(c) || c.state === 'conflict' || c.text.length > MAX) return Promise.resolve();
      stop(c);
      if (c.text === c.saved) { clean(id, c, c.text, c.base, c.at); changed(); return Promise.resolve(); }
      var text = c.text; c.state = 'saving'; changed();
      c.going = ask('draftFeedback', { commandId: env.newId(), id: of.id, item: id, text: text, rev: c.base }).then(function (r) {
        if (cells[id] !== c) return; // another request is on the page
        if (r && r.ok) {
          if (c.text === text) clean(id, c, text, r.rev, r.at); else { c.saved = blank(text) ? '' : text; c.base = r.rev; keep(id, c); plan(id, c); }
        } else { c.state = 'failed'; if (r) env.refresh(); }
        changed();
      });
      return c.going;
    }
    /** What can be sent now: a text with a visible character that is not too long and has no other one against it. */
    function ready(id) { var c = cells[id]; return !!c && !blank(c.text) && c.text.length <= MAX && c.state !== 'conflict' && c.state !== 'sending'; }
    function send(ids) {
      var list = ids.filter(ready); var of = doc;
      if (list.length === 0) return Promise.resolve();
      said = null;
      // A save that is on its way ends first: its rev is the one the sending names.
      return Promise.all(list.map(function (id) { var c = cells[id]; stop(c); return c.state === 'saving' ? c.going : null; })).then(function () {
        if (doc.id !== of.id) return;
        list = list.filter(ready);
        if (list.length === 0) { changed(); return; }
        var mine = list.map(function (id) { var c = cells[id]; stop(c); c.state = 'sending'; keep(id, c); return c; });
        changed();
        return ask('sendFeedback', { commandId: env.newId(), id: of.id, items: list.map(function (id, n) { return { item: id, text: mine[n].text, rev: mine[n].base }; }) }).then(function (r) {
          if (doc.id !== of.id) return;
          list.forEach(function (id, n) { if (r && r.ok) clean(id, mine[n], '', r.revs[id], null); else mine[n].state = 'failed'; });
          said = r && r.ok ? { sent: list.length } : { bad: true, reason: r ? r.reason : 'no-answer' };
          changed(); env.refresh();
        });
      });
    }
    function end() {
      said = null;
      return ask('closeFeedback', { commandId: env.newId(), id: doc.id }).then(function (r) { said = r && r.ok ? null : { bad: true, reason: r ? r.reason : 'no-answer' }; changed(); env.refresh(); });
    }
    return {
      MAX: MAX, load: load, type: type, send: send, end: end, ready: ready,
      doc: function () { return doc; }, cell: function (id) { return cells[id]; }, said: function () { return said; },
      readyIds: function () { return Object.keys(cells).filter(ready); },
      /** Words that are typed and not sent, in any state. */
      typed: function () { return Object.keys(cells).filter(function (id) { return !blank(cells[id].text); }); },
      /** Of two texts of one item: mine stays and is saved over the other one, or the other one takes its place. */
      keepMine: function (id) { var c = cells[id]; if (c.state !== 'conflict') return; c.base = c.other.rev; c.saved = c.other.text; c.other = null; c.state = 'waiting'; keep(id, c); save(id); },
      takeOther: function (id) { var c = cells[id]; if (c.state !== 'conflict') return; clean(id, c, c.other.text, c.other.rev, c.other.at); changed(); },
      flush: function () { Object.keys(cells).forEach(function (id) { if (cells[id].state === 'waiting') save(id); }); },
      unkept: function () { return Object.keys(cells).some(function (id) { return !cells[id].kept && cells[id].state !== 'clean'; }); },
      reset: function () { Object.keys(cells).forEach(function (id) { stop(cells[id]); }); doc = null; cells = {}; said = null; }
    };
  }
`;
