# The answers and entries of the owner on the web page: states and events

This document fixes what the page does with the words and decisions of the owner, from the first typed letter until the ledger has judged them. One mechanism follows it, for two kinds of items:

- **Answers:** the question cards (the board, the page of a task) and the to-do page (answers, hand-over, dismissal of a decision). The item closes with the answer.
- **Entries:** a comment on a task, a new request, a new title of a task. The item stays open, so the ledger cannot refuse the same words a second time under a new id.

"Item" below means both. The section "Entries" says what differs. The tables are made from `apps/server/test/request-table.ts`, and every cell has a test.

## Source of truth

1. **The stored answer in the ledger is the only truth.** The ledger alone says whether a request is stored. The page derives everything: open items from the last read, "stored" from the ledger's answer to the request.
2. **The page never compares a stored answer with what was pressed**, and never concludes that something was stored. It shows what stands only as information.
3. The page is the source for two things only, because nobody else has them: the words that were typed, and the requests that got no answer. It keeps them in one mechanism, in memory and in the storage of the browser (see "What the browser keeps"). What the storage refuses is in the memory of the page alone, and the page says so beside exactly those words.

## Given rules (coordinator of S-8453)

1. Only the ledger says whether an answer was stored. A request sent again with its id after a lost connection counts as stored when the ledger says so.
2. On an item that is closed the page never reports success, also when the same answer stands. The typed words stay until the owner deletes them or an answer with them is stored.
3. The lines about earlier presses go away at the next press, the first tap of two included. Until then every request has a line of its own: the result of one never takes the place of another one.
4. The page has no comparison of answers and no guess about a stored form.
5. **A press on a button of an item is always a new request with a new id.** Only "Send exactly this again" uses an id again. That button stays as long as the request is unanswered.
6. **Blanks alone are no draft.** They are not kept, not sent and not shown.
7. **The page asks before the owner has to decide.** After every read that succeeds it asks the ledger, for each unanswered request, whether that id is stored (`commandStored`). Yes: the box entry closes and the line at the top says that it is stored. No: the entry stays with both buttons and says so. The question changes nothing in the ledger, and it is never answered from a comparison of words.
8. **"Delete this" needs a second tap**, within the same time as an answer that cannot be taken back. The first tap belongs to one entry of the box in one state: a tap elsewhere, a change of that entry or the end of the time takes it back.

## One request, one draft, one lock

- **Draft:** one per item and field (own words, reason of a dismissal, name to hand to). Every place where the page draws this field shows this one draft.
- **Request:** one record per press, with its id, its exact body, the title of the item and the words. A record is kept from before it is sent. It ends when the ledger answers it, except for the state "refused, words kept".
- The box names the item (for a task its number and title) and shows what was sent: the first lines, and the whole text after a tap when there is more. It names the end date.
- An item can have several unanswered requests. Each has its own record, box entry and buttons. They and the draft do not change each other, except where a cell says so.
- **Lock:** one request per item is on its way at a time. While it is, all buttons and fields of this item are shut, in every place, and so are the box buttons of its other requests.
- "The same words" compares the text in the field now with the text of the field at the press. Both are the page's own.
- What was typed is kept as typed. An option takes the words without the blanks around them, own words alone go as typed.

## Entries

| Item | Field | Command | The words |
|---|---|---|---|
| `comment:<task>` | The comment field of that task. | `addThread` | As typed, at most 4000 characters. |
| `request` | The field of the chat page. | `addInbox` | As typed, at most 4000 characters. |
| `title:<task>` | The title form of that task. | `setTitle` with `expect` | Without the blanks around them, 1 to 200 characters. |

- The ledger writes one command id once for all three and gives the first result back, also when both sendings arrive in the same moment (`packages/core/ledger/test/resend-words.test.ts`).
- The same words under a new id are a second comment or request. So a request without an answer **takes its words out of the field**: only "Send exactly this again" can send them once more.
- `expect` is the title that the form was opened on. The ledger refuses the new title when another one stands by then (`stale`), so neither a press nor a late repeat overwrites a title that the owner did not see.
- A request of one item shuts only this item. The comment field of another task and the field for a new request stay free.

## What the browser keeps

