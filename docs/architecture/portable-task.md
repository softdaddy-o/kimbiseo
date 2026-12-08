# Portable task file

One JSON file describes one task of another system so that `ledger.importTask` can store it with its history (roadmap MG1 to MG2b). The schema is `PortableTaskV2` (and the older `PortableTaskV1`, which is still read) in `packages/contracts/src/portable-task.ts`; `validatePortableTask` checks a parsed document and names every wrong field, and `portableTaskToImportRequest` turns a valid file into the ledger request.

## Fields

| Field | Meaning |
|---|---|
| `schema`, `version` | `kimbiseo.portable-task` and `2` (new files) or `1` (still accepted). Any other version is refused with the version named |
| `source`, `sourceId` | The source system and the task's id there. Together they make the import idempotent |
| `title`, `body`, `priority`, `tier`, `ack`, `project` | The task fields. `body.prompt`, when present, is the instruction a worker gets |
| `state` | `backlog`, `ready`, `held` or `done` only |
| `importOutcome` | V2 only: how the source ended a finished task: `succeeded`, `failed`, `cancelled`, `abandoned`, or null (the default) when the source has none. Allowed only when `state` is `done`. It is stored in `tasks.importOutcome` and is not the outcome of a run |
| `heldFrom`, `heldAt` | For `held`: the state to resume to (default `ready`) and the time the hold began (required) |
| `createdAt`, `updatedAt` | ISO-8601 times with a zone. `updatedAt` is not earlier than `createdAt` |
| `thread[]` | `at`, `by` (a role such as `user`, `worker`, `system`), `kind` (V1: `comment`, `note`, `system`; V2 adds `decision`, `question`, `answer`, `result`), `text`, optional `ref`. Entries may be in any order; the ledger stores new entries by `at`; original times are kept; a time must be a real calendar time (Feb 30 and 24:00 are refused, not rolled over) |
| `artifacts[]` | `kind` (`result`, `report`, `evidence`), `file` (a path relative to the folder of the file, no `..`, no drive, no backslash), `hash`, `meta`, `at` |

Unknown keys are refused, so a typo does not silently drop data. The file carries no import profile: a `profile` key is an unknown key and the file is refused.

## Finished and open, the import profile and the key-entry table (MG2c)

- Finished means the legacy state maps to `done`; a cancelled task maps to `done` with `importOutcome` `cancelled`. Every other state is open.
- `ledger.importTask` derives the profile once, at the first import, and records it in the import record (`imports.profile`), its only stored place. A later import never changes it.
- `history` applies only to a V2 file whose state is `done`. Every other import is `full`, and a V1 file is always `full` (it has none of the four selected kinds, so a reduction would drop every entry).
- `full` stores every thread entry and every file. `history` stores only the entries that the table selects, in their original order, plus the title, the outcome and the `result` and `report` files (an `evidence` file is not stored).
- A thread entry is identified by its time, author, text and kind, where `decision`, `question`, `answer` and `result` count as `comment`: a task imported from a V1 file and imported again from a V2 file that refines a `comment` adds nothing. The stored kind is not changed by the second import. An adapter must not move an entry between `note`, `system` and the other kinds across versions.
- `importOutcome` is a fact of how the source ended the task. The ledger refuses a request that has one while its state is not `done` (reason `import-outcome-needs-done`). A reopened task keeps its `importOutcome`; a later run does not change it. A re-import that does not apply the source state (the task has had a local change, the source is not newer, or the task is done) does not change `importOutcome` either. A thread entry of kind `question` is a thread entry only and creates no `asks` row.
- The adapter sets the kinds and `importOutcome` from legacy fields (an entry type, a state), never from text. The pure function `selectKeyEntries` reads only `kind`.

| Thread entry kind | Selected for `history` |
|---|---|
| `decision` | yes |
| `question` | yes |
| `answer` | yes |
| `result` | yes |
| `comment` | no |
| `note` | no |
| `system` | no |

Noise is every entry the table does not select; there is no separate list.

## What the adapter maps before it writes the file

The ledger never creates a `running` or `waiting` task, a wait or a question (transition V23, core-schema 5.3). The adapter, which lives outside this repository, therefore maps the source state:

- running or waiting in the source: `ready`, or `held` (with `heldFrom` and `heldAt`) when it must not start by itself;
- the original state and the reason: one thread entry of kind `system`;
- a source dependency list: text in the thread (`blockedBy` is not imported);
- authors: roles, not personal names.
