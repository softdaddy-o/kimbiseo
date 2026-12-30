// The page of one feedback request (#/feedback/<id>, docs/architecture/feedback-requests.md 6): a list of documents, each with a field for the owner's words. What is typed is kept by
// feedback-logic.ts; this file draws it. The parts are made once for a request and changed in place, so nothing moves under the hand that types. Part of the page script (a fragment put
// inside the page function). Text goes in with textContent only. No backslash and no backtick, so it needs no escaping.

export const FEEDBACK_VIEW_SCRIPT = `
  // ---- the page of one feedback request: what kim feedback show shows, and the fields to write in ----
  var FB_KEY = 'kim.feedback:';
  var fb = makeFeedback({
    call: function (op, body) { return core ? core.call(op, Object.assign({ by: AUTHOR }, body)) : Promise.reject(new Error('signed out')); },
    newId: function () { return core.newCommandId(); },
    later: function (fn, ms) { return setTimeout(fn, ms); },
    cancel: function (t) { clearTimeout(t); },
    storage: {
      get: function (k) { try { return root.localStorage.getItem(k) || root.sessionStorage.getItem(k); } catch (e) { return null; } },
      set: function (k, v) { var t = tabOnly(); place(t).setItem(k, v); place(!t).removeItem(k); },
      del: function (k) { try { root.localStorage.removeItem(k); root.sessionStorage.removeItem(k); } catch (e) { /* nothing is kept then */ } }
    },
    changed: function () { fbDraw(); },
    refresh: function () { refresh(); }
  });
  var fbParts = null; // the nodes of the request on the screen: { id, head, note, items: { id: {...} }, bar }
  var fbArm = null; // the timer of the first tap on "This is all"
  function fbOnPage() { var r = route(); return r.name === 'page' && r.key === 'feedback'; }
  function fbForget() {
    fb.reset(); fbParts = null;
    [root.localStorage, root.sessionStorage].forEach(function (s) { try { var out = []; for (var i = 0; i < s.length; i++) if (s.key(i).indexOf(FB_KEY) === 0) out.push(s.key(i)); out.forEach(function (k) { s.removeItem(k); }); } catch (e) { /* nothing is kept then */ } });
  }
  document.addEventListener('visibilitychange', function () { if (document.hidden) fb.flush(); });
  window.addEventListener('beforeunload', function (e) { if (fb.unkept()) { e.preventDefault(); e.returnValue = ''; } });

  var FB_REASON = {
    'no-answer': T('No answer came. It is not known whether this was sent. The page looks again by itself.'),
    stale: T('Another device changed this meanwhile. Nothing was sent. Look at the text and send it again.'),
    'not-open': T('This request is closed. Nothing was sent.'),
    'item-full': T('The texts of one document have reached their limit. Nothing was sent.'),
    'draft-not-sent': T('A text is typed and not sent. Send it or delete it first.'),
    'not-owner': T('Only the owner can write here. Nothing was sent.')
  };
  function fbSaid() {
    var s = fb.said();
    if (!s) return '';
    return s.bad ? FB_REASON[s.reason] || T('Not stored: {reason}', { reason: s.reason }) : T('Sent: {n}', { n: s.sent });
  }
  function fbSaveLine(c) {
    if (c.text.length > fb.MAX) return { bad: true, text: T('The text has {n} characters; at most {max} can be sent at once.', { n: c.text.length, max: fb.MAX }) };
    if (c.state === 'sending') return { text: T('Sending ...') };
    if (c.state === 'conflict') return { bad: true, text: T('Another device has a different text for this document. Choose which one stays.') };
    if (!c.kept) return { bad: true, text: T('This browser cannot keep these words. If you close or reload the page, they are lost.') };
    if (c.state === 'failed') return { bad: true, text: T('Kept on this device only. Saving on the server is tried again by itself.') };
    if (c.state === 'waiting' || c.state === 'saving') return { text: T('Saving ...') };
    return { text: c.text.trim() === '' ? '' : T('Saved {t}, not sent yet', { t: c.at ? W.clock(c.at) : W.now() }) };
  }

  /** Something was sent about the document, here or before on another page. */
  function fbWritten(item) { return item.texts.length > 0 || !!item.sentBefore; }
  function fbItem(item) {
    var p = { el: el('li', 'card kw-fb-item'), sent: -1 };
    var d = el('details', ''); p.fold = d; p.el.appendChild(d);
    var s = el('summary', 'kw-fb-head'); s.appendChild(el('span', 'q', item.id + '. ' + item.title));
    p.mark = el('span', 'kw-badge'); s.appendChild(p.mark); d.appendChild(s);
    if (item.summary) d.appendChild(el('p', 'kw-fb-text', item.summary));
    if (item.link) { var a = el('a', 'kw-fb-link', T('Open the document')); a.href = item.link; a.target = '_blank'; a.rel = 'noopener noreferrer'; d.appendChild(a); }
    if (item.questions.length > 0) { d.appendChild(el('p', 'meta', T('Questions about it'))); var ul = el('ul', 'kw-card-list'); item.questions.forEach(function (q) { ul.appendChild(el('li', '', q)); }); d.appendChild(ul); }
    p.texts = el('div', ''); d.appendChild(p.texts);
    p.label = el('label', 'kw-label', ''); p.label.htmlFor = 'fb-' + item.id; d.appendChild(p.label);
    p.field = el('textarea', 'kw-fb-field'); p.field.id = 'fb-' + item.id; d.appendChild(p.field);
    p.field.addEventListener('input', function () { fb.type(item.id, p.field.value); });
    p.line = el('p', 'meta', ''); p.line.setAttribute('role', 'status'); d.appendChild(p.line);
    p.other = el('div', 'kw-fb-other');
    p.otherText = el('p', 'kw-own-answer', '');
    var acts = el('div', 'actions');
    acts.appendChild(UI.button({ label: T('Keep the text in the field'), onClick: function () { fb.keepMine(item.id); } }));
    acts.appendChild(UI.button({ label: T('Take the other text'), onClick: function () { fb.takeOther(item.id); } }));
    p.other.appendChild(el('p', 'meta', T('The other text:'))); p.other.appendChild(p.otherText); p.other.appendChild(acts); d.appendChild(p.other);
    p.send = UI.button({ variant: 'primary', label: T('Send'), onClick: function () { p.field.blur(); fb.send([item.id]); } }); d.appendChild(p.send);
    return p;
  }
  function fbBuild(doc) {
    var m = doc.request; var box = $('page'); box.textContent = '';
    var page = el('div', 'kw-fb'); fbParts = { id: doc.id, items: {} };
    var back = el('a', 'kw-back', '< ' + T('To do')); back.href = '#/todo'; page.appendChild(back);
    page.appendChild(el('h2', '', m.title));
    if (m.intro) page.appendChild(el('p', 'kw-fb-text', m.intro));
    fbParts.head = el('p', 'meta', ''); page.appendChild(fbParts.head);
    var task = el('a', 'kw-fb-link', T('The task: {id}', { id: ref(doc.taskId) })); task.href = '#/item/' + encodeURIComponent(doc.taskId); page.appendChild(task);
    var list = el('ol', 'cards kw-fb-list'); var opened = false;
    m.items.forEach(function (item) {
      var p = fbParts.items[item.id] = fbItem(item);
      // Something typed is never behind a fold; else the first document without a text is the one to begin with.
      var next = !opened && !fbWritten(item);
      if (m.state === 'open' && (next || fb.cell(item.id).text.trim() !== '')) p.fold.open = true;
      if (next) opened = true;
      list.appendChild(p.el);
    });
    page.appendChild(list);
    var bar = el('div', 'kw-fb-bar'); fbParts.bar = bar;
    fbParts.count = el('strong', '', ''); bar.appendChild(fbParts.count);
    fbParts.all = UI.button({ variant: 'primary', label: '', onClick: function () { fb.send(fb.readyIds()); } }); bar.appendChild(fbParts.all);
    fbParts.end = UI.button({ variant: 'ghost', label: '', onClick: fbEnd }); bar.appendChild(fbParts.end);
    fbParts.said = el('p', '', ''); fbParts.said.setAttribute('role', 'status'); bar.appendChild(fbParts.said);
    page.appendChild(bar);
    page.appendChild(UI.cliLine(T('Same in the CLI:'), ['kim feedback show ' + doc.id]));
    box.appendChild(page);
  }
  /** Two taps: a closed request takes no more words. */
  function fbEnd() {
    if (fbArm === null) { fbArm = setTimeout(function () { fbArm = null; fbDraw(); }, root.KimTodo.ARM_MS); fbDraw(); return; }
    clearTimeout(fbArm); fbArm = null; fb.end(); fbDraw();
  }
  function fbPut(node, text) { if (node.textContent !== text) node.textContent = text; }
  function fbDraw() {
    var doc = fb.doc();
    if (!doc || !fbOnPage() || !fbParts || fbParts.id !== doc.id) return;
    var m = doc.request; var open = m.state === 'open'; var typed = fb.typed().length; var ready = fb.readyIds();
    fbPut(fbParts.head, open ? T('{a} of {b} documents have a sent text. What you type is saved by itself; it goes out when you press Send.', { a: doc.written, b: doc.items })
      : m.state === 'closed' ? T('This request is closed since {t}. You can read it here.', { t: W.full(m.closedAt) }) : T('This request was taken back {t}. You can read it here.', { t: W.full(m.closedAt) }));
    m.items.forEach(function (item) {
      var p = fbParts.items[item.id]; var c = fb.cell(item.id); var words = c.text.trim() !== '';
      var mark = words ? T('Not sent') : fbWritten(item) ? T('Written') : T('Not yet');
      fbPut(p.mark, mark); p.mark.className = 'kw-badge kw-badge--' + (words ? 'warn' : fbWritten(item) ? 'state-done' : 'muted');
      if (p.sent !== item.texts.length) {
        p.sent = item.texts.length; p.texts.textContent = '';
        if (item.sentBefore) { p.texts.appendChild(el('p', 'meta', T('You sent this {t}, on another page', { t: W.full(item.sentBefore.at) }))); p.texts.appendChild(el('p', 'kw-own-answer kw-fb-sent', item.sentBefore.text)); }
        item.texts.forEach(function (t) { p.texts.appendChild(el('p', 'meta', T('You sent this {t}', { t: W.full(t.at) }))); p.texts.appendChild(el('p', 'kw-own-answer kw-fb-sent', t.text)); });
      }
      fbPut(p.label, fbWritten(item) ? T('Add something to it') : T('Your feedback'));
      if (p.field.value !== c.text) p.field.value = c.text;
      p.field.readOnly = !open || c.state === 'sending';
      p.field.hidden = p.label.hidden = !open && !words;
      var line = open ? fbSaveLine(c) : { text: words ? T('This was typed and not sent.') : '' };
      fbPut(p.line, line.text); p.line.className = line.bad ? 'note bad' : 'meta'; p.line.hidden = line.text === '';
      p.other.hidden = c.state !== 'conflict'; if (c.other) fbPut(p.otherText, c.other.text);
      p.send.hidden = !open; p.send.disabled = !fb.ready(item.id);
    });
    fbPut(fbParts.count, T('{a} of {b} written', { a: doc.written, b: doc.items }));
    fbPut(fbParts.all.firstChild, T('Send all ({n})', { n: ready.length })); fbParts.all.hidden = !open || ready.length < 2;
    fbPut(fbParts.end.firstChild, fbArm !== null ? T('Tap again to confirm') + ': ' + T('This is all') : T('This is all'));
    fbParts.end.hidden = !open || typed > 0;
    fbPut(fbParts.said, fbSaid()); fbParts.said.className = fb.said() && fb.said().bad ? 'note bad' : 'note'; fbParts.said.hidden = fbSaid() === '';
    fbParts.bar.hidden = !open;
  }

  /** data is { feedback } or { pageError }. A read that failed changes nothing on the screen: the fields and their words stay. */
  function renderFeedback(data, id) {
    var here = fbParts && fbParts.id === id && $('page').contains(fbParts.bar);
    if (data.pageError || !data.feedback) {
      if (here) return;
      var box = $('page'); box.textContent = ''; fbParts = null;
      box.appendChild(el('p', 'bad', data.pageError ? T('This request could not be read. It is tried again by itself.') : T('There is no such feedback request.')));
      return;
    }
    fb.load(data.feedback);
    if (!here) fbBuild(data.feedback);
    fbDraw();
  }
`;