- One stored value per draft and one per request (`localStorage`, keys `kim.words:<field> <item>` and `kim.sent:<id>`), so that two tabs never overwrite each other's other words. When the access token is not remembered on this device ("Remember on this device" is off), the values are in the storage of the tab (`sessionStorage`) instead and end with it.
- Each value has an end date: 30 days after the last change of a draft, 30 days after the last sending of a request. The page removes it at the first load after that date. The box shows the date.
- Every open tab takes over what another tab changed, and reads all values again when it comes back to the front. Its fields show them at once, also a field that has the focus.
- Nothing of it goes to the server before a press.
- **Kept or not belongs to each value**, not to the page: the table "Kept or not" says what the owner sees and what is left after a load.
- A press writes the record with its id and words first and takes the draft with these words out of the storage; when the record did not fit, it is written once more now that the draft is out. Only then is it sent. In the memory of the page the draft stays until the answer. So after a load there is never a draft beside a request that says the same, also not when the request was not kept. A refusal by the ledger writes the draft again.
- Signing in with "Remember on this device" switched off: while it is off and this browser keeps words, a line says that they will stay in this tab only. The sign-in then moves them to the storage of the tab and takes them, and a token that was kept, out of `localStorage`. A value that the storage of the tab refuses is "not kept".

## The question whether an id is stored

`ledger.commandStored({ commandId })` answers `{ stored: true | false | null }`. It writes nothing and gives nothing of the result away. For that the ledger keeps two things beside the result of a command: the caller (`commands.by`, the principal of the connection) and the id that the caller sent (`commands.request`; an answer with words is remembered under a longer id). Both are empty for commands from before this change.

| The id | Answer |
|---|---|
| Stored with success by the same caller | `true` |
| Not among the commands | `false` |
| Stored by another caller, or before the caller was kept | `null`: the ledger does not say. For the page nothing changes: it is still not known. |

Only the owner and a coordinator may ask; any other caller is refused.

A "no" is true for that moment. The request can still be on its way, so the page asks again with every read and writes the time beside the "no". Each request has its own question and its own time. When the question fails, nothing changes.

<!-- tables: made from apps/server/test/request-table.ts -->
### States

| State | Meaning | What the owner sees | Buttons |
|---|---|---|---|
| **nothing** | No words are typed and no request of this item is open. | The item with an empty field. | The buttons of the item. |
| **draft** | Words with at least one visible character are in the field of an item. They are in no open request. | The words in the field, in every place where the page draws this item. While their field is not on the page, they are in the box too when they are not kept, or in the last 7 days before their end date. | The buttons of the item. |
| **first tap done** | The first tap on an answer that cannot be taken back (to-do page). Nothing was sent. | The words, if any, in the field. The tapped button asks for the second tap. | The buttons of the item. |
| **on its way** | A press was sent and has no result yet. | The words stay readable in the field. The field is shut. | All buttons of the item are shown shut, in every place where the page draws it. |
| **unanswered** | A request was sent, and its answer never came. Only the ledger knows whether it is stored. | The box at the top of every page: the title, what was sent, and that it is not known whether it was stored. Once the page could ask the ledger: that it is not stored so far, and when that was asked. | "Send exactly this again" and "Delete this" in the box. The buttons of the item too, when it is open. |
| **on its way again** | The unanswered request was sent once more. | The same box. | Both buttons of the box and all buttons of the item are shown shut. |
| **stored** | The ledger said that the request is stored. The item was not read again yet. | The line at the top says that it is stored. The field is empty, unless it holds other words by now. | The buttons of the item stay shut until the next read that succeeds. |
| **refused, words kept** | The ledger refused a request that had been unanswered, and its words are not in the field any more. | The box: the title, the words, and that this was not stored. | "Delete this" in the box. The buttons of the item too, when it is open. |
| **draft without its item** | A draft whose item is not among the open items of the last read (answered elsewhere, closed, handed on). | The box: the title, the words, and that they are not known to be stored. | "Delete this" in the box. |

### Lines at the top of the page

| Name | Line |
|---|---|
| stored | Stored, with the state of the task, and what was written after the question that the owner saw. |
| closed | This item was closed before, so this press was not stored. Then what stands: the stored answer, or that none is stored, or nothing when it cannot be read. |
| no | The reason of the ledger in plain words. |
| away | The reason of the server. |
| lost | No answer came. It is not known whether this was stored. The button for sending it again is named. |
| offline | The status line says that the connection failed. The line at the top stays. |

### Every state against every event

**A button of the item is pressed**

