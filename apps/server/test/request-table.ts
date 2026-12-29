// The states of one answer of the owner on the web page, and what every event does to them (docs/architecture/web-requests.md). The document's tables are made from this
// file (a test compares them) and the tests of the cells run from it: one test per cell. Change a cell here first.

export const STATES = {
  none: { name: 'nothing', means: 'No words are typed and no request of this item is open.', sees: 'The item with an empty field.', buttons: 'The buttons of the item.' },
  draft: { name: 'draft', means: 'Words with at least one visible character are in the field of an item. They are in no open request.', sees: 'The words in the field, in every place where the page draws this item. While their field is not on the page, they are in the box too when they are not kept, or in the last 7 days before their end date.', buttons: 'The buttons of the item.' },
  armed: { name: 'first tap done', means: 'The first tap on an answer that cannot be taken back (to-do page). Nothing was sent.', sees: 'The words, if any, in the field. The tapped button asks for the second tap.', buttons: 'The buttons of the item.' },
  sending: { name: 'on its way', means: 'A press was sent and has no result yet.', sees: 'The words stay readable in the field. The field is shut.', buttons: 'All buttons of the item are shown shut, in every place where the page draws it.' },
  unanswered: { name: 'unanswered', means: 'A request was sent, and its answer never came. Only the ledger knows whether it is stored.', sees: 'The box at the top of every page: the title, what was sent, and that it is not known whether it was stored. Once the page could ask the ledger: that it is not stored so far, and when that was asked.', buttons: '"Send exactly this again" and "Delete this" in the box. The buttons of the item too, when it is open.' },
  resending: { name: 'on its way again', means: 'The unanswered request was sent once more.', sees: 'The same box.', buttons: 'Both buttons of the box and all buttons of the item are shown shut.' },
  stored: { name: 'stored', means: 'The ledger said that the request is stored. The item was not read again yet.', sees: 'The line at the top says that it is stored. The field is empty, unless it holds other words by now.', buttons: 'The buttons of the item stay shut until the next read that succeeds.' },
  refused: { name: 'refused, words kept', means: 'The ledger refused a request that had been unanswered, and its words are not in the field any more.', sees: 'The box: the title, the words, and that this was not stored.', buttons: '"Delete this" in the box. The buttons of the item too, when it is open.' },
  left: { name: 'draft without its item', means: 'A draft whose item is not among the open items of the last read (answered elsewhere, closed, handed on).', sees: 'The box: the title, the words, and that they are not known to be stored.', buttons: '"Delete this" in the box.' },
} as const;
export type State = keyof typeof STATES;

export const EVENTS = {
  press: 'A button of the item is pressed',
  resend: '"Send exactly this again" is pressed',
  remove: '"Delete this" is pressed twice (the first tap asks for the second)',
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
  reload: 'The page is loaded again, and the browser has kept this value',
  close: 'The tab is closed, and the browser has kept this value beyond the tab',
  signout: 'Signed out, or the token is refused',
  other: 'Another device answers the item',
  there: 'The page has asked the ledger whether the request is stored: yes',
  absent: 'The page has asked the ledger whether the request is stored: no',
  tab: 'Another tab of this browser changes what is kept',
  expired: 'The page is loaded after the end date of this value',
} as const;
export type Event = keyof typeof EVENTS;

/** next: the state after the event. says: the line at the top. id: the request id that is sent. A cell that cannot happen has the reason instead. */
export type Cell = { next: State; says?: string; id?: 'new' | 'same'; note?: string } | { cannot: string };

export const SAYS = {
  stored: 'Stored, with the state of the task, and what was written after the question that the owner saw.',
  closed: 'This item was closed before, so this press was not stored. Then what stands: the stored answer, or that none is stored, or nothing when it cannot be read.',
  no: 'The reason of the ledger in plain words.',
  away: 'The reason of the server.',
  lost: 'No answer came. It is not known whether this was stored. The button for sending it again is named.',
  offline: 'The status line says that the connection failed. The line at the top stays.',
} as const;

