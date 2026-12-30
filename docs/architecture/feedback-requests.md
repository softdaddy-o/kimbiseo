# Feedback requests

The third document KimBiseo has for the owner, beside the report and the decision request. A session gives a list of documents; the owner writes about each one, in a field of its own, on the phone or the PC, and sends one text or all. The session reads what was sent with one command.

## 1. What it is, and what it is not

- A request is an artifact of kind `feedback` that belongs to one task. Its `meta` (`FeedbackMeta`, `packages/contracts/src/feedback.ts`) is the one place of the list, the drafts, the sent texts and the state. Every page and command is drawn from it.
- It is not a state of the task. Filing one changes nothing of the task, and work that does not need the answers goes on.
- It is not a question: nothing is chosen, and the owner may write about some documents and leave the rest.
- A task has one open request at a time, so the owner gets one list and not several halves.

## 2. The data

What a session files (`FeedbackInput`, strict):

| Field | Rule |
|---|---|
| `title` | 1 to 120 characters |
| `intro` | up to 1,000 characters, or null |
| `items` | 1 to 40; the ledger numbers them `1` to `40` in their order |
| `items[].title` | 1 to 120 characters |
| `items[].summary` | up to 600 characters, or null |
| `items[].link` | a full `http` or `https` address, or null |
| `items[].questions` | 0 to 5, each up to 300 characters |
| `items[].sentBefore` | `{ text, at }` or null: what the owner sent about it before, on another page. It counts as written and is shown with its time |
| `items[].typedBefore` | up to 10,000 characters, or null: what the owner typed there and did not send |

What the ledger adds: `by` (the requester, always the principal of the connection), `state`, and for each item `draft` and `draftAt` (typed and not sent), `rev`, and `texts` (what was sent, oldest first, each with its time). When it ends: `closedAt`, `closedBy`, `closeReason`.

One text has at most 10,000 characters, all sent texts of one item together 40,000. A longer text is refused, never cut.

Derived on every read and stored nowhere:

- **The turn** (`feedbackTurn`): the owner's while an item has no sent text (here or before) or has words that are not sent (a draft, or `typedBefore` while its `rev` is 0); else the requester's; none when the request is not open.
- **The counts** (`feedbackCounts`): items, items with a sent text, items with words that are not sent.
- **The item of `todo`** (kind `feedback`): it exists exactly while the turn is the owner's. The project of the task decides whether it is company work, so the overview with company work only leaves out a personal one like every other row.

Ledger schema 22 only lets `artifacts.kind` take `feedback`; no row is rewritten. An older program refuses the ledger after that, so the way back is the backup from before.

## 3. The state table

States: `open`, `closed`, `withdrawn`. The last two have no way back. Callers are judged before the command id is looked up; every command is one transaction, and a refusal writes nothing.

| Id | Command | Who | Condition | Effect |
|---|---|---|---|---|
| F1 | `fileFeedback` | the owner, a coordinator, a session, a declared session | the list matches (`evidence-invalid:feedback` with `detail`), the task exists and is not done, no open request on it (`open-feedback-exists`), fewer than 20 open ones of the caller | none to `open`; event `feedback.filed` |
| F2 | `draftFeedback` | the owner | `open`; `rev` is the one of the item (`stale` with what stands) | the draft of one item is replaced, or ends when the text is blank; `rev` + 1. No event, no command result. The same text again changes nothing |
| F3 | `sendFeedback` | the owner | `open`; for each named item: `rev` matches, the text has a visible character and fits. All or none | the texts are added, their drafts end, `rev` + 1 each; one comment of the owner in the thread; a finished task is open again (V18); event `feedback.sent` |
| F4 | `closeFeedback` | the owner, the requester | `open`; no draft (`draft-not-sent`); the requester only in its own turn (`owner-turn`) | `open` to `closed`; event `feedback.closed` |
| F5 | `withdrawFeedback` | the requester, the owner | `open` | `open` to `withdrawn`; event `feedback.withdrawn`. Sent texts and drafts stay |

- Who is the owner is `isFeedbackOwner`: the caller `user`. A coordinator does not write for the owner.
- The comment of a sending holds the title of the request and, for each document, its number, its title and the words as typed. It is the record of what was said; the state is read from the request only.
- KimBiseo reads the comment that gives the turn back to the requester, not each one before it: the requester waits for the whole list, and twenty single sendings would otherwise start twenty judgment runs.
- Ending a request that somebody else filed leaves one line of the ledger in the thread.

## 4. Who reads what

`ledger.feedback` gives one request with its turn and counts. The words of a draft are in it for the owner only; everybody else reads that there is one (`drafts`). `artifactsGet` and `artifactsList` never give the words of a draft, and nothing of a row they cannot read.

## 5. The commands

| Command | What it does |
|---|---|
| `kim feedback file --task <n> --from <file.json>` | files the request; prints its id and the link for the owner |
| `kim feedback show <id>` | the whole request |
| `kim feedback answers <id> --json` | the sent texts by document, the turn and the state: what the requester works with |
| `kim feedback list [--state open] [--task <n>]` | the requests, oldest first |
| `kim feedback close <id>` | the requester has read everything, or the owner says that this is all |
| `kim feedback withdraw <id> --reason <text>` | takes the request back |

The owner writes on the page. There is no command to write for them.

## 6. The page `#/feedback/<id>`

`apps/server/src/web/feedback-view.ts` draws it, `feedback-logic.ts` keeps what is typed. It is linked from the to-do page and the overview.

Each document has its mark (written, not yet, not sent), its summary, its link and questions, the sent texts, and one field. After a sending the field is empty and takes an addition. The states of a field:

| State | Event | Next |
|---|---|---|
| any but `sending` | a letter is typed | `waiting`; the text and its `rev` are on this device at once. A `conflict` and a `saving` stay what they are |
| `waiting` | 1.5 seconds without a letter, or the page goes out of sight | `saving`: `draftFeedback` |
| `saving` | stored, and nothing more was typed | `clean`; the copy on this device is deleted |
| `saving` | stored, and more was typed | `waiting`, on the new `rev` |
| `saving` | a refusal, an error, or no answer for 20 seconds | `failed`; the copy stays |
| `waiting`, `failed`, `clean` | "Send" | `sending`: `sendFeedback` with the words on the screen; a save on its way ends first |
| `sending` | stored | `clean` and empty |
| `sending` | anything else | `failed`; the words stay |
| `conflict` | "Keep the text in the field" | `saving` over the other text |
| `conflict` | "Take the other text" | `clean` with the other text |

Every read of the request judges the difference in one place (`judge`); a write that failed is never sent again before that:

| The field | The request has | Next |
|---|---|---|
| `saving`, `sending` | anything | unchanged |
| any | a `rev` older than the last write | unchanged |
| `clean` | a newer `rev` | takes its draft |
| `failed` | the same `rev` | `waiting` |
| words | the same words as its draft, or as its last sent text and no draft | `clean`: only the answer was lost |
| words | a newer `rev` and no draft | `waiting` on that `rev` |
| words | a newer `rev` and another draft | `conflict`: both are shown |

A restart begins with the copy on this device as `failed`, so it takes the same way. `typedBefore` begins as such a copy while the `rev` of its document is 0, so the page saves it as the owner's draft; only the owner is given it. Signing out deletes the copies. The parts of the page are made once and changed in place: no read moves the field, the focus or the words under the hand that types.
