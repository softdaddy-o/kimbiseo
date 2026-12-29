// The answers and entries of the owner on the page, from the first typed letter until the ledger has judged them: the one mechanism of the question cards, the to-do page,
// the comments, the new requests and the titles. Its states and events are the tables of docs/architecture/web-requests.md; every cell there has a test. Change the table
// first. Part of the page script (a fragment put inside the page function). No DOM; no backslash and no backtick, so it needs no escaping.

export const REQUESTS_SCRIPT = `
  /**
   * env: newId() gives a request id; now() the time in ms; send(op, body) calls the ledger (an error with turnedAway: the server refused the request before the ledger saw it);
   * asked(id) asks the ledger whether that id is stored (true, false, or null: it does not say); refresh() reads the lists again; changed() runs after each change;
   * stands(item, stands) gives what is stored on a closed item, only to be shown (from the refusal when it says so, else it is read); later(fn, ms) is a timer;
   * storage keeps texts by key: all() gives [key, text] pairs or null when it cannot be read, set(key, text) throws when it refuses, del(key); old() and dropOld(): the one value of the page before;
   * say has the lines in words: stored(rec, result), closed(stands), refused(reason), lost(error).
   * An item is { id, title, taskId, kind, labels, entry }, plain data, so that it outlives a reload. entry: it stays open (a comment, a new request, a title).
   */
  function makeRequests(env) {
    var NO_ANSWER_MS = 30000;
    var DAY_MS = 86400000; var KEEP_MS = 30 * DAY_MS; var NEAR_END_MS = 7 * DAY_MS;
    var WORDS = 'kim.words:'; var SENT = 'kim.sent:';
    // field + ' ' + item id -> { item, field, text, at, mark, had, back, held }: words with a visible character, nothing else. mark: kept, older or unkept, for this value alone; had: the
    // text that the storage holds, or null; back: it came back as an older text; held: its words are in a request that is on its way, so the storage has them there.
    var drafts = {};
    var recs = []; // { id, item, op, body, field, typed, shown, state, attempt, at, mark, asked, why, old }; state: sending, resending, unanswered or refused
    var shut = {}; // item id -> 'stored': an answer is stored and no list was read since; 'gone': the next list was without the item
    var open = null; // item id -> true for the open items of the last read; null before the first one
    var forgotten = false; // the device is forgotten: nothing is written until the next sign-in
    var said = []; // the lines about the last presses, one for each request: { id, item, title, text, bad, since }

    function keyOf(item, field) { return field + ' ' + item.id; }
    function textOf(item, field) { var d = drafts[keyOf(item, field)]; return d ? d.text : ''; }
    function byId(id) { return recs.filter(function (r) { return r.id === id; })[0] || null; }
    function going(r) { return r.state === 'sending' || r.state === 'resending'; }
    function waits(itemId) { return shut[itemId] === 'stored' || recs.some(function (r) { return r.item.id === itemId && going(r); }); }
    /** For the buttons and fields of the item: an old drawing of an item that is gone stays shut too. The box goes by waits(), because an unanswered request can be sent again also then. */
    function busy(itemId) { return shut[itemId] === 'gone' || waits(itemId); }

    // ---- what the browser keeps: each value for itself ----
    function draftText(d, older) { return JSON.stringify(Object.assign({ v: 2, item: d.item, field: d.field }, older ? { text: d.had.text, at: d.had.at, older: true } : { text: d.text, at: d.at })); }
    function keepDraft(key) {
      var d = drafts[key];
      if (d.held || d.back || forgotten) return;
      try { env.storage.set(WORDS + key, draftText(d, false)); d.had = { text: d.text, at: d.at }; d.mark = 'kept'; return; } catch (e) { /* refused: see what is left of it */ }
      if (d.had) { try { env.storage.set(WORDS + key, draftText(d, true)); d.mark = 'older'; return; } catch (e) { env.storage.del(WORDS + key); d.had = null; } }
      d.mark = 'unkept';
    }
    function keepRec(r) {
      if (forgotten) return;
      try { env.storage.set(SENT + r.id, JSON.stringify({ v: 2, id: r.id, item: r.item, op: r.op, body: r.body, field: r.field, typed: r.typed, shown: r.shown, state: r.state, at: r.at, why: r.why, old: r.old })); r.mark = 'kept'; }
      catch (e) { if (r.mark !== 'kept') r.mark = 'unkept'; } // an earlier writing has the same id, body and words
    }
    function dropDraft(key) { delete drafts[key]; env.storage.del(WORDS + key); }
    /** over: what ended the request. Only "stored" can still change that, and only after a refusal. */
    function drop(rec, over) { rec.over = over; recs = recs.filter(function (r) { return r !== rec; }); env.storage.del(SENT + rec.id); }
    function changed() {
      Object.keys(drafts).forEach(function (k) { if (drafts[k].mark !== 'kept') keepDraft(k); }); // there can be room by now
      recs.forEach(function (r) { if (r.mark !== 'kept') keepRec(r); });
      env.changed();
    }

    function tell(rec, text, bad, since) {
      var line = { id: rec.id, item: rec.item.id, title: rec.item.title, text: text, bad: bad, since: since || [] };
      said = said.filter(function (l) { return l.id !== rec.id; }).concat([line]);
      return line;
    }
    /** The request has no answer: only the ledger knows. The words of an entry are in the record alone from now on: a new id would store them a second time. */
    function unknown(rec) {
      var key = keyOf(rec.item, rec.field); var d = drafts[key];
      if (rec.state === 'sending' && d && rec.typed !== '' && d.text === rec.typed) { if (rec.item.entry) dropDraft(key); else { d.held = false; keepDraft(key); } }
      rec.state = 'unanswered'; rec.asked = null;
      keepRec(rec);
    }

    function takeDraft(v, key) { drafts[key] = { item: v.item, field: v.field, text: v.text, at: v.at, mark: v.older ? 'older' : 'kept', had: { text: v.text, at: v.at }, back: v.older === true, held: false }; }
    function takeRec(v) { var r = { id: v.id, item: v.item, op: v.op, body: v.body, field: v.field, typed: v.typed, shown: v.shown, state: v.state, at: v.at, why: v.why || null, attempt: 0, asked: null, mark: 'kept', old: v.old === true }; recs.push(r); return r; }
    function parse(text) { try { var v = JSON.parse(text); return v && v.v === 2 && v.item && typeof v.at === 'number' ? v : null; } catch (e) { return null; } }

    // A reload or a closed tab ends the wait for an answer: whether the request is stored is not known any more.
    (env.storage.all() || []).forEach(function (kv) {
      var v = parse(kv[1]);
      if (!v || v.at + KEEP_MS <= env.now()) { env.storage.del(kv[0]); return; }
      if (kv[0].indexOf(WORDS) === 0) takeDraft(v, kv[0].slice(WORDS.length));
      else { var r = takeRec(v); if (going(r)) unknown(r); }
    });
    // The page before kept all answers of a tab in one value.
    try {
      var old = JSON.parse(env.storage.old() || 'null');
      if (old && old.v === 1) {
        Object.keys(old.drafts).forEach(function (k) { if (!drafts[k]) { takeDraft(Object.assign({ at: env.now() }, old.drafts[k]), k); drafts[k].had = null; keepDraft(k); } });
        old.recs.forEach(function (o) { if (byId(o.id)) return; var r = takeRec(Object.assign({ at: env.now(), old: true }, o)); r.mark = 'unkept'; if (going(r)) r.state = 'unanswered'; keepRec(r); });
        if (Object.keys(drafts).every(function (k) { return drafts[k].mark !== 'unkept'; }) && recs.every(function (r) { return r.mark === 'kept'; })) env.storage.dropOld();
      }
    } catch (e) { /* not readable: nothing to take over */ }

    /** The ledger refused the request, or it never reached the ledger. The words of a first sending are still in the field; else the record stays for words that are nowhere else. */
    function over(rec, why) {
      var key = keyOf(rec.item, rec.field); var d = drafts[key]; var there = rec.typed === '' || (d !== undefined && d.text === rec.typed);
      if (there && (rec.state === 'sending' || !rec.item.entry)) {
        drop(rec, 'refused');
        if (d && d.held) { d.held = false; keepDraft(key); }
      } else { rec.state = 'refused'; rec.why = why; keepRec(rec); }
    }
    /** The title was changed since the words were begun: the next press starts from the one that stands then. */
    function rebase(rec) { var key = keyOf(rec.item, rec.field); var d = drafts[key]; if (d) { d.item = Object.assign({}, d.item, { base: null }); keepDraft(key); } }
    /** A result of one sending. The ledger's word counts whichever sending it answers; that a sending failed says something only while that sending is awaited. */
    function result(rec, res) {
      if (rec.over && !(rec.over === 'refused' && res.ok)) return; // stored, or deleted by the reader
      if (res.ok) {
        var first = rec.state === 'sending';
        drop(rec, 'stored');
        if (rec.typed !== '' && textOf(rec.item, rec.field) === rec.typed && (first || !rec.item.entry)) dropDraft(keyOf(rec.item, rec.field));
        if (!rec.item.entry) shut[rec.item.id] = 'stored';
        tell(rec, env.say.stored(rec, res), false, res.since);
      } else if (res.reason === 'not-open') {
        over(rec, null);
        var line = tell(rec, env.say.closed(null), true);
        Promise.resolve().then(function () { return env.stands(rec.item, res.stands); }).then(function (s) { if (s && said.indexOf(line) >= 0) { line.text = env.say.closed(s); changed(); } }, function () {});
      } else { var why = env.say.refused(res.reason); over(rec, why); if (res.reason === 'stale') rebase(rec); tell(rec, why, true); }
      changed();
      env.refresh();
    }
    function failed(rec, attempt, e) {
      if (rec.over || rec.attempt !== attempt || !going(rec)) return;
      if (e.turnedAway && rec.state === 'sending') { over(rec, e.message); tell(rec, e.message, true); }
      else { unknown(rec); tell(rec, e.turnedAway ? e.message : env.say.lost(e), true); }
      changed();
      env.refresh();
    }
    function go(rec) {
      var attempt = rec.attempt = rec.attempt + 1; var key = keyOf(rec.item, rec.field); var d = drafts[key];
      said = [];
      rec.at = env.now();
      keepRec(rec); // written down with its id before it is sent
      if (rec.state === 'sending' && rec.typed !== '' && d) { d.held = true; d.had = null; d.mark = 'kept'; env.storage.del(WORDS + key); } // never a draft beside a request that says the same
      changed(); // a record that did not fit is written again, now that the draft is out
      env.later(function () { failed(rec, attempt, { late: true }); }, NO_ANSWER_MS);
      var answer;
      try { answer = Promise.resolve(env.send(rec.op, Object.assign({ commandId: rec.id }, rec.body))); } catch (e) { answer = Promise.reject(e); }
      answer.then(function (res) { result(rec, res && typeof res === 'object' ? res : { ok: false, reason: 'refused' }); }, function (e) { failed(rec, attempt, e); });
    }
    /** After a read that succeeded: the page asks itself, before the reader has to decide. Each request has its own question. */
    function ask(rec) {
      if (rec.state !== 'unanswered' || rec.asking || rec.old) return; // old: the ledger did not keep who made it
      rec.asking = true;
      env.asked(rec.id).then(function (stored) {
        rec.asking = false;
        if (stored === true) result(rec, { ok: true });
        else if (stored === false && !rec.over && rec.state === 'unanswered') { rec.asked = env.now(); env.changed(); }
      }, function () { rec.asking = false; });
    }

    /** What another tab of this browser did with one value. text: null when it is gone there. */
    function taken(key, text) {
      var v = text === null ? null : parse(text);
      if (text !== null && !v) return;
      if (key.indexOf(WORDS) === 0) {
        var k = key.slice(WORDS.length);
        if (drafts[k] && drafts[k].held) return; // it belongs to the request of this tab
        if (v) takeDraft(v, k); else delete drafts[k];
      } else if (key.indexOf(SENT) === 0) {
        var r = byId(key.slice(SENT.length));
        if ((r && going(r)) || (v && going(v))) return; // it belongs to the tab that sent it, until its answer is there
        if (!v) { if (r) { r.over = 'elsewhere'; recs = recs.filter(function (x) { return x !== r; }); } }
        else if (r) { r.state = v.state; r.why = v.why || null; r.at = v.at; }
        else takeRec(v);
      }
    }

    return {
      text: textOf,
      draft: function (item, field) { return drafts[keyOf(item, field)] || null; },
      /** What the field holds now. Blanks alone are no draft. */
      type: function (item, field, text) {
        if (textOf(item, field) === text) return;
        var key = keyOf(item, field); var d = drafts[key];
        if (d && d.held) return;
        if (String(text).trim() === '') { if (!d) return; dropDraft(key); }
        else {
          if (!d) d = drafts[key] = { item: item, field: field, mark: 'unkept', had: null, held: false };
          d.text = String(text); d.at = env.now(); d.back = false;
          keepDraft(key);
        }
        changed();
      },
      busy: busy,
      /** The lines about earlier presses end with the next press, also with a first tap that sends nothing. */
      clear: function () { if (said.length > 0) { said = []; env.changed(); } },
      /** A press on a button of an item: always a new request. carries: the words of the field are in the body. shown: the request in words. */
      press: function (item, op, body, field, carries, shown) {
        if (busy(item.id)) return;
        var rec = { id: env.newId(), item: item, op: op, body: body, field: field, typed: carries ? textOf(item, field) : '', shown: shown, state: 'sending', attempt: 0, at: 0, mark: 'unkept', asked: null, why: null };
        recs.push(rec);
        go(rec);
      },
      /** The kept request goes out again, as it is and with its id. */
      resend: function (id) { var rec = byId(id); if (!rec || rec.state !== 'unanswered' || waits(rec.item.id)) return; rec.state = 'resending'; go(rec); },
      /** The reader gives a record up. fieldGone: its field is not on the page, so the same words there go with it. */
      remove: function (id, fieldGone) {
        var rec = byId(id);
        if (!rec || going(rec)) return;
        drop(rec, 'deleted');
        if (fieldGone && !rec.item.entry && rec.typed !== '' && textOf(rec.item, rec.field) === rec.typed) dropDraft(keyOf(rec.item, rec.field));
        changed();
      },
      removeDraft: function (key) { dropDraft(key); changed(); },
      /** A read that succeeded: the open items. */
      read: function (ids) {
        open = {}; ids.forEach(function (id) { open[id] = true; });
        Object.keys(shut).forEach(function (id) { if (open[id]) delete shut[id]; else shut[id] = 'gone'; });
        recs.forEach(ask);
        changed();
      },
      said: function () { return said; },
      /** What the box shows: requests that are not known to be stored, or refused with their words, and words that are out of sight. drawn(item id, field): the field is on the page. */
      box: function (drawn) {
        var rows = recs.filter(function (r) { return r.state !== 'sending'; }).map(function (r) { return { id: r.id, item: r.item, field: r.field, state: r.state, text: r.state === 'refused' ? r.typed : r.shown, busy: waits(r.item.id), asked: r.asked, why: r.why, mark: r.mark, until: r.at + KEEP_MS }; });
        Object.keys(drafts).forEach(function (k) {
          var d = drafts[k];
          if (d.held || drawn(d.item.id, d.field)) return;
          var left = !d.item.entry && open !== null && !open[d.item.id];
          if (!left && d.mark === 'kept' && d.at + KEEP_MS - env.now() > NEAR_END_MS) return;
          if (recs.some(function (r) { return r.item.id === d.item.id && r.field === d.field && r.typed === d.text; })) return; // shown once
          rows.push({ key: k, item: d.item, field: d.field, state: left ? 'left' : 'draft', text: d.text, busy: false, mark: d.mark, back: d.back, had: d.had ? d.had.at : null, until: d.at + KEEP_MS });
        });
        return rows;
      },
      /** Something would be lost when the page is loaded again. */
      unkept: function () { return recs.some(function (r) { return r.mark !== 'kept'; }) || Object.keys(drafts).some(function (k) { return drafts[k].mark !== 'kept' && !drafts[k].back; }); },
      any: function () { return recs.length > 0 || Object.keys(drafts).length > 0; },
      taken: function (key, text) { taken(key, text); env.changed(); },
      /** The page is in front again: what other tabs did meanwhile, when their message did not come. */
      sync: function () {
        var all = env.storage.all();
        if (all === null || forgotten) return;
        var there = {}; all.forEach(function (kv) { there[kv[0]] = kv[1]; });
        Object.keys(drafts).forEach(function (k) { if (drafts[k].mark === 'kept' && there[WORDS + k] === undefined) taken(WORDS + k, null); });
        recs.slice().forEach(function (r) { if (r.mark === 'kept' && there[SENT + r.id] === undefined) taken(SENT + r.id, null); });
        Object.keys(there).forEach(function (key) { var d = key.indexOf(WORDS) === 0 ? drafts[key.slice(WORDS.length)] : null; if (!d || d.mark === 'kept') taken(key, there[key]); });
        env.changed();
      },
      /** The place where the browser keeps the values is another one now: all are written there. */
      move: function () {
        forgotten = false;
        Object.keys(drafts).forEach(function (k) {
          var d = drafts[k];
          if (d.back) { try { env.storage.set(WORDS + k, draftText(d, true)); } catch (e) { d.back = false; d.had = null; d.mark = 'unkept'; } } else { d.had = null; d.mark = 'unkept'; keepDraft(k); }
        });
        recs.forEach(function (r) { r.mark = 'unkept'; keepRec(r); });
        env.changed();
      },
      forgetStorage: function () { forgotten = true; (env.storage.all() || []).forEach(function (kv) { env.storage.del(kv[0]); }); env.storage.dropOld(); }
    };
  }
`;