const same = (next: State, note?: string): Cell => ({ next, ...(note ? { note } : {}) });
const NO_REQUEST = 'No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal.';
const SHUT = 'The button or field is shut.';
const TWICE = 'Only for a request of this item that was sent twice: one sending was refused, which ended the request, and now "stored" comes for the other one.';
const LATE_OK: Cell = { next: 'stored', says: 'stored', note: TWICE + ' The field is emptied when it holds the words of that request; other words stay.' };
const NOT_ASKED = 'The page asks only for a request that is unanswered.';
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
    none: LATE_OK, draft: LATE_OK, armed: LATE_OK,
    sending: { next: 'stored', says: 'stored', note: 'The field is emptied when its words are the ones that were sent.' },
    unanswered: { next: 'stored', says: 'stored', note: 'An answer that came after the 30 seconds. The field as in "on its way".' },
    resending: { next: 'stored', says: 'stored', note: 'Stored now, or already by the first sending: the ledger gives the same result for the same id. The field as in "on its way".' },
    stored: { cannot: NO_REQUEST },
    refused: { next: 'stored', says: 'stored', note: 'The late answer to the first sending of the same request. The last word of the ledger counts.' },
    left: { next: 'none', says: 'stored', note: TWICE + ' The same words go from the box.' },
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
    unanswered: same('unanswered', 'It is not sent again by itself. With the next read the page asks the ledger whether it is stored, see the events below.'), resending: same('resending'),
    stored: same('stored', 'Until the next read.'), refused: same('refused'), left: same('left'),
  },
  page: {
    none: same('none'), draft: same('draft', 'The words are in the field again wherever the item is drawn.'), armed: { next: 'draft', note: 'The first tap is over. Without words: "nothing".' },
    sending: same('sending', 'The result is told at the top of the page that is shown then.'),
    unanswered: same('unanswered', 'The box is on every page. It is drawn at once from what the page keeps, also without a connection.'),
    resending: same('resending', 'As "unanswered".'), stored: same('stored'), refused: same('refused', 'As "unanswered".'), left: same('left', 'As "unanswered".'),
  },
  reload: {
    none: same('none'), draft: same('draft', 'From the storage of this browser.'), armed: { next: 'draft', note: 'Without words: "nothing".' },
    sending: { next: 'unanswered', note: 'The request was written to the storage of the browser, with its id, before it was sent.' },
    unanswered: same('unanswered', 'With the same id, so sending it again stores it once.'), resending: { next: 'unanswered' },
    stored: { next: 'none', note: 'The load is a read.' }, refused: same('refused'), left: same('left'),
  },
  close: {
    none: same('none'), draft: same('draft', 'There again when KimBiseo is opened in this browser, until the end date.'), armed: { next: 'draft', note: 'Without words: "nothing".' },
    sending: { next: 'unanswered', note: 'As when the page is loaded again.' }, unanswered: same('unanswered', 'As "draft".'), resending: { next: 'unanswered' },
    stored: { next: 'none' }, refused: same('refused', 'As "draft".'), left: same('left', 'As "draft".'),
  },
  signout: {
    none: same('none'), draft: same('draft', 'Not shown until the next sign-in; as on main it stays in the memory of the open page. "Forget this device" empties the storage of the browser.'),
    armed: { next: 'draft', note: 'Without words: "nothing".' }, sending: same('sending', 'As "draft". Its result is recorded and shown after the next sign-in.'),
    unanswered: same('unanswered', 'As "draft".'), resending: same('resending', 'As "on its way".'), stored: same('stored'), refused: same('refused', 'As "draft".'), left: same('left', 'As "draft".'),
  },
  other: {
    none: same('none', 'The page learns it with the next read or press.'), draft: same('draft', 'Next read: "draft without its item". A press before that: closed before.'), armed: same('armed', 'As "draft".'),
    sending: same('sending', 'The ledger takes the first of the two and refuses the other.'),
    unanswered: same('unanswered', 'Sent again: stored if this request was the first, else closed before.'), resending: same('resending', 'As "on its way".'),
    stored: { cannot: 'The ledger has already closed the item with this answer. After a hand-over the item is open: the next read shows it.' }, refused: same('refused'), left: same('left'),
  },
  there: {
    none: LATE_OK, draft: LATE_OK, armed: LATE_OK, sending: { cannot: NOT_ASKED },
    unanswered: { next: 'stored', says: 'stored', note: 'The box entry closes without a press. The field as after "on its way".' },
    resending: { next: 'stored', says: 'stored', note: 'Asked before the button was pressed. The answer to the sending changes nothing any more.' },
    stored: { cannot: NOT_ASKED },
    refused: { next: 'stored', says: 'stored', note: 'Asked before the refusal came. The ledger has the request, so it counts.' },
    left: { next: 'none', says: 'stored', note: TWICE + ' The same words go from the box.' },
  },
  absent: {
    none: { cannot: NOT_ASKED }, draft: { cannot: NOT_ASKED }, armed: { cannot: NOT_ASKED }, sending: { cannot: NOT_ASKED },
    unanswered: same('unanswered', 'The entry says so, with the time of its own question, and keeps both buttons. The page asks again with every read, because the request can still be on its way.'),
    resending: same('resending', 'Asked before the button was pressed: changes nothing.'), stored: { cannot: NOT_ASKED },
    refused: same('refused', 'As "on its way again".'), left: { cannot: NOT_ASKED },
  },
  tab: {
    none: { next: 'draft', note: 'Words that were typed there are in the field here too.' },
    draft: same('draft', 'The last change counts, in both tabs. Sent or emptied there: "nothing", so the same words are not sent a second time by mistake.'),
    armed: same('armed', 'As "the field is changed".'),
    sending: same('sending', 'A request on its way belongs to the tab that sent it, until its answer is there.'),
    unanswered: same('unanswered', 'Found stored, deleted or answered there: the entry goes here too.'),
    resending: same('resending', 'As "on its way".'), stored: same('stored'),
    refused: same('refused', 'Deleted there: gone here too.'), left: same('left', 'Deleted there: gone here too.'),
  },
  expired: {
    none: same('none'), draft: { next: 'none' }, armed: { next: 'none' }, sending: { next: 'none' },
    unanswered: { next: 'none', note: 'The box showed the end date all the time.' }, resending: { next: 'none' }, stored: { next: 'none' }, refused: { next: 'none' }, left: { next: 'none' },
  },
};