| In state | Result |
|---|---|
| nothing | -> **on its way**. id: new. An answer that cannot be taken back: to "first tap done", nothing is sent. |
| draft | -> **on its way**. id: new. The words go with an option as its note, or alone as the answer. First tap as in "nothing". |
| first tap done | -> **on its way**. id: new. Only the same button within its time. Another button: "first tap done" for that one. |
| on its way | cannot happen: The button or field is shut. |
| unanswered | -> **unanswered**. id: new. The record stays as it is. The press is a request of its own and starts in "on its way", also when it says the same. |
| on its way again | cannot happen: The button or field is shut. |
| stored | cannot happen: The button or field is shut. |
| refused, words kept | -> **refused, words kept**. id: new. The record stays as it is. The press is a request of its own and starts in "on its way". |
| draft without its item | cannot happen: The item is not drawn, so it has no button. |

**"Send exactly this again" is pressed**

| In state | Result |
|---|---|
| nothing | cannot happen: There is no such button in this state. |
| draft | cannot happen: There is no such button in this state. |
| first tap done | cannot happen: There is no such button in this state. |
| on its way | cannot happen: There is no such button in this state. |
| unanswered | -> **on its way again**. id: same. The request goes out again as it was kept: the same id and the same body, not what the field holds now. |
| on its way again | cannot happen: The button or field is shut. |
| stored | cannot happen: There is no such button in this state. |
| refused, words kept | cannot happen: There is no such button in this state. |
| draft without its item | cannot happen: There is no such button in this state. |

**"Delete this" is pressed twice (the first tap asks for the second)**

| In state | Result |
|---|---|
| nothing | cannot happen: There is no such button in this state. |
| draft | cannot happen: There is no such button: the reader empties the field. |
| first tap done | cannot happen: There is no such button in this state. |
| on its way | cannot happen: There is no such button in this state. |
| unanswered | -> **nothing**. The record goes. The words in a field that is drawn stay. The same words of an item that is gone go with it. |
| on its way again | cannot happen: The button or field is shut. |
| stored | cannot happen: There is no such button in this state. |
| refused, words kept | -> **nothing**. Other words in the field stay. |
| draft without its item | -> **nothing** |

**The field is changed**

| In state | Result |
|---|---|
| nothing | -> **draft**. Blanks alone are no draft: "nothing". |
| draft | -> **draft**. Emptied, or only blanks left: "nothing". |
| first tap done | -> **first tap done**. The second tap sends what the field holds then. |
| on its way | cannot happen: The button or field is shut. |
| unanswered | -> **unanswered**. The field has a draft of its own; what was sent does not change. |
| on its way again | cannot happen: The button or field is shut. |
| stored | cannot happen: The button or field is shut. |
| refused, words kept | -> **refused, words kept**. The field has a draft of its own. |
| draft without its item | cannot happen: The item is not drawn, so it has no field. |

**The ledger answers: stored**

| In state | Result |
|---|---|
| nothing | -> **stored**. says: stored. Only for a request of this item that was sent twice: one sending was refused, which ended the request, and now "stored" comes for the other one. The field is emptied when it holds the words of that request; other words stay. |
| draft | -> **stored**. says: stored. Only for a request of this item that was sent twice: one sending was refused, which ended the request, and now "stored" comes for the other one. The field is emptied when it holds the words of that request; other words stay. |
| first tap done | -> **stored**. says: stored. Only for a request of this item that was sent twice: one sending was refused, which ended the request, and now "stored" comes for the other one. The field is emptied when it holds the words of that request; other words stay. |
| on its way | -> **stored**. says: stored. The field is emptied when its words are the ones that were sent. |
| unanswered | -> **stored**. says: stored. An answer that came after the 30 seconds. The field as in "on its way". |
| on its way again | -> **stored**. says: stored. Stored now, or already by the first sending: the ledger gives the same result for the same id. The field as in "on its way". |
| stored | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| refused, words kept | -> **stored**. says: stored. The late answer to the first sending of the same request. The last word of the ledger counts. |
| draft without its item | -> **nothing**. says: stored. Only for a request of this item that was sent twice: one sending was refused, which ended the request, and now "stored" comes for the other one. The same words go from the box. |

**The ledger answers: the item was closed before**

| In state | Result |
|---|---|
| nothing | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| draft | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| first tap done | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| on its way | -> **draft**. says: closed. The words are still in the field. If they are not (a late answer stored them with another request): "refused, words kept". Without words: "nothing". Never told as stored, also when the same answer stands. |
| unanswered | -> **refused, words kept**. says: closed. A late answer. Without words, or when the field holds the same words: "nothing" or "draft". |
| on its way again | -> **refused, words kept**. says: closed. Without words, or when the field holds the same words: "nothing" or "draft". |
| stored | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| refused, words kept | -> **refused, words kept**. says: closed. A late answer to the first sending. |
| draft without its item | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |

