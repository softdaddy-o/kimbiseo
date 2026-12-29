// The answers of the owner on the page, from the first typed letter until the ledger has judged them: the one mechanism of the question cards and of the to-do page.
// Its states and events are the tables of docs/architecture/web-requests.md; every cell there has a test. Change the table first. Part of the page script (a fragment put
// inside the page function). No DOM; no backslash and no backtick, so it needs no escaping.

export const REQUESTS_SCRIPT = `
  /**
   * env: newId() gives a request id; send(op, body) calls the ledger (an error with turnedAway: the server refused the request before the ledger saw it);
   * refresh() reads the lists again; stands(item, stands) gives what is stored on a closed item, only to be shown (from the refusal when it says so, else it is read); later(fn, ms) is a timer; storage has get, set and del for one text; changed() runs after each change;
   * say has the lines in words: stored(what, result), closed(stands), refused(reason), lost(error).
   * An item is { id, title, taskId, kind, labels }, plain data, so that it outlives a reload.
   */
  function makeRequests(env) {
    var NO_ANSWER_MS = 30000;
    var drafts = {}; // field + ' ' + item id -> { item, field, text }: words with a visible character, nothing else
    var recs = []; // { id, item, op, body, field, typed, shown, state, attempt }; state: sending, resending, unanswered or refused
    var shut = {}; // item id -> 'stored': an answer is stored and no list was read since; 'gone': the next list was without the item
    var open = null; // item id -> true for the open items of the last read; null before the first one
    var said = null; // the line about the last press: { title, text, bad, since }

    function save() { env.storage.set(JSON.stringify({ v: 1, drafts: drafts, recs: recs })); }
    function changed() { save(); env.changed(); }
    function keyOf(item, field) { return field + ' ' + item.id; }
    function textOf(item, field) { var d = drafts[keyOf(item, field)]; return d ? d.text : ''; }
    function byId(id) { return recs.filter(function (r) { return r.id === id; })[0] || null; }
    function drop(rec) { recs = recs.filter(function (r) { return r !== rec; }); }
    function going(r) { return r.state === 'sending' || r.state === 'resending'; }
    function waits(itemId) { return shut[itemId] === 'stored' || recs.some(function (r) { return r.item.id === itemId && going(r); }); }
    /** For the buttons and fields of the item: an old drawing of an item that is gone stays shut too. The box goes by waits(), because an unanswered request can be sent again also then. */
    function busy(itemId) { return shut[itemId] === 'gone' || waits(itemId); }
    function tell(rec, text, bad, since) { said = { title: rec.item.title, text: text, bad: bad, since: since || [] }; return said; }

    // A reload or a closed tab ends the wait for an answer: whether the request is stored is not known any more.
    try {
      var kept = JSON.parse(env.storage.get() || 'null');
      if (kept && kept.v === 1) {
        drafts = kept.drafts; recs = kept.recs;
        recs.forEach(function (r) { if (going(r)) r.state = 'unanswered'; });
        save();
      }
    } catch (e) { drafts = {}; recs = []; }

    /** The ledger refused the request, or it never reached the ledger: the record stays only for words that are nowhere else. */
    function over(rec) { if (rec.typed !== '' && textOf(rec.item, rec.field) !== rec.typed) rec.state = 'refused'; else drop(rec); }
    /** A result of one sending. The ledger's word counts whichever sending it answers; that a sending failed says something only while that sending is awaited. */
    function result(rec, res) {
      if (byId(rec.id) !== rec) return; // over, or deleted by the reader
      if (res.ok) {
        drop(rec);
        if (rec.typed !== '' && textOf(rec.item, rec.field) === rec.typed) delete drafts[keyOf(rec.item, rec.field)];
        shut[rec.item.id] = 'stored';
        tell(rec, env.say.stored(rec.shown, res), false, res.since);
      } else if (res.reason === 'not-open') {
        over(rec);
        var line = tell(rec, env.say.closed(null), true);
        Promise.resolve().then(function () { return env.stands(rec.item, res.stands); }).then(function (s) { if (s && said === line) { line.text = env.say.closed(s); changed(); } }, function () {});
      } else { over(rec); tell(rec, env.say.refused(res.reason), true); }
      changed();
      env.refresh();
    }
    function failed(rec, attempt, e) {
      if (byId(rec.id) !== rec || rec.attempt !== attempt || !going(rec)) return;
      if (e.turnedAway) { if (rec.state === 'resending') rec.state = 'unanswered'; else over(rec); tell(rec, e.message, true); }
      else { rec.state = 'unanswered'; tell(rec, env.say.lost(e), true); }
      changed();
      env.refresh();
    }
    function go(rec) {
      var attempt = rec.attempt = rec.attempt + 1;
      said = null;
      changed(); // written down with its id before it is sent
      env.later(function () { failed(rec, attempt, { late: true }); }, NO_ANSWER_MS);
      var answer;
      try { answer = Promise.resolve(env.send(rec.op, Object.assign({ commandId: rec.id }, rec.body))); } catch (e) { answer = Promise.reject(e); }
      answer.then(function (res) { result(rec, res && typeof res === 'object' ? res : { ok: false, reason: 'refused' }); }, function (e) { failed(rec, attempt, e); });
    }

    return {
      text: textOf,
      /** What the field holds now. Blanks alone are no draft. */
      type: function (item, field, text) {
        if (textOf(item, field) === text) return;
        if (String(text).trim() === '') delete drafts[keyOf(item, field)]; else drafts[keyOf(item, field)] = { item: item, field: field, text: String(text) };
        changed();
      },
      busy: busy,
      /** The line about an earlier press ends with the next press, also with a first tap that sends nothing. */
      clear: function () { if (said !== null) { said = null; env.changed(); } },
      /** A press on a button of an item: always a new request. carries: the words of the field are in the body. shown: the request in words. */
      press: function (item, op, body, field, carries, shown) {
        if (busy(item.id)) return;
        var rec = { id: env.newId(), item: item, op: op, body: body, field: field, typed: carries ? textOf(item, field) : '', shown: shown, state: 'sending', attempt: 0 };
        recs.push(rec);
        go(rec);
      },
      /** The kept request goes out again, as it is and with its id. */
      resend: function (id) { var rec = byId(id); if (!rec || rec.state !== 'unanswered' || waits(rec.item.id)) return; rec.state = 'resending'; go(rec); },
      /** The reader gives a record up. fieldGone: its field is not on the page, so the same words there go with it. */
      remove: function (id, fieldGone) {
        var rec = byId(id);
        if (!rec || going(rec)) return;
        drop(rec);
        if (fieldGone && rec.typed !== '' && textOf(rec.item, rec.field) === rec.typed) delete drafts[keyOf(rec.item, rec.field)];
        changed();
      },
      removeDraft: function (key) { delete drafts[key]; changed(); },
      /** A read that succeeded: the open items. */
      read: function (ids) { open = {}; ids.forEach(function (id) { open[id] = true; }); Object.keys(shut).forEach(function (id) { if (open[id]) delete shut[id]; else shut[id] = 'gone'; }); env.changed(); },
      said: function () { return said; },
      /** What the box shows: requests that are not known to be stored, or refused with their words, and words whose item is not open. drawn(item id, field): the field is on the page. */
      box: function (drawn) {
        var rows = recs.filter(function (r) { return r.state !== 'sending'; }).map(function (r) { return { id: r.id, item: r.item, field: r.field, state: r.state, text: r.state === 'refused' ? r.typed : r.shown, busy: waits(r.item.id) }; });
        Object.keys(drafts).forEach(function (k) {
          var d = drafts[k];
          if (open === null || open[d.item.id] || drawn(d.item.id, d.field)) return;
          if (recs.some(function (r) { return r.item.id === d.item.id && r.field === d.field && r.typed === d.text; })) return; // shown once
          rows.push({ key: k, item: d.item, state: 'left', text: d.text, busy: false });
        });
        return rows;
      },
      /** Something would be lost with the tab. */
      unsaved: function () { return recs.length > 0 || Object.keys(drafts).length > 0; },
      forgetStorage: function () { env.storage.del(); }
    };
  }
`;
