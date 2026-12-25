# AI-5 design: the web `#/todo` page, and moving the readers onto `ledger.todo`

Draft for review (units AI-5a to AI-5c of action-items.md). Written against 18435c3 (landed). The state table (section 3) comes first in the logic; the rest follows from it.

## Executive Summary

- Goal: the owner sees and answers every open item (questions, results to check, change lists) on one page, `#/todo`, built from the same query as `kim todo` (core.md NOD 25: 1:1 with the CLI). The two older readers of "what waits for the owner" (the report collection and the board's `accept-result` split) move onto the same query, so the rule "which item is for whom, of which kind" exists once.
- Scope: `apps/server/src/web` (new `todo-logic.ts`, `todo-view.ts`, route in the page shell), `apps/server/src/chat-page.ts` (board grouping), `packages/core/reports/src/index.ts` (collection), tests. No ledger change except what is listed in 6.
- Impact: three screens show the same items in the same order; an answer from the page is `ledger.answerTodo`, the call `kim todo answer` makes.
- Risks: the page script is one inline string (a fragment per file): a logic error is a blank page. Mitigation: the logic is a pure function tested without a DOM (as `board-logic.ts` is); the view is thin.

## Non-Obvious Decisions

1. **The page keeps no state of its own that the ledger has.** It holds one thing: the last response of `ledger.todo` (and the open item's id from the address). Whether an item is overdue, which options exist, what is recommended is read from the item. A button never decides anything; it calls `answerTodo` and redraws from the answer.
2. **Answering is one call and the response draws the result.** No optimistic redraw: the item leaves the list when the next `todo` read no longer has it. A refused answer shows the reason (`not-open`, `not-your-item`, `invalid-choice`, `principal-not-proven`) next to the item and keeps the item.
3. **The command id is made from the item** (`todo-answer:<itemId>`), as the CLI does, so a double tap or a reload-and-tap is one answer.
4. **An irreversible question needs a second tap** (web rule from section 5.2 of action-items.md). Reversible ones do not.
5. **The board groups by item kind, not by `decision === 'accept-result'`.** `review` and `asked` come from `ledger.todo` kinds (`review` vs the others) so the board and `kim ls` cannot disagree. The `enrich` call for a result question still reads the run and files; that is detail, not classification.
6. **The report collection uses `ledger.todo`** and drops its own call of `asks` + `submitRequests`. A server that lacks `todo` is the same case as `kim ls` (see 6, fallback).

## 1. What the page reads and writes

| What | Call | When |
|---|---|---|
| The list | `ledger.todo({ actor: 'me', limit: 1000 })` | on open, on refresh (same interval as the board), after an answer |
| One item's detail | the item from the list; for a `review` item also `get`, `artifactsList`, `runs` (as the board's `enrich` does today) | when `#/todo/<itemId>` is open |
| Answer | `ledger.answerTodo({ commandId, itemId, actor: <bound>, choice \| values \| acceptRecommended \| text })` | button |
| Hand over | `ledger.assignTodo` | "Hand to" field on a question the viewer may assign (owner) |
| Acknowledge | `ledger.answerTodo({ ack: true })` | only for kind `read`; refused until AI-6 |

`actor` in a command is replaced by the bound principal on the server (caller-identity.md); the page sends its own name only as the form requires.

## 2. Screen parts

- Header: title, "Same in the CLI: `kim todo`" (and `kim todo show <id>` in the detail), refresh time, actor picker (`me`, everyone, the ready tasks open to any person with their number).
- List: groups in the order of `ACTION_KINDS` (decide, answer, review, submit, act, read, work); inside a group overdue first, then the order of `todoOf`. One line per item: task tag, prompt (question or "change <ref> <title>"), option buttons for a short choice, since, due with the action that follows ("then default: later").
- Detail (`#/todo/<itemId>`): the question, the options with the recommended one marked, targets as links (`#/item/<task>`, change link), due and action, and the answer controls of 3.
- States drawn: empty ("nothing waits for you", with the time of the last read), loading, failed (names the page and the reason).

## 3. State table of the page (data first)

Page state is one of five values. It is derived from the last read and the pending call; nothing else is stored.

| State | Meaning | Entered when | Left when |
|---|---|---|---|
| `loading` | no response yet | open, refresh with no previous list | response arrives |
| `ready` | a list is shown (maybe empty) | response arrives | a call starts or a read fails |
| `answering` | one `answerTodo` or `assignTodo` is in flight for item X | a button is pressed | the call returns |
| `refused` | the last call of item X was refused; the reason is shown on X | `ok: false` | the next read or another press |
| `failed` | the read failed; the last list stays visible if there is one | a read throws | the next read succeeds |

| Event | From | To | Effect (all decidable from the item and the response) |
|---|---|---|---|
| read (open / refresh) | `loading`, `ready`, `answering`, `refused`, `failed` | the same state; `loading` only while there is no list yet | read `todo`; keep focus and scroll if the list is unchanged (web.md 8) |
| response | `loading`, `ready`, `refused`, `failed` | `ready` | draw groups; drop items no longer returned; a refusal ends here |
| response (while `answering`) | `answering` | `answering` | the list is kept; the call is not interrupted |
| press option (reversible) | `ready`, `refused` | `answering` | `answerTodo({ choice })` |
| press option (irreversible) | `ready`, `refused` | `ready`, button shows "tap again" | first tap arms; second tap within 5 s sends |
| disarm | `ready`, `refused` | same | the 5 s window ended: the arm is dropped (event `disarm`; the view fires it from a timer) |
| accept recommended | `ready`, `refused` | `answering` | `answerTodo({ acceptRecommended: true })`; hidden when the item has no recommendation |
| submit values | `ready`, `refused` | `answering` | one field per `item.path` (spec question); `answerTodo({ values })` |
| leave | `loading`, `ready`, `answering`, `refused`, `failed` | the same state, except `refused` becomes `ready` | the page is left or another item is opened: the arm and a shown refusal end; a call in flight is not interrupted (event `leave`; the view fires it on a route change, and the one disarm timer is dropped with the arm) |
| call returns ok | `answering` | `ready` | read `todo` again; the item is gone from the response |
| call returns refused | `answering` | `refused` | show the reason next to the item; keep the item; no automatic retry |
| read throws | `ready`, `loading`, `refused`, `failed` | `failed` | message with page name and reason |
| item id in the address not in the list (a drawing rule, not an event) | any | unchanged | detail says "not open any more" and links back |

Any event not listed for a state changes nothing and makes no call: the table is the code (`LEGAL` in `todo-logic.ts`), so a button press in `loading`, `failed` or `answering` is ignored.

Rules decided by data, not by the page: a button exists only when the item's `input` says so (`choice` gives option buttons, `value` gives fields, `none` gives none); an item of kind `submit` or `work` has no answer button (its completion is observed); the "second tap" exists exactly when the question is irreversible.

## 4. Moving the readers (AI-5b, AI-5c)

- **Reports** (`packages/core/reports/src/index.ts`): `collect` calls `ledger.todo` once and passes the items to `buildOwner`; `buildOwner` already builds from `todoOf`. Equality test: the same fixtures as AI-1, but through a fake `todo`. A source failure is the same "source missing" rule as today (items absent, never "none").
- **Board** (`apps/server/src/chat-page.ts:190`): `review[taskId]` is true when an item of kind `review` exists for the task, `asked[taskId]` when any other `ask` item does. The page test builds both from one fake `todo` and from the old `asks` shape and checks the same grouping.

## 5. Tests

- Logic (pure, no DOM): group order, overdue first, grouping of the same fixtures as `ownerBuckets`, the state table row by row (a table-driven test over the events above), the second-tap rule, reasons shown for each refusal.
- DOM (jsdom as the board tests use): the page draws loading, empty, failed, a choice item with recommendation, a value item, a `submit` item without a button; no `innerHTML`; focus kept on an unchanged refresh.
- Contract: the page script uses only calls listed in section 1 (a test over the script text, like the chat-page label test).
- Receipt per web.md section 2: screenshots at 375 px and desktop, light and dark, list and one detail.

## 6. Dependencies and open points

- `ledger.todo` exists on the server of the page (same build). The CLI fallback (`todoOrAsks`) was for a CLI against an older server; the page is served by the same build, so it needs none. A stale tab after a server restart gets the `failed` state with the reason and reloads.
- The actor picker needs the actor list (AI-6). Until then `me` only.
- `read` items and `kim todo ack` need the `notice` kind (AI-6); the page shows the "seen" button only for kind `read`.
- Decision for the owner (default taken): the page answers as the owner (the page's principal is the user). A page opened with a session credential answers only its own items.

## 7. Units and order

| Unit | Content | Gate |
|---|---|---|
| AI-5a | `todo-logic.ts` (state table, grouping) with the table-driven test; no view | logic tests |
| AI-5b | readers: reports collection and board grouping from `ledger.todo` | equality tests (reports), page test (board) |
| AI-5c | `#/todo` route, view, detail, answer and hand-over calls | DOM tests, web.md receipt |

Estimate: 1.5 days as in the plan (a, b about half a day each, c half a day plus the receipt).

## 7. Deploy receipt of AI-5c (web.md section 2)

- Tests: page logic (`todo-logic.test.ts`, 19 tests), DOM (`chat-page-dom.test.ts`, 5 todo tests, including the timer that belongs to the page), unit suite 178 files / 2701 tests, integration 101 files / 821 tests (2 skipped), `npm run check`.
- Screenshots, looked at. Light: the list at 375 px (in a 375 px frame), the list and the detail at 1200 px. Dark (emulated colour scheme): the list at 375 px and the detail at 1200 px. Not captured validly: the detail at 375 px (the one light shot was taken in a window wider than the layout and is clipped, so it proves nothing) and the list at 1200 px in dark. At 375 px (list): no sideways scroll, one column, buttons 44 px high; the detail at 375 px is knowingly open.
- Cost: the page reads `ledger.todo` once per refresh (the board's refresh already does; the page adds no call of its own). An unchanged refresh draws nothing again; a field being typed in is not redrawn.
- Knowingly open: a question that takes a written answer (`value` input) has no field on the page; the page names the CLI command (`kim todo answer <id>`). Reason: the answer shape per path needs the producer's path list, which `ActionItem` does not carry yet. A failed `todo` read fails the whole refresh, as a failed `asks` read did.