**The ledger answers: refused for another reason**

| In state | Result |
|---|---|
| nothing | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| draft | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| first tap done | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| on its way | -> **draft**. says: no. The words are still in the field. If they are not (a late answer stored them with another request): "refused, words kept". Without words: "nothing". |
| unanswered | -> **refused, words kept**. says: no. As for an item that was closed before. |
| on its way again | -> **refused, words kept**. says: no. As for an item that was closed before. |
| stored | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| refused, words kept | -> **refused, words kept**. says: no. A late answer to the first sending. |
| draft without its item | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |

**The server turns the request away before the ledger sees it (status 400 to 499)**

| In state | Result |
|---|---|
| nothing | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| draft | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| first tap done | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| on its way | -> **draft**. says: away. The words are still in the field. If they are not (a late answer stored them with another request): "refused, words kept". Without words: "nothing". |
| unanswered | -> **unanswered**. A late result of one sending says nothing about another sending of the same request. |
| on its way again | -> **unanswered**. says: away. This sending did not reach the ledger; whether the first one did is as unknown as before. |
| stored | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| refused, words kept | -> **refused, words kept**. A late result; the ledger has already judged the request. |
| draft without its item | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |

**No answer: the connection ends, the server fails, or 30 seconds pass**

| In state | Result |
|---|---|
| nothing | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| draft | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| first tap done | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| on its way | -> **unanswered**. says: lost. The words stay in the field too. |
| unanswered | -> **unanswered**. The connection ends after the 30 seconds. |
| on its way again | -> **unanswered**. says: lost |
| stored | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |
| refused, words kept | -> **refused, words kept**. As a late result. |
| draft without its item | cannot happen: No request is on its way. A late answer to a request that is over changes nothing, except "stored" after a refusal. |

**The page reads the list again: the item is open**

| In state | Result |
|---|---|
| nothing | -> **nothing** |
| draft | -> **draft**. The field is drawn with the words. |
| first tap done | -> **first tap done**. Until its time is over: then "draft" or "nothing". |
| on its way | -> **on its way**. The item is drawn again with everything shut. |
| unanswered | -> **unanswered**. The box and its buttons stay. |
| on its way again | -> **on its way again** |
| stored | -> **nothing**. The item can be answered again (a hand-over leaves it open). |
| refused, words kept | -> **refused, words kept** |
| draft without its item | -> **draft**. The words are in the field again. |

**The page reads the list again: the item is not open any more**

| In state | Result |
|---|---|
| nothing | -> **nothing**. The item is not drawn any more. |
| draft | -> **draft without its item** |
| first tap done | -> **draft without its item**. Without words: "nothing". |
| on its way | -> **on its way**. The item is not drawn any more; its result is still awaited and told. The words are kept: refused, they are a "draft without its item". |
| unanswered | -> **unanswered**. The box and its buttons stay. The same words in the field are not shown a second time. |
| on its way again | -> **on its way again** |
| stored | -> **nothing** |
| refused, words kept | -> **refused, words kept** |
| draft without its item | -> **draft without its item** |

**The page reads the list again and fails (connection lost)**

| In state | Result |
|---|---|
| nothing | -> **nothing**. says: offline |
| draft | -> **draft**. says: offline. What was read last stays on the page. |
| first tap done | -> **first tap done**. says: offline |
| on its way | -> **on its way**. says: offline. The request has its own end: "no answer". |
| unanswered | -> **unanswered**. says: offline |
| on its way again | -> **on its way again**. says: offline |
| stored | -> **stored**. says: offline |
| refused, words kept | -> **refused, words kept**. says: offline |
| draft without its item | -> **draft without its item**. says: offline |

**The connection is back**

| In state | Result |
|---|---|
| nothing | -> **nothing** |
| draft | -> **draft**. Nothing is ever sent by itself. The next read decides as in the rows above. |
| first tap done | -> **first tap done** |
| on its way | -> **on its way** |
| unanswered | -> **unanswered**. It is not sent again by itself. With the next read the page asks the ledger whether it is stored, see the events below. |
| on its way again | -> **on its way again** |
| stored | -> **stored**. Until the next read. |
| refused, words kept | -> **refused, words kept** |
| draft without its item | -> **draft without its item** |

