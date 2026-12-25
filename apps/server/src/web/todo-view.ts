// The todo page (#/todo, #/todo/<itemId>): draws what `KimTodo` (todo-logic.ts) decides. Part of the page script (a fragment put inside the page function
// after the module pages). The page state, the groups, the buttons and the requests all come from the logic; this file only draws them and turns a click
// into an event of the state table. Text goes in with `textContent` only. No backslash and no backtick, so it needs no escaping.

/** The todo part of the page script. */
export const TODO_VIEW_SCRIPT = `
  // ---- the todo page: what kim todo shows, answered with the call kim todo answer makes ----
  var TD = root.KimTodo;
  var todoState = TD.initial();
  var todoData = null; // { items, arg } as the last refresh gave them
  var todoDisarm = null; // { at, id } of the one pending timer, or null
  var todoDraw = '';
  function timeCell(iso) { if (!iso) return el('span', '', '-'); var s = el('span', '', when(iso)); s.title = iso; return s; }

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
  /** One event of the state table; the effect it returns is the one call to make. */
  function todoEvent(ev) {
    // A press ends the typing: a phone keeps the focus in the field when a button is tapped, and a focused field holds back the drawing of what the press did.
    var typing = document.activeElement;
    if (ev.type === 'press' && typing && (typing.tagName === 'INPUT' || typing.tagName === 'TEXTAREA') && $('page').contains(typing)) typing.blur();
    var r = TD.step(todoState, ev, Date.now());
    var changed = r.state !== todoState;
    todoState = r.state;
    todoSyncTimer();
    if (r.effect) todoRun(r.effect);
    if (changed) drawTodoNow();
  }
  /** Leaving the page or opening another item: ends an arm and a shown refusal. */
  function todoLeave() { todoSince = []; if (todoState.armed || todoState.name === 'refused' || todoDisarm) todoEvent({ type: 'leave' }); }

  function todoRun(effect) {
    if (effect.call === 'todo') { refresh(); return; }
    var req = Object.assign({ actor: AUTHOR, by: AUTHOR }, effect.req);
    core.mod('ledger', effect.call, req).then(function (res) {
      if (res && res.ok) { todoSince = res.since || []; delete todoWords[effect.req.itemId]; todoEvent({ type: 'ok' }); } else todoEvent({ type: 'refused', itemId: effect.req.itemId, reason: res && res.reason ? res.reason : 'refused' });
    }, function (e) { todoEvent({ type: 'refused', itemId: effect.req.itemId, reason: e.message }); });
  }

  var todoWords = {};
  var todoSince = []; // what coordinators wrote after the sentence the last answer was given to (question-brief.md)
  function todoItemById(id) { var rows = (todoData && todoData.items) || []; for (var i = 0; i < rows.length; i++) if (rows[i].id === id) return rows[i]; return null; }

  function todoButtons(item) {
    var c = TD.controls(item);
    var box = el('div', 'kw-todo-actions');
    var busy = todoState.name === 'answering';
    // A question takes the owner's words with a choice (feedback on a result, what to do next, a note) or alone, as the answer. The draft is kept per item.
    var wordsBox = null;
    if (c.own) {
      wordsBox = el('textarea'); wordsBox.value = todoWords[item.id] || ''; wordsBox.placeholder = c.own === 'review' ? T('Your words (feedback, or what to do next)') : T('Write your own answer'); wordsBox.setAttribute('aria-label', T('Your own answer'));
      wordsBox.disabled = busy;
      wordsBox.addEventListener('input', function () { todoWords[item.id] = wordsBox.value; });
    }
    var armed = todoState.armed && todoState.armed.itemId === item.id ? todoState.armed.what : null;
    function press(what, input, label, primary) {
      var again = armed === what;
      var b = UI.button({ variant: primary ? 'primary' : 'ghost', label: again ? T('Tap again to confirm') + ': ' + label : label, onClick: function () { todoEvent({ type: 'press', item: item, what: what, input: wordsBox ? Object.assign({}, input, { text: wordsBox.value }) : input }); } });
      b.disabled = busy;
      box.appendChild(b);
      return b;
    }
    if (c.kind === 'choice') c.options.forEach(function (o) { press('choice:' + o.id, { choice: o.id }, (o.label || o.id) + (o.recommended ? ' (' + T('recommended') + ')' : ''), o.recommended); });
    if (c.accept) press('accept', { acceptRecommended: true }, c.acceptLabel || T('Accept the recommended answer'), !!c.acceptLabel);
    if (c.own) {
      var hint = el('p', 'meta kw-own-hint');
      box.appendChild(wordsBox); box.appendChild(hint);
      var send = press('own', { own: true }, T('Send my own answer'), true);
      var judge = function () { var w = TD.ownWords(wordsBox.value, c.own); hint.textContent = T(w.hint, w.max ? { max: w.max } : null); send.disabled = busy || !w.send; };
      wordsBox.addEventListener('input', judge); judge();
    }
    if (c.ack) press('ack', { ack: true }, T('Seen'), true);
    if (c.kind === 'value') box.appendChild(el('p', 'meta', T('To give a value for each item, use') + ' kim todo answer ' + item.id));
    if (c.kind === 'none' && !c.ack) box.appendChild(el('p', 'meta', T('This item is completed by its own fact, not by an answer.')));
    return box;
  }
  function todoRefusal(item) {
    if (todoState.name !== 'refused' || todoState.itemId !== item.id) return null;
    return el('p', 'bad', T(TD.reasonText(todoState.reason)));
  }
  function todoDue(item) {
    if (!item.dueAt) return null;
    var late = Date.parse(item.dueAt) <= Date.now();
    return el('p', late ? 'bad' : 'meta', (late ? T('Overdue since') : T('Due')) + ' ' + when(item.dueAt) + (item.onDue ? ' (' + item.onDue + (item.defaultOption ? ': ' + item.defaultOption : '') + ')' : ''));
  }
  function originText(o) {
    if (o.source === 'ask') return o.question;
    if (o.source === 'task') return T('Waiting for work ({state})', { state: o.state });
    if (o.source === 'decision') return o.question;
    if (o.source === 'request') return T('Roadmap write request {op} {target}, asked by {by}', { op: o.op, target: o.target, by: o.by });
    return T('Change list {ref}', { ref: o.ref }) + (o.description ? ': ' + o.description : '');
  }
  /**
   * The owner card (owner-card.md): every row the server built, drawn as it came (label, then text or list), the missing-fields row marked, then the commands that
   * answer it. Nothing is added and nothing is left out, so the page shows what kim todo show prints.
   */
  /** A fixed sentence is shown in the language of the page; what the asker wrote is shown as written. */
  function cardSay(text, say) {
    if (!say) return text;
    var vals = {};
    Object.keys(say.vals || {}).forEach(function (k) { vals[k] = T(say.vals[k]); });
    return (say.before || '') + T(say.key, vals);
  }
  /** One entry of a list: its name, then each part on a line of its own; a page to read is a link with its name. */
  function cardLine(p) {
    var li = el('li', '', p.link ? '' : cardSay(p.head, p.say));
    if (p.link) { var open = el('a', '', p.head); open.href = p.link; li.appendChild(open); }
    p.notes.forEach(function (n) {
      var row = el('div', 'kw-card-note', T(n.word) + (n.text === '' ? '' : ': '));
      if (n.link) { var a = el('a', '', n.text); a.href = n.link; row.appendChild(a); } else if (n.text !== '') row.appendChild(document.createTextNode(cardSay(n.text, n.say)));
      li.appendChild(row);
    });
    return li;
  }
  function drawCard(card) {
    var box = el('div', 'kw-card');
    card.rows.forEach(function (r) {
      var row = el('div', 'kw-card-row' + (r.key === 'missing' ? ' bad' : ''));
      row.appendChild(el('strong', 'kw-card-label', T(r.label)));
      if (r.list) { var ul = el('ul', 'kw-card-list'); (r.parts ? r.parts.map(cardLine) : r.list.map(function (l) { return el('li', '', l); })).forEach(function (l) { ul.appendChild(l); }); row.appendChild(ul); }
      else row.appendChild(el('span', 'kw-card-text', ' ' + (r.fixed ? T(r.text) : r.text || '')));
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
    var r = todoRefusal(item); if (r) card.appendChild(r);
    return card;
  }
  /** One decision: the fields of kim decision show, then the buttons of the item while it is open (the same answer path as kim todo answer). */
  function decisionDetail(box, item, id, row) {
    var v = TD.decisionView(row);
    if (!v) { box.appendChild(el('p', 'meta', T('This decision is not there or cannot be read:') + ' ' + id)); return; }
    box.appendChild(el('h3', '', v.question));
    box.appendChild(el('p', 'meta', T(v.state) + ' - ' + v.by + (v.reversible ? '' : ' - ' + T('cannot be taken back'))));
    var dc = item && v.state === 'open' ? todoCard(item) : null;
    if (dc) {
      box.appendChild(drawCard(dc));
      if (v.taskId) { var t0 = el('a', '', ref(v.taskId)); t0.href = '#/item/' + encodeURIComponent(v.taskId); box.appendChild(UI.kv([[T('Task'), t0]])); }
      box.appendChild(todoButtons(item)); box.appendChild(dismissForm(item)); var r0 = todoRefusal(item); if (r0) box.appendChild(r0);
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
    if (v.result && v.result.chosen) box.appendChild(el('p', '', T('Decided') + ': ' + v.result.chosen + ' - ' + v.result.by + ' ' + when(v.result.at) + (v.result.note ? ': ' + v.result.note : '')));
    if (v.result && v.result.answer) { box.appendChild(el('p', '', T('Decided') + ': ' + T('Your own answer') + ' - ' + when(v.result.at))); box.appendChild(el('p', 'kw-own-answer', v.result.answer)); }
    if (v.result && !v.result.chosen && !v.result.answer) box.appendChild(el('p', 'meta', (v.result.dismissed ? T('Dismissed') : T('Withdrawn')) + ' ' + when(v.result.at) + (v.result.reason ? ': ' + v.result.reason : '')));
    if (v.taskId) { var t = el('a', '', ref(v.taskId)); t.href = '#/item/' + encodeURIComponent(v.taskId); box.appendChild(UI.kv([[T('Task'), t]])); }
    if (item && v.state === 'open') { box.appendChild(todoButtons(item)); box.appendChild(dismissForm(item)); var r = todoRefusal(item); if (r) box.appendChild(r); }
  }
  /** A decision filed by mistake is closed here with an optional reason; the one who filed it reads the reason in the task. */
  function dismissForm(item) {
    var f = el('div', 'kw-todo-dismiss');
    f.appendChild(el('p', 'meta', T('Wrong request? Dismiss it; the one who filed it sees your reason.')));
    var inp = document.createElement('input'); inp.type = 'text'; inp.maxLength = 200; inp.setAttribute('aria-label', T('Reason for dismissing')); inp.placeholder = T('Reason (optional)');
    var b = UI.button({ variant: 'ghost', label: T('Dismiss (wrong request)'), onClick: function () { todoEvent({ type: 'press', item: item, what: 'dismiss', input: { dismiss: true, reason: inp.value } }); } });
    b.disabled = todoState.name === 'answering';
    f.appendChild(inp); f.appendChild(b);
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
    var pairs = [[T('Kind'), item.kind], [T('Since'), when(item.since)], [T('For'), item.actors.join(', ')]];
    if (item.reversible === false) pairs.push([T('Answer'), T('cannot be taken back: tap twice')]);
    if (item.taskId) { var t = el('a', '', ref(item.taskId)); t.href = '#/item/' + encodeURIComponent(item.taskId); pairs.push([T('Task'), t]); }
    item.targets.forEach(function (x) {
      if (x.type === 'task' && x.ref === item.taskId) return; // the task is already listed above
      pairs.push([x.type, x.label || x.ref]); });
    box.appendChild(UI.kv(pairs));
    var d = todoDue(item); if (d) box.appendChild(d);
    box.appendChild(todoButtons(item));
    var r = todoRefusal(item); if (r) box.appendChild(r);
    if (o.source === 'ask') {
      var to = el('input', ''); to.type = 'text'; to.placeholder = T('Hand to (actor)'); to.setAttribute('aria-label', T('Hand to (actor)'));
      var go = UI.button({ variant: 'ghost', label: T('Hand over'), onClick: function () { if (to.value.trim() !== '') todoEvent({ type: 'press', item: item, what: 'assign:' + to.value.trim(), assign: to.value.trim() }); } });
      go.disabled = todoState.name === 'answering';
      var form = el('div', 'kw-todo-actions'); form.appendChild(to); form.appendChild(go); box.appendChild(form);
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
    var sig = JSON.stringify([todoData, todoState, todoSince]);
    if (sig === todoDraw && box.querySelector('.kw-todo')) return;
    if (box.contains(document.activeElement) && (document.activeElement.tagName === 'INPUT' || document.activeElement.tagName === 'TEXTAREA') && box.querySelector('.kw-todo')) return; // a field being typed in is not redrawn under the hand
    todoDraw = sig;
    box.textContent = '';
    var page = el('div', 'kw-todo');
    var head = el('div', 'kw-pagehead');
    head.appendChild(el('h2', '', T('To do')));
    var upd = el('span', 'meta', T('Updated {t}', { t: new Date().toLocaleTimeString() })); upd.id = 'page-updated'; head.appendChild(upd);
    page.appendChild(head);
    page.appendChild(UI.cliLine(T('Same in the CLI:'), TD.cli({ itemId: todoData.arg || null, actor: todoData.actor })));
    if (!todoData.arg) page.appendChild(todoPicker());
    if (todoState.name === 'failed') page.appendChild(el('p', 'bad', T('The list could not be read: {reason}', { reason: todoState.reason || '' })));
    if (todoSince.length > 0) {
      var news = el('div', 'card');
      news.appendChild(el('p', '', T('Your answer was taken. This was written after the question you answered:')));
      var newsList = el('ul', 'kw-card-list'); todoSince.forEach(function (x) { var nl = el('li', ''); var na = el('a', '', ref(x.taskId)); na.href = '#/item/' + encodeURIComponent(x.taskId); nl.appendChild(na); nl.appendChild(document.createTextNode(' ' + x.text)); newsList.appendChild(nl); });
      news.appendChild(newsList); page.appendChild(news);
    }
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
    todoEvent({ type: 'response' });
    drawTodoNow();
  }
`;