/** Whether the browser has kept a value. It belongs to each draft and each request, beside its state: one can be kept while the next one is refused. */
export const MARKS = {
  kept: { name: 'kept', means: 'The storage holds the value as it is now.', sees: 'Nothing special.' },
  older: { name: 'older kept', means: 'The storage refused the value as it is now and holds an earlier text of it, marked as older. Only a draft can be so.', sees: 'Beside these words: the last changes are not kept, and what is kept is from this time.' },
  unkept: { name: 'not kept', means: 'The storage holds nothing of this value. The memory of the page does.', sees: 'Beside these words: this browser cannot keep them, and loading or closing the page loses them.' },
} as const;
export type Mark = keyof typeof MARKS;
export const MARK_EVENTS = {
  written: 'The value is written, and the storage takes it',
  refusedMarked: 'The value is written, the storage refuses it, but takes the mark "older" on the earlier text',
  refused: 'The value is written, and the storage refuses it and the mark too',
  load: 'The page is loaded again, or the tab is closed and opened again',
} as const;
export type MarkEvent = keyof typeof MARK_EVENTS;
type MarkCell = { draft: Mark | 'lost'; request: Mark | 'lost' | null; note?: string };
/** next mark of a draft and of a request; null: cannot happen for a request; 'lost': the value is not there any more. */
export const MARK_TABLE: Record<MarkEvent, Record<Mark, MarkCell>> = {
  written: { kept: { draft: 'kept', request: 'kept' }, older: { draft: 'kept', request: null, note: 'The line beside the words goes.' }, unkept: { draft: 'kept', request: 'kept', note: 'The line beside the words goes. The page tries again with every change of any value and with every read, because room can be free by then.' } },
  refusedMarked: { kept: { draft: 'older', request: null }, older: { draft: 'older', request: null, note: 'The time stays the one of the kept text.' }, unkept: { draft: 'unkept', request: null, note: 'There is no earlier text to mark.' } },
  refused: { kept: { draft: 'unkept', request: 'kept', note: 'A draft: the earlier text is taken out, so that it never comes back as if it were the newest. A request: its id, body and words never change, only what became of it; the kept one is loaded as "unanswered", and the page asks the ledger.' }, older: { draft: 'unkept', request: null, note: 'As for "kept".' }, unkept: { draft: 'unkept', request: 'unkept', note: 'A request is sent all the same: the owner pressed.' } },
  load: { kept: { draft: 'kept', request: 'kept', note: 'The state follows the rows "loaded again" and "closed" of the table above.' }, older: { draft: 'older', request: null, note: 'The earlier text is in the field, with the line that later changes of it were lost and the time it is from. The line goes when the field is changed or its words are sent.' }, unkept: { draft: 'lost', request: 'lost', note: 'The same when the tab is closed and the value was in the storage of the tab only ("Remember on this device" is off). The browser asks before it closes or loads the page, where it can. The id of a request is lost with it: what the ledger stored shows the item or the task. No draft with the same words is there.' } },
};