**Another page of KimBiseo is opened**

| In state | Result |
|---|---|
| nothing | -> **nothing** |
| draft | -> **draft**. The words are in the field again wherever the item is drawn. |
| first tap done | -> **draft**. The first tap is over. Without words: "nothing". |
| on its way | -> **on its way**. The result is told at the top of the page that is shown then. |
| unanswered | -> **unanswered**. The box is on every page. It is drawn at once from what the page keeps, also without a connection. |
| on its way again | -> **on its way again**. As "unanswered". |
| stored | -> **stored** |
| refused, words kept | -> **refused, words kept**. As "unanswered". |
| draft without its item | -> **draft without its item**. As "unanswered". |

**The page is loaded again, and the browser has kept this value**

| In state | Result |
|---|---|
| nothing | -> **nothing** |
| draft | -> **draft**. From the storage of this browser. |
| first tap done | -> **draft**. Without words: "nothing". |
| on its way | -> **unanswered**. The request was written to the storage of the browser, with its id, before it was sent. |
| unanswered | -> **unanswered**. With the same id, so sending it again stores it once. |
| on its way again | -> **unanswered** |
| stored | -> **nothing**. The load is a read. |
| refused, words kept | -> **refused, words kept** |
| draft without its item | -> **draft without its item** |

**The tab is closed, and the browser has kept this value beyond the tab**

| In state | Result |
|---|---|
| nothing | -> **nothing** |
| draft | -> **draft**. There again when KimBiseo is opened in this browser, until the end date. |
| first tap done | -> **draft**. Without words: "nothing". |
| on its way | -> **unanswered**. As when the page is loaded again. |
| unanswered | -> **unanswered**. As "draft". |
| on its way again | -> **unanswered** |
| stored | -> **nothing** |
| refused, words kept | -> **refused, words kept**. As "draft". |
| draft without its item | -> **draft without its item**. As "draft". |

**Signed out, or the token is refused**

| In state | Result |
|---|---|
| nothing | -> **nothing** |
| draft | -> **draft**. Not shown until the next sign-in; as on main it stays in the memory of the open page. "Forget this device" empties the storage of the browser. |
| first tap done | -> **draft**. Without words: "nothing". |
| on its way | -> **on its way**. As "draft". Its result is recorded and shown after the next sign-in. |
| unanswered | -> **unanswered**. As "draft". |
| on its way again | -> **on its way again**. As "on its way". |
| stored | -> **stored** |
| refused, words kept | -> **refused, words kept**. As "draft". |
| draft without its item | -> **draft without its item**. As "draft". |

**Another device answers the item**

| In state | Result |
|---|---|
| nothing | -> **nothing**. The page learns it with the next read or press. |
| draft | -> **draft**. Next read: "draft without its item". A press before that: closed before. |
| first tap done | -> **first tap done**. As "draft". |
| on its way | -> **on its way**. The ledger takes the first of the two and refuses the other. |
| unanswered | -> **unanswered**. Sent again: stored if this request was the first, else closed before. |
| on its way again | -> **on its way again**. As "on its way". |
| stored | cannot happen: The ledger has already closed the item with this answer. After a hand-over the item is open: the next read shows it. |
| refused, words kept | -> **refused, words kept** |
| draft without its item | -> **draft without its item** |

**The page has asked the ledger whether the request is stored: yes**

| In state | Result |
|---|---|
| nothing | -> **stored**. says: stored. Only for a request of this item that was sent twice: one sending was refused, which ended the request, and now "stored" comes for the other one. The field is emptied when it holds the words of that request; other words stay. |
| draft | -> **stored**. says: stored. Only for a request of this item that was sent twice: one sending was refused, which ended the request, and now "stored" comes for the other one. The field is emptied when it holds the words of that request; other words stay. |
| first tap done | -> **stored**. says: stored. Only for a request of this item that was sent twice: one sending was refused, which ended the request, and now "stored" comes for the other one. The field is emptied when it holds the words of that request; other words stay. |
| on its way | cannot happen: The page asks only for a request that is unanswered. |
| unanswered | -> **stored**. says: stored. The box entry closes without a press. The field as after "on its way". |
| on its way again | -> **stored**. says: stored. Asked before the button was pressed. The answer to the sending changes nothing any more. |
| stored | cannot happen: The page asks only for a request that is unanswered. |
| refused, words kept | -> **stored**. says: stored. Asked before the refusal came. The ledger has the request, so it counts. |
| draft without its item | -> **nothing**. says: stored. Only for a request of this item that was sent twice: one sending was refused, which ended the request, and now "stored" comes for the other one. The same words go from the box. |

