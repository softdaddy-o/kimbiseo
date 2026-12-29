# The answers of the owner on the web page: states and events

This document fixes what the page does with an answer of the owner, from the first typed letter until the ledger has judged it. One mechanism follows it, for the question cards (the board, the page of a task) and for the to-do page (answers, hand-over, dismissal of a decision). The tables are made from `apps/server/test/request-table.ts`, and every cell has a test.

## Source of truth

1. **The stored answer in the ledger is the only truth.** The ledger alone says whether a request is stored. The page derives everything: open items from the last read, "stored" from the ledger's answer to the request.
2. **The page never compares a stored answer with what was pressed**, and never concludes that something was stored. It shows what stands only as information.
3. The page is the source for two things only, because nobody else has them: the words that were typed, and the requests that got no answer. It keeps them in one place, in memory and in the storage of the tab (`sessionStorage`). When that storage does not work, memory alone holds them, and a reload loses them.

## Given rules (coordinator of S-8453)

1. Only the ledger says whether an answer was stored. A request sent again with its id after a lost connection counts as stored when the ledger says so.
2. On an item that is closed the page never reports success, also when the same answer stands. The typed words stay until the owner deletes them or an answer with them is stored.
3. The line about an earlier press goes away at the next press, the first tap of two included.
4. The page has no comparison of answers and no guess about a stored form.
5. **A press on a button of an item is always a new request with a new id.** Only "Send exactly this again" uses an id again. That button stays as long as the request is unanswered.
6. **Blanks alone are no draft.** They are not kept, not sent and not shown.

## One request, one draft, one lock

- **Draft:** one per item and field (own words, reason of a dismissal, name to hand to). Every place where the page draws this field shows this one draft.
- **Request:** one record per press, with its id, its exact body, the title of the item and the words. A record is kept from before it is sent. It ends when the ledger answers it, except for the state "refused, words kept".
- An item can have several unanswered requests. Each has its own record, box entry and buttons. They and the draft do not change each other, except where a cell says so.
- **Lock:** one request per item is on its way at a time. While it is, all buttons and fields of this item are shut, in every place, and so are the box buttons of its other requests.
- "The same words" compares the text in the field now with the text of the field at the press. Both are the page's own.
- What was typed is kept as typed. An option takes the words without the blanks around them, own words alone go as typed.

<!-- tables: made from apps/server/test/request-table.ts -->
### States

| State | Meaning | What the owner sees | Buttons |
|---|---|---|---|
| **nothing** | No words are typed and no request of this item is open. | The item with an empty field. | The buttons of the item. |
| **draft** | Words with at least one visible character are in the field of an item. They are in no open request. | The words in the field, in every place where the page draws this item. | The buttons of the item. |
| **first tap done** | The first tap on an answer that cannot be taken back (to-do page). Nothing was sent. | The words, if any, in the field. The tapped button asks for the second tap. | The buttons of the item. |
| **on its way** | A press was sent and has no result yet. | The words stay readable in the field. The field is shut. | All buttons of the item are shown shut, in every place where the page draws it. |
| **unanswered** | A request was sent, and its answer never came. Only the ledger knows whether it is stored. | The box at the top of every page: the title, what was sent, and that it is not known whether it was stored. | "Send exactly this again" and "Delete this" in the box. The buttons of the item too, when it is open. |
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

**"Delete this" is pressed**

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
| nothing | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| draft | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| first tap done | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| on its way | -> **stored**. says: stored. The field is emptied when its words are the ones that were sent. |
| unanswered | -> **stored**. says: stored. An answer that came after the 30 seconds. The field as in "on its way". |
| on its way again | -> **stored**. says: stored. Stored now, or already by the first sending: the ledger gives the same result for the same id. The field as in "on its way". |
| stored | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| refused, words kept | -> **stored**. says: stored. The late answer to the first sending of the same request. The last word of the ledger counts. |
| draft without its item | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |

**The ledger answers: the item was closed before**

