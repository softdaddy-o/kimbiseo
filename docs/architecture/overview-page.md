# The overview: `kim overview` and `server.overview`

One document that answers three questions of the owner: what do I have to decide, where does each active roadmap stand, who uses which machine until when. It is derived on every read; nothing is stored, and nothing is answered here. The web page is drawn from the same document.

## 1. The document

`kim overview --json` prints it, and `server.overview({ at?, company? })` answers it. Both call `overviewDocument` in `packages/core/reports/src/oneview.ts`. Schema `kim.overview/1`; exit codes as in reports.md section 1.

| Field | Meaning |
|---|---|
| `view` | `all`, or `company`: only company work (section 3) |
| `ready` | false: only company work was asked for, and the installation names no company group. No part has data |
| `partial`, `warnings` | a source could not be read, or a list was cut |
| `rowsLeftOut` | the company view leaves rows out. There is no count |
| `notShown` | what the overview does not show yet: `stopped-work`, `work-without-roadmap` |
| `decide` | the open items of the owner: the question, its kind, since when, and the item id of `kim todo`, where it is answered |
| `roadmaps` | the active roadmaps: the first step that is not finished, and how many steps are done |
| `machines` | each machine with its uses (task or holder, resources, earliest end) and the number of waiting requests |

`decide`, `roadmaps` and `machines` are null when a source could not be read. Null is never shown as empty.

## 2. Rules

- A question is shown with the sentence written for the owner (question-brief.md), else with its own text. `plan` is true only when `accept-recommended` is an answer; a question of a specification that asks for values is not a plan to approve.
- Order of `decide`: decisions, what only the owner can do, questions, results to check, the rest, plans last. Overdue items come first inside a kind.
- A roadmap is `running` when one of its tasks is in the state `running`, or holds a machine whose time is not over. Those come first; then the order is the last change of an open task. A session that works without a run and without a reservation is not seen.
- A task and a holder are never taken for one, also when they have the same name. Two holders for one task are two uses, each with its own end.

## 3. Company work only

`overview.json` of the config folder names the groups of `kim roadmap` that are company work: `{ "companyGroups": ["Team A"] }`. Way back: remove the file. The server reads it at each request.

- A row is company work when its roadmap is in a named group, written exactly the same. A row without a known roadmap is personal. A request to change a roadmap must also have a target in a named group.
- The projects are read after the rows, so a row is judged by the group its roadmap has now.
- When the file is missing or cannot be read, or the projects cannot be read, nothing is shown. It never falls back to showing everything.
- The document says that rows are left out, without a count, and for a machine that it has more than is shown. The words of an error and the length of a cut list are not given.
- It is a view, not a permission: the token still reads everything, and the other pages and commands are not filtered.
