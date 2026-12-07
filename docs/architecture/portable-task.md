# Portable task file

One JSON file describes one task of another system so that `ledger.importTask` can store it with its history (roadmap MG1 to MG2b). The schema is `PortableTaskV1` in `packages/contracts/src/portable-task.ts`; `validatePortableTask` checks a parsed document and names every wrong field, and `portableTaskToImportRequest` turns a valid file into the ledger request.

## Fields

| Field | Meaning |
|---|---|
| `schema`, `version` | `kimbiseo.portable-task` and `1`. Any other version is refused with the version named |
| `source`, `sourceId` | The source system and the task's id there. Together they make the import idempotent |
| `title`, `body`, `priority`, `tier`, `ack`, `project` | The task fields. `body.prompt`, when present, is the instruction a worker gets |
| `state` | `backlog`, `ready`, `held` or `done` only |
| `heldFrom`, `heldAt` | For `held`: the state to resume to (default `ready`) and the time the hold began (required) |
| `createdAt`, `updatedAt` | ISO-8601 times with a zone. `updatedAt` is not earlier than `createdAt` |
| `thread[]` | `at`, `by` (a role such as `user`, `worker`, `system`), `kind` (`comment`, `note`, `system`), `text`, optional `ref`. Entries may be in any order; the ledger stores new entries by `at`; original times are kept; a time must be a real calendar time (Feb 30 and 24:00 are refused, not rolled over) |
| `artifacts[]` | `kind` (`result`, `report`, `evidence`), `file` (a path relative to the folder of the file, no `..`, no drive, no backslash), `hash`, `meta`, `at` |

Unknown keys are refused, so a typo does not silently drop data.

## What the adapter maps before it writes the file

The ledger never creates a `running` or `waiting` task, a wait or a question (transition V23, core-schema 5.3). The adapter, which lives outside this repository, therefore maps the source state:

- running or waiting in the source: `ready`, or `held` (with `heldFrom` and `heldAt`) when it must not start by itself;
- the original state and the reason: one thread entry of kind `system`;
- a source dependency list: text in the thread (`blockedBy` is not imported);
- authors: roles, not personal names.
