# Task ids: short integers

## Executive Summary

- Goal: a task is named by a short integer (`123`), assigned by the database, so people can remember and type it. The owner asked for plain numbers with no compatibility layer for the old ledger's ids.
- Scope: the `tasks` primary key and every stored reference to a task; the storage contract and the pglite and memory plugins; id creation in the ledger; id parsing in the CLI and the web; a one-time offline migration of an existing database.
- Impact: modules that store task references get a schema version bump whose step refuses to run and points at the migration command. Code keeps handling a task id as a string (`"123"`); only storage changes the column type.
- Risk: the migration rewrites every table that names a task. It runs on a stopped server, on a copy first, and is checked by counts and references before the switch.

## Non-Obvious Decisions

1. Integer in the database, decimal string in code and on the wire. Pure task-reference columns become `bigint`; storage converts at its boundary (pglite's int8 values are parsed as decimal strings, never as `BigInt`). Changing the TypeScript type of 571 references in 50 files would add risk without benefit to the owner. JSON payloads carry `"123"`.
2. Columns that hold a task id or some other subject (`events.taskId`, `transitions.taskId` also hold `judgment` and `milestone:<id>`; `asks.ownerId`; key columns of other collections) stay `text`. Their task values are rewritten to the number; their other values are kept.
3. The database assigns the number (an identity column) inside the insert. No module computes `max + 1`. Numbers are never reused; a rolled-back insert leaves a gap.
4. Existing tasks are numbered 1..N in creation order (`createdAt`, then the old id).
5. The migration is a storage-level command (one SQL transaction across every module's tables), not a per-module `ensureSchema` step, because a module's namespaced handle cannot see other modules' tables and the storage contract has no DDL. Each module's new schema step checks the stored column type (a new optional storage call) and refuses with "run `kim migrate task-ids`" only while a column of 1.1 is still `text`, so a new server never stamps an unmigrated database as migrated, and a new install passes.
6. Historical JSON and composite keys are rewritten by one rule: a JSON string, or a key component, equal to an old task id becomes its number. Free text (thread entries, notes, result files) and names already on disk (workspace folders, branches) keep the old id.
7. A task given as text is parsed exactly: `#?[1-9][0-9]*`. The prefix and suffix matching of the old CLI is removed, since with numbers `12` would match `123`.
8. Whether an old id typed by a person still resolves is the owner's decision (open question 1). Nothing else here depends on it.

## 1. Schema

### 1.1 Columns that change type (`text` to `bigint`, nullability unchanged)

| Module | Collection | Field |
|---|---|---|
| ledger | `tasks` | `id` (identity primary key) |
| ledger | `waits`, `inbox`, `thread`, `artifacts`, `imports` | `taskId` |
| ledger | `asks` | `taskId` |
| sessions | `runs` | `taskId` |
| tokens | `reservations`, `usage` | `taskId` |
| tracker | the three collections with `taskId` (model.ts) | `taskId` |
| notify | `notify_deliveries` | `taskId` |

### 1.2 Columns that stay `text`; task values rewritten to the number

| Collection | Field | Other values kept |
|---|---|---|
| ledger `events`, `transitions` | `taskId` | `judgment`, `milestone:<id>` |
| ledger `asks` | `ownerId` when `ownerKind = 'task'` | owners of other kinds |
| dispatcher `judgment_cursor` | `id` (a task id per row) | `*since`, `*thread`, `inbox:<id>`, `wait:<waitId>` |
| resources `leases` | `taskId` (an external session's work item, also imported grants) | any value that is no known task, also a decimal one (counted as kept, not a failure) |
| notify `notify_task_channels` | `id` (a task id per row) | |
| every `<module>__trace_outbox` table found in the catalog (ledger, dispatcher, resources, sessions, tokens, tracker, server, and any later module); trace log | `taskId` | a value that is no known task (a rejected command's typed id) is kept as it is, never nulled |
| tracker `policyHolds` | `key` and `id` (both `<taskId>:field:hash`; the id equals the key and is looked up by it) | |
| ledger `asks` | `subject` when it starts with `policy:` (`policy:<action>:<taskId>:field:hash`): the task id part | every other subject (free text) |
| ledger `waits` | `wakeKey` (`task:<id>`) | other wake keys |
| ledger `tasks` | `blockedBy` (JSON array) | |
| every JSON column (events, transitions, trace inputs, command results, notify state) | any string equal to an old task id; and `policyAsk.key` (`<taskId>:field:hash`), whose id part is rewritten | everything else |

Ids of other collections (runs, leases, asks, inbox, thread entries, artifacts) stay ULIDs.

### 1.3 Storage contract

- `FieldType` gains `'intid'`: stored as `bigint`; read as a decimal string; written from a string matching `^[1-9][0-9]{0,17}$` (anything else is refused like a type error).
- `CollectionSchema` gains `idKind?: 'string' | 'serial'` (default `'string'`). A `serial` collection's `id` is an `intid` assigned by the storage.
- `Tx.insert` on a `serial` collection takes a record without `id` and returns the assigned id (`Promise<string | void>`: the id for `serial`, nothing otherwise). An `id` supplied to a `serial` collection is refused.
- On an `intid` field (and a `serial` id), a lookup value that is not a decimal string matches nothing: `get` returns null, `find` with `eq` or `in` skips it, `update` returns false. It never raises a database error.
- pglite: `bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY`, int8 parsed to a decimal string. memory: a counter per collection. remote: unchanged (it is read-only and refuses inserts); its reads return the strings it receives.
- `Storage.storedType?(collection, field)` (optional) answers the column type actually stored. pglite reads it from the catalog; memory answers the declared type. `define` creates a new table with `bigint` and identity columns; it never changes the type of an existing column (only the migration does).
- Deterministic id mode (tests, golden files): tasks take the storage counter (`1`, `2`, ...); other collections keep the prefixed counter of `env.ids()`.

## 2. Transitions (who assigns and changes a number, and when)

| Event | Who | Condition | Effect |
|---|---|---|---|
| a task is created (`create`, inbox route `create`, import of a new task, a tracker pull that creates) | ledger, inside the creating transaction | the insert commits | the number is the identity value of that insert, returned to the caller where the id is returned today |
| the creating transaction rolls back | the database | any failure | the number is skipped forever |
| a task changes state, is held, closed, linked | ledger | any | the number never changes |
| a task row is removed | nobody | tasks are never deleted | numbers stay unique for the life of the database |
| migration of an existing database | `kim migrate task-ids`, offline | server stopped, backup taken | numbers 1..N by creation order; the identity restarts at N+1 |
| a caller names a task | CLI, web, API | text matching `#?[1-9][0-9]*` | resolved to that number exactly; any other text is "no such task" (or open question 1) |

## 3. Migration (`kim migrate task-ids`)

A pglite-level command (raw SQL in one transaction across all module schemas):
1. Refuse when the server is running, when any run is in an active status, when the 1.1 columns are already `bigint`, or when any changed module is not at exactly its version before this change (its pending steps would be skipped; start the previous server version once to bring it up first).
2. Backup: the same database dump and configuration copy as the deploy backup (`backupHome`), taken by the command before it writes.
3. Build `map(oldId -> n)` from `ledger.tasks` ordered by `createdAt`, then `id`.
4. For every column of 1.1: rewrite through the map. A value not in the map is a dangling reference: counted and reported, set to null when nullable, otherwise the migration fails and nothing is written.
5. For every column of 1.2: rewrite task values through the map; keep other values.
6. Change the column types of 1.1 (`ALTER ... TYPE bigint USING ...`), make `tasks.id` an identity column, and restart it at N+1.
7. Write every changed module's `_schema` row to its new version. notify and server have no schema version; their rewrite is guarded by the ledger's version.
8. Write the map to `<home>/backups/task-id-map-<time>.json` for audit.
9. Files outside the database, rewritten by the rule of decision 6 and counted: the CLI outbox (commands queued while the server was down); ended runs' `spec.json` and `result.json`; kept workspaces' meta files.

Files outside the state folder (step 9): a restored copy names the original's absolute run folders and workspace roots, and rewriting them would change the original's files. Before it writes anything (before the backup), the command checks every `runDir` and every workspace meta file it would rewrite. If any lies outside the state folder it refuses, unless one flag says what to do:
- `--home-files-only`: rewrite only files inside the state folder. The files outside are left alone and counted: `MigrateReport.files.skipped`, and the check "files outside the state folder left alone" (visible with `--json`).
- `--rewrite-external-files`: rewrite the files outside too (the state folder is the real one and the run folders live elsewhere).
The two flags exclude each other. `--dry-run` does everything inside the transaction and rolls back; it writes no data (the database engine may still touch its lock or WAL files).

Each module's new `ensureSchema` step passes when every 1.1 column of that module is already `bigint` (a new install, or a migrated database) and otherwise refuses with "run `kim migrate task-ids`" (decision 5).

Checks on a copy before the switch, and on the real database after it:
- Row count of every table equal before and after.
- Every non-null value in a 1.1 column names an existing task; every decimal value in a 1.2 column does too.
- No key of the map appears after the migration in any 1.2 column, in any JSON value as a whole string, or in the step-9 files as a whole string (free text such as thread entries is excluded by decision 6). This catches a column that was not rewritten.
- No old id left in `blockedBy`, `wakeKey`, `policyHolds.key`, `policyHolds.id`, a `policy:` ask subject or a `policyAsk.key`.
- A decimal value that names no task in `resources.leases`, the trace log or a `trace_outbox` is an external work item: kept and counted in the check detail, not a failure.
- `kim ls`, `kim show <n>`, a create and a transition work on the migrated copy.

## 4. Display and input

- `kim ls`, `kim show`, reports, the web and notifications show `#123`. The old id is not shown.
- Every command that takes a task accepts `123` and `#123`, parsed exactly (decision 7). `kim ls` reads tasks by state with paging, not the oldest 1000.
- Sorting by task id compares numbers, not strings.

## 5. Open questions

1. Old ids typed by a person (in thread text, briefs, notes): (A) not accepted, or (B) a read-only table `task_id_aliases(oldId -> n)`, used only by id parsing, never shown. Decided by the owner.