| In state | Result |
|---|---|
| nothing | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| draft | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| first tap done | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| on its way | -> **draft**. says: closed. The words are still in the field. If they are not (a late answer stored them with another request): "refused, words kept". Without words: "nothing". Never told as stored, also when the same answer stands. |
| unanswered | -> **refused, words kept**. says: closed. A late answer. Without words, or when the field holds the same words: "nothing" or "draft". |
| on its way again | -> **refused, words kept**. says: closed. Without words, or when the field holds the same words: "nothing" or "draft". |
| stored | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| refused, words kept | -> **refused, words kept**. says: closed. A late answer to the first sending. |
| draft without its item | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |

**The ledger answers: refused for another reason**

| In state | Result |
|---|---|
| nothing | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| draft | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| first tap done | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| on its way | -> **draft**. says: no. The words are still in the field. If they are not (a late answer stored them with another request): "refused, words kept". Without words: "nothing". |
| unanswered | -> **refused, words kept**. says: no. As for an item that was closed before. |
| on its way again | -> **refused, words kept**. says: no. As for an item that was closed before. |
| stored | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| refused, words kept | -> **refused, words kept**. says: no. A late answer to the first sending. |
| draft without its item | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |

**The server turns the request away before the ledger sees it (status 400 to 499)**

| In state | Result |
|---|---|
| nothing | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| draft | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| first tap done | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| on its way | -> **draft**. says: away. The words are still in the field. If they are not (a late answer stored them with another request): "refused, words kept". Without words: "nothing". |
| unanswered | -> **unanswered**. A late result of one sending says nothing about another sending of the same request. |
| on its way again | -> **unanswered**. says: away. This sending did not reach the ledger; whether the first one did is as unknown as before. |
| stored | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| refused, words kept | -> **refused, words kept**. A late result; the ledger has already judged the request. |
| draft without its item | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |

**No answer: the connection ends, the server fails, or 30 seconds pass**

| In state | Result |
|---|---|
| nothing | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| draft | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| first tap done | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| on its way | -> **unanswered**. says: lost. The words stay in the field too. |
| unanswered | -> **unanswered**. The connection ends after the 30 seconds. |
| on its way again | -> **unanswered**. says: lost |
| stored | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |
| refused, words kept | -> **refused, words kept**. As a late result. |
| draft without its item | cannot happen: No request is on its way. A late answer to a request that is over (stored, deleted) changes nothing. |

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
| unanswered | -> **unanswered**. It is not sent again by itself. The button is still there. |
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

**The page is loaded again**

| In state | Result |
|---|---|
| nothing | -> **nothing** |
| draft | -> **draft**. From the storage of this tab. |
| first tap done | -> **draft**. Without words: "nothing". |
| on its way | -> **unanswered**. The request was written to the storage of the tab, with its id, before it was sent. |
| unanswered | -> **unanswered**. With the same id, so sending it again stores it once. |
| on its way again | -> **unanswered** |
| stored | -> **nothing**. The load is a read. |
| refused, words kept | -> **refused, words kept** |
| draft without its item | -> **draft without its item** |

**The tab is closed**

| In state | Result |
|---|---|
| nothing | -> **ended** |
| draft | -> **ended**. The browser asks first, where it can (a phone may not). |
| first tap done | -> **ended**. Asked first when there are words. |
| on its way | -> **ended**. The browser asks first. Whether it is stored shows the item when KimBiseo is opened again. |
| unanswered | -> **ended**. As "on its way". |
| on its way again | -> **ended**. As "on its way". |
| stored | -> **ended** |
| refused, words kept | -> **ended**. The browser asks first. |
| draft without its item | -> **ended**. The browser asks first. |

**Signed out, or the token is refused**

| In state | Result |
|---|---|
| nothing | -> **nothing** |
| draft | -> **draft**. Not shown until the next sign-in; as on main it stays in the memory of the open page. "Forget this device" empties the storage of the tab. |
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
<!-- end of tables -->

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
- A second tab has its own drafts and requests. The ledger judges between them as between two devices.
- A closed tab ends its drafts and records. What the ledger stored is shown when KimBiseo is opened again.
- Whether typed words should outlive a sign-out is decided in task #2008. Until then they stay as described.
- A hand-over does not close an item. If it is handed on again before an unanswered hand-over is sent again, the ledger does what that request says, or confirms that it did so before. The next read shows who has the item.
- The two taps exist on the to-do page only, as before.
- Comments, new requests and the text editors of the page do not use this mechanism yet.