/** The states an entry can be in: a comment, a new request, a title. The others need an item that closes, or a second tap. */
export const ENTRY_STATES = ['none', 'draft', 'sending', 'unanswered', 'resending', 'refused'] as const satisfies readonly State[];
export type EntryState = (typeof ENTRY_STATES)[number];
const STAYS = 'An entry does not close. A comment on a finished task is stored and opens the task again.';
const ONE = 'A request that was sent once has one answer, and that ended it. A request that was sent twice stays in the box when it is refused, and is found there by a late "stored".';
const NO_LIST = 'An entry is in no list of open items: the ledger deletes no task, and a new request can always be written.';
const stored = (note: string): Cell => ({ next: 'none', says: 'stored', note });
/** The cells of an entry that differ from TABLE. */
export const ENTRY: Partial<Record<Event, Partial<Record<EntryState, Cell>>>> = {
  press: {
    none: same('none', 'Nothing is sent. A title form that was not changed closes.'),
    draft: { next: 'sending', id: 'new', note: 'The words as typed; a title without the blanks around it, and with the title that the form was opened on. Too long, or a title with a sign that no title may have: nothing is sent, the draft stays, and the line at the top says why.' },
    unanswered: { next: 'unanswered', id: 'new', note: 'The words of the record have left the field, so this sends only what was typed since. With an empty field nothing is sent.' },
  },
  type: { draft: same('draft', 'Emptied, or only blanks left: "nothing". So does Cancel or Escape in the title form.') },
  ok: {
    none: { cannot: ONE }, draft: { cannot: ONE },
    sending: stored('The field is empty and can be used at once.'), unanswered: stored('An answer that came after the 30 seconds. Words typed since then stay.'),
    resending: stored('Stored now, or already by the first sending. Words typed since then stay.'), refused: stored('The late answer to the first sending of the same request.'),
  },
  closed: { sending: { cannot: STAYS }, unanswered: { cannot: STAYS }, resending: { cannot: STAYS }, refused: { cannot: STAYS } },
  no: { sending: { next: 'draft', says: 'no', note: 'The words are still in the field. Examples: there is no such task; the title was changed since the form was opened. Then the form shows the title that stands now beside the typed one, and the next press starts from it.' }, unanswered: { next: 'refused', says: 'no', note: 'A late answer. The box names the reason. Also when the field holds the same words again.' }, resending: { next: 'refused', says: 'no', note: 'The box names the reason. Also when the field holds the same words again.' } },
  away: { sending: { next: 'draft', says: 'away', note: 'The words are still in the field.' } },
  lost: { sending: { next: 'unanswered', says: 'lost', note: 'The words leave the field and are in the box only. A new id would store them a second time, so the button of the field must not have them any more.' } },
  gone: { none: { cannot: NO_LIST }, draft: { cannot: NO_LIST }, sending: { cannot: NO_LIST }, unanswered: { cannot: NO_LIST }, resending: { cannot: NO_LIST }, refused: { cannot: NO_LIST } },
  page: { draft: same('draft', 'Every task has its own drafts. The field of another task shows the words of that task, and here they are in the field again. A title form with words is open again.') },
  reload: { sending: { next: 'unanswered', note: 'The words leave the field, as after "no answer".' } },
  close: { sending: { next: 'unanswered', note: 'The words leave the field, as after "no answer".' } },
  other: {
    none: same('none'), draft: same('draft', 'A comment or a request from there changes nothing here. A title that was changed there: the next press is refused, and the words stay.'),
    sending: same('sending', 'The ledger stores both. Of two titles it stores the first and refuses the other.'), unanswered: same('unanswered', 'Sent again: stored once. A title that was changed since then: refused.'),
  },
  there: {
    none: { cannot: ONE }, draft: { cannot: ONE },
    unanswered: stored('The box entry closes without a press. Words typed since then stay.'), resending: stored('Asked before the button was pressed. The answer to the sending changes nothing any more.'),
    refused: stored('Asked before the refusal came. The ledger has the request, so it counts.'),
  },
};
export const entryCell = (e: Event, s: EntryState): Cell => ENTRY[e]?.[s] ?? TABLE[e][s];

