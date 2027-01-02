# The overview: `kim overview` and `server.overview`

One document that answers three questions of the owner: what do I have to decide, where does each active roadmap stand, who uses which machine until when. It is derived on every read; nothing is stored, and nothing is answered here. The web page (section 4) is drawn from the same document.

## 1. The document

`kim overview --json` prints it, and `server.overview({ at?, company?, tag?, sort? })` answers it. Both call `overviewDocument` in `packages/core/reports/src/oneview.ts`. Schema `kim.overview/1`; exit codes as in reports.md section 1.

| Field | Meaning |
|---|---|
| `view` | `all`, or `company`: only company work (section 3) |
| `ready` | false: only company work was asked for, and the installation names no company group. No part has data |
| `partial`, `warnings` | a source could not be read, or a list was cut |
| `rowsLeftOut` | the company view leaves rows out. There is no count |
| `unknownRoadmaps` | an active roadmap has a group that is in no list (section 3) |
| `activityRead` | false: the threads could not be read, so no roadmap has its newest entry and no work is called stopped |
| `notShown` | what the overview does not show: `work-without-roadmap` |
| `decide` | the open items of the owner: the question, its kind, since when, and the item id of `kim todo`, where it is answered |
| `roadmaps` | the active roadmaps: the first step that is not finished, how many steps are done, the newest entry (`latest`), and the work that has stopped (`stopped`) |
| `roadmapTags` | unique tags of the active roadmaps in the selected view, before filtering by tag |
| `machines` | each machine with its uses (task or holder, resources, earliest end) and the number of waiting requests |

`decide`, `roadmaps` and `machines` are null when a source could not be read. Null is never shown as empty.

## 2. Rules

- A question is shown with the sentence written for the owner (question-brief.md), else with its own text. A question KimBiseo always asks in the same way has no text in the document but the name `fixed` (`plan`, `values`, `result`, `wait`), read from the properties of the question; the page and the command have their own words for it. It is `plan` only when `accept-recommended` is an answer; a question of a specification that asks for values is `values`.
- A milestone request shows the requested or current milestone title, with the milestone id as a fallback and the roadmap title alongside it.
- Order of `decide`: decisions, what only the owner can do, questions, results to check, the rest, plans last. Overdue items come first inside a kind.
- A roadmap is `running` when one of its tasks is in the state `running`, or holds a machine whose time is not over. A session that works without a run and without a reservation is seen only by what it writes.
- `latest` is the newest entry in a thread of the roadmap's tasks, finished ones too, of the last 7 days: its time and first line. Entries of the engine, and `system` and `note` entries (records of commands), do not count. The roadmaps are in the order of that time; after them those that run, then the last change of an open task.
- `stopped`: a task that is held or waiting while nobody wrote in its thread for 24 hours, with its reason in the words of `ledger.stateLabels`. A held task that somebody writes about is worked on by a session outside KimBiseo's runs. A reason with words of the machinery (an id, a status name) is left out; the page of the task has it.
- `quiet`: nothing runs and nobody wrote for 24 hours. Null when it is not known.
- A task and a holder are never taken for one, also when they have the same name. Two holders for one task are two uses, each with its own end.

## 3. Company work only

`overview.json` of the config folder names the groups of `kim roadmap` that are company work and those that are personal: `{ "companyGroups": ["Team A"], "personalGroups": ["Home"] }`. A group in both lists makes the file invalid. Way back: remove the file. The server reads it at each request.

- A row is company work when its roadmap is in a named group, written exactly the same. A row without a known roadmap is personal.
- A roadmap whose group is in no list, or that has none, is unknown (`side`). The whole view says so at the roadmap. The company view leaves it out and says that there is one (`unknownRoadmaps`), without its name.
- A request to change a roadmap must also have a target in a named group.
- The projects are read after the rows, so a row is judged by the group its roadmap has now.
- When the file is missing or cannot be read, or the projects cannot be read, nothing is shown. It never falls back to showing everything.
- The document says that rows are left out, without a count, and for a machine that it has more than is shown. The words of an error and the length of a cut list are not given.
- It is a view, not a permission: the token still reads everything, and the other pages and commands are not filtered.

## 4. The page `#/overview`

The first entry of the menu (`apps/server/src/web/overview-view.ts`). It shows the document and links to the page where something is answered, a roadmap or a task is read. It changes nothing. First what the owner decides and the machines, side by side on a wide screen; below them the roadmaps, in columns when there is room. A roadmap shows its step, its newest entry and a fold with its stopped work.

- The choice between all work and company work only is kept in this browser (`kim.overviewView`). The server filters; the page never receives what it must not show. An answer that belongs to the other choice is not drawn.
- With company work only, the page also takes off the screen what other parts of the page show from the unfiltered pages: the number in the menu, the box of unconfirmed answers, and the last message. An unconfirmed answer is named without its words. This holds on this page only.
- The title of the browser tab has no number and no text of a task.
- The document is read again at the refresh of the page, at most every 20 seconds. The last document stays while a new one is read; when the read fails, the page says so and shows no old rows.
- Roadmaps that are `quiet` and have no stopped work are folded under one line unless a tag filter or tag sort is active.
- Filter the roadmap section by an exact tag with `kim overview --tag <tag>`. Choose the same order in the browser or with `--sort activity|running|tag`. Tag order uses each roadmap’s alphabetically first tag and puts untagged roadmaps last. The browser remembers the order and whether to show tag badges. Use `--show-tags` for CLI text. Tags are always present in JSON.
- The page names the parts that could not be read in full, without the words of the error.