**The page has asked the ledger whether the request is stored: no**

| In state | Result |
|---|---|
| nothing | cannot happen: The page asks only for a request that is unanswered. |
| draft | cannot happen: The page asks only for a request that is unanswered. |
| first tap done | cannot happen: The page asks only for a request that is unanswered. |
| on its way | cannot happen: The page asks only for a request that is unanswered. |
| unanswered | -> **unanswered**. The entry says so, with the time of its own question, and keeps both buttons. The page asks again with every read, because the request can still be on its way. |
| on its way again | -> **on its way again**. Asked before the button was pressed: changes nothing. |
| stored | cannot happen: The page asks only for a request that is unanswered. |
| refused, words kept | -> **refused, words kept**. As "on its way again". |
| draft without its item | cannot happen: The page asks only for a request that is unanswered. |

**Another tab of this browser changes what is kept**

| In state | Result |
|---|---|
| nothing | -> **draft**. Words that were typed there are in the field here too. |
| draft | -> **draft**. The last change counts, in both tabs. Sent or emptied there: "nothing", so the same words are not sent a second time by mistake. |
| first tap done | -> **first tap done**. As "the field is changed". |
| on its way | -> **on its way**. A request on its way belongs to the tab that sent it, until its answer is there. |
| unanswered | -> **unanswered**. Found stored, deleted or answered there: the entry goes here too. |
| on its way again | -> **on its way again**. As "on its way". |
| stored | -> **stored** |
| refused, words kept | -> **refused, words kept**. Deleted there: gone here too. |
| draft without its item | -> **draft without its item**. Deleted there: gone here too. |

**The page is loaded after the end date of this value**

| In state | Result |
|---|---|
| nothing | -> **nothing** |
| draft | -> **nothing** |
| first tap done | -> **nothing** |
| on its way | -> **nothing** |
| unanswered | -> **nothing**. The box showed the end date all the time. |
| on its way again | -> **nothing** |
| stored | -> **nothing** |
| refused, words kept | -> **nothing** |
| draft without its item | -> **nothing** |

### Kept or not: a mark of each value

| Mark | Meaning | What the owner sees |
|---|---|---|
| **kept** | The storage holds the value as it is now. | Nothing special. |
| **older kept** | The storage refused the value as it is now and holds an earlier text of it, marked as older. Only a draft can be so. | Beside these words: the last changes are not kept, and what is kept is from this time. |
| **not kept** | The storage holds nothing of this value. The memory of the page does. | Beside these words: this browser cannot keep them, and loading or closing the page loses them. |

| Event | Mark before | Draft | Request | |
|---|---|---|---|---|
| The value is written, and the storage takes it | kept | -> **kept** | -> **kept** |  |
| The value is written, and the storage takes it | older kept | -> **kept** | cannot happen | The line beside the words goes. |
| The value is written, and the storage takes it | not kept | -> **kept** | -> **kept** | The line beside the words goes. The page tries again with every change of any value and with every read, because room can be free by then. |
| The value is written, the storage refuses it, but takes the mark "older" on the earlier text | kept | -> **older kept** | cannot happen |  |
| The value is written, the storage refuses it, but takes the mark "older" on the earlier text | older kept | -> **older kept** | cannot happen | The time stays the one of the kept text. |
| The value is written, the storage refuses it, but takes the mark "older" on the earlier text | not kept | -> **not kept** | cannot happen | There is no earlier text to mark. |
| The value is written, and the storage refuses it and the mark too | kept | -> **not kept** | -> **kept** | A draft: the earlier text is taken out, so that it never comes back as if it were the newest. A request: its id, body and words never change, only what became of it; the kept one is loaded as "unanswered", and the page asks the ledger. |
| The value is written, and the storage refuses it and the mark too | older kept | -> **not kept** | cannot happen | As for "kept". |
| The value is written, and the storage refuses it and the mark too | not kept | -> **not kept** | -> **not kept** | A request is sent all the same: the owner pressed. |
| The page is loaded again, or the tab is closed and opened again | kept | -> **kept** | -> **kept** | The state follows the rows "loaded again" and "closed" of the table above. |
| The page is loaded again, or the tab is closed and opened again | older kept | -> **older kept** | cannot happen | The earlier text is in the field, with the line that later changes of it were lost and the time it is from. The line goes when the field is changed or its words are sent. |
| The page is loaded again, or the tab is closed and opened again | not kept | -> gone | -> gone | The same when the tab is closed and the value was in the storage of the tab only ("Remember on this device" is off). The browser asks before it closes or loads the page, where it can. The id of a request is lost with it: what the ledger stored shows the item or the task. No draft with the same words is there. |