const text = (c: Cell): string => 'cannot' in c ? `cannot happen: ${c.cannot}` : [`-> **${STATES[c.next].name}**`, c.says ? `says: ${c.says}` : '', c.id ? `id: ${c.id}` : '', c.note ?? ''].filter(Boolean).join('. ').replace(/\.\. /g, '. ');
/** The tables of the document. */
export function renderTables(): string {
  const out = ['### States', '', '| State | Meaning | What the owner sees | Buttons |', '|---|---|---|---|'];
  for (const s of Object.values(STATES)) out.push(`| **${s.name}** | ${s.means} | ${s.sees} | ${s.buttons} |`);
  out.push('', '### Lines at the top of the page', '', '| Name | Line |', '|---|---|', ...Object.entries(SAYS).map(([k, v]) => `| ${k} | ${v} |`), '', '### Every state against every event');
  for (const e of Object.keys(EVENTS) as Event[]) {
    out.push('', `**${EVENTS[e]}**`, '', '| In state | Result |', '|---|---|');
    for (const s of Object.keys(STATES) as State[]) out.push(`| ${STATES[s].name} | ${text(TABLE[e][s])} |`);
  }
  const mark = (m: Mark | 'lost' | null): string => m === null ? 'cannot happen' : m === 'lost' ? '-> gone' : `-> **${MARKS[m].name}**`;
  out.push('', '### Kept or not: a mark of each value', '', '| Mark | Meaning | What the owner sees |', '|---|---|---|', ...Object.values(MARKS).map((m) => `| **${m.name}** | ${m.means} | ${m.sees} |`), '', '| Event | Mark before | Draft | Request | |', '|---|---|---|---|---|');
  for (const e of Object.keys(MARK_EVENTS) as MarkEvent[]) for (const m of Object.keys(MARKS) as Mark[]) { const c = MARK_TABLE[e][m]; out.push(`| ${MARK_EVENTS[e]} | ${MARKS[m].name} | ${mark(c.draft)} | ${mark(c.request)} | ${c.note ?? ''} |`); }
  out.push('', '### Entries: the cells that differ', '', 'An entry is only ever in these states: ' + ENTRY_STATES.map((s) => STATES[s].name).join(', ') + '. Every cell that is not named here is as above.', '', '| Event | In state | Result |', '|---|---|---|');
  for (const e of Object.keys(EVENTS) as Event[]) for (const s of ENTRY_STATES) { const c = ENTRY[e]?.[s]; if (c) out.push(`| ${EVENTS[e]} | ${STATES[s].name} | ${text(c)} |`); }
  return out.join('\n') + '\n';
}
