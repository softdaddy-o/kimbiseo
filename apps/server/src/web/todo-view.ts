// The todo page (#/todo, #/todo/<itemId>): draws what `KimTodo` (todo-logic.ts) decides. Part of the page script (a fragment put inside the page function
// after the module pages). The page state, the groups, and the buttons come from the logic; this file draws them and turns a click into an event of the
// state table. What becomes of a press is in requests.ts. Text goes in with `textContent` only. No backslash and no backtick, so it needs no escaping.

/** The todo part of the page script. */
export const TODO_VIEW_SCRIPT = `
  // ---- the todo page: what kim todo shows, answered with the call kim todo answer makes ----
  var TD = root.KimTodo;
  var todoState = TD.initial();
  var todoData = null; // { items, arg } as the last refresh gave them
  var todoDisarm = null; // { at, id } of the one pending timer, or null
  var todoDraw = '';

  /** The page is on screen only on its own route. */
  function todoOnPage() { var r = route(); return r.name === 'page' && r.key === 'todo'; }
  /**
   * The disarm timer is owned here and nowhere else: after every event it is made to match the state (a timer exists exactly while a tap is armed, for that
   * arm), so leaving the page, opening another item or any change that ends the arm removes it.
   */
  function todoSyncTimer() {
    var at = todoState.armed ? todoState.armed.at : null;
    if (todoDisarm && todoDisarm.at === at) return;
    if (todoDisarm) { clearTimeout(todoDisarm.id); todoDisarm = null; }
    if (at === null) return;
    todoDisarm = { at: at, id: setTimeout(function () { todoDisarm = null; todoEvent({ type: 'disarm' }); }, TD.ARM_MS + 50) };
  }
  /** One event of the state table. Returns the call to make, or null. */
  function todoEvent(ev) {
    var r = TD.step(todoState, ev, Date.now());
    var changed = r.state !== todoState;
    todoState = r.state;
    todoSyncTimer();
    if (changed) drawTodoNow();
    return r.effect;
  }
  /** Leaving the page or opening another item: a first tap is over. */
  function todoLeave() { if (todoState.armed) todoEvent({ type: 'leave' }); }

  var TODO_FIELD = { answerTodo: 'own', withdrawDecision: 'dismiss', assignTodo: 'assign' }; // the field whose words a call carries
  /** A press on a button: the first tap of two, or the request (requests.ts). ev: what the state table needs besides the item. */
  function todoPress(item, ev) {
    answerTap();
    var effect = todoEvent(Object.assign({ type: 'press', item: item }, ev));
    if (!effect) return;
    var req = effect.req; var kept = TD.itemOf(item);
    var words = effect.call === 'assignTodo' ? req.to : effect.call === 'withdrawDecision' ? req.reason : req.text;
    var name = effect.call === 'assignTodo' ? T('Hand over') : effect.call === 'withdrawDecision' ? T('Dismiss (wrong request)') : req.ack ? T('You have seen it') : req.acceptRecommended ? TD.controls(item).acceptLabel || T('Accept the recommended answer') : null;
    var shown = name === null ? TD.inWords(kept, req.choice, words) : name + (words ? ': ' + words : '');
    answers.press(kept, effect.call, Object.assign({ actor: AUTHOR, by: AUTHOR }, req), TODO_FIELD[effect.call], words !== undefined, shown);
  }
  function todoField(item, field, node) { return answerField(node, TD.itemOf(item), field); }
  function todoItemById(id) { var rows = (todoData && todoData.items) || []; for (var i = 0; i < rows.length; i++) if (rows[i].id === id) return rows[i]; return null; }

  function todoButtons(item) {
    var c = TD.controls(item);
    var box = el('div', 'kw-todo-actions');
    // A question takes the owner's words with a choice (feedback on a result, what to do next, a note) or alone, as the answer.
    var wordsBox = null;
    if (c.own) {
      wordsBox = todoField(item, 'own', el('textarea')); wordsBox.placeholder = c.own === 'review' ? T('Your words (feedback, or what to do next)') : T('Write your own answer'); wordsBox.setAttribute('aria-label', T('Your own answer'));
    }
    var armed = todoState.armed && todoState.armed.itemId === item.id ? todoState.armed.what : null;
    function press(what, input, label, primary, allows) {
      var again = armed === what;
      var b = UI.button({ variant: primary ? 'primary' : 'ghost', label: again ? T('Tap again to confirm') + ': ' + label : label, onClick: function () {
        if (wordsBox) wordsBox.kwRead();
        todoPress(item, { what: what, input: wordsBox ? Object.assign({}, input, { text: wordsBox.value }) : input });
      } });
      box.appendChild(answerButton(b, item, allows));
    }
    if (c.kind === 'choice') c.options.forEach(function (o) { press('choice:' + o.id, { choice: o.id }, (o.label || o.id) + (o.recommended ? ' (' + T('recommended') + ')' : ''), o.recommended); });
    if (c.accept) press('accept', { acceptRecommended: true }, c.acceptLabel || T('Accept the recommended answer'), !!c.acceptLabel);
    if (c.own) {
      var judged = function () { return TD.ownWords(wordsBox.value, c.own); };
      var hint = el('p', 'meta kw-own-hint'); hint.setAttribute('data-answer', item.id);
      hint.kwSync = function () { var w = judged(); hint.textContent = T(w.hint, w.max ? { max: w.max } : null); };
      hint.kwSync();
      box.appendChild(wordsBox); box.appendChild(hint);
      press('own', { own: true }, T('Send my own answer'), true, function () { return judged().send; });
    }
    if (c.ack) press('ack', { ack: true }, T('I have seen it'), true);
    if (c.kind === 'value') box.appendChild(el('p', 'meta', T('To give a value for each item, use') + ' kim todo answer ' + item.id));
    if (c.kind === 'none' && !c.ack) box.appendChild(el('p', 'meta', T('This item is completed by its own fact, not by an answer.')));
    return box;
  }
  function todoDue(item) {
    if (!item.dueAt) return null;
    var late = Date.parse(item.dueAt) <= Date.now();
    return el('p', late ? 'bad' : 'meta', (late ? T('Overdue since') : T('Due')) + ' ' + when(item.dueAt) + (item.onDue ? ' (' + W.word('due', item.onDue) + (item.defaultOption ? ': ' + (TD.itemOf(item).labels[item.defaultOption] || item.defaultOption) : '') + ')' : ''));
  }
  function originText(o) {
    if (o.source === 'ask') return o.question;
    if (o.source === 'task') return T('Waiting for work ({state})', { state: W.word('task', o.state) });
    if (o.source === 'decision') return o.question;
    if (o.source === 'feedback') return T('{a} of {b} documents have a sent text; {c} are typed and not sent', { a: o.written, b: o.items, c: o.drafts });
    if (o.source === 'request') return T('Roadmap write request {op} {target}, asked by {by}', { op: W.word('op', o.op), target: o.target, by: W.person(o.by) });
    return T('Change list {ref}', { ref: o.ref }) + (o.description ? ': ' + o.description : '');
  }
  /**
   * The owner card (owner-card.md): every row the server built, drawn as it came (label, then text or list), the missing-fields row marked, then the commands that
   * answer it. Nothing is added and nothing is left out, so the page shows what kim todo show prints.
   */
  /** A fixed sentence is shown in the language of the page; what the asker wrote is shown as written. */
  function cardSay(text, say) {
    if (!say) return text;
    if (Array.isArray(say)) return say.map(function (x) { return cardSay('', x); }).join(', ');
    var vals = {};
    Object.keys(say.vals || {}).forEach(function (k) { var v = say.vals[k]; vals[k] = typeof v === 'string' ? T(v) : v.at ? W.full(v.at) : v.is; });
    return T(say.key, vals);
  }
  /** One entry of a list: its name, then each part on a line of its own; a page to read is a link with its name. */
  function cardLine(p) {
    var li = el('li', '', p.link ? '' : cardSay(p.head, p.words));
    if (p.link) { var open = el('a', '', p.head); open.href = p.link; li.appendChild(open); }
    p.notes.forEach(function (n) {
      var row = el('div', 'kw-card-note', T(n.word) + (n.text === '' ? '' : ': '));
      if (n.link) { var a = el('a', '', n.text); a.href = n.link; row.appendChild(a); } else if (n.text !== '') row.appendChild(document.createTextNode(cardSay(n.text, n.words)));
      li.appendChild(row);
    });
    return li;
  }
  function drawCard(card) {
    var box = el('div', 'kw-card');
    card.rows.forEach(function (r) {
      var row = el('div', 'kw-card-row' + (r.key === 'missing' ? ' bad' : ''));
      row.appendChild(el('strong', 'kw-card-label', r.labelWords ? cardSay('', r.labelWords) : T(r.label)));
      if (r.list) { var ul = el('ul', 'kw-card-list'); (r.parts ? r.parts.map(cardLine) : r.list.map(function (l) { return el('li', '', l); })).forEach(function (l) { ul.appendChild(l); }); row.appendChild(ul); }
      else row.appendChild(el('span', 'kw-card-text', ' ' + (r.fixed ? T(r.text) : cardSay(r.text || '', r.words))));
      box.appendChild(row);
    });
    if (card.commands.length > 0) box.appendChild(UI.cliLine(T('Answer with:'), card.commands.map(function (l) { return l.indexOf(TD.OWN_WORDS + '  ') === 0 ? T(TD.OWN_WORDS) + l.slice(TD.OWN_WORDS.length) : l; })));
    return box;
  }
  function todoCard(item) { return todoData ? TD.cardOf(todoData.cards, item.id) : null; }
  /** One card that cannot be drawn is said in its own place; the others are still drawn. */
  function todoSafeRow(item) {
    try { return todoRow(item); } catch (e) {
      var li = el('li', 'card');
      var link = el('a', 'q', item.title); link.href = TD.routeOf(item.id); li.appendChild(link);
      li.appendChild(el('p', 'kw-card-row bad', T('This card could not be drawn.') + ' ' + (e && e.message ? e.message : '')));
      return li;
    }
  }
  function todoRow(item) {
    var card = el('li', 'card');
    card.appendChild(el('p', 'meta', (item.taskId ? ref(item.taskId) + ' - ' : '') + when(item.since) + (item.reversible === false ? ' - ' + T('cannot be taken back') : '')));
    var o = item.origin;
    // Work has nothing to answer here: its title opens the task, which is there whichever list was chosen.
    var link = el('a', 'q', item.title); link.href = o.source === 'task' ? '#/item/' + encodeURIComponent(o.taskId) : TD.routeOf(item.id); card.appendChild(link);
    var oc = todoCard(item);
    if (oc) card.appendChild(drawCard(oc)); else card.appendChild(el('p', '', originText(o)));
    if (item.kind === 'answer' && todoData && todoData.reports) { var list = todoData.reports[item.taskId || item.projectId] || []; var rs = list.filter(function (a) { return a && a.kind === 'report'; }).sort(function (a, b) { return Date.parse(b.registeredAt || '') - Date.parse(a.registeredAt || ''); }); var a = rs[0]; if (a) { var meta = a.meta && typeof a.meta === 'object' ? a.meta : {}; var modified = typeof meta.modifiedAt === 'string' ? meta.modifiedAt : null; var attached = a.registeredAt || null; var line = el('p', 'meta'); var href = a.taskId ? '#/doc/' + encodeURIComponent(a.taskId) + '/' + encodeURIComponent(a.id) : (typeof a.path === 'string' && /^https?:\\/\\//i.test(a.path) ? a.path : null); if (href) { var link = el('a', '', T('Latest report')); link.href = href; line.appendChild(link); } else line.appendChild(document.createTextNode(T('Latest report'))); line.appendChild(document.createTextNode(' ' + (modified && attached && Date.parse(modified) > Date.parse(attached) ? T('attached after file update') + ' ' : ''))); if (modified) line.appendChild(timeCell(modified)); if (modified) line.appendChild(document.createTextNode(' / ')); line.appendChild(timeCell(attached)); card.appendChild(line); } }
    var d = todoDue(item); if (d) card.appendChild(d);
    card.appendChild(todoButtons(item));
    return card;
  }
  /** One decision: the fields of kim decision show, then the buttons of the item while it is open (the same answer path as kim todo answer). */
  function decisionDetail(box, item, id, row) {
    var v = TD.decisionView(row);
    if (!v) { box.appendChild(el('p', 'meta', T('This decision is not there or cannot be read:') + ' ' + id)); return; }
    box.appendChild(el('h3', '', v.question));
    box.appendChild(el('p', 'meta', W.word('decision', v.state) + ' - ' + W.person(v.by) + (v.reversible ? '' : ' - ' + T('cannot be taken back'))));
    var dc = item && v.state === 'open' ? todoCard(item) : null;
    if (dc) {
      box.appendChild(drawCard(dc));
      if (v.taskId) { var t0 = el('a', '', ref(v.taskId)); t0.href = '#/item/' + encodeURIComponent(v.taskId); box.appendChild(UI.kv([[T('Task'), t0]])); }
      box.appendChild(todoButtons(item)); box.appendChild(dismissForm(item));
      return;
    }
    box.appendChild(el('p', '', v.context));
    var ul = el('ul', 'kw-todo-options');
    v.options.forEach(function (o) {
      var li = el('li', '', o.id + (o.recommended ? ' (' + T('recommended') + ')' : '') + ': ' + o.label);
      o.pros.forEach(function (p) { li.appendChild(el('div', 'meta', '+ ' + p)); });
      o.cons.forEach(function (c) { li.appendChild(el('div', 'meta', '- ' + c)); });
      ul.appendChild(li);
    });
    box.appendChild(ul);
    if (v.recommendWhy) box.appendChild(el('p', 'meta', T('Why recommended') + ': ' + v.recommendWhy));
    if (v.result && v.result.chosen) box.appendChild(el('p', '', T('Decided') + ': ' + v.result.chosen + ' - ' + W.person(v.result.by) + ' ' + when(v.result.at) + (v.result.note ? ': ' + v.result.note : '')));
    if (v.result && v.result.answer) { box.appendChild(el('p', '', T('Decided') + ': ' + T('Your own answer') + ' - ' + when(v.result.at))); box.appendChild(el('p', 'kw-own-answer', v.result.answer)); }
    if (v.result && !v.result.chosen && !v.result.answer) box.appendChild(el('p', 'meta', (v.result.dismissed ? T('Dismissed') : T('Withdrawn')) + ' ' + when(v.result.at) + (v.result.reason ? ': ' + v.result.reason : '')));
    if (v.taskId) { var t = el('a', '', ref(v.taskId)); t.href = '#/item/' + encodeURIComponent(v.taskId); box.appendChild(UI.kv([[T('Task'), t]])); }
    if (item && v.state === 'open') { box.appendChild(todoButtons(item)); box.appendChild(dismissForm(item)); }
  }
  /** A decision filed by mistake is closed here with an optional reason; the one who filed it reads the reason in the task. */
  function dismissForm(item) {
    var f = el('div', 'kw-todo-dismiss');
    f.appendChild(el('p', 'meta', T('Wrong request? Dismiss it; the one who filed it sees your reason.')));
    var inp = todoField(item, 'dismiss', document.createElement('input')); inp.type = 'text'; inp.maxLength = 200; inp.setAttribute('aria-label', T('Reason for dismissing')); inp.placeholder = T('Reason (optional)');
    var b = UI.button({ variant: 'ghost', label: T('Dismiss (wrong request)'), onClick: function () { inp.kwRead(); todoPress(item, { what: 'dismiss', input: { dismiss: true, reason: inp.value } }); } });
    f.appendChild(inp); f.appendChild(answerButton(b, item));
    return f;
  }
  function todoDetail(box, item, id) {
    var back = el('a', 'kw-back', '< ' + T('To do')); back.href = TD.routeOf(null); box.appendChild(back);
    if (id.indexOf('decision:') === 0 && todoData.decision !== undefined) { decisionDetail(box, item, id, todoData.decision); return; }
    if (!item) { box.appendChild(el('p', 'meta', T('This item is not open any more.') + ' ' + id)); return; }
    box.appendChild(el('h3', '', item.title));
    var o = item.origin;
    var oc = todoCard(item);
    if (oc) box.appendChild(drawCard(oc)); else box.appendChild(el('p', '', originText(o)));
    var pairs = [[T('Kind'), W.word('act', item.kind)], [T('Since'), when(item.since)], [T('For'), W.people(item.actors)]];
    if (item.reversible === false) pairs.push([T('Answer'), T('cannot be taken back: tap twice')]);
    if (item.taskId) { var t = el('a', '', ref(item.taskId)); t.href = '#/item/' + encodeURIComponent(item.taskId); pairs.push([T('Task'), t]); }
    item.targets.forEach(function (x) {
      if (x.type === 'task' && x.ref === item.taskId) return; // the task is already listed above
      pairs.push([W.word('target', x.type), x.label || x.ref]); });
    box.appendChild(UI.kv(pairs));
    var d = todoDue(item); if (d) box.appendChild(d);
    box.appendChild(todoButtons(item));
    if (o.source === 'ask') {
      var to = todoField(item, 'assign', el('input', '')); to.type = 'text'; to.placeholder = T('Hand to (actor)'); to.setAttribute('aria-label', T('Hand to (actor)'));
      var go = UI.button({ variant: 'ghost', label: T('Hand over'), onClick: function () { to.kwRead(); if (to.value.trim() !== '') todoPress(item, { what: 'assign:' + to.value.trim(), assign: to.value.trim() }); } });
      var form = el('div', 'kw-todo-actions'); form.appendChild(to); form.appendChild(answerButton(go, item)); box.appendChild(form);
    }
  }

  /** Whose items are listed: the owner's, everyone's (the actor all; the server allows it to the owner and a coordinator), or the ready tasks open to any person, with their number. A change reads the list again. */
  function todoPicker() {
    var box = el('div', 'kw-todo-actions');
    box.appendChild(el('span', 'meta', T('For')));
    var picks = [['me', T('Me')], ['all', T('Everyone')]];
    if (typeof todoData.anyone === 'number') picks.push([PG.ANY_PERSON, T('Ready for anyone ({n})', { n: todoData.anyone })]);
    picks.forEach(function (o) {
      var on = (todoData.actor || 'me') === o[0];
      var b = UI.button({ variant: on ? 'primary' : 'ghost', label: o[1], onClick: function () { if (!on) { PG.setTodoActor(o[0]); todoLeave(); refresh(); } } });
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
      box.appendChild(b);
    });
    return box;
  }

  /** The page of the last data and the current state; the same state and data draw nothing again (focus and scroll stay). */
  function drawTodoNow() {
    if (!todoData || !todoOnPage()) return; // a late answer or timer never draws into another page
    var box = $('page');
    var sig = JSON.stringify([todoData, todoState]);
    if (sig === todoDraw && box.querySelector('.kw-todo')) return;
    if (box.contains(document.activeElement) && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA') && box.querySelector('.kw-todo')) return; // a field being typed in is not redrawn under the hand
    todoDraw = sig;
    box.textContent = '';
    var page = el('div', 'kw-todo');
    var head = el('div', 'kw-pagehead');
    head.appendChild(el('h2', '', T('To do')));
    var upd = el('span', 'meta', T('Updated {t}', { t: W.now() })); upd.id = 'page-updated'; head.appendChild(upd);
    page.appendChild(head);
    page.appendChild(UI.cliLine(T('Same in the CLI:'), TD.cli({ itemId: todoData.arg || null, actor: todoData.actor })));
    if (!todoData.arg) page.appendChild(todoPicker());
    if (todoState.name === 'failed') page.appendChild(el('p', 'bad', T('The list could not be read: {reason}', { reason: todoState.reason || '' })));
    if (!todoData.items) { if (todoState.name !== 'failed') page.appendChild(el('p', 'meta', T('Loading'))); box.appendChild(page); return; }
    if (todoData.arg) todoDetail(page, todoItemById(todoData.arg), todoData.arg);
    else {
      var s = TD.summary(todoData.items, Date.now());
      page.appendChild(el('p', 'meta', s.open === 0 ? T('Nothing waits for you.') : T('{n} open, {m} overdue', { n: s.open, m: s.overdue })));
      TD.groups(todoData.items, Date.now()).forEach(function (g) {
        page.appendChild(el('h3', '', T(g.label) + ' (' + g.rows.length + ')'));
        var ul = el('ul', 'cards'); g.rows.forEach(function (i) { ul.appendChild(todoSafeRow(i)); }); page.appendChild(ul);
      });
    }
    box.appendChild(page);
  }

  /** Called at each refresh with what KimPages.load gave: the items, or { pageError }. */
  function renderTodo(data, arg) {
    if (todoData && todoData.arg !== (arg || '')) todoLeave(); // another item: the arm of the last one ends
    if (data.pageError) { todoEvent({ type: 'read-failed', reason: data.pageError }); if (!todoData) todoData = { items: null, arg: arg || '' }; else todoData = { items: todoData.items, arg: arg || '', actor: todoData.actor, decision: todoData.decision, reports: todoData.reports, anyone: todoData.anyone }; drawTodoNow(); return; }
    todoData = { items: data.items, arg: arg || '', actor: data.actor, decision: data.decision, reports: data.reports, cards: data.cards || null, anyone: data.anyone };
    todoEvent({ type: 'response', ids: (data.items || []).map(function (i) { return i.id; }) });
    drawTodoNow();
  }
`;
