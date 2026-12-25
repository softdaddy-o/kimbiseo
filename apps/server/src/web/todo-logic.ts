// The todo page of the web (action-items.md section 5.2, action-items-web.md): what `kim todo` shows, as a pure model. No DOM. The page reads one query,
// `ledger.todo`, and answers with `ledger.answerTodo` (the call `kim todo answer` makes), so the web adds no state and no rule of its own:
//
//   kim todo, kim todo show <id>   ledger.todo, ledger.answerTodo, ledger.assignTodo
//
// Everything here is decided from the items and the state table of action-items-web.md section 3: the page state, the groups, the buttons an item has, the
// second tap of an irreversible question, and the request an answer sends. The view draws what these functions return and decides nothing.

import { ACTION_KIND_NAMES, ACTION_KINDS, MAX_DECISION_ANSWER, MAX_DECISION_NOTE, OWN_WORDS } from '@kimbiseo/contracts';

const KIND_ORDER = JSON.stringify([...ACTION_KIND_NAMES]);
const KIND_LABELS = JSON.stringify(Object.fromEntries(ACTION_KIND_NAMES.map((k) => [k, ACTION_KINDS[k].label])));

/** The script of the page logic: defines `KimTodo` on the root object. */
export const TODO_LOGIC_SCRIPT = String.raw`
(function (root) {
  'use strict';
  var KIND_ORDER = ${KIND_ORDER};
  var KIND_LABELS = ${KIND_LABELS};
  /** The second tap of an irreversible answer must come within this time of the first. */
  var ARM_MS = 5000;
  var MAX_ANSWER = ${MAX_DECISION_ANSWER};
  var MAX_NOTE = ${MAX_DECISION_NOTE};

  function isOverdue(item, nowMs) { return typeof item.dueAt === 'string' && Date.parse(item.dueAt) <= nowMs; }

  /** The items in groups: the order of the kind table, overdue first inside a kind, else the order the query gave (it is the order of todoOf). */
  function groups(items, nowMs) {
    var out = [];
    KIND_ORDER.forEach(function (kind) {
      var rows = (items || []).filter(function (i) { return i.kind === kind; });
      if (rows.length === 0) return;
      var late = rows.filter(function (i) { return isOverdue(i, nowMs); });
      var rest = rows.filter(function (i) { return !isOverdue(i, nowMs); });
      out.push({ kind: kind, label: KIND_LABELS[kind], rows: late.concat(rest) });
    });
    return out;
  }

  /** The header count: "<n> open, <m> overdue". */
  function summary(items, nowMs) {
    var n = (items || []).length;
    var late = (items || []).filter(function (i) { return isOverdue(i, nowMs); }).length;
    return { open: n, overdue: late };
  }

  /** The "Same in the CLI" commands of what is on screen. */
  function cli(view) {
    var whose = !view || !view.actor || view.actor === 'me' ? '' : view.actor === 'all' ? ' --actor all' : ' --actor "' + view.actor + '"';
    if (view && view.itemId && view.itemId.indexOf('decision:') === 0) return ['kim decision show ' + view.itemId.slice(9)];
    if (view && view.itemId) return ['kim todo show ' + view.itemId + whose];
    return ['kim todo' + whose];
  }

  /** The address of the page: the list, or one item. */
  function parseRoute(hash) {
    var dm = /^#\/decision\/(.+)$/.exec(hash || '');
    if (dm) return { itemId: 'decision:' + decodeURIComponent(dm[1]) };
    var m = /^#\/todo(?:\/(.+))?$/.exec(hash || '');
    if (!m) return null;
    var id = m[1] ? decodeURIComponent(m[1]) : null;
    return { itemId: id };
  }
  function routeOf(itemId) { return itemId && itemId.indexOf('decision:') === 0 ? '#/decision/' + encodeURIComponent(itemId.slice(9)) : itemId ? '#/todo/' + encodeURIComponent(itemId) : '#/todo'; }

  /**
   * What an item lets the owner do, from its data alone: a choice has one button per option (the recommended one marked), a value question has one field per
   * path and "accept recommended", every question can also be answered in the owner's own words ("own" names what the words then do, see OWN_HINT), a derived item (a change list, work) has none because its completion is observed, a read item has "seen".
   */
  function controls(item) {
    // A question that was read for (question-brief.md) has a name for each option; the buttons carry it.
    var b = item.brief && item.brief.gaps.length === 0 && item.brief.brief && item.brief.brief.state === 'ready' ? item.brief.brief : null;
    var c = plainControls(item);
    if (!b) return c;
    var named = b.options.map(function (o) { return { id: o.id, label: o.label, recommended: o.id === b.recommend }; });
    return c.kind === 'value' ? Object.assign({}, c, { kind: 'named', acceptLabel: named[0].label }) : Object.assign({}, c, { options: named, accept: false });
  }
  function plainControls(item) {
    if (item.origin && item.origin.source !== 'ask' && item.origin.source !== 'decision') return { kind: 'none', options: [], accept: false, ack: false };
    if (item.kind === 'read') return { kind: 'none', options: [], accept: false, ack: true };
    if (item.input && item.input.type === 'choice') {
      var rec = item.input.options.some(function (o) { return o.recommended; });
      return { kind: 'choice', options: item.input.options.map(function (o) { return { id: o.id, recommended: o.recommended === true }; }), accept: rec, ack: false, own: item.origin && (item.origin.source === 'decision' ? 'decision' : item.origin.words) };
    }
    if (item.input && item.input.type === 'value') return { kind: 'value', options: [], accept: true, ack: false, own: item.origin && (item.origin.source === 'decision' ? 'decision' : item.origin.words) };
    return { kind: 'none', options: [], accept: false, ack: false };
  }

  var OWN_HINT = { ok: 'Kept exactly as you type it. If you press an option instead, your words go with it as a note.', long: 'Too long: at most {max} characters.', noNote: 'Too long for a note on an option (at most {max} characters); it can be sent as your own answer.',
    review: 'Sent without an option, your words send the task back to work and are its next step.',
    wait: 'Sent without an option, your words are read by KimBiseo, which then decides how the task goes on.',
    question: 'Sent without an option, your words go to the next run of the task, word for word.',
    spec: 'KimBiseo writes the specification again from your words and asks you to approve it. To accept the proposed values instead, leave this empty.' };
  /** What the words typed on a question can do now (use: the "own" of its controls; only a decision has limits): be sent as the answer or not, and the line that says why. Counted from the draft, so the line stays while the page refreshes. */
  function ownWords(text, use) {
    var words = String(text || '');
    if (use !== 'decision') return { send: words.trim() !== '', hint: OWN_HINT[use] };
    if (words.trim() === '') return { send: false, hint: OWN_HINT.ok };
    if (words.length > MAX_ANSWER) return { send: false, hint: OWN_HINT.long, max: MAX_ANSWER };
    if (words.trim().length > MAX_NOTE) return { send: true, hint: OWN_HINT.noNote, max: MAX_NOTE };
    return { send: true, hint: OWN_HINT.ok };
  }

  /**
   * What the decision page shows, from the stored artifact alone (the fields of kim decision show): the question, the context, every option with its pros and cons
   * (the recommended one marked) and how it ended. Null when the row is not a decision of this version, so the page says so and never guesses.
   */
  function decisionView(row) {
    var m = row && row.kind === 'decision' && row.meta && row.meta.v === 1 ? row.meta : null;
    if (!m || !Array.isArray(m.options)) return null;
    return {
      id: row.id, taskId: row.taskId, state: m.state, question: m.question, context: m.context, reversible: m.reversible !== false, by: m.by,
      options: m.options.map(function (o) { return { id: o.id, label: o.label, pros: o.pros || [], cons: o.cons || [], recommended: o.id === m.recommend }; }),
      recommendWhy: m.recommend ? m.recommendWhy : null,
      result: m.state === 'decided' && typeof m.answer === 'string' ? { answer: m.answer, by: m.decidedBy, at: m.decidedAt } : m.state === 'decided' ? { chosen: m.chosen, by: m.decidedBy, at: m.decidedAt, note: m.note } : m.state === 'withdrawn' ? { at: m.closedAt, by: m.closedBy || null, reason: m.closeReason || null, dismissed: !!m.closedBy && m.closedBy !== m.by } : null
    };
  }

  /**
   * The card of an item (owner-card.md): the rows exactly as the server built them, never reshaped, so the page shows what kim todo show prints. The answer
   * commands are shown without the button words of the CLI line (the page has the buttons). Null when the server gave no card for the item.
   */
  function cardOf(cards, itemId) {
    var c = cards && cards[itemId];
    if (!c || !Array.isArray(c.rows)) return null;
    return { kind: c.kind, rows: c.rows, missing: c.missing || [], commands: (c.answerWith || []).map(function (l) { return String(l).replace(/\s+\[button: .*\]$/, ''); }) };
  }

  /** The request of an answer: the item's id, and exactly one of choice, values, acceptRecommended, own (the owner's words alone, sent as typed), ack. The command id is made from the item, so a double tap is one answer. */
  function answerRequest(item, input) {
    var req = { commandId: 'todo-answer:' + item.id, itemId: item.id };
    if (item.brief && item.brief.brief) req.seenAt = item.brief.brief.at;
    if (input.ack) { req.commandId = 'todo-ack:' + item.id; req.ack = true; }
    else if (input.acceptRecommended) req.acceptRecommended = true;
    else if (input.values) req.values = input.values;
    else if (input.own) { req.text = String(input.text); return req; }
    else req.choice = input.choice;
    // The owner's words go with the choice (feedback, or what to do next): one answer, one request, whichever surface.
    if (input.text && !input.ack && !input.values) { var said = String(input.text).trim(); if (said) req.text = said; }
    return req;
  }
  /** Dismiss a decision filed by mistake: the owner closes it (D3) with an optional reason. The command id is made from the item, so a double tap is one dismissal. */
  function dismissRequest(item, reason) {
    var req = { commandId: 'todo-dismiss:' + item.id, id: item.id.replace(/^decision:/, '') };
    var r = typeof reason === 'string' ? reason.trim().slice(0, 200) : '';
    if (r) req.reason = r;
    return req;
  }
  function assignRequest(item, to) { return { commandId: 'todo-assign:' + item.id + ':' + to, itemId: item.id, to: to }; }

  /** The reasons the ledger gives for a refusal, in words. A reason that is not known is shown as it is. */
  var REASONS = {
    'not-open': 'This item is not open any more.',
    'not-your-item': 'This item is addressed to someone else.',
    'principal-not-proven': 'A session without a credential cannot answer.',
    'invalid-choice': 'That option is not one of the choices.',
    'no-recommendation': 'This item has no recommended answer.',
    'answer-shape': 'Give exactly one answer.',
    'answer-empty': 'Write your answer first.',
    'text-too-long': 'Your words are too long. Nothing was sent.',
    'text-required': 'Write what to do next: Accept and continue needs your words.',
    'not-a-notice': 'This item cannot be acknowledged.',
    'item-not-answerable': 'This item is completed by its own fact, not by an answer.',
    'no-such-item': 'This item is not there any more.'
  };
  function reasonText(reason) { return REASONS[reason] || String(reason); }

  /**
   * The page state (action-items-web.md section 3). A state is { name, itemId, reason, armed }; "name" is loading, ready, answering, refused or failed.
   * step(state, event) returns { state, effect }: the new state and the one call to make, or null. The events are read, response, read-failed, press, disarm, leave, ok, refused; LEGAL says in which states each is allowed.
   */
  function initial() { return { name: 'loading', itemId: null, reason: null, armed: null, hasList: false }; }
  function copy(s, over) { var o = {}; Object.keys(s).forEach(function (k) { o[k] = s[k]; }); Object.keys(over || {}).forEach(function (k) { o[k] = over[k]; }); return o; }

  /** The one table of which event is legal in which state (action-items-web.md section 3); an event outside it changes nothing and calls nothing. */
  var LEGAL = {
    read: ['loading', 'ready', 'answering', 'refused', 'failed'],
    response: ['loading', 'ready', 'answering', 'refused', 'failed'],
    'read-failed': ['loading', 'ready', 'refused', 'failed'],
    press: ['ready', 'refused'],
    disarm: ['ready', 'refused'],
    leave: ['loading', 'ready', 'answering', 'refused', 'failed'],
    ok: ['answering'],
    refused: ['answering']
  };
  function step(state, ev, nowMs) {
    var from = LEGAL[ev.type];
    if (!from || from.indexOf(state.name) < 0) return { state: state, effect: null };
    switch (ev.type) {
      case 'read':
        return { state: state.hasList ? state : copy(state, { name: 'loading' }), effect: { call: 'todo' } };
      case 'response':
        // A list arrives: the page is ready again (a refusal ends with the next read); an answer in flight is not interrupted.
        return { state: state.name === 'answering' ? copy(state, { hasList: true }) : copy(state, { name: 'ready', itemId: null, reason: null, hasList: true }), effect: null };
      case 'leave':
        // The page is left or another item is opened: the second-tap arm and a shown refusal end with it; a call in flight is not interrupted.
        return { state: copy(state, { name: state.name === 'refused' ? 'ready' : state.name, itemId: state.name === 'refused' ? null : state.itemId, reason: state.name === 'refused' ? null : state.reason, armed: null }), effect: null };
      case 'disarm':
        // The second-tap window ended: the arm is dropped by this event, not left to be noticed at the next tap.
        return { state: state.armed && nowMs - state.armed.at > ARM_MS ? copy(state, { armed: null }) : state, effect: null };
      case 'read-failed':
        return { state: copy(state, { name: 'failed', reason: ev.reason || null }), effect: null };
      case 'press': {
        var item = ev.item;
        var dismiss = !!(ev.input && ev.input.dismiss);
        var reversible = item.reversible !== false || dismiss;
        if (!reversible) {
          var armed = state.armed && state.armed.itemId === item.id && state.armed.what === ev.what && nowMs - state.armed.at <= ARM_MS;
          if (!armed) return { state: copy(state, { name: 'ready', itemId: null, reason: null, armed: { itemId: item.id, what: ev.what, at: nowMs } }), effect: null };
        }
        var effect = ev.assign ? { call: 'assignTodo', req: assignRequest(item, ev.assign) } : dismiss ? { call: 'withdrawDecision', req: dismissRequest(item, ev.input.reason) } : { call: 'answerTodo', req: answerRequest(item, ev.input) };
        return { state: copy(state, { name: 'answering', itemId: item.id, reason: null, armed: null }), effect: effect };
      }
      case 'ok':
        return { state: copy(state, { name: 'ready', itemId: null, reason: null, armed: null }), effect: { call: 'todo' } };
      case 'refused':
        return { state: copy(state, { name: 'refused', itemId: ev.itemId, reason: ev.reason, armed: null }), effect: null };
      default:
        return { state: state, effect: null };
    }
  }

  root.KimTodo = { ARM_MS: ARM_MS, OWN_WORDS: ${JSON.stringify(OWN_WORDS)}, KIND_ORDER: KIND_ORDER, isOverdue: isOverdue, groups: groups, summary: summary, cli: cli, parseRoute: parseRoute, routeOf: routeOf, controls: controls, ownWords: ownWords, cardOf: cardOf, decisionView: decisionView, answerRequest: answerRequest, dismissRequest: dismissRequest, assignRequest: assignRequest, reasonText: reasonText, initial: initial, step: step };
})(typeof window !== 'undefined' ? window : globalThis);
`;
