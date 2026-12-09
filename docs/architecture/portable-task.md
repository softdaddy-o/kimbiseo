# Portable task file

One JSON file describes one task of another system so that `ledger.importTask` can store it with its history (roadmap MG1 to MG2b). The schema is `PortableTaskV2` (and the older `PortableTaskV1`, which is still read) in `packages/contracts/src/portable-task.ts`; `validatePortableTask` checks a parsed document and names every wrong field, and `portableTaskToImportRequest` turns a valid file into the ledger request.

## Fields

| Field | Meaning |
|---|---|
| `schema`, `version` | `kimbiseo.portable-task` and `2` (new files) or `1` (still accepted). Any other version is refused with the version named |
| `source`, `sourceId` | The source system and the task's id there. Together they make the import idempotent |
| `title`, `body`, `priority`, `tier`, `ack`, `project` | The task fields. `body.prompt`, when present, is the instruction a worker gets. Three optional string fields of `body` give an open task its draft specification at the first import (SP1c, SV8): `body.purpose` (the goal), `body.detail` and `body.successDefinition` (kept as one criterion that is not required). The legacy adapter must write them from the legacy description fields; without them an open task gets no draft. A finished task is never given a draft |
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

## The projects file (MG5)

A task whose `project` does not exist in the ledger is refused, so the projects are created first, from a file the adapter writes (by convention `<dir>/meta/projects.json`):

```json
{ "schema": "kimbiseo.import-projects", "version": 1, "projects": [{ "id": "p-1", "title": "Export", "status": "active" }] }
```

- `status` is one of `planned`, `active`, `parked`, `retired`; the adapter maps its own states to these, and no text is read to decide. The reader is strict: unknown keys, an empty `id` or `title`, an unknown status and a repeated `id` are refused and nothing is written.
- `kim import projects <file> [--dry-run] [--json]` creates the projects that are missing. A project that exists is left as it is; a different title or status is listed in the result (`differs`), not changed. A second run creates 0.
- Known limit: the ledger's `putProject` is an upsert, so a project that another path creates between the plan and the write is overwritten (title and status; `goal` and `settings` go back to their defaults). A cutover has no such second writer, so it is recorded here, not guarded.
- `kim import dir|task --dry-run` reads the ledger for the project ids and reports a task with an unknown project as a problem (both dry runs open the home read only); the real run refuses it and names `kim import projects`.

## Bulk import and verification (MG4)

- `kim import dir <folder> [--resume]`: the batch checks every file first (one bad file means no file is imported), then imports the files in name order and stops at the first refusal. The progress is kept in `<home>/import-batches/<folder key>.json` (`{file name: {hash of the file, taskId}}`). It is a cache of the ledger's import record, not a second truth: with `--resume` a file with the same name and content hash is skipped, any other file is imported again (a re-import only adds what is new, so an interrupted batch never duplicates anything). Without `--resume` the state starts over. Deleting the state file costs time only.
- `kim import verify <folder> [--sample <n>] [--seed <text>] [--json]`: for each file it asks `ledger.verifyImport` and checks the stored copy of each report file under the home. The profile is the one recorded at the first import of the task. An open task (profile `full`) is compared in full: title, state (only while the task has had no local change here), every thread entry (a file entry that was not imported, a stored row that is gone, an entry recorded but no longer in the file) and every file (kind and hash). A finished task (profile `history`) is compared on the reduced mapping: title, `importOutcome`, the entries of the key-entry table, the `result` and `report` files; an entry the table does not select is not a difference. The command exits with 1 when any difference is found.
- Differences are typed: `not-imported`, `title`, `state`, `outcome`, `entry-not-imported`, `entry-missing-row`, `entry-not-in-file`, `artifact-missing`, `report-file-missing`, `report-file-changed`, `file-invalid`.
- The spot-check list is a random sample of `--sample` tasks (default 5) of each group, open (the file's state is not `done`) and finished, each with the file and the task id. The seed is printed, and the same seed gives the same list.
