// The states of one answer of the owner on the web page, and what every event does to them (docs/architecture/web-requests.md). The document's tables are made from this
// file (a test compares them) and the tests of the cells run from it: one test per cell. Change a cell here first.

export const STATES = {
  none: { name: 'nothing', means: 'No words are typed and no request of this item is open.', sees: 'The item with an empty field.', buttons: 'The buttons of the item.' },
  draft: { name: 'draft', means: 'Words with at least one visible character are in the field of an item. They are in no open request.', sees: 'The words in the field, in every place where the page draws this item.', buttons: 'The buttons of the item.' },
  armed: { name: 'first tap done', means: 'The first tap on an answer that cannot be taken back (to-do page). Nothing was sent.', sees: 'The words, if any, in the field. The tapped button asks for the second tap.', buttons: 'The buttons of the item.' },
  sending: { name: 'on its way', means: 'A press was sent and has no result yet.', sees: 'The words stay readable in the field. The field is shut.', buttons: 'All buttons of the item are shown shut, in every place where the page draws it.' },
  unanswered: { name: 'unanswered', means: 'A request was sent, and its answer never came. Only the ledger knows whether it is stored.', sees: 'The box at the top of every page: the title, what was sent, and that it is not known whether it was stored.', buttons: '"Send exactly this again" and "Delete this" in the box. The buttons of the item too, when it is open.' },
  resending: { name: 'on its way again', means: 'The unanswered request was sent once more.', sees: 'The same box.', buttons: 'Both buttons of the box and all buttons of the item are shown shut.' },
  stored: { name: 'stored', means: 'The ledger said that the request is stored. The item was not read again yet.', sees: 'The line at the top says that it is stored. The field is empty, unless it holds other words by now.', buttons: 'The buttons of the item stay shut until the next read that succeeds.' },
  refused: { name: 'refused, words kept', means: 'The ledger refused a request that had been unanswered, and its words are not in the field any more.', sees: 'The box: the title, the words, and that this was not stored.', buttons: '"Delete this" in the box. The buttons of the item too, when it is open.' },
  left: { name: 'draft without its item', means: 'A draft whose item is not among the open items of the last read (answered elsewhere, closed, handed on).', sees: 'The box: the title, the words, and that they are not known to be stored.', buttons: '"Delete this" in the box.' },
} as const;
export type State = keyof typeof STATES;

export const EVENTS = {
  press: 'A button of the item is pressed',
  resend: '"Send exactly this again" is pressed',
  remove: '"Delete this" is pressed',
  type: 'The field is changed',
  ok: 'The ledger answers: stored',
  closed: 'The ledger answers: the item was closed before',
  no: 'The ledger answers: refused for another reason',
  away: 'The server turns the request away before the ledger sees it (status 400 to 499)',
  lost: 'No answer: the connection ends, the server fails, or 30 seconds pass',
  open: 'The page reads the list again: the item is open',
  gone: 'The page reads the list again: the item is not open any more',
  offline: 'The page reads the list again and fails (connection lost)',
  online: 'The connection is back',
  page: 'Another page of KimBiseo is opened',
  reload: 'The page is loaded again',
  close: 'The tab is closed',
  signout: 'Signed out, or the token is refused',
  other: 'Another device answers the item',
} as const;
export type Event = keyof typeof EVENTS;

/** next: the state after the event. says: the line at the top. id: the request id that is sent. A cell that cannot happen has the reason instead. */
export type Cell = { next: State | 'ended'; says?: string; id?: 'new' | 'same'; note?: string } | { cannot: string };

export const SAYS = {
  stored: 'Stored, with the state of the task, and what was written after the question that the owner saw.',
  closed: 'This item was closed before, so this press was not stored. Then what stands: the stored answer, or that none is stored, or nothing when it cannot be read.',
  no: 'The reason of the ledger in plain words.',
  away: 'The reason of the server.',
  lost: 'No answer came. It is not known whether this was stored. The button for sending it again is named.',
  offline: 'The status line says that the connection failed. The line at the top stays.',
} as const;