### Entries: the cells that differ

An entry is only ever in these states: nothing, draft, on its way, unanswered, on its way again, refused, words kept. Every cell that is not named here is as above.

| Event | In state | Result |
|---|---|---|
| A button of the item is pressed | nothing | -> **nothing**. Nothing is sent. A title form that was not changed closes. |
| A button of the item is pressed | draft | -> **on its way**. id: new. The words as typed; a title without the blanks around it, and with the title that the form was opened on. Too long, or a title with a sign that no title may have: nothing is sent, the draft stays, and the line at the top says why. |
| A button of the item is pressed | unanswered | -> **unanswered**. id: new. The words of the record have left the field, so this sends only what was typed since. With an empty field nothing is sent. |
| The field is changed | draft | -> **draft**. Emptied, or only blanks left: "nothing". So does Cancel or Escape in the title form. |
| The ledger answers: stored | nothing | cannot happen: A request that was sent once has one answer, and that ended it. A request that was sent twice stays in the box when it is refused, and is found there by a late "stored". |
| The ledger answers: stored | draft | cannot happen: A request that was sent once has one answer, and that ended it. A request that was sent twice stays in the box when it is refused, and is found there by a late "stored". |
| The ledger answers: stored | on its way | -> **nothing**. says: stored. The field is empty and can be used at once. |
| The ledger answers: stored | unanswered | -> **nothing**. says: stored. An answer that came after the 30 seconds. Words typed since then stay. |
| The ledger answers: stored | on its way again | -> **nothing**. says: stored. Stored now, or already by the first sending. Words typed since then stay. |
| The ledger answers: stored | refused, words kept | -> **nothing**. says: stored. The late answer to the first sending of the same request. |
| The ledger answers: the item was closed before | on its way | cannot happen: An entry does not close. A comment on a finished task is stored and opens the task again. |
| The ledger answers: the item was closed before | unanswered | cannot happen: An entry does not close. A comment on a finished task is stored and opens the task again. |
| The ledger answers: the item was closed before | on its way again | cannot happen: An entry does not close. A comment on a finished task is stored and opens the task again. |
| The ledger answers: the item was closed before | refused, words kept | cannot happen: An entry does not close. A comment on a finished task is stored and opens the task again. |
| The ledger answers: refused for another reason | on its way | -> **draft**. says: no. The words are still in the field. Examples: there is no such task; the title was changed since the form was opened. Then the form shows the title that stands now beside the typed one, and the next press starts from it. |
| The ledger answers: refused for another reason | unanswered | -> **refused, words kept**. says: no. A late answer. The box names the reason. Also when the field holds the same words again. |
| The ledger answers: refused for another reason | on its way again | -> **refused, words kept**. says: no. The box names the reason. Also when the field holds the same words again. |
| The server turns the request away before the ledger sees it (status 400 to 499) | on its way | -> **draft**. says: away. The words are still in the field. |
| No answer: the connection ends, the server fails, or 30 seconds pass | on its way | -> **unanswered**. says: lost. The words leave the field and are in the box only. A new id would store them a second time, so the button of the field must not have them any more. |
| The page reads the list again: the item is not open any more | nothing | cannot happen: An entry is in no list of open items: the ledger deletes no task, and a new request can always be written. |
| The page reads the list again: the item is not open any more | draft | cannot happen: An entry is in no list of open items: the ledger deletes no task, and a new request can always be written. |
| The page reads the list again: the item is not open any more | on its way | cannot happen: An entry is in no list of open items: the ledger deletes no task, and a new request can always be written. |
| The page reads the list again: the item is not open any more | unanswered | cannot happen: An entry is in no list of open items: the ledger deletes no task, and a new request can always be written. |
| The page reads the list again: the item is not open any more | on its way again | cannot happen: An entry is in no list of open items: the ledger deletes no task, and a new request can always be written. |
| The page reads the list again: the item is not open any more | refused, words kept | cannot happen: An entry is in no list of open items: the ledger deletes no task, and a new request can always be written. |
| Another page of KimBiseo is opened | draft | -> **draft**. Every task has its own drafts. The field of another task shows the words of that task, and here they are in the field again. A title form with words is open again. |
| The page is loaded again, and the browser has kept this value | on its way | -> **unanswered**. The words leave the field, as after "no answer". |
| The tab is closed, and the browser has kept this value beyond the tab | on its way | -> **unanswered**. The words leave the field, as after "no answer". |
| Another device answers the item | nothing | -> **nothing** |
| Another device answers the item | draft | -> **draft**. A comment or a request from there changes nothing here. A title that was changed there: the next press is refused, and the words stay. |
| Another device answers the item | on its way | -> **on its way**. The ledger stores both. Of two titles it stores the first and refuses the other. |
| Another device answers the item | unanswered | -> **unanswered**. Sent again: stored once. A title that was changed since then: refused. |
| The page has asked the ledger whether the request is stored: yes | nothing | cannot happen: A request that was sent once has one answer, and that ended it. A request that was sent twice stays in the box when it is refused, and is found there by a late "stored". |
| The page has asked the ledger whether the request is stored: yes | draft | cannot happen: A request that was sent once has one answer, and that ended it. A request that was sent twice stays in the box when it is refused, and is found there by a late "stored". |
| The page has asked the ledger whether the request is stored: yes | unanswered | -> **nothing**. says: stored. The box entry closes without a press. Words typed since then stay. |
| The page has asked the ledger whether the request is stored: yes | on its way again | -> **nothing**. says: stored. Asked before the button was pressed. The answer to the sending changes nothing any more. |
| The page has asked the ledger whether the request is stored: yes | refused, words kept | -> **nothing**. says: stored. Asked before the refusal came. The ledger has the request, so it counts. |
<!-- end of tables -->

## Change-over to the storage of the browser

The page between `ff8a94b1` and this change kept one value for all answers in the storage of the tab (`sessionStorage`, key `kim.answers`). At its first load this page takes the drafts and requests of that value over, with their ids and an end date counted from that load, writes them as its own values and only then removes the old one. If writing fails, the old value stays. For a request taken over in this way the page does not ask the ledger: its command was made before the ledger kept the caller, so the entry says that it is not known, and sending it again gives the first result. That page had no drafts of entries: their words were in the fields only, and the load ends them, as every load did.

## Change-over from the page before

"The page before" is the page up to commit `300dba75`, without `web/requests.ts`. The storage of the tab (`sessionStorage`, key `kim.answers`) that this document describes began with `ff8a94b1`.

| What the page before had | At the first load of this page |
|---|---|
| Two drafts of one question that differ (one on its card, one on the to-do page) | cannot happen: it held typed words only in the memory of the open page. It never used `sessionStorage`, and in `localStorage` it wrote only the access token, the theme, the board and roadmap views and the open parts of the report (`git grep -nE "localStorage|sessionStorage|store\.set" 300dba75 -- apps/server/src`). So there is no old draft to read. |
| Its settings in the storage (access token, theme, views) | Stay as they are. |

An open tab keeps the old script, with its words, until it is loaded again; the server takes its answers as before. That load ends its words, as every load did, and the old page does not ask first. So words in an open tab are sent or copied before it is loaded again.

## Limits

- The ledger answers a repeated id with the result of the first sending (`packages/core/ledger/test/resend.test.ts`). For an answer this also holds when both sendings reach it in the same moment ([action-items.md](action-items.md) 3.2, #2308). An id that was used for another item or another command answers no open item: the ledger refuses it with `command-id-used` and writes nothing. That section has the whole table.
- After a reload the first read decides whether a draft has an item. Until that read ends, only the requests are shown.
- Two devices do not see each other's drafts and requests. The ledger judges between them.
- A browser can delete its storage earlier than the end date: a private window when it is closed, the owner by clearing the site data, and Safari for a site that was not used for 7 days.
- A request that was deleted from the box while it was still on its way can be stored after that. The page does not ask any more then.
- Two tabs that type in the same field in the same moment: the last change counts.
- Whether typed words should outlive a sign-out is decided in task #2008. Until then they stay as described.
- A hand-over does not close an item. If it is handed on again before an unanswered hand-over is sent again, the ledger does what that request says, or confirms that it did so before. The next read shows who has the item.
- The two taps for an answer exist on the to-do page only, as before.
- The text editors of the roadmap pages and of the task body do not use this mechanism yet.