const same = (next: State, note?: string): Cell => ({ next, ...(note ? { note } : {}) });
const NO_REQUEST = 'No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing.';
const SHUT = 'The button or field is shut.';
const NO_BUTTON = 'There is no such button in this state.';

export const TABLE: Record<Event, Record<State, Cell>> = {
  press: {
    none: { next: 'sending', id: 'new', note: 'An answer that cannot be taken back: to "first tap done", nothing is sent.' },
    draft: { next: 'sending', id: 'new', note: 'The words go with an option as its note, or alone as the answer. First tap as in "nothing".' },
    armed: { next: 'sending', id: 'new', note: 'Only the same button within its time. Another button: "first tap done" for that one.' },
    sending: { cannot: SHUT },
    unanswered: { next: 'unanswered', id: 'new', note: 'The record stays as it is. The press is a request of its own and starts in "on its way", also when it says the same.' },
    resending: { cannot: SHUT },
    stored: { cannot: SHUT },
    refused: { next: 'refused', id: 'new', note: 'The record stays as it is. The press is a request of its own and starts in "on its way".' },
    left: { cannot: 'The item is not drawn, so it has no button.' },
  },
  resend: {
    none: { cannot: NO_BUTTON }, draft: { cannot: NO_BUTTON }, armed: { cannot: NO_BUTTON }, sending: { cannot: NO_BUTTON },
    unanswered: { next: 'resending', id: 'same', note: 'The request goes out again as it was kept: the same id and the same body, not what the field holds now.' },
    resending: { cannot: SHUT }, stored: { cannot: NO_BUTTON }, refused: { cannot: NO_BUTTON }, left: { cannot: NO_BUTTON },
  },
  remove: {
    none: { cannot: NO_BUTTON }, draft: { cannot: 'There is no such button: the reader empties the field.' }, armed: { cannot: NO_BUTTON }, sending: { cannot: NO_BUTTON },
    unanswered: { next: 'none', note: 'The record goes. The words in a field that is drawn stay. The same words of an item that is gone go with it.' },
    resending: { cannot: SHUT }, stored: { cannot: NO_BUTTON },
    refused: { next: 'none', note: 'Other words in the field stay.' },
    left: { next: 'none' },
  },
  type: {
    none: { next: 'draft', note: 'Blanks alone are no draft: "nothing".' },
    draft: { next: 'draft', note: 'Emptied, or only blanks left: "nothing".' },
    armed: { next: 'armed', note: 'The second tap sends what the field holds then.' },
    sending: { cannot: SHUT },
    unanswered: { next: 'unanswered', note: 'The field has a draft of its own; what was sent does not change.' },
    resending: { cannot: SHUT }, stored: { cannot: SHUT },
    refused: { next: 'refused', note: 'The field has a draft of its own.' },
    left: { cannot: 'The item is not drawn, so it has no field.' },
  },
  ok: {
    none: { cannot: NO_REQUEST }, draft: { cannot: NO_REQUEST }, armed: { cannot: NO_REQUEST },
    sending: { next: 'stored', says: 'stored', note: 'The field is emptied when its words are the ones that were sent.' },
    unanswered: { next: 'stored', says: 'stored', note: 'An answer that came after the 30 seconds. The field as in "on its way".' },
    resending: { next: 'stored', says: 'stored', note: 'Stored now, or already by the first sending: the ledger gives the same result for the same id. The field as in "on its way".' },
    stored: { cannot: NO_REQUEST },
    refused: { next: 'stored', says: 'stored', note: 'The late answer to the first sending of the same request. The last word of the ledger counts.' },
    left: { cannot: NO_REQUEST },
  },
  closed: {
    none: { cannot: NO_REQUEST }, draft: { cannot: NO_REQUEST }, armed: { cannot: NO_REQUEST },
    sending: { next: 'draft', says: 'closed', note: 'The words are still in the field. If they are not (a late answer stored them with another request): "refused, words kept". Without words: "nothing". Never told as stored, also when the same answer stands.' },
    unanswered: { next: 'refused', says: 'closed', note: 'A late answer. Without words, or when the field holds the same words: "nothing" or "draft".' },
    resending: { next: 'refused', says: 'closed', note: 'Without words, or when the field holds the same words: "nothing" or "draft".' },
    stored: { cannot: NO_REQUEST }, refused: { next: 'refused', says: 'closed', note: 'A late answer to the first sending.' }, left: { cannot: NO_REQUEST },
  },
  no: {
    none: { cannot: NO_REQUEST }, draft: { cannot: NO_REQUEST }, armed: { cannot: NO_REQUEST },
    sending: { next: 'draft', says: 'no', note: 'The words are still in the field. If they are not (a late answer stored them with another request): "refused, words kept". Without words: "nothing".' },
    unanswered: { next: 'refused', says: 'no', note: 'As for an item that was closed before.' },
    resending: { next: 'refused', says: 'no', note: 'As for an item that was closed before.' },
    stored: { cannot: NO_REQUEST }, refused: { next: 'refused', says: 'no', note: 'A late answer to the first sending.' }, left: { cannot: NO_REQUEST },
  },
  away: {
    none: { cannot: NO_REQUEST }, draft: { cannot: NO_REQUEST }, armed: { cannot: NO_REQUEST },
    sending: { next: 'draft', says: 'away', note: 'The words are still in the field. If they are not (a late answer stored them with another request): "refused, words kept". Without words: "nothing".' },
    unanswered: { next: 'unanswered', note: 'A late result of one sending says nothing about another sending of the same request.' },
    resending: { next: 'unanswered', says: 'away', note: 'This sending did not reach the ledger; whether the first one did is as unknown as before.' },
    stored: { cannot: NO_REQUEST }, refused: same('refused', 'A late result; the ledger has already judged the request.'), left: { cannot: NO_REQUEST },
  },
  lost: {
    none: { cannot: NO_REQUEST }, draft: { cannot: NO_REQUEST }, armed: { cannot: NO_REQUEST },
    sending: { next: 'unanswered', says: 'lost', note: 'The words stay in the field too.' },
    unanswered: same('unanswered', 'The connection ends after the 30 seconds.'),
    resending: { next: 'unanswered', says: 'lost' },
    stored: { cannot: NO_REQUEST }, refused: same('refused', 'As a late result.'), left: { cannot: NO_REQUEST },
  },
  open: {
    none: same('none'), draft: same('draft', 'The field is drawn with the words.'), armed: same('armed', 'Until its time is over: then "draft" or "nothing".'),
    sending: same('sending', 'The item is drawn again with everything shut.'),
    unanswered: same('unanswered', 'The box and its buttons stay.'), resending: same('resending'),
    stored: { next: 'none', note: 'The item can be answered again (a hand-over leaves it open).' },
    refused: same('refused'), left: { next: 'draft', note: 'The words are in the field again.' },
  },
  gone: {
    none: same('none', 'The item is not drawn any more.'), draft: { next: 'left' }, armed: { next: 'left', note: 'Without words: "nothing".' },
    sending: same('sending', 'The item is not drawn any more; its result is still awaited and told. The words are kept: refused, they are a "draft without its item".'),
    unanswered: same('unanswered', 'The box and its buttons stay. The same words in the field are not shown a second time.'),
    resending: same('resending'), stored: { next: 'none' }, refused: same('refused'), left: same('left'),
  },
  offline: {
    none: { next: 'none', says: 'offline' }, draft: { next: 'draft', says: 'offline', note: 'What was read last stays on the page.' }, armed: { next: 'armed', says: 'offline' },
    sending: { next: 'sending', says: 'offline', note: 'The request has its own end: "no answer".' }, unanswered: { next: 'unanswered', says: 'offline' }, resending: { next: 'resending', says: 'offline' },
    stored: { next: 'stored', says: 'offline' }, refused: { next: 'refused', says: 'offline' }, left: { next: 'left', says: 'offline' },
  },
  online: {
    none: same('none'), draft: same('draft', 'Nothing is ever sent by itself. The next read decides as in the rows above.'), armed: same('armed'), sending: same('sending'),
    unanswered: same('unanswered', 'It is not sent again by itself. The button is still there.'), resending: same('resending'),
    stored: same('stored', 'Until the next read.'), refused: same('refused'), left: same('left'),
  },
  page: {
    none: same('none'), draft: same('draft', 'The words are in the field again wherever the item is drawn.'), armed: { next: 'draft', note: 'The first tap is over. Without words: "nothing".' },
    sending: same('sending', 'The result is told at the top of the page that is shown then.'),
    unanswered: same('unanswered', 'The box is on every page. It is drawn at once from what the page keeps, also without a connection.'),
    resending: same('resending', 'As "unanswered".'), stored: same('stored'), refused: same('refused', 'As "unanswered".'), left: same('left', 'As "unanswered".'),
  },
  reload: {
    none: same('none'), draft: same('draft', 'From the storage of this tab.'), armed: { next: 'draft', note: 'Without words: "nothing".' },
    sending: { next: 'unanswered', note: 'The request was written to the storage of the tab, with its id, before it was sent.' },
    unanswered: same('unanswered', 'With the same id, so sending it again stores it once.'), resending: { next: 'unanswered' },
    stored: { next: 'none', note: 'The load is a read.' }, refused: same('refused'), left: same('left'),
  },
  close: {
    none: { next: 'ended' }, draft: { next: 'ended', note: 'The browser asks first, where it can (a phone may not).' }, armed: { next: 'ended', note: 'Asked first when there are words.' },
    sending: { next: 'ended', note: 'The browser asks first. Whether it is stored shows the item when KimBiseo is opened again.' },
    unanswered: { next: 'ended', note: 'As "on its way".' }, resending: { next: 'ended', note: 'As "on its way".' }, stored: { next: 'ended' },
    refused: { next: 'ended', note: 'The browser asks first.' }, left: { next: 'ended', note: 'The browser asks first.' },
  },
  signout: {
    none: same('none'), draft: same('draft', 'Not shown until the next sign-in; as on main it stays in the memory of the open page. "Forget this device" empties the storage of the tab.'),
    armed: { next: 'draft', note: 'Without words: "nothing".' }, sending: same('sending', 'As "draft". Its result is recorded and shown after the next sign-in.'),
    unanswered: same('unanswered', 'As "draft".'), resending: same('resending', 'As "on its way".'), stored: same('stored'), refused: same('refused', 'As "draft".'), left: same('left', 'As "draft".'),
  },
  other: {
    none: same('none', 'The page learns it with the next read or press.'), draft: same('draft', 'Next read: "draft without its item". A press before that: closed before.'), armed: same('armed', 'As "draft".'),
    sending: same('sending', 'The ledger takes the first of the two and refuses the other.'),
    unanswered: same('unanswered', 'Sent again: stored if this request was the first, else closed before.'), resending: same('resending', 'As "on its way".'),
    stored: { cannot: 'The ledger has already closed the item with this answer. After a hand-over the item is open: the next read shows it.' }, refused: same('refused'), left: same('left'),
  },
};

const text = (c: Cell): string => 'cannot' in c ? `cannot happen: ${c.cannot}` : [`-> **${c.next === 'ended' ? 'ended' : STATES[c.next].name}**`, c.says ? `says: ${c.says}` : '', c.id ? `id: ${c.id}` : '', c.note ?? ''].filter(Boolean).join('. ').replace(/\.\. /g, '. ');
/** The tables of the document. */
export function renderTables(): string {
  const out = ['### States', '', '| State | Meaning | What the owner sees | Buttons |', '|---|---|---|---|'];
  for (const s of Object.values(STATES)) out.push(`| **${s.name}** | ${s.means} | ${s.sees} | ${s.buttons} |`);
  out.push('', '### Lines at the top of the page', '', '| Name | Line |', '|---|---|', ...Object.entries(SAYS).map(([k, v]) => `| ${k} | ${v} |`), '', '### Every state against every event');
  for (const e of Object.keys(EVENTS) as Event[]) {
    out.push('', `**${EVENTS[e]}**`, '', '| In state | Result |', '|---|---|');
    for (const s of Object.keys(STATES) as State[]) out.push(`| ${STATES[s].name} | ${text(TABLE[e][s])} |`);
  }
  return out.join('\n') + '\n';
}
