# KimBiseo Roadmap

This document lists the milestones, deliverables and success criteria of KimBiseo. The core design is in [core.md](core.md) (with [core-extensions.md](core-extensions.md) and [core-schema.md](core-schema.md)), and the pack format is in [packs.md](packs.md). References such as "4.13" or "5.3" point to sections of the core design.

## Status

| Milestone | Status |
|---|---|
| M0 Foundation | done |
| M1 Ledger | done |
| M2 Sessions and providers | done |
| M3 Tokens | done |
| M4 Dispatcher, server, CLI and packs | done |
| M5 part A (build) | done |
| W0 to W6 Work milestones (test infrastructure, migration, observation, chat, specification, resource grants, cutover) | W1, W2, W4 and W5 done; W0 (W0d follow-up remaining) and W3 partly done (see the Work milestones table); W6 remaining, last |
| M4G Follow-through gates | G1 is built on a branch and parked; G2 planned; both after cutover |
| M5 part B (switchover and observation) | B1 done; B2a to B4b planned, after cutover |
| SP2 to SP5 (with SP4a and SP4b) Specification at run time, exception table, check runner, result judgment, measurement | planned, after cutover (baseline collection starts before) |
| AU Auditor (D0b, U2 to U9) | planned, after cutover (D0a and U1a to U1b are done) |
| M5D Dashboards | planned, after cutover |
| RS Resource spec gaps | planned (design only); the decisions that grants need are in RG1a on the path, the rest after cutover |
| M5C HTTP API provider | done (C1, C2) |
| WC1 Worker isolation | done |
| M5R Report storage interface | planned, after cutover |
| M5X Import and export plugins | planned, after cutover |
| M6 Wait engine, judgment, notification and chat | 6.1 and 6.2 done; 6.3 first half (6.3a) done; the rest of 6.3, 6.4 and 6.5 planned |
| WK Task wake-up (#1970; WK1 to WK3) | planned |
| M7 to M10 | planned; the part of M7 that RG1a to RG1e deliver is on the path before cutover, the rest after |

## Overview

- There are eleven milestones (M0 to M10) and eleven side milestone groups: MG (the migration units of W1), SP (task specifications), D0a and U1a to U1e (observation events), CW1 and TS1 (follow-ups), AU (the auditor), M5D (dashboards), M4G (follow-through gates), RS (resource spec gaps, design only), M5C (an HTTP API provider), M5R (report storage) and M5X (import and export plugins). The chat entrance CH1a to CH3 is a further, separate group, part of W3. The work that remains before cutover is grouped into the work milestones W0 to W6: see [Work milestones](#work-milestones).
- The "minimal at first, then harden" principle applies to observation, the hook daemon, resource plugins, settings files, backups, the health score and tracker integration. Only the minimal piece that keeps work from stopping goes into the earliest milestone: observation M0 to M4, settings files and manual backup M0, periodic backup and restore test M4, hook daemon M5, resource plugins and release directives M7, health signals M4 (with more added per package in M5 to M8), tracker integration M5, `tracker-jira` M9. The rest is deferred to M10 (core 4.4 to 4.10). If PGlite fails the M0 gate, a `storage-sqlite` implementation is needed in addition.
- There are three parallel groups. After M0, {M1, M2, M3} run in parallel. M5 part A (build) runs in parallel with M4. After M4, {M5 part B, M7, M8} run in parallel, and after M5, {M6, M9} run in parallel. The side milestones have their own dependencies (listed in each section) and the work milestones W0 to W6 run in that order, ahead of everything that is not already under review.
- Review and integration unit: a milestone is split into units that one independent review can judge in full (one feature or one boundary). Each unit is reviewed and merged on its own, in order, so that later units rebase onto a small, already merged change. A unit that changes shared contracts (`contracts`, version tables) merges first. P3 findings do not block a merge; they are recorded as remaining work. M5 part B and M6 are listed below as such units.
- Packs ([packs.md](packs.md)): the pack format and `kim pack` come in M4. Assistant-style functions move as packs in the milestone in which the function arrives (M5 to M9).
- Work enters through tracker links (core NOD 10) or, for a retiring legacy ledger, through a one-way import (MG). There is no live sync with the legacy ledger, no reverse mapping and no merged screen.
- The first slice, built right after the repository exists, is the thinnest end-to-end path: CLI input → a task → one short run through one provider plugin → result recording, completion and tracing. It brings forward parts of M0 to M4, and the rest is stubbed.
- Open questions Q2 and Q3 (core, "Decisions and open questions") are not decided by this roadmap.

## Work milestones

The work that remains before the legacy ledger can be stopped is grouped into seven work milestones, W0 to W6, in this order. They are named W to keep them apart from the design milestones M0 to M10 below, which describe the architecture and its history. A work milestone has natural size: it is not one review unit but a set of units that together deliver one thing. Units are the review and merge steps inside it; the units of W0 are described in W0, and the goals, deliverables and success definitions of the others are in [Unit details](#unit-details-of-the-work-milestones).

Status marks: done (merged to `main`), remaining. The marks were taken from the merged changes and the code on `main`.

| Milestone | Delivers | Units (done / remaining) | Depends on |
|---|---|---|---|
| W0 Test infrastructure | fast, trustworthy tests so that every later milestone is checked by rerunning only what changed | done: W0a, W0b, W0c, W0e. Remaining: W0d (follow-up) | nothing |
| W1 Migration | open tasks are imported in full and keep progressing, finished tasks are selected (only those with history value are imported, with only the entries the key-entry table selects), and the import is verified | done: MG1, MG2a, MG2b, MG2c, MG3, MG4, MG6. Remaining: none | W0 by order; no code dependency |
| W2 Observation | the events that show how the dispatcher, sessions and server behave around the cutover | done: D0a, U1a, U1b | none |
| W3 Chat | the user talks to KimBiseo in natural language, from the command line and from a phone browser | done: CH1a, CH1b, CH1c, CH2a, CH2b-1, CH2b-2, CH2b-3, CH3a, CH3 (code). Remaining: the phone-browser check of the page (360 px layout and one real send and answer from a phone) | CH2b-2 needs CH1a to CH2b-1; CH3 needs CH2a (done) and CH3a (done) |
| W4 Specification | a task is micro or light, an imported task gets a draft, and a milestone specification is drafted and asked once | done: SP1, SP1b, SP1c, SP1d, SP1e. | SP1 needs CH2b-1 (done); SP1b needs SP1 and CH2b-2 (W3); SP1c needs SP1 and MG1 (done); SP1d needs SP1 and SP1b |
| W5 Resource grants | machine and editor grants are given by the resource manager | done: RG1a, RG1b-1, RG1b-2, RG1c, RG1d, RG1e (the public side), RG1f (the review values), RG1g (the review note writer). Remaining: none | none outside the milestone |
| W6 Cutover | the legacy ledger is frozen and stopped | MG5: remaining | W1 to W5 |

### W0. Test infrastructure

- Goal: a change is checked in minutes against fakes, and the slow end-to-end checks run once per milestone, so review and merge are not waiting for the full suite.
- Deliverable:
  - W0a Per-package fakes. Every slot a package depends on has a scripted fake in its own package or in the slot's `plugins` folder (the judgment fake exists), each passing the slot's conformance suite, so a package test names the fakes of its neighbors and nothing else. Missing fakes are added for the slots that tests still reach through real plugins.
  - W0b Two test levels. `test:unit` runs package tests against fakes only (no child process, no server, no network, no shared database file); `test:integration` runs what starts processes, a server or a transport (end-to-end, command line against a server, golden contract tests over the three transports). `test` stays the union. A test that starts a process is not allowed in `test:unit`, and a check in the gate fails when one does.
    - Maintainer direction (translated): "Tests take too long; with mocks they should finish within 10 seconds." The bar is the vitest time of the whole unit level, build excluded; real integration is checked once per milestone.
  - W0c Changed-package runs. `test:changed` runs the unit tests of the packages whose files changed against a base commit, plus the packages that depend on them.
  - W0d Faster command-line tests. The command-line tests call the entry point in the same process (or share one host per test file) instead of starting a new process and database per case; the cases that must prove process behavior move to `test:integration`. The time of the command-line test files is measured before and after.
    - W0d follow-up (first part done): the integration level builds one opened database once (`tools/vitest/seed-home.ts`, a global setup) and `makeHome` copies it into each new home, so a command-line case no longer pays the first open (about 4.7 s against 0.6 s for the copy). Cases that test the first open ask for `makeHome({ seed: false })`. Measured on `apps/cli/test`: the sum of file times fell from 1216 s to 715 s and the wall time from 5 min 21 s to 3 min 21 s (one round each, provisional; the earlier W0d figures used three paired rounds). The copy replaces "share one seeded home per file". Still open: shrink the process-bound cases (e2e recovery, resident server) to a few, and the W0b candidates below.
    - Open, cause not confirmed: `apps/cli/test/starting-marker.test.ts` ("the lock is free and a live server waits") failed once on ubuntu CI (exit 0, expected 3) and passed on rerun. The suspected cause, a plain write of the marker in the test that a client can read half written, is fixed in the test, but the failure was not reproduced to prove it; watch for a repeat.
    - Candidates found in W0b: the database file lock reads the process start time by starting a system process (`selfBornAt`), which makes every lock test slow, so the process lookup should be injectable; and the flaky cases of the runner test file (restart and file-lock timing) should get a deterministic wait instead of timing.
  - W0e Receipt writer: one command that runs the gate (type check, boundary check, public gate in tree, history and commit modes) and the tests it was told to run, and writes a receipt file that names the commit, the tree, the commands and their results.
    - Done: `npm run receipt` (`tools/receipt.mjs`) writes `.kimbiseo/receipts/<commit>.json`, and `--verify <file>` checks it against a commit (testing.md, "Receipts").
- Success definition: the whole `test:unit` suite passes on a clean checkout with no network and runs in at most 10 seconds of vitest time, build excluded (the owner's bar: with fakes it must be that fast; real integration runs once per milestone); a test that starts a process in `test:unit` fails the gate; `test:changed` on a one-package change runs only that package and its dependents (shown by a test of the selection); the command-line test files run in at most half their previous time, with both numbers recorded in the receipt; the receipt of a commit is reproducible from the commit.
- Depends on: nothing. It goes first because every later unit is reviewed with it.

### W1. Migration

- Goal: one real open task from the legacy ledger, with its thread, state, result and report files, is imported and keeps progressing; then all open tasks are imported in full and, of the finished ones, only those with history value (selected by MG6) as history, and the import is checked. The legacy ledger is not ported one to one: finished tasks matter only as history, so only the content that the key-entry table of MG2c selects is kept.
- Deliverable: the import command and portable task schema (done), `kim import` (done), the typed entry kinds and outcome of the portable schema with the key-entry table (MG2c), the run context of a migrated task (MG3), and the bulk import with a verification report (MG4). Scope: a task is finished when its legacy state maps to `done` (a cancelled task is finished with `importOutcome` `cancelled`); every other state is open. Open tasks are imported in full (every field, thread entry and file). Finished tasks (the ones MG6 selects) are imported as history: title, outcome, the thread entries that the key-entry table of MG2c selects, and the result and report files. Noise is every entry the table does not select.
- Success definition: as the units MG2c, MG3 and MG4 state; on a copy, every open task is imported in full and every finished task that the selection of MG6 keeps as a history entry, once; a second import changes nothing; and `verify` reports zero differences for the open tasks (checked in full) and for the history entries (checked against the reduced mapping, not a one-to-one field match).
- Units: MG1 done, MG2a done, MG2b done, MG2c done, MG3 done, MG4 done, MG6 done. Finished tasks are selected, not all imported: MG6 decides which finished tasks have history value (the owner, 12-09: not every legacy task needs to be migrated; of the finished ones only those with history value).
- Depends on: nothing in code.

### W2. Observation

- Goal: the cutover is watched through structured events, not through reading logs.
- Deliverable: the event contract (D0a), the observation events and their inputs (U1a), the dispatcher window events (U1b).
- Success definition: as the units state; the events are recorded fail-open.
- Units: D0a done, U1a done, U1b done. The follow-ups U1c has also landed. U1d and U1e are after cutover.
- Depends on: nothing.

### W3. Chat

- Goal: the user can say what they want and get a task or an answer, from the command line and from a phone browser.
- Deliverable: the judgment slot, persona and sites J1 and J2, the recent conversation window, complete `create` and `clarify` in the ledger (all done); the `kim chat` command (CH2a); the judgment batch with wake, minimum interval, daily cap, attempt limit and backoff (CH2b-2); the code expiry of `clarifying` entries (core 4.3, `clarifyExpireHours`) is the unit CH2b-3; the `http` transport (CH3a); the minimal web page (CH3).
- Success definition: a sentence typed through `kim chat` and the same sentence typed on the web page make the same entry; "do X" creates one complete task with no question and an ambiguous sentence is asked once; the page loads on a phone through the private-network address.
- Units: CH1a, CH1b, CH1c, CH2a, CH2b-1, CH2b-2, CH2b-3, CH3a, CH3 done (code); the phone check remains. Open the page by the bind IP: a MagicDNS or other host name is refused with 403 by the Host check.
- Depends on: CH2b-2 needs CH1a to CH2b-1; CH2b-3 needs CH2b-2; CH3 needs CH2a and CH3a (both done).

### W4. Specification

- Goal: a task carries a specification tier that code can judge, so that a light request never asks and a change is drafted and asked once.
- Deliverable: schema, tier function and gate (SP1); elicitation by a judgment run (SP1b); drafts for imported tasks (SP1c); the gate at run start (SP1d).
- Success definition: as the units state; an imported task gets a draft without a question to the user.
- Units: SP1, SP1b, SP1c, SP1d and SP1e done. SP2 to SP5 are after cutover.
- Depends on: SP1 needs CH2b-1 (done); SP1b needs SP1 and CH2b-2 (W3); SP1c needs SP1 and MG1 (done); SP1d needs SP1 and SP1b. SP1 also re-runs the CH2b-2 tests, which are merged before it.

### W5. Resource grants

- Goal: the leases that the legacy system grants for machines and editors are granted by the resource manager.
- Deliverable: the grant design (done), the pure decision functions with the new table rows and required resource properties (done), the module handlers (done), the machine and editor-application plugins (RG1c), the session entrance (RG1d), the import of active and queued grants and lock state (RG1e).
- Success definition: as the units state; on a copy, the import followed by one request granted and released by the resource manager.
- Units: RG1a, RG1b-1, RG1b-2, RG1c, RG1d, RG1e (public side), RG1f, RG1g done.
- Depends on: nothing outside the milestone.

### W6. Cutover

- Goal: switch from the legacy ledger to KimBiseo with a record, a final delta and a freeze.
- Deliverable: the cutover checklist and its walk on a copy (MG5).
- Success definition: as MG5 states, including the chat gate, the specification gate and the grant gate.
- Units: MG5 remaining.
- Depends on: W1, W2, W3, W4 and W5.

### Work rules

- Sequential per repository. One repository is changed by one unit at a time, in the order W0 to W6; units of the same milestone follow the order of their dependencies. There is no parallel branch of the same repository, so no unit rebases onto a moving base.
- Package tests run against fakes. A unit adds tests at package level with the fakes of W0a; the full integration runs once at the end of a milestone.
- Sha-bound receipt. A unit is handed to review with a receipt of the gate and the tests, bound to the commit and tree. The reviewer checks the receipt and the diff, and reruns only the changed packages (`test:changed`), not the whole suite.
- P3 findings never block a merge; they are recorded as remaining work.
- A unit that changes shared contracts merges first within its milestone.
- Every milestone after W0 depends on W0 by order.
- The review of a unit is independent of its author.

## Unit details of the work milestones

Goal:
- The legacy ledger is being retired. The shortest path is: one real task from it (fields, thread history, state, result and report files) is imported and keeps progressing in KimBiseo; then all open tasks are imported in full and the finished ones as history (title, outcome, key thread entries, result and report files) and checked; then the legacy ledger is frozen and stopped. Everything not needed for that path moves after cutover.

What works end to end today (verified on `main`):
- A task created through `ledger.create` is run by the dispatcher with one worker through a provider plugin, the result and usage are recorded, and `kim show` and `kim trace` display the chain. `kim run` runs the `ready` tasks, also after an interruption; the resident server runs rounds. (The first slice was proven with `kim do`, which is removed; the CLI tests now seed tasks through the ledger input.)
- The ledger has projects, milestones, threads (`addThread`) and artifacts (`registerArtifact`, kind `report` or `evidence`), and `putProject`.
- `kim import roadmap <file> [--dry-run] [--task-map <json>] [--allow-unresolved] [--map-out <file>]` writes a frozen roadmap export (`song-roadmap-export/1`: projects, milestones, report pointers) into the ledger. Project and milestone ids are the legacy ids. A report is an artifact of kind `report` owned by a project (`projectId`) or by the task that the task map names; its `path` is the ref and `meta.legacyId` makes a second run change nothing. Every row is checked before anything is written; a report whose legacy task id the map does not resolve refuses the run unless `--allow-unresolved` skips it. A project's reports are listed with `artifactsList({ projectId })`; there is no project page in the web yet.
  - `importTaskAsHistory` on a report row is informational only: the row is attached to the task the task map names (that task must already be imported and be in the map), and nothing is imported from the flag.
  - For a project that exists the file is laid over what is stored: a setting or goal key that only the ledger has stays, and the merged value is what the run compares. A file whose settings would not keep the stored `specDefaults` revisions (they only grow at the end) is refused before any write, also in a dry run.
  - Roadmap import and J4. Every milestone the import writes carries `importedBy = "import:roadmap"` (the `origin` of `putMilestone`; no other caller sets it), and J4 (`specDrafts`) skips a milestone with that mark: the text of an imported milestone is the old system's, not a draft to complete. Any other write of the milestone clears the mark: `putMilestone` without the origin (an edit or a status change), a specification write, an answer or an approval. So the undo is a real edit or status change of that milestone. A later run of the import does not touch a milestone whose mark is null and that differs from the file: it is changed live, is counted as kept live and is left as it is. In bulk, `kim import roadmap --release <projectId>...` clears the mark of every milestone of the chosen projects (`ledger.releaseImported`), after which J4 may draft their open milestones, if the project is not retired, done or parked. The command writes one `milestones.released` event per project (actor = the caller) and names the project ids that do not exist (exit code 1 when there is one).
  - Who may say `origin`: only the host, the owner and a coordinator. A call that carries it from a worker, session or declared principal is refused (`origin-not-allowed`, logged as `identity.origin.refused`), and `registerArtifact` accepts it only for kind `report`. J4 chooses its candidate milestones among all open ones first and then skips the marked ones, and a `draft` for a marked milestone is refused as `imported`.

What is missing to run a migrated task (verified by reading the contracts and the dispatcher):
- No import path. `create` stamps the creation time itself and starts only in `backlog` or `ready`; `addThread` stamps the entry time itself, so a thread cannot keep its original timestamps, authors or order. A finished or held task cannot be created as such.
- No idempotent source key: importing the same task twice would create two tasks.
- A run's prompt is `body.prompt` or the title only (dispatcher), so a worker would not see the thread history or the report files of a migrated task.
- No batch import, no verification report and no cutover procedure.

Units of the work milestones, in order (each one deliverable, one boundary, one independent review; merged after the local gate before the next starts):

MG1. Ledger import command
- Goal: the ledger can store one task exactly as it was in another system, through a defined transition.
- Deliverables: `ledger.importTask` (contract and handler): task fields, state, creation and update times, thread entries with their original times, roles as `by` and order, artifacts (kind `result`, `report` or `evidence`, with path and hash), and a source key (`source`, `sourceId`) that makes the command idempotent. A new transition row `import` in the transition table (core-schema 5.3) with a row in the invariant cross-check (5.3a). The states an import may create are `backlog`, `ready`, `held` and `done`. A legacy task that was running or waiting is mapped by the private adapter to `ready` (or `held` when it must not run) and its original state is written as a thread entry of kind `system`; the ledger never creates a `running` or `waiting` task, an open question or a wait, so no run, wait or ask row is bypassed. `blockedBy` is not imported (the adapter writes it as text in the thread). A re-run appends only thread entries and artifacts it has not seen, and moves the state only while the task has had no change here and the source is newer. One `task.imported` event per change.
- Success definition: a golden test imports a task with 12 thread entries, a `done` state and two report artifacts and reads back the same entries in the same order with the same timestamps; I1 to I9 pass after every import state (the invariant check runs in the same transaction); importing twice changes nothing; a re-run with 2 new entries appends exactly those 2; a missing project, a bad time order or a bad time is refused and writes nothing.
- On the path because: without it history cannot be preserved (hard requirement).

MG2a. Portable task file schema
- Goal: one versioned file format describes a task to import.
- Deliverables: a versioned `portable-task` schema (zod, in `contracts`) with the fields of MG1 (the mapping from a legacy `running` or `waiting` state is documented there and done by the adapter), golden sample files and a validator function.
- Success definition: the golden samples validate; an unknown schema version, a missing field or a time that is not a time is refused with the field named; a sample converts to an `importTask` request without loss (test).

MG2b. `kim import`
- Goal: a task file imports with one command, a folder of files with one command, and an outside issue is handed over with one command.
- Deliverables: `kim import task <file> [--dry-run]`, `kim import dir <folder> [--dry-run]` and `kim import issue <tracker>:<id>` (the only owner of these three commands; `issue` is the chat-assignment entrance and replaces `kim take`, which stays as a hidden alias with a hint; `kim release` stays); copying report files into `<home>/reports/<task>/` with hashes; a dry run that prints counts and unmapped fields and writes nothing. The legacy side is a private adapter outside this repository that writes the files; only the schema and the importer are public.
- Success definition: a sample file imports into a temporary home and `kim show` lists the thread and the report artifacts; a path outside the file's folder is refused with the file and field named; the dry run writes nothing; `kim import issue` with the fake tracker plugin does what `kim take` does (the same intent row and link), and `kim take` prints the hint and gives the same result.

MG2c. Portable schema V2: entry kinds and outcome, with the import profile in the import record
- Goal: what to keep of a finished task is decided by typed properties that code can check, not by reading text.
- Deliverables: a new version of the portable task schema (`PortableTaskV2`; files of V1 are still accepted and are read as open or finished by state with every entry kept): thread entry `kind` gains `decision`, `question`, `answer` and `result` beside `comment`, `note` and `system`; the task gains `importOutcome` (`succeeded`, `failed`, `cancelled`, `abandoned`, or null when the source has none). The file carries no profile: a file that declares one is refused (a `profile` field is an unknown field of the strict schema). The private adapter sets the kinds and the import outcome from the legacy fields (a legacy entry type, a legacy state), never from text. A pure function `selectKeyEntries` applies the key-entry table: `decision`, `question`, `answer` and `result` are selected; `comment`, `note` and `system` are not. The state rule: finished means the legacy state maps to `done` (a cancelled task maps to `done` with `importOutcome` `cancelled`); every other state is open. `ledger.importTask` derives the `profile` once, at the first import, and records it in the import record (the `imports` collection), which is its one stored place; a later import never changes it. Core-schema changes owned by this unit (5.1): the thread `kind` values `decision`, `question`, `answer` and `result` (an imported `question` entry is a thread entry only and creates no `asks` row), the task field `importOutcome` (not the outcome of a run), and the import record field `profile`. The profile rule: `history` applies only to a V2 file whose legacy state is `done`; every other import gives `full`, and a V1 file is always `full` (it has none of the four selected kinds, so a reduction would drop every entry; the MG1 golden import of a `done` task keeps all its entries).
- Success definition: a table-driven test with a case for each entry kind and each import outcome; `selectKeyEntries` keeps exactly the four kinds in their original order; a V1 file still validates and converts; a `done` V2 task (profile `history`) stores the selected entries only, a `done` V1 task stays `full` and keeps every entry, a file that declares a `profile` is refused, and a second import never changes the recorded profile; the document `portable-task.md` carries the table.
- After MG2a (it changes the schema that MG2a defined) and MG1 (the import record that holds the profile). It is needed by MG4.

MG3. Run context for a migrated task
- Goal: a worker that continues an imported task sees what was said and which reports exist.
- Deliverables: in the dispatcher, a bounded context block added to the run prompt: the last N thread entries (default 20, newest last, roles and times), the artifact list with paths, and the task body; the size is capped and the cap is recorded in the `sessions.run.context` event.
- Success definition: with a fake provider, the prompt of a migrated `ready` task contains the thread tail and the report paths; a task with no thread gets the same prompt as before; the block stays within the profile `startBudget` (measured).
- On the path because: without it a migrated open task restarts with no memory.

First migrated task (an operation, not a review unit): import one real open task from the private adapter's file into the real home, run `kim run`, and confirm that a worker run starts with the context, the result is recorded as a thread entry and an artifact, and the thread keeps its original history. Success: the task reaches `done` or a question in KimBiseo with its history intact.

MG4. Bulk import and verification
- Goal: every open legacy task is imported in full, every finished task that the selection of MG6 keeps is imported as history with the entries that the key-entry table of MG2c selects (the other finished tasks are not imported), and the result is checked.
- Scope: open tasks keep every field, thread entry and file (profile `full`). A finished task keeps its title, outcome, the entries selected by the key-entry table of MG2c and its result and report files (profile `history`). Noise is every entry the table does not select; there is no separate list. Finished is the state rule of MG2c; the history profile applies to finished V2 files only, and a V1 file is imported in full whatever its state.
- Deliverables: resumable batch state for `kim import dir` (`--resume`; the command itself belongs to MG2b), `kim import verify <folder>` that compares each open task in full (counts, thread length, report hashes and state against the files) and each history entry against the reduced mapping (title, outcome, the selected thread entries, report hashes), and a spot-check list (a random sample from both groups, open tasks and history entries, with the file and task ids). `verify` uses the profile recorded at the first import of each task.
- Success definition: on a fixture of 200 tasks (open and finished), `verify` reports zero differences after the import and names the differing task when one thread entry of an open task, or one selected entry of a history entry, is removed; an entry that the table does not select is not a difference for a history entry; a second import changes nothing; an interrupted import resumes without duplicates.
- Run for real after SP1c and SP1d (the import drafts and the stale-question report), so that imported open tasks carry a drafted specification (nothing is asked at run start, SP1e); the unit itself does not depend on them.

MG6. Selection of the finished tasks that have history value
- Goal: of the finished legacy tasks only those with history value are imported; every open task is still imported in full. The selection is made once, in the import path, from typed fields of the portable file; nothing is marked in the legacy ledger.
- Schema (all inputs are typed fields, no text is read for a decision):
  - candidate = a portable task file of state `done` (an open file is never a candidate: it is always imported, reason `open`).
  - signals of a candidate: `importOutcome`; `hasResult` (an artifact of kind `result`); `userDecision` (a thread entry by `user` of kind `decision` or `answer`; the adapter writes the user's original instruction or decision as such an entry); `class` (`body.legacyClass`, set by the adapter from the legacy fields, one of `idle-report`, `auto-alert`, `duplicate`, or absent); `referencedBy` (the referrers of the legacy id, see below).
  - references: the legacy ids named by open tasks (a thread entry `ref.legacyId` string, or `ref.legacyIds` string list, of an open file) and, optionally, the file given by `--references` (`{schema: "kimbiseo.import-references", version: 1, references: [{legacyId, by}]}`, by = a roadmap milestone id or a task id, written by the adapter from the legacy roadmap).
  - exceptions file (`--exceptions`, the one place a person marks a task): `{schema: "kimbiseo.import-exceptions", version: 1, include: [{source, sourceId, reason}], exclude: [{source, sourceId, reason}]}`. A key in both lists is an error. Unknown keys are refused.
  - legacy ids are matched against the `sourceId` of a file (references and, with the `source`, exceptions). An exception that matches no file, and a non-string `ref.legacyId`, give a warning, never a refusal. A reference that matches no file gives none: it may point at an open task or at a task outside the folder.
  - result per file: `{file, source, sourceId, title, group: open | finished, decision: import | skip, reason}`.
- Decision table (first matching row wins, for a finished candidate; row 0 is first because a task imported while open that finishes before the freeze must receive its end state and entries, whatever the selection says; the importer asks the ledger, so the selection is read-only on it):
  | row | condition | decision | reason |
  | 0 | the ledger already knows the task (an earlier import of the same source and id) | import | already-imported |
  | 1 | in the exceptions `exclude` list | skip | forced-exclude |
  | 2 | in the exceptions `include` list | import | forced-include |
  | 3 | referenced by an open task or a milestone | import | referenced |
  | 4 | `class` is `idle-report`, `auto-alert` or `duplicate` | skip | noise:<class> |
  | 5 | `hasResult` | import | result-file |
  | 6 | `userDecision` | import | user-decision |
  | 7 | `importOutcome` is `cancelled` or `abandoned` (no result, no decision, by rows 5 and 6) | skip | cancelled-no-result |
  | 8 | otherwise | skip | no-history-value |
  Decided here (revisit with the owner): a referenced task is kept even when it is noise, so that no reference of an imported task or milestone points at nothing; noise beats a result file (a duplicate with a result is still a duplicate; use `include` for an exception).
- Deliverables: the pure selector `selectFinished` and the exceptions and references readers in the import path (`apps/cli/src/import-select.ts`); `kim import select <folder> [--exceptions <file>] [--references <file>] [--json]`, a dry run that prints every candidate with its decision and reason, the counts per reason and the totals, and writes nothing; `kim import dir` and `kim import verify` take `--select` (with the same two options) and then import and verify only the open files and the finished files that the selector keeps. Files the selector skips are not imported and are not a difference in `verify`.
- Success definition: a case table test of the rows 0 to 8 (each row alone and the order of the rows); the selector is pure and gives the same result for the same input; an open file is never skipped; the exceptions file refuses unknown keys and a key in both lists; the dry run prints counts that add up and writes nothing; `import dir --select` imports exactly the kept files and a second run changes nothing; `verify --select` reports zero differences and does not report a skipped file.
- Not in this unit: the adapter that writes `legacyClass`, `ref.legacyId` and the references file (private); the core ledger spec files and the resource plugins.

D0a. Event contract design
- Goal: the events that U1a to U1c add are written down in the core documents before they are coded.
- Deliverables: the minimal part of the auditor design (core section 4.19): the new `trace` event names, the `auditor` component id, the `inputs` fields, the window-summary and slow-round event definitions, and the event budget. Docs only. The rest of the design (D0b) comes after cutover.
- Success definition: review agrees that the event definitions contradict no existing section; every event named by U1a to U1c is defined there.
- On the path because: U1a needs a written contract, and the cutover must be observed.

U1a. Observation event contract
- Goal: the new event names and fields exist in the shared contract.
- Deliverables: in `contracts` only: the new `trace` event names, the `auditor` component id and the `inputs` schemas, with golden tests. Merges first among the U1 units.
- Success definition: the golden tests pass; existing events are unchanged (additive only).

U1b. Dispatcher window events
- Goal: the dispatcher's round times survive a restart and a slow round is explained.
- Deliverables: `dispatcher.rounds.window` (a summary every 5 minutes: count, p50, p95, max, largest gap, per-stage p95 and max, skip counts by reason), `dispatcher.round.slow` (one round over the slow threshold with its stage breakdown), the added skip and select fields, and the health signal `dispatcher.cycle_p95` reading the window events from `trace` instead of server memory. No decision or transition changes.
- Success definition: after a server restart `kim health --why dispatcher.cycle_p95` still shows the last hour; a fault-injected slow stage appears in `round.slow` with the right stage; added rows per quiet day ≤ 1,000. Only U1a and U1b are needed to measure request → run start during cutover.

CH. Minimal natural-language entrance (before cutover)

Why it is on the path: the user talks to the assistant only in natural language. The legacy front desk stops at cutover, so KimBiseo must already take a sentence, turn it into work, and answer or note on a task, or the user would be left with `kim` commands only. This is the minimum of M6 6.1 and 6.4; the rest of M6 (waits, Telegram and other channels, packs) stays after cutover.

Choice between two ways (compared once):
- Bridge: the legacy front desk keeps the chat and forwards to `kim` commands until KimBiseo has an entrance. It needs no KimBiseo code, but the legacy system must stay alive and healthy at cutover, which is the thing being retired; the language understanding stays in the old system and `kim` would see only structured commands.
- Minimal entrance in KimBiseo (chosen): one entry command `kim "<text>"` on the CLI and one minimal web chat page (CH3), the built-in persona with the sites J1 and J2, and the judgment run applied by code. It is a set of small units (CH1a to CH3); only CH3 needs the optional `http` transport (CH3a) and no unit needs a channel plugin, and it removes the dependency on the legacy front desk. The bridge remains an allowed stop-gap for the period before the units merge (for the first migrated tasks), but it is not a unit and is not counted.

CH1a. Judgment slot
- Goal: the core can ask a judgment run for actions through one slot.
- Deliverables: the `judgment` slot and its manifest zod, the contract (input: site, entries, context bundle; output: the actions of core 4.3), the contract test bundle, and a scripted fake plugin.
- Success definition: the bundle passes for the fake; an action outside the allowed set of the site is refused by the dispatcher's site check and never reaches the ledger; a failing or timing-out plugin returns a failure and changes no state.

CH1b. Persona and the sites J1 and J2
- Goal: a model-backed plugin answers J1 (inbox entry) and J2 (task-thread entry) in the built-in persona.
- Deliverables: `judgment-llm` (a run through a provider with the `judgment` profile and a read-only role), the built-in `kimbiseo` persona data (identity, common rules, prompts for J1 and J2), the validation of the returned actions, and the code default on failure (the entry stays `new` or in the thread). J1 produces a complete task: title, purpose, success definition, work detail and a project chosen from the existing project list (never guessed); when no project matches it uses the `clarify` op (core 4.3): the inbox entry becomes `clarifying` with a one-line `reply` that the entrance shows, and nothing is created; before creating it looks for an open task with the same goal and routes the entry there. The input of J1 therefore carries the project list and the open task summaries.
- Success definition: with the fake provider, a J1 reply that asks to create a task becomes a complete `create` action (all required fields, a project from the list) and a J2 reply becomes `answer` or `note`; a sentence with no matching project produces one `clarify` (the entry is `clarifying` with a reply) and no task, and the next entry of the same author is read by J1 together with it and can then create the task (both entries become `created`); a sentence that restates an open task's goal produces a `route` to that task; an invalid reply falls back to the code default after two tries; the start context stays within the `judgment` `startBudget` (measured).

CH1c. Recent conversation window (done; added after CH1b)
- Goal: a sentence that points at an earlier exchange can be read against it.
- Deliverables: every closed inbox entry records the assistant's one-line answer; the ledger query `recentExchanges(by, channel, limit)` reads the author's latest answered entries from the existing rows; the dispatcher passes them to the judgment run as the recent window, bounded by a count from the settings.
- Success definition: a pointing sentence such as "do that" is routed to the task the last exchange named; the window is never stored as a copy.

CH2a. The chat command: `kim chat`
- Goal: the user types a sentence, or opens a conversation, and each sentence enters the ledger as an event.
- Deliverables: `kim chat` with no text, the interactive console loop in the same terminal (stdin and stdout, plain text, ends on end of input or Ctrl-C) that shows replies, open questions and their answers in place (each typed line is one entry; a typed answer to an open question is a structured V14 answer chosen by question number, not a judgment interpretation, so CH2a needs no judgment plugin); and the one-shot `kim chat "<text>" [--task <id>]` (writes the entry, prints the result or acknowledgement, exits) with the bare `kim "<text>" [--task <id>]` as shorthand (a single word is never sent: a command name runs the command, any other single word is refused with a hint; use `kim chat` to send it as text). Both forms are first-class: in help and in the README (there is no `--direct` shortcut: the user CLI creates tasks only through judgment). `kim chat` is pure CLI: it never opens a window, a browser or a web page and never starts a GUI or a server (the web chat page is CH3, served by the server). `kim do` is removed (unit `ci/cli-remove-do`) and no hidden development command takes its place; scripts, tests and automation create tasks through the SDK or `ledger.create`. The code lands in this unit, not in a separate one. For both forms: an entry without a task becomes an `inbox` row, an entry with `--task` (or a reply to the last shown task) becomes a `thread` entry by `user`; replies and the results of applied actions are printed; `--json`.
- Success definition: `kim chat` with no text shows a new reply and a new open question without a restart, and an answer typed there is recorded as one V14 answer; `kim chat "x y"` and `kim "x y"` write the same entry; both appear in `kim --help`; both entry kinds are written once (a repeated command id writes nothing); the entry appears in `kim show` and `kim trace`; with no judgment plugin installed the entry stays `new` and the command says so; `kim chat` starts no window, browser or server (checked by a test that counts spawned processes); `kim do` is not a command (`kim do x` fails as an unknown command).

CH2b-1. Complete `create` and `clarify` in the ledger
- Goal: the ledger refuses an incomplete task and supports the one-question path, before anything calls it.
- Deliverables: in `ledger.applyJudgment` only (core 4.3): the code-side validation of the `create` action (the required fields, an existing project, `userWords` filled from the inbox entry, the duplicate check), the `clarify` op (inbox status `clarifying` and its `reply`), the inbox read rule for a follow-up entry, and the refusal reasons. It changes a shared contract, so it merges first among the CH units after CH1a.
- Success definition: a `create` action that lacks `purpose`, `successDefinition`, `detail`, `title` or `project`, or names an unknown project, or repeats an open task of the same project, is refused with the reason and writes nothing; `userWords` equals the entry text byte for byte; `clarify` sets `clarifying` and the reply and creates nothing; a follow-up entry plus its `clarifying` entry can create one task and both end `created`. Tests call `applyJudgment` directly.

CH2b-2. Judgment batch for J1 and J2
- Goal: a user entry is interpreted by the judgment run and the result is applied by code.
- Deliverables: in the dispatcher, the judgment batch for the sites J1 and J2 only: wake on a `new` inbox entry or a user thread entry, minimum interval and daily cap, call of the `judgment` slot, application of the returned actions through `ledger.applyJudgment`, and the health signal `ledger.inbox_age`.
- Success definition: with a scripted plugin, "do X" typed as `kim chat "do X"` creates one complete task and "yes, go ahead" on a task with an open question answers it (V14); the cap stops a flood and leaves the entries `new`; a plugin failure leaves the entries unchanged and `ledger.inbox_age` turns yellow, then red.
- After CH2b-1. It builds on the `create` validation that is merged when it starts. In the work-milestone order it is merged before SP1 (W3 before W4), so SP1 re-runs this unit's tests with the tier rules, and SP1b needs both.

CH2b-3. Expiry of `clarifying` entries
- Goal: an inbox entry that was asked a question and got no answer does not wait for ever.
- Deliverables: in the dispatcher, the code expiry of a `clarifying` inbox entry after `clarifyExpireHours` (default 72, core 4.3): the entry is closed by code through `ledger.applyJudgment` with the reason `clarify-expired` and a one-line note to the user; the first expiry of each entry is traced.
- Success definition: with a fake clock, a `clarifying` entry younger than the limit is kept, one older than the limit is closed once with the reason and the note, and a new entry from the same author after the question is not closed; the expiry survives a restart.
- After CH2b-2 (it uses the same batch and storage). Not on the cutover path by itself; it is listed in W3 so that the follow-up is not lost.

CH3a. The `http` transport
- Goal: the server can serve module contracts over HTTP, which no plugin does yet (only `inproc`, `socket` and `stdio` exist).
- Deliverables: the `transport-http` plugin (core 4.1: `/api/<module>/v<major>/<op>`), turned on only by the placement file; it binds only to `127.0.0.1` or to the one private-network address set in the settings (a wildcard address such as `0.0.0.0` is refused at start); access by a bearer token read by reference from the environment (never a value in a file); the transport contract test bundle.
- Success definition: the transport passes the bundle; a request without the token or from an address that is not bound is refused; a start with a wildcard bind address is refused; with the transport off nothing listens.

CH3. Minimal web chat page
- Goal: the user can chat with KimBiseo from a phone browser, not only from the command line.
- Deliverables: one page served by the server through CH3a; the page posts a sentence into the same `inbox` or `thread` path as CH2a (the same contract call as `kim chat`, no web-only function), shows the replies and the results of applied actions, lists open questions with answer buttons that send V14 answers, and shows a task list by state. It works at phone width without horizontal scroll, with no external script or font.
- Success definition: a sentence typed on the page and the same sentence typed with `kim "<text>"` create the same entry; an answer button writes one V14 answer and a second press writes nothing; the page passes a phone-width layout check (no horizontal scroll at 360 px) and loads without any external request.
- After CH2a (it uses the same entrance) and CH3a (the `http` transport); the full web front end of M8 later reuses this page as its chat screen.
- Open item from CH3a: a test that the `http` transport accepts an address of the shared carrier-grade NAT block is needed; it needs a change to the public gate rule `cgnat-ip` that allows one documented test value.

SP. Task specifications (SP1, SP1b, SP1c and SP1d before cutover; SP2 to SP5 after)

Why: a worker should get one complete brief and no conversation, but a brief that is as heavy for "read this for me" as for a milestone would make the ledger unusable for small requests. So the full specification belongs to the milestone, a task inherits it by reference and adds a goal and one check, and a request that only needs an answer gets a template. The tables, the tier function, the gate and the transitions SV1 to SV21 are in core-schema 5.3b; the evidence is in [one-shot-task-specs.md](../research/one-shot-task-specs.md). Decision 27 of core.md is the summary.

Why SP1, SP1b, SP1c and SP1d are on the path: the chat entrance (CH2b-1, CH2b-2) creates tasks from the first day, and a task created without the tier rules would have to be converted later. The four units are small and form W4, after the chat milestone W3. The decisions in 5.3b marked "decided by the coordinator" were taken while the owner was away and are to be revisited with the owner. Before SP4a exists no check is executed by code, so completion (V5, V6) behaves exactly as before and the cutover does not depend on SP4a. SP1c needs MG1 (the import command), so SP1c is the one unit that needs the migration work (W1); it must merge before MG4 is run for real.

SP1. Specification schema, tier function and gate
- Goal: every new task gets the weight of specification its work needs, decided by code.
- Deliverables: in `contracts`, the `Spec` zod schema, `specTierOf`, `effectiveSpec` and `specGate` as pure functions, the schema of `spec-templates.json` with the shipped keys `quick`, `work` and `default`, and the project settings keys `specDefaults` and `specGate`; in `ledger`, the fields of core-schema 5.3b (`tasks.kind`, `milestone`, `spec`, `specRev`, `specState`; `milestones.spec`, `specRev`, `specState`; `asks.kind='spec_gap'` with `ownerKind` and `ownerId`), `ledger.setSpec` (refused for the session that runs the task) and `ledger.setMilestone`, the `pin` field of tasks and milestones and the append-only revision lists of `specDefaults` and of the template file (SV12), the 5.3a rows for SV9 and the `spec_gap` questions, invariants I10 and I11 (with the narrowed definition of an open question) and the cancel-on-close rule, the `create` validation by tier (it replaces the `purpose`, `successDefinition` and `detail` rule of CH2b-1 with the 5.3b rule and keeps the project, `userWords` and duplicate checks; the CH2b-1 tests are updated in this unit), SV1 and SV9, the refusal reason `spec-missing:<path>`, and the version-table bump (this changes shared contracts, so it merges first among the SP units).
- Success definition: case tables as tests. For the tier function: a task with a milestone is `light`, the rest is `micro` (SP1e removed the `full` tier; a declared or observed `change` and a command check change nothing). For the gate: each missing path of a milestone specification is named in the refusal (no `required` criterion, a `none` check, no `other` exception row, an `ask` row that is reversible, a `TBD`). A `micro` task is created from the request text alone with zero further fields; a `light` task with no check gets the template check and one `decision` event; `specGate=warn` lets a failing task through with one `decision` event; I1 to I11 hold after SV1 and SV9; `portable-task` (MG2a) is unchanged and the gate does not run on imports.
- Done (SP1). Where the text above leaves a choice, the unit took these (all reversible, none changes the tables of 5.3b):
  - The pure functions are in `packages/contracts/src/spec.ts`: `Spec`, `specTierOf`, `effectiveSpec`, `specGate`, `specRiskPaths` (the risk test of SV3, so that SP1b only calls it), `isCompatibleSpecChange` (the superset rule of SV10, used by SV1), the template and defaults revisions. A `change` output may carry `output.target` (paths it writes), which is what the risk test compares with `scope.allow`.
  - `ledger.setSpec` also carries the user's approval (`approve`, SV7 for a milestone, only for `actor=user`, only when the gate passes), because without it nothing could reach `approved` before SP1b; SP1b adds the question that leads to the same call. A milestone does not yet need `approved` to become `active` (existing milestones have no specification; the activation rule belongs with SV7 in SP1b).
  - The decision events are rows of the ledger `events` log: `spec.template_check` (a light task got the template check) and `spec.gate_warned` (`specGate=warn` let a task through); `spec.set` records each write. The project setting `specGate` defaults to `strict`.
  - Rows written before SP1 read as micro tasks with no milestone (`specRev` 0, `specState` `draft`, no pin). `asks.taskId` may be null (the storage layer drops the NOT NULL of a column the schema now allows to be null), and the `chat` entrance skipped a question that has no task until SP1b gave it an answer path (done in SP1b).
  - Review of SP1 (r1): a model cannot write `basis.source='user'` (stored as `inferred` unless the stored path already had it with the same value), the compatible-change test compares by content and not by key order (the database returns json keys in its own order), and an approval survives only a superset that adds no risky path, keeps the gate passing and grows a budget at most 2 times (`BUDGET_GROWTH_LIMIT`, decision 8 of 5.3b).
  - The judgment `create` now takes `kind`, `milestone` and `spec`; a micro task needs the title and the project only (its brief is the request text), a light task needs `spec.goal` (SP1e removed the full tier). The J1 prompt asked for the old body fields until SP1b changed it; a create without a `spec` is a micro task whose prompt is built from the old fields when all three are given.
- Depends on CH2b-1. In the work-milestone order CH2b-2 is merged before SP1, so SP1 also re-runs the CH2b-2 tests with the tier rules (a `micro` entry creates a task with no question, a `full` entry is drafted); SP1b follows SP1.

SP1b. Elicitation by a judgment run
- Goal: filling in a milestone specification is mostly done by KimBiseo, and a person answers at most one batched question per round.
- Deliverables: a built-in judgment site `spec` in `JUDGMENT_SITE_OPS` (ops `draft` and `propose-split`) with its prompt and a row J4 in core-extensions; the J1 prompt change so that it gives `kind`, `milestone`, `output` (declared up front) and the light specification; SV2 to SV7 and SV3's `spec_gap` question (items, options, a `recommend` per item, an `approve` item, and the answer `accept-recommended`), the limit of 2 questions per owner, and approval.
- Success definition: with a scripted plugin, a milestone draft with two missing paths and one risky inferred path produces exactly one question, "as recommended" fills and approves it in one answer, and a third question is never asked (`propose-split` is requested instead); "read X" typed as `kim chat "read X"` creates a `micro` task with zero questions; a request that starts a change is created with a declared `change` output and a draft that is asked once; the `startBudget` of the `judgment` profile (16K, core 4.2) still holds with the larger J1 prompt (measured).
- Depends on SP1 and CH2b-2. The same advice as G1 applies to a milestone that does not converge: split it.
- Done (SP1b). Where the text above leaves a choice, the unit took these (all reversible; the rows of 5.3b are unchanged except the shape of the answer, SV5, and the list in 5.3b):
  - The code is in `packages/core/ledger/src/elicit.ts` (`gateEval` = SV4, SV6, SV3 in this order; `draft` = SV2; `answer` = SV5; `proposeSplit`; `drafts`), the pure helpers in `packages/contracts/src/spec.ts` (`specGapItems`, `setSpecValueAt`, `markUser`, `SpecGapAnswer`, `SPEC_RECOMMENDED`, `SPEC_GAP_QUESTION_LIMIT`). The commands are `ledger.answerSpecGap` (SV5, `actor=user` only) and the query `ledger.specDrafts`; the judgment ops `draft` and `propose-split` are applied at the site `spec`.
  - A question is asked when `missing` is not empty or a path a model wrote is risky. Its items are the missing paths, the risky paths and an `approve` item. A path that has a safe default gets a `recommend` from code (`SPEC_RECOMMENDED`: the `other` exception row `hold`, a budget of 30 turns and 120 minutes, a `result` output), or the value the model gave in `recommend`; a risky path recommends its current value, so accepting it is the person's approval of it. When every item has a recommendation the question has the one option `accept-recommended`; otherwise it has no option and the answer gives `values` per path (a path with no recommendation is never filled by a guess).
  - The answer is `{choice: 'accept-recommended', values?, approve?}` or `{values, approve?}`. Every value it writes is marked `basis.source='user'` (SV1). A milestone is approved with `approve` or `accept-recommended`, and `proposed` otherwise. An answer that leaves the gate failing runs the gate again: it asks the second question, or, when two were used, requests a split.
  - Count of questions: the `spec_gap` questions of a milestone that were answered (one function, used by the gate, the split proposal and the draft list). An open question of an older `specRev` is cancelled and replaced and is not counted; a question answered without changing the specification counts, and a question that was answered for a `specRev` is not asked again for it (the gate requests a split instead). A milestone that used its questions gets the event `spec.split_requested` (written once per `specRev`) and no third question, and a `draft` for it is refused (`split-requested`). `ledger.specDrafts` then lists the owner with `splitRequested`, and the batch asks the site `spec` for `propose-split` once per `specRev`; the proposal is an event (`spec.split_proposed`, with the parts) and a person decides (G1).
  - The J4 batch candidate has the lowest priority (after J1 and J2) and its wake key is `spec:<ownerKind>:<ownerId>:<specRev>:<draft|split>`, so the backoff and the attempt limits of the batch apply as for an entry. A milestone with no specification yet is a draft that J4 fills, but only the active milestones of a project, or its first open one when none is active, so that a project with many milestones is not asked all at once (review N1). The J1 bundle carries the open milestones (`context.milestones`, and `facts.milestones` for the check), so a `create` can only name a milestone that exists (review B1). Not measured: the number of J4 candidates on a real ledger (to be counted before the first deploy).
  - J1 `create`: a request that only reads or asks gives the title and the project (micro, no question); one that belongs to a milestone gives `milestone` and `spec.goal`; a declared `change` output does not make a task heavier (SP1e); `recommend` (path to value) is optional. Only milestones are asked: the gate, `draft`, `propose-split` and the answer name a milestone only (SP1e narrowed the enums), and a promote refused for its specification (SV9) asks nobody. This follows the user's direction (individual tasks stay micro; result specifications are written and kept up on the roadmap and milestones); The persona prompt of J1 was rewritten (651 tokens) and the prompt of J4 added (320 tokens); both are within the 1K-token limit of a site prompt, and the full prompt of J1 is within the 16K `startBudget` (the test of CH2b-2 and a test of this unit).
  - `kim chat` shows a `spec_gap` question of a milestone with its items and the recommended values; `/answer <n> 1` accepts every recommendation and `/answer <n> {"values": {...}, "approve": true}` gives values.
  - The ledger schema version is 4 (the `asks.items` column; no row is rewritten). `createLedger` parses the `templates` option with `SpecTemplates` and refuses a template file that is not valid.
  - Review of SP1 follow-ups done here: a row id has letters, digits, `_` and `-` only (P3-4); `setSpec` refuses a milestone that is done or dropped, reason `milestone-closed` (P3-2); the pglite tests of the draft and answer flow (P3-3).
  - SP1e (done, stacked on SP1b; see SP1e below): the follow-up that this unit recorded.
  - Open: the template file loader is not connected yet; the module option `templates` is passed through when it is. The `propose-split` proposal is only recorded: nothing creates the parts (a later unit, with G1).

SP1e. Tasks stay micro, milestones carry the result specification
- Goal: the user's direction of 2026-12-09: an individual task stays small, the result specification is written and kept up on the roadmap and its milestones, and KimBiseo helps the user define direction, milestones and outcomes.
- Deliverables: task tiers `micro` and `light` only (`SpecTier`, `specTierOf`: a milestone makes a task `light`, everything else is `micro`; a declared change, a registered change artifact and a command check no longer change the tier); the gate of a task is the `light` gate (a goal and a check, else the template check) and `ledger.setSpec` refuses `approve` for a task (`approve-not-needed`); a task's `specState` stays `draft` and nothing reads it; the enums of `draft`, `propose-split` and the answer name `milestone` only; the J1 create rule asks a goal only for a task of a milestone; the 5.3b rows SV3, SV4, SV6, SV9 (SV21 and SV18 retired) and decisions 4 to 7 rewritten for milestones; a dry count of J4 (`packages/core/ledger/test/j4-dry-count.test.ts`). Review P3s of SP1b folded in: a milestone whose split was requested after one question (an answer that changed nothing while the gate still fails) is listed, refused a new draft and accepted for `propose-split` (one test of "split wanted": questions used, or `spec.split_requested` for this `specRev`); the milestone list that J1 receives is capped at 5 per project (active first, then in order) and 60 in all (`MILESTONES_PER_PROJECT`, `MILESTONES_TOTAL`), with the largest list in the start budget test.
- Success definition: case tables as tests (spec, elicit, judgment-create, dispatcher validation); no `full` string is left in the tier code; the dry count states how many milestones J4 would pick up on a ledger copy before deploy.
- Dry count: J4 reads `ledger.specDrafts`, which lists per project the active milestones, or the first open one when none is active, that are drafts with no open question. Two rules keep an import from starting drafts it should not: a project that is `retired`, `done` or `parked` is skipped, and so is every milestone with `importedBy` set (see "Roadmap import and J4" below). On a copy of the local ledger (`KIM_DRY_COUNT_HOME=<home>`, the real database is never opened) it picks 0 (0 projects, 0 milestones, 1 task): the task import (MG4) creates no milestone, so an imported ledger has nothing for J4 until milestones are written. If the 52 projects of the source roadmap (379 milestones, 99 open) were mapped, J4 would pick 21 (12 of them in the 13 active projects), as every milestone there has no specification.
- Depends on SP1b (stacked on it).

SP1c. Import drafts
- Goal: imports and tracker tasks are never blocked by the specification.
- Deliverables (done): `draftFromLegacy` (a pure function in `contracts`: `purpose` is the goal, or the title when there is only a detail; `detail`; `successDefinition` as one criterion that is not required and has no check; every path marked `import`; null when the body has none of the three) and its call by `ledger.importTask` (SV8) at the first import of a task that is still open, with the event `spec.draft_imported`; a finished task and the `history` profile get no draft, so the draft does not assume that every finished task is imported; the tracker assignment path of M5 part B calls the same function when it is built, and is not part of this unit; the `spec.source_changed` decision event when a tracker update (V22) changes `title` or `body` of a task that has a specification. The draft is stored on a task without a milestone, whose tier stays `micro`; it is used when the task is given a milestone (`light`, the template check fills the missing check).
- Success definition: the import of one open task creates no question; a `ready` import stays `ready` and the import is never refused; a repeated import adds no second draft and does not rewrite it; a finished import gets none; the golden import of MG1 still passes. Also here (SP1e review P3-5): the milestone list of J1 is filled round-robin across projects, so a project late in the list is not left out.
- Depends on SP1 and MG1. It merges before the bulk import of MG4 is run for real.

SP1d. Gate at run start (reduced by SP1e)
- Goal: a stale question does not stay hidden. The run-start gate of a task (SV21) and the hold of SV6 for a task are retired: a task has no specification gate at the run start, so no import, edit or late change is blocked and none needs a check.
- Deliverables (done): the `spec_gap.stale` escalation (SV20): the project setting `specGapStaleDays` (default 3), `ledger.markStaleSpecGaps` (one event per question, once; the dispatcher calls it once a round and a failure never stops the round), and the health signal `ledger.spec_gap_stale`. KimBiseo has no separate summary-report surface yet, so the event and the health signal are the report; a later report reads them.
- Success definition: a stale question of a milestone appears once as an event and as a warning signal and stays open; an answered one is never reported; a `ready` task runs with no gate call (a test with 30 days of waiting and no question).
- Depends on SP1 and SP1b.

SP2. Specification at run time (after cutover)
- Goal: a changed brief reaches a running worker as a version, not as a message.
- Deliverables: `runs.specSeen`, `kim spec show <task> --since <specSeen>` as a read-only command available to a worker, the checkpoint reads in the worker start prompt (the run context of MG3), the version pin of the defaults and template (`defaultsRev`, `templateRev`), SV10, SV11 and SV12.
- Success definition: with a fake provider, a compatible change is seen at the next checkpoint with the run uncancelled; a breaking change cancels the run and raises `rev` once, and a late result fails the existing `rev` check; a new revision of the project `specDefaults` does not reach a running task or an existing owner until its next breaking change; no message is sent to a worker in any case.
- Depends on SP1 and MG3. Parallel with M5 part B.

SP3. Exception table in execution
- Goal: a worker meets a foreseeable exception without stopping or asking.
- Deliverables: SV13 and SV14 (a question that a table row covers is refused with the row id), the exception records as `system` thread entries, and the call of the table before J3 (the `judgment` wait of M6 6.2 is asked only when no row applies).
- Success definition: a run that hits `tool-fail` with a `retry` row retries within `params.max` and asks nothing; a question covered by a row is refused as `invalid` once and the run continues by the row; an uncovered irreversible matter opens one V9 question.
- Depends on SP2 and M6 6.2.

SP4a. Check runner
- Goal: a check of a specification can be run by code and leaves a record.
- Deliverables: a runner for `command`, `file` and `artifact-field` checks; a `command` check runs only under the guards, the allowed commands and the folder of the run profile, never with the permissions of the server, and any `command` check not written by a user and not on the profile allow-list is `risk` (SV3) and is not run for a task: approval happens on the owning milestone, because a task has no approval (SP1e); `criteriaResults` written as `evidence` artifacts.
- Success definition: each check kind passes and fails on a fixture and writes one record; a `command` outside the profile guards is refused and written as `fail`; the runner never starts a command from an imported or model-written check unless it is on the profile allow-list or a person approved it on the owning milestone.
- Depends on SP1 and the sessions profile guards (M2).

SP4b. Result judgment
- Goal: success is decided from the recorded results of the specification's checks, not from the worker's report.
- Deliverables: SV15 to SV19, the milestone completion SV17, the implicit `review` criterion that stands for the project setting `requireReview`, and the 5.3a rows of SV15, SV16, SV18 and SV19 (SV20, the stale `spec_gap` escalation, is in SP1d).
- Success definition: a task whose required criteria all pass ends `done` with no worker statement used; a criterion of kind `none` leaves V5 and V6 as today; a failing criterion returns the task to `ready` with the criterion ids in `nextStep`, at most 3 times, and then asks one question; a `change` artifact on a `micro` task is refused as `change-without-spec`; a milestone becomes `done` only when its tasks are `done` and its required criteria pass.
- Depends on SP4a and M5 part B (the review stage, V5 to V7); both change the same transitions, so they are reviewed in one order.

SP5. Measurement
- Goal: the effect of the specification tiers is measured, not assumed.
- Deliverables: the derived metrics tokens per task, questions asked during a run, batched specification questions, rework rate (a second `work` run caused by a breaking change or a failed check), first-pass rate, time to done, time a person spent being asked, and the cost of writing the specification (judgment run tokens), read from `usage`, `asks`, `runs`, `transitions` and `evidence`; a baseline collected from the legacy ledger before cutover and from KimBiseo with `specGate` at `off`, then `warn`, then `strict`; and a report.
- Success definition: the table is produced from the ledger alone for a fixed set of 20 tasks of each tier; the comparison is by tokens per task, never by the run alone; the decision to move `specGate` to `strict` is recorded with the numbers.
- Depends on SP1 to SP4b and M3. The baseline collection starts before cutover.

Open points (decided by review, not by this text): whether a tracker text change should reopen an approved specification; the mapping from a tracker epic to a milestone; the checkpoints a worker reads at.

RG1. Grant migration (before MG5): units RG1a to RG1e
- Goal: the machine and editor leases that the legacy system grants today are granted by the resource manager, so the legacy system can be stopped. User direction: they are neither kept on the legacy system nor handled by hand.
- On the path because: the legacy system cannot be stopped while it is the only grantor of these resources. The `resources` module (`request`, `release`, `heartbeat`, `sweep`, directives and the grant decision with queue order in `grant.ts`) and the `resource-process` plugin already exist; RG1 extends them and fills the real gaps. Five review units, one boundary each; RG1a merges first and RG1e last.

RG1a. Grant design in the core documents
- Goal: a new design of grants, built from the resource specification and the problem types reported against the existing grant system, is written before any code.
- Deliverables: docs only: the invariants (one owner of state, capacity as a required resource property, separate read and write modes, no decision reads plain text), the typed request and lease properties, the closed set of hold reasons, the rules with case tables (entry, queue, access, admission, unknown inputs, approvals, first use, amend, holders, reclaim, release, notices, waiters), the changes to the lease table, a map from each reported problem type to the rule that prevents it, and, as import notes only, the mapping of the existing system's messages and keys.
- Success definition: review finds no contradiction with core 4.6 and core-schema 5.5; no rule rests on the old behavior; every problem type of the map has a rule; each rule has a case table for RG1b.

RG1b-1. Resources decisions as pure functions
- Goal: the RG1a decisions exist as tested pure functions in the existing resources module.
- Deliverables: in `resources` and the resource contract: access, admission, hold-class, unknown-input, reclaim, release and request-repeat decisions as pure functions; the new lease transition rows and end reasons; the required resource properties `capacity`, `readCapacity` and `startWithinMin`; the RG1a case tables as tests, and a test that the decision files match no text.
- Success definition: every pure-decision row of the RG1a case tables passes; the lease table lists the new rows exactly.

RG1b-2. Resources handlers
- Goal: the module acts on the RG1b-1 decisions.
- Deliverables: in `resources` only: handlers for amend, requeue, supersede, extend, reclaim, deny and the release notices, with traces; the queue, admission limits and holder rules wired to the decision functions, which replace the old grant function (hold reasons become codes with typed detail, the stored `endReason` values and the start limit follow the resource's properties); the text-matching scan then covers `grant.ts` too, and a module test sends the same request with different `note` values and requires identical results.
- Success definition: with fake plugins, a request is granted when free and queued in order when held; a one-at-a-time resource makes a second request wait; an instance-limited resource grants up to its limit; a lease is released on `release` or on holder death; the remaining RG1a case rows pass.

RG1c. Machine and editor-application plugins
- Goal: the two resource kinds the legacy system grants exist as plugins.
- Deliverables: a machine plugin (beyond the existence check of `resource-process`: state, availability) and an editor-application plugin, behind the `resource` slot, with the contract test bundle; the only change in `resources` is the `bornAt` comparison of `tryReclaim` (M-3). Open design gap: what "availability" of a machine means is not defined in grant-decisions.md or the resource specification (no case row names it); define it first, or the machine plugin has nothing to report beyond the existence check of `resource-process`. Also the process identity of a lease's evidence: a recycled pid is not taken for the lease's process (`bornAt` is compared with the process record; review finding M-3 of RG1b-2).
- Success definition: both pass the bundle; an editor-application lease reports whether the application is running without killing it; a resource that is not available is not granted.
- Done (RG1c): plugins `machine` and `app-editor`; "available" is defined in grant-decisions.md section 9 (reachable and, when the file asks, the user idle for `presence.idleMin`; memory and disk thresholds stay with admission). The plugin supplies `bornAt` per process in `activity` and `tryReclaim` compares it with the lease's process record (M-3, grant-decisions.md 9.3).

RG1d. Session grant entrance
- Goal: a session asks for, holds and gives back a grant.
- Deliverables: one `kim` command group and the contract call for request, status and release of a grant, read-only for everything but the caller's own lease; also the rows of grant-decisions.md that RG1b-2 does not cover because they need a waiter or a reader outside the module: R14-a and R14-b (a waiter is notified when its request is denied, withdrawn, expired, released, granted or revoked; a wait on a request id that is not open is refused `unknown-request`), and R14-e (a request for a free resource is granted with no read of a work-item mirror: the module reads none, so the test is the entrance's). R15 (the grant review values) goes to RG1f.
- Success definition: with fake plugins, a session requests a grant, sees its place in the queue, receives it, and releases it; releasing a lease the caller does not hold is refused and changes nothing.

RG1e. Legacy grant import and mapping
- Goal: the grants and the lock state of the legacy system move to the resource manager at the freeze.
- Deliverables: an import of the active and queued grants and the lock state read through the private adapter and written as leases and queued requests, and a reader for requests sent in the legacy REQ form, using the RG1a mapping; the mapping and the import step are recorded in the MG5 checklist. Left open in this unit: the freeze run on a copy of the real system with the private adapter (REQ answered with GRANT, nothing left on the legacy system), and a comparison of the imported waiting requests with the native queue (`orderDiffers` looks only at the file; the queue is empty at the freeze). The live holder's heartbeat and extend are `kim grant heartbeat` and `kim grant extend` (unit M-2: an imported grant that is past its `etaMin` is reclaimed after `inactiveMin` without a sign of life). The public side is the `PortableGrantsV1` file, `resources.importGrants` and `kim import grants`; the reader of the old text and the writer of that file are the private adapter's (grant-decisions.md section 8), and its freeze run is a step of the MG5 checklist.
- Success definition: on a copy, an import at the freeze leaves each active grant held and each queued request queued in the same order by the resource manager; a request sent in the legacy REQ form is answered with a GRANT; none is left on the legacy system; running the import twice changes nothing.

RG1f. Grant review values
- Goal: the grant review and report side gets the values R15 defines from the lease record.
- Deliverables: the review note values `delayMs` (request to grant), `usedMs` (first to last evidence, null when unknown) and `used`, with the rows R15-a and R15-b, computed from the lease's own times and evidence by the reader that writes the review note, not by a `resources` handler. Done as the pure function `grantReviewNote` in `packages/contracts/src/grant-review.ts` (the reader calls it with a lease view, the review state and the decision): `usedMs` is `heartbeatAt` minus `startedAt` (the lease stores the first heartbeat as `startedAt` and the newest as `heartbeatAt`); one of them alone is 0 ms; a time that is present but cannot be read, a last time before the first, or times that code substituted (`evidenceSource: 'substituted'`) give null with data quality `unknown`; each value carries its own quality. The review note writer itself is not built yet (RG1g below).
- Success definition: a lease with evidence and a lease without evidence give the R15 values; a review without a decision gives null with data quality `unknown`.

RG1g. Grant review note writer
- Goal: a grant review note is written with the R15 values.
- Deliverables: the reader that writes the review note and calls `grantReviewNote`, reading only the lease. The fact it needs, where `startedAt` and `heartbeatAt` came from, is a column of the lease row (`evidenceSource`, `recorded` or `substituted`, resources data version 3, a migration that adds the nullable column and fills nothing): the grant import (RG1e) writes `substituted` for a held lease whose old record had no start or no heartbeat (it fills them from the grant and import times) and `recorded` for one that had both and for a waiting request; every request granted by the resource manager is `recorded`.
- Done as `writeGrantReviewNote` in `packages/core/resources/src/review-note.ts` (a reader over the `resources.lease` query, not a handler); it passes `evidenceSource` written out. Decided here: a lease written before version 3 has null (unknown) and is read as `substituted`, because no mark on an old row tells an imported lease from a granted one and a wrong `recorded` would show a made-up `used: true`; the cost is that the use of leases from before the migration stays unknown. Known limits: an imported lease whose holder later sends real heartbeats stays `substituted` (a later unit can let the first real heartbeat rewrite `startedAt` and set `recorded`); where the note is stored is not part of this unit (nothing stores review notes yet).
- Success definition: an imported lease with no legacy evidence gives `used` false and `usedMs` null; a lease with its own heartbeats gives the R15 values.
- Depends on RG1f.

Follow-up (priority P3, not on the path): a storage conformance check that every Storage implementation (memory, pglite, remote) answers `revalidate` and `pendingChecks` the same way (found in the RG1b-2 review).

Follow-up (priority P3, not on the path): the health module collects the `healthSignals` of the ledger (`ledger.enum_check_pending`, added by MG2c) and of resources, so that a NOT VALID enum check shows in `kim health` (found in the MG2c review).

Follow-up (priority P3, not on the path): a plugin logger for the storage plugin, so the NOT VALID warning does not use `console.warn` (found in the RG1b-2 review).

Follow-up (priority P3, not on the path): RG1d review Lows: `grant release` of a multi-resource request releases lease by lease (one refusal leaves a part released); `requestStatus.reason` is a free string where a closed code union would fit G4; `waiterView` decides the end of a request from its first lease only.

Follow-up (priority P3, not on the path): resource plugin `observe` gets an `AbortSignal` so that a call past `observeTimeoutMs` is cancelled, and the process plugin limit goes below 15 s (RG1d review N-1).

Follow-up (priority P3, not on the path): the pglite `ident` refuses a table or constraint name longer than 63 bytes instead of letting two long names collide (found in the RG1b-2 review).

MG5. Cutover (after U1b, CH2b-2, SP1b, SP1c, SP1d, CH3, RG1e, MG6)
- Goal: switch from the legacy ledger to KimBiseo with a record, a final delta and a freeze.
- Checklist (draft, doc-only unit MG5 prep): [cutover-checklist.md](cutover-checklist.md); each step has its command and pass result; commands marked MG6 exist after MG6 merges.
- Deliverables: a cutover checklist document (final export and dry run, the projects that the task files name created first by `kim import projects` from the adapter's projects file (rehearsal finding B1: `import dir` refuses a task whose project is missing), freeze of the legacy ledger by the private adapter, final delta import that appends only new entries and state changes (an open task in full, a finished task as history), `verify`, switch of the entrances to `kim`, rollback; and the legacy adapter writes the optional body fields `purpose`, `detail` and `successDefinition` from the legacy description fields, checked on the dry run by counting the open tasks that got no draft; and, for the MG6 selection, `body.legacyClass`, the `ref.legacyId` or `ref.legacyIds` of the open tasks' thread entries and the references file, checked on the dry run by `kim import select` (a missing reference file silently skips a finished task that has no result and no decision)), and the walk of that checklist once on a copy.
- Gate: a minimal natural-language entrance works: user chat → `inbox` or `thread` event → judgment run → `create`, `answer` or `note` applied by code (CH1a to CH2b-2, with the specification tiers of SP1 to SP1e, so that a sentence such as "read X" creates a task with no question, a sentence that starts a change creates a task with no question too, and only the specification of a milestone is drafted and asked once) and it is usable from a phone browser (CH3): the page loads on a phone through the private-network address, a sentence typed there is interpreted, and an open question is answered with its button. Without it the legacy system is not stopped. A second gate: machine and editor grants are given by the resource manager (RG1a to RG1e); without it the legacy system is not stopped either.
- Success definition: on a copy, the delta import after the freeze adds exactly the entries created after the first import (a new open task in full, a new finished task as history) and `verify` reports zero differences under the same rules as MG4; the first import and the delta import select the finished tasks by MG6 (`--select`, with the exceptions and references files; a task the ledger already knows is always imported), so `verify` also runs with `--select`, and the dry run `kim import select` is part of the checklist; a task keeps the profile of its import record (derived at the first import): a task imported in full that finishes before the freeze stays `full` and receives all its new entries, it is not reduced afterwards; a write to the frozen source is refused; the entrance gate above passes in a walk with a scripted plugin and once with the real provider; the grant gate passes on the copy (the RG1e import, then one request granted and released by the resource manager); every step of the checklist is recorded.
- Decided, to be carried out by the checklist (no open question remains): (1) Decided: the legacy system's machine and editor lease grants stop at cutover and move to the resource manager; the M7 minimum and the RS decisions that grants need are a cutover prerequisite (units RG1a to RG1e, a gate of MG5); they are not kept on the legacy system and not handled by hand. (2) Decided: there is no per-session message box in KimBiseo and none is kept on the legacy system; what it carried (push to resident sessions, read and acknowledge with evidence) is replaced by thread entries, questions, waits and the run context of MG3. The checklist step is to list the legacy message-box users and point each to that replacement.

After MG5 the legacy ledger is stopped. The units before it are grouped into the work milestones W0 to W6 above, and they run one after the other in that order (sequential per repository). U1c (sessions and server events) is not needed for the cutover and comes after it.

U1c. Session and server events (done; not needed for cutover)
- Goal: run idleness and server load are recorded.
- Deliverables: in `sessions`, `run.idle` and the added start and end fields; in the server, `server.load.window` and `server.started`.
- Success definition: a run that produces no output for the idle time writes one `run.idle`; the load window is written every 5 minutes.

U1d. Trace input check signal (follow-up of D0a and U1a, after cutover)
- Goal: format drift that the producer tests miss shows at run time.
- Deliverables: on the record path, each event's `inputs` are checked with `parseTraceInputs` without rejecting the event; the failures are counted in the outbox and raised as a health signal. The record path stays fail-open.
- Success definition: an event whose `inputs` break the schema is still recorded, the failure count rises by one and the health signal shows it; a valid event changes nothing.

U1e. Server event file take hardening (follow-up of the server events, after cutover, priority P3)
- Goal: a rare file-system fault neither loses nor doubles pending server events.
- Deliverables: in `host` (`takePendingServerEvents`): on POSIX the take no longer renames over a leftover `.taking` file that exists but cannot be read (the leftover is taken first, and nothing is renamed over it while it exists); and the insert is idempotent by event id (or the file is moved aside before it is read), so a failed final `unlink` of the taken file does not insert the same lines again at the next start.
- Success definition: a test with an unreadable leftover `.taking` file keeps its lines; a test where the final unlink fails inserts each event once across two starts.

CW1. `kim wait <id>` (follow-up of the `kim do` removal)
- Goal: a script or the user can block until a task settles, as `kim do --wait` did.
- Deliverables: `kim wait <id> [--timeout <s>] [--json]` in `apps/cli`: blocks until the task is `done`, `held` or has an open question, prints the result, exits 0 only when `done`. It only reads; it creates and changes nothing.
- Success definition: tests with seeded tasks: `done` exits 0, `held` exits 1, an open question exits non-zero with the question shown, a timeout exits non-zero and leaves the task untouched.

TS1. Ledger command schema tests and sdk coverage (follow-up)
- Goal: every ledger command's JSON input is verified for accept and reject independently of the CLI.
- Deliverables: in `contracts`, one table-driven test per ledger command (a valid input accepted; each required field missing, a wrong type and an unknown field refused); `sdk` tests for its public functions and fixtures beyond the current two.
- Success definition: every command named in the ledger contract appears in the table (a test fails when a command is added without a row); the `sdk` test count covers each exported function.

Which units stay on the path and which move:

| Unit | Position | Why |
|---|---|---|
| MG1, MG2a, MG2b, MG2c, MG3, MG4, MG6, D0a, U1a, U1b, CH1a, CH1b, CH2a, CH2b-1, CH2b-2, SP1, SP1b, SP1c, SP1d, CH3a, CH3, RG1a, RG1b-1, RG1b-2, RG1c, RG1d, RG1e, MG5 | on the path | each is needed to import with history, run, verify, observe, talk to KimBiseo in natural language, or switch |
| U1c (sessions and server events) | moves after cutover | the cutover is observed from the dispatcher events |
| CW1 (`kim wait`), TS1 (schema tests) | moves after cutover | follow-ups; scripts can poll `kim show --json` meanwhile |
| U1d (trace input check signal) | moves after cutover | a run-time check of what U1a defined; the record path stays fail-open |
| U1e (server event file take hardening) | moves after cutover | needs a rare file-system fault (an unreadable file or a failed unlink); P3 |
| M4G G1 (size check) | moves after cutover (parked) | built on a branch; it does not help the migration run |
| M4G G2 (follow-through) | moves after cutover | the migration is run by hand and watched |
| M5 part B (B2a to B4b) | moves after cutover | hooks, policy gates and fast track are not needed to run an imported task (B1, the assignment entrance, is already merged) |
| M5D (dashboards) | moves after cutover | the first migrated task needs no dashboard; reports already work as `artifacts` files |
| AU (D0b, U1c, U2 to U9) | moves after cutover | detectors, findings and proposals help after the cutover has run; only D0a, U1a and U1b are needed to observe it |
| RS (resource spec gaps) | RS1, RS2, RS3 Q12 and RS4 decisions that grants need move into RG1a (on the path); the rest of RS moves after cutover | design only; no gap blocks running the first migrated task (migrated tasks use no resources), but the legacy grants cannot stop without RG1a to RG1e |
| M5C (HTTP API provider) | moves after cutover | a CLI provider already runs tasks |
| M5R (report storage) | moves after cutover | migrated reports are files with `artifacts` rows (kind `report`); the storage interface later wraps the same rows |
| M5X (import and export plugins) | moves after cutover | the generic plugin contracts come after the one-way importer has been proven; the legacy reader stays a private adapter |
| M6 (the rest: 6.2 wait engine, 6.3 channels, the remainder of 6.1 and 6.4, 6.5 packs) to M10 | after cutover, in the order of their dependencies, except the part of M7 that RG1a to RG1e deliver (machine and editor grants), which is on the path | CH1a to CH3 deliver the minimum of 6.1 and 6.4 first; Telegram and the other channels, the wait engine and the packs are not needed to talk to KimBiseo from the command line |

## 0. First slice

Goal:
- Once the repository exists, build first the thinnest end-to-end path that does real work: CLI input → a task in the ledger → the dispatcher runs one short run through one provider plugin (`provider-claude`) that the registry selected → the result is recorded → the task becomes `done` → every step leaves a trace event.

Deliverables:
- (history; removed after M5A) `kim do "<task>"`: starts the module host inside one process, performs the startup cleanup (below), **first drains any `ready` tasks that already exist**, creates the new task (V1, `lane=fast`, `actor=user`, `ack=auto`), runs rounds until it ends, prints the result and the trace chain, and exits. Chat input joins in M6 through the same `ledger.create` contract.
- `kim run`: creates no new task. It performs the same startup cleanup and rounds to finish the remaining `ready` and `running` tasks, then exits (for continuing after an interruption).
- Startup cleanup (the minimal reattachment, only items (1) and (2) of `adopt` in 5.4): for each `launching` or `running` run: (1) if `exit.json` exists, apply the result (S2, `apply:<runId>`); (2) if the wrapper is alive (pid and bornAt match), reattach and wait until it ends; (3) if there is positive evidence that the wrapper and child died and there is no `exit.json`, `lost` → V10. Termination uses only a fallback path: for a `launching` run past the receipt deadline that cannot be recovered, kill only the pid tree of our own wrapper named in that run's receipt, by pid, and mark it `lost`. Nothing is terminated by process name.
- `kim show <id>` and `kim trace --task <id>`: read the same database file (refused if another process holds it open).

What it brings forward (what the slice builds is widened in the milestone, not rebuilt):

| Milestone | Brought forward |
|---|---|
| M0 | the repository skeleton (1.3 folder hierarchy) and workspaces, Windows CI, the public gate, the `contracts` interfaces Storage, Provider, Clock, Logger and `TraceEvent`, `defineContract` and the `inproc` transport, the default placement (one host, no placement file), a minimal plugin registry (default-list data file, manifest zod for the `provider` and `storage` slots, the `no-core-to-plugin` and id-literal CI checks), a minimal `storage-pglite` (open, define, transaction, exclusive lock, no backup) |
| M1 | the `tasks`, `transitions` and `events` of `ledger`, idempotent commands, transitions V1, V4, V6, V10 and V15 (failure cap → `held`), per-module `trace_outbox` and the pulling and querying of `trace` (`taskId`, `runId`) |
| M2 | `runs`, detached execution, receipt, result files, waiting for the end, and the minimal `adopt` ((1) apply `exit.json`, (2) wait if alive) in `sessions`; one `provider-claude` (`claude -p` `stream-json`, structured result, usage parsing, hidden window); one run profile `worker-small`; fake CLI fixtures |
| M3 | `tokens.record` (usage rows only) |
| M4 | a minimal `dispatcher` (round loop, one `ready` candidate, concurrency 1, sagas S1 and S2 with deterministic commandIds), the startup cleanup above, and `do`, `run`, `show` and `trace` of `apps/cli` |
| M5 | only the V1 condition of the fast-track definition (`lane=fast` only for `actor=user`) |

Stubbed in the slice:
- `tokens.reserve`: always permits (the contract is the same as the real one). Budget decisions are M3.
- `resources`: none. The lease step of S1 is skipped (M7).
- Waits, questions, judgment runs, `notify`, `health`, `tracker`, `hookd`: none. When the failure cap is exceeded, the task goes to V15 `held` (reason `failed`) instead of V11 (judgment wait). Here the actor of V15 is `dispatcher`. This is an **exception only for the first slice**, because `dispatcher` is not in the actor column of V15 in 5.3, and it is removed in M6 when V11 replaces it (removed in 6.2: the host runs the ledger with `exhaustion: judgment`).
- The `socket`, `stdio` and `http` transports, a resident server, and the coordinator: none (only startup cleanup). `adopt` has only the minimal version above, and recovery from result events in (3) and re-requests are added in M2 and M4.
- Transport registry: the minimal registry has only the `provider` and `storage` slots. The `inproc` transport connects directly without going through the registry. This is an **exception only for the first slice** to the rule "default plugins also go only through the registry" (core 4.12), and it is removed when the `transport` slot arrives in M0.
- Authentication and safety devices: while open question Q2 is undecided, use the subscription login and the user's default hooks as they are, and do not use `--bare`.

Success definition:
- On Windows, `kim do "<short task>"` creates one task, runs one run with the `provider-claude` that the registry selected by capability, and the task becomes `done` through V6. The result summary and usage are left on the run and the task. (Proven with `kim do`, since removed; see CH2a.)
- `kim trace --task <id>` shows the chain V1 → candidate selection → run start (V4) → run end → V6 on one screen.
- If the `kim` process is killed during a run and `kim run` is started, it either reattaches to the live wrapper and waits, or applies the result from `exit.json`. If the wrapper also died, it runs once more as `lost` → V10. In every case the result is applied only once, and `kim run` and `kim do` drain the remaining `ready` tasks first. (proven with `kim do`, since removed; see CH2a)
- Sending the same commandId twice writes nothing the second time.
- With a fake CLI the same path passes in CI (CI does not call the real Claude). No console window opens during a run.
- Core sources contain zero provider id literals, zero static plugin imports and zero imports of another module's internals. The public gate is green.

Depends on: creation of the repository. Followed by: the rest of M0 to M4.

## Milestones

Every module milestone includes, in its deliverables, that module's versioned contract (zod requests, responses and events), golden JSON contract tests, and a standalone CLI `kim-<module>` (`apps/kim-tools`). Its success definition includes "the golden tests give the same result over the `inproc`, `socket` and `stdio` transports" (core 4.13). This is not repeated under each milestone below. The acceptance scenarios (generalized problem statements) are part of the success definitions.

```mermaid
flowchart LR
  M0 --> M1 & M2 & M3
  M1 & M2 & M3 --> M4
  M1 --> M7
  M4 --> M5 --> M6
  M5 --> M9
  M4 --> M7
  M4 --> M8
  M6 & M7 & M8 & M9 --> M10
```

| Group | Milestones | Parallel condition |
|---|---|---|
| A | M0 | alone |
| B | M1, M2, M3 | they do not import each other (they share only `contracts`) |
| C | M4 | alone (the join point of B) |
| D | M4→M4G, M5→{M6, M9}, M5C, M5R→M5X, M7, M8 | the M7 packages can start right after M1, and only the dispatcher connection waits for M4. M8 is an optional front end and uses only module contracts (`http` transport). M9 adds a Jira plugin on top of the `tracker` of M5 |
| E | M10 | items can start separately, once the minimal-version milestone of each item is finished |

### M0. Foundation

Goal:
- Set up a repository skeleton that can be published and the Storage contract, and measure the PGlite risk first.

Deliverables:
- The repository, the core 1.3 folder hierarchy (`packages/contracts`, `packages/core/<module>`, `packages/plugins/<slot>/<name>`, `packages/sdk`, `apps/*`), workspaces, CI (Windows and Linux), a dependency-graph check, and the public gate (`gitleaks` + a private deny-list, a commit-message hook, an author noreply check)
- The `contracts` interfaces (Storage, Provider, Channel, Clock, Logger, Metrics)
- `storage-memory`, `storage-pglite` (Storage-owning process model, pid and bornAt exclusive lock, backup), the read-only `storage-remote`, and Storage contract tests
- License file, a record of the name-collision check (KimBiseo, `@kimbiseo`, `kim`)
- Loading and validating settings files (`~/.kimbiseo/config`, zod, secrets by reference only, core 4.7)
- `kim backup` and `kim restore` (database `dumpDataDir` + settings folder, manual, core 4.8)
- The `TraceEvent` contract in `contracts` (core 4.4)
- The module contract frame (core 4.13): `defineContract`, the `inproc`, `stdio` and `socket` transport plugins (in M0 `socket` is loopback with a one-time token for child hosts; named pipes and the resident entrance come in M4), loading and validating the placement file `kimbiseo.topology.json`, the module host skeleton (`core/host`), the standalone CLI bundle `apps/kim-tools`, namespaced storage handles, the golden test frame (`packages/sdk/testing`), and the CI rule `contract-only` (by folder: `core/*` and `plugins/*` import only `contracts`, with the exceptions `core/host` → `contracts` + `core/registry`, `sdk/testing` → `contracts` + `core/registry`, `apps/*` → `contracts` + `core/*`)
- The plugin registry (core 4.12): three sources (the default-list data file in `core/registry`, the drop-in folder `<KIMBISEO_HOME>/plugins/<id>/`, and the packages, paths and `pluginDirs` of `plugins.json`), priority, duplicate warnings and `enabled`, the `package.json` `kimbiseo` field with per-slot manifest zod and `apiVersion` major-version validation, dynamic loading, the `storage` and `transport` slots, `kim plugin list|add|remove|test`, the test registry `createTestRegistry` (tests also load only through the registry), the CI rule `no-core-to-plugin`, and a check for default plugin id literals

Success definition:
- Two Storage implementations pass the same contract tests.
- On Windows, PGlite file persistence, restart, refusal of a second process, and `dumpDataDir` restore work.
- Every write call of `storage-remote` is refused.
- Write transaction p95 ≤ 20 ms (10,000 rows).
- The public gate catches prohibited strings planted in files, history and commit messages, and an author email that is not noreply.
- Two fake modules, run with only the placement file changed as one process (`inproc`) and as two processes (`stdio`), give the same golden test result. Zero imports of another module's internals (CI).
- Zero static imports of plugins in core and app sources, and zero default plugin id literals (CI). A fake storage plugin added with one line in `plugins.json` loads with no code change, and a wrong manifest is refused. A plugin placed in the drop-in folder appears in `kim plugin list` at start, an explicit entry with the same id wins and leaves a warning, `enabled: false` prevents loading, and a different `apiVersion` major version is refused. Zero `plugins/*` imports in test code (CI).
- A wrong settings file refuses server start and says where. After `kim backup`, `kim restore` into an empty folder brings back the same data and settings.

Depends on: nothing.

### M1. Ledger

Goal:
- Complete the mini bug-tracking system as a standalone package.

Deliverables:
- `ledger`: tasks, waits, questions, threads, inbox, transition log, event log, idempotent commands (core 5.1 to 5.3)
- Application of the judgment run result actions (the core 4.3 table)
- The collections for projects, milestones and deliverables (`projects`, `milestones`, `artifacts`)
- A README and a standalone usage example (`ledger` + `storage-memory`)
- The `trace` package (recording, retention cleanup), and the ledger's transition and rejection events (referencing `transitionSeq`)
- Core extensions (core 4.15): the `tasks.needs` field, `artifacts.kind` `change` and `review` with `meta`, and the `artifacts.list` and `artifacts.get` contracts

Success definition:
- A test passes for every row of the transition table V1 to V22 (V19a to V19c and V20 were removed).
- A write that violates an invariant is rolled back. Tests for wait release during `held` and for the V16 resume-state computation pass.
- If a judgment run requests a transition outside the table (V4 to V11, V18, V22), it is refused.
- Every transition and refusal leaves one `decision` or `failure` event and can be found by `taskId`.
- The acceptance scenarios for ledger and state categories and for wait decisions pass.

Depends on: M0. Parallel: M2, M3.

### M2. Sessions and providers

Goal:
- The three default provider plugins (Claude, Codex, Gemini), registered through the registry, run one step through the same interface and return the result as a structured value.

Deliverables:
- `sessions` (detached runs, receipt and result files, `adopt`), `provider-claude`, `provider-codex` and `provider-gemini` (`stream-json`) with their manifests (structured output, session id, resume, hooks, enforces, window kinds), the `provider` slot zod schema and its contract test bundle (`kim plugin test`), and fake CLI fixtures
- Per-provider interpretation of the run profiles (`worker-small`, `worker-large`, `judgment`) and the place for injecting `guards`
- A start-context profile measurement report (the measurement plan below, including the "safety device works" column)
- `trace` events for run start, end and failure (`runId`), and a survey of whether each provider supports processless hooks (HTTP and so on), which is an input to M5
- Core extensions (core 4.15): the `workspace` slot and `workspace-none` and `workspace-git-worktree`; resolution of (`machineId`, project) → default workspace in `machines.json` and handling of a missing entry (`dispatcher.candidate.skipped` with `reason=workspace-unmapped`, core 4.15.1; this key is used even with one machine); the profile `instructions` and `RunSpec.instructions`
- Context management (core 4.2 and 4.4): the profile `context` (settings sources, tools, MCP, skills, files to append, `mandatoryReads`) and per-role `startBudget`, and a `sessions.run.context` event per run (sizes per instruction source)

Success definition:
- Lifetime tests with a fake CLI (receipt, timeout, run-id command-line search, vanishing, pid kill, hidden window) pass.
- On Windows, the combination of detached execution and a hidden window opens no console window (measured). If one does, it passes after switching to a hidden wrapper.
- The same task is run with the three real CLIs and returns a structured result, a session id and usage.
- A third-party provider plugin placed in the drop-in folder (a test example) passes `kim plugin test` and enters the candidates with no code change.
- The re-request path after one validation failure passes for a `structuredOutput=validated` plugin (`provider-gemini` among the defaults).
- With two fake provider plugins that differ only in capabilities, candidate selection follows capabilities and the preference list (no name branching).
- Giving `--bare` to a profile that has a hook guard is refused at command assembly. If the actual model of the result is outside the allowed list, it becomes `invalid` and an alert is raised.
- The acceptance scenarios for the run and session-lifetime category pass.
- A git worktree is created for each run and `RunSpec.cwd` is that folder. After the run, `classify` shows leftover worktrees as `orphan` and does not delete them. A profile with `instructions=none` does not carry project instructions (measured).
- The first-turn input per profile is at or below its `startBudget` (measured per provider). A provider that declares it cannot change a context item drops out of the candidates of profiles that require that item.
- Hands-on use right after M2: the user handles 5 real small tasks with `kim do` (proven with `kim do`, since removed; see CH2a).

Depends on: M0. Parallel: M1, M3.

### M3. Tokens

Goal:
- Put account availability and budget decisions in one place.

Deliverables:
- `tokens`: accounts (per provider plugin id; window kinds are declared by plugins), windows, reservations, usage, `reserve`, `record`, `release`, `observe`, `refresh`, `checkModels`; the account settings `accounts/*.json` (versioned) and the `tokens` data version 2
- The `usage` slot (core 4.15.16): the `UsageReader` interface, its manifest and conformance cases, and `usage-claude` (on by default). A reader for Codex follows `provider-codex` (M2). A manual `observe` stays and uses the same merge rule
- The `available` plugin state (core 4.12): `kim plugin list --all` and `kim plugin add <id>` for a repository plugin that is not on by default
- A price table data file
- `trace` events for reservation, refusal and unmeasurable
- Core extensions (core 4.15): the decision function for allowed models with scope and period, and `tokens.observe`, `kim tokens observe` and `kim tokens status`

Success definition:
- Tests pass for independent decisions per provider, per-window reset times, buckets that never go negative, and handling of stale measurements.
- When several runs reserve in one round, the total does not exceed the remaining budget. Fail-open applies only when measurement is impossible.
- The acceptance scenarios for the token and account category pass.
- A model permission whose period has passed is refused both at reservation and at the post-run check. Feeding an external observation changes the reservation decisions of the same account.
- The usage slot: with two fake readers (the default one for the provider, and one named by the account), candidate selection and the merge of reader readings and `observe` follow the same rule, and a failing reader leaves the window unmeasured.
- A repository plugin that is not on by default shows as `available`, `kim plugin add <id>` turns it on, and the default list stays the only truth of "on by default".

Depends on: M0. Parallel: M1, M2.

### M4. Dispatcher, server, CLI and packs

Goal:
- Assemble the packages into a minimal core in which a task runs from the ledger to execution with no human hands.

Deliverables:
- `dispatcher`: run transitions, rounds, the judgment-batch skeleton, periodic jobs (`schedules`)
- `apps/server`: the module host (not a web server). It owns Storage, one local socket is the only write entrance, reattaches runs at start, outputs metrics, and is supervised by a hidden scheduled task
- CLI async contract (core 4.1): asynchronous `kim do` that prints the task id at once, `kim do --wait` (blocks until `done`, `held` or a question; non-zero exit unless `done`; proven, then removed after M5A; `kim wait` in CW1 replaces the wait), `kim show` and `kim status`, `kim events --follow [--task] [--after] [--json]` (resumable event stream over the local socket, SSE over `http`), and `--json` output on every command
- `apps/cli`: the default entrance to everything (tasks, answering questions, hold, close, trace, health, backup). A local retry queue while the server is down
- Real use of the `socket` transport plugin (`kim` ↔ host, two hosts) and the switch from the M0 TCP loopback to named pipes (Windows) and Unix sockets (core 4.13); saga steps S1 to S8 and the coordinator (core 4.14); the health signal `saga.inconsistency_age`; the `dispatcher` as a thin policy that only composes contracts
- Dispatcher decision events (candidates, selection, skip reasons), `kim trace --task|--run`
- Periodic backup (database hourly with 24 kept and daily with 14 kept, settings on change and daily with 30 kept) and the weekly restore test (`server.backup.restore_test` event)
- A minimal `health`: seven signals (round p95, queue age, stalled waits, run failure rate, budget block, backup freshness, recording failures), the `health` contract and `kim health` (core 4.9)
- Fault-injection tests (kill in the middle of a round, Storage delay, process kill, run completing during a server restart) and an event replay test
- Core extensions (core 4.15): `runs.kind=command`, `kim service install|uninstall|status|upgrade` (install, start, manual upgrade), local resource requests of `tasks.needs` (minimal version), the profile `review` and `excludeAuthor` with the review stage (minimal version), and the project `queuePolicy`
- Packs (core 4.16, [packs.md](packs.md)): the manifest zod, the settings overlay (core defaults → pack layer → user files), values-file validation, `packs.lock.json`, `kim pack add|remove|upgrade|rollback|list|test|init-values`, git-address install (default, `kim pack add <git-url>`), folder and npm, `kim pack test --public` (public gate deny-list), the message list, per-host values, and the pack permission check for `command` runs
- Five context signals (`context.*`, core 4.9)

Success definition:
- With a fake provider, V1→V4→V5→V14→done runs with `kim` commands alone (HTTP off). `kim do` returns the task id at once, `--wait` exits non-zero unless `done` (proven, since removed; see CW1), and `kim events --follow --after <seq>` resumes the stream without gaps or duplicates.
- Running a round twice on the same input writes nothing the second time.
- Round p95 ≤ 2 seconds (with 5,000 tasks loaded).
- After a fault injection, the next round continues by itself.
- Even if the server is restarted during a run, that run's result is applied once and the same step is not run again.
- The acceptance scenarios for the concurrency and lock category pass.
- For every fault injection, `kim trace --run` shows the chain up to the cause event on one screen.
- Saga fault injection: even if the host is killed between the steps of S1 and S2, after restart the coordinator removes the inconsistency within 15 minutes, with zero reservation or lease leaks and zero duplicate executions of the same step.
- The same scenario passes in both the default placement (one host) and a split placement (two hosts, `socket`).
- With a fake policy package, changing only `modules.dispatcher.package` makes that policy run with no code change.
- The weekly restore test leaves a success event in a test environment. A failure raises an alert.
- For each fault injection the relevant signal turns yellow or red and `kim health --why` shows the cause event ids. After recovery it turns green after two consecutive evaluations. There are zero `health` collections.
- After `kim service install`, a reboot brings the server up with no console window. During a manual `upgrade`, a run that was running reattaches to the new server and its result is applied once. Tests and fault injection for the review-stage transitions (V7r, V7c, V5 and V6 after a review) pass. A `command` scheduled job leaves a receipt and `trace`. A review run does not use the same account or session as the authoring run.
- A test pack (one schedule, one profile, one fake channel plugin) installed with `kim pack add` and one values file runs its schedule at the next start. After `kim pack remove` it no longer runs and the user settings files are unchanged. `rollback` returns to the previous lock. A pack containing a personal string is refused by `kim pack test --public`.

Depends on: M1, M2, M3.

### M4G. Follow-through gates

Goal:
- Prevention gates that keep roadmap work flowing: no oversized milestone enters the ledger, and no finished piece of work leaves the roadmap idle without a recorded reason.

Review and integration units (each is small and is reviewed and merged on its own):

G1. Milestone size check
- Goal: a milestone that cannot be judged by one review is refused or flagged when it is written.
- Deliverables: a check in the ledger `milestones` writes and in the roadmap commands of `kim`: more than one deliverable or more than one boundary (a boundary is one module, one contract or one plugin slot) gives a `warning` event and, when the project setting `milestoneSize` is `strict`, a refusal. The deliverable and boundary lists are fields, not parsed text.
- Success definition: tests with one, two and three deliverables; a flag leaves one `decision` event with the milestone id; `strict` refuses and the default setting flags only.

G2. Worker-done follow-through
- Goal: when a task or worker ends, the next unit starts or a wait reason is on record.
- Deliverables: in the dispatcher, a step on the transitions that can leave a roadmap idle: V6 (a run ends `done`) starts the next ready unit of the roadmap, and V11 (failure cap or `policy`, a judgment wait) and V15 (`hold`) record a wait reason when no other unit is running. V7 and V10 are not triggers: the same task goes back to `ready` and nothing is idle. The step also covers a periodic job and signal: `roadmap.idle_check` reports any project with nothing running, nothing ready and no recorded reason; the health signal `roadmap.idle_age`.
- Success definition: fault-injection tests (a run ends with V6, V11 or V15, the process stops before the follow-up is written, the next round writes it once); a roadmap with no running unit and no reason turns the signal yellow, then red after the configured age; recording a reason returns it to green.

Depends on: M4. Parallel: M5 part B.

### M5. Tracker integration and fast track

M5 has two parts. Part A (build) needs only the ledger contract (M1) and the registry (M0), so it runs in parallel with M4. Part B (switchover and observation) needs the M4 server, dispatcher and CLI.

Goal:
- Fast-track tasks and issues that the user hands over by chat from an external tracker run to the end in KimBiseo. Any existing system keeps running.

#### Part A. Build (parallel with M4)

Deliverables:
- The `tracker` package (standard interface, link table, chat assignment with the intent record `tracker.assignments`, push, pull, feedback-loop prevention, conflicts, disconnection, core 4.10), the `tracker` slot zod schema (core 4.12), and a fake tracker plugin with the tracker contract test bundle (`conformance/tracker`)
- The `policy` slot contract and its default behavior (core 4.15.4): the engine that asks the plugins and combines the answers (strictest wins, `rewrite` for writes only), the built-in irreversible patterns that block alone when no plugin can decide, the `policy.verdict`, `policy.fallback` and `policy.rewrite` events, the zod schema and the contract test bundle (`conformance/policy`)
- A private adapter package outside the repository: display names, rollback switches, and one private tracker plugin for a local ledger (chat assignment, a link mark, a state projection table, comments and answer commands, periodic polling of linked issues; it uses only the write commands that system exposes). It depends only on the `contracts` package and is tested with a fake ledger of that system

Success definition:
- Chat assignment is atomic with respect to the linked system: a fault injection that stops the assignment after the intent record, after the mark and after the task is created is continued by the next synchronization round, or the mark is removed, with zero orphan marks.
- Feedback test: with a fake plugin that keeps changing the external state, overwriting stops at 2 times per hour and a `conflict` alert is raised. If the plugin is turned off or fails, tasks keep running, the link becomes `lagging` after 10 minutes, and after recovery one projection catches up.
- The fake tracker plugin and the private plugin both pass the tracker contract bundle. A plugin that declares `mark` without having it, or `conditionalMark` without `mark`, is refused at load.
- Without a policy plugin a command that matches a built-in irreversible pattern is denied and every other action passes unchanged. A plugin that fails or times out sends an irreversible action to `ask` (a command that matches a built-in pattern is denied) and lets other actions pass with only the built-in patterns blocked. A policy plugin passes the policy contract bundle.

Depends on: M0, M1. Parallel: M2, M3, M4.

#### Part B. Switchover and observation (after M4)

Deliverables:
- The chat-assignment entrance: before M6, `kim take <id>` and `kim release <id>`; from M6, structured chat commands and the `assign` action of a judgment run (core 4.3)
- The S5 row of the coordinator (core 4.14) on top of the intent record, and the health signal `tracker.sync_lag` (read from `tracker.status`)
- The fast-track flow (core 10.2)
- The minimal hook daemon (core 4.5): `@kimbiseo/hookd` (receiving inside the server) and `@kimbiseo/hook-client` (a thin connection piece), one provider plugin that declares the `hooks` capability (the default is `provider-claude`), the `observe` and `guard` kinds, local decisions with `guards.cache.json`, and the health signal `hookd.fallback`
- Core extensions (core 4.15): the call sites of the `policy` slot (`hookd` and `sessions` for the `command` action), the project `requireReview` and its policy link, git commit registration as `artifacts.kind=change`. The public pack `git-workflow` with a general merge-gate policy + private values (check commands)
- First packs (packs.md): a minimal `secretary` (task description template, profile presets), `git-workflow`, and personal values
- The adapter's safety-device policy file (`guards`) and version-control external signals; the filter on the other ledger's side

Success definition:
- Zero double executions: no linked task has a live session in the linked system and a KimBiseo run at the same time. This holds in the fault-injection test and in real operation.
- With the tracker plugin turned off, `tracker.sync_lag` turns yellow or red.
- For 3 days, 10 fast-track tasks and 10 issues handed over by chat finish in KimBiseo with zero manual ledger edits. The state and comments on the tracker side match the projection.
- Request → run start p50 ≤ 30 seconds.
- Every run has a usage row.
- This flow has zero judgment-run turns.
- When the public gate is green, ask the owner whether to switch to public.
- Hook call p95 ≤ 50 ms and no new Node process starts per hook. With the server off, `observe` passes and `guard` decides from the local cache. Without a cache, only built-in irreversible patterns are blocked and the rest pass, and a run found in violation after the server returns ends as `policy` and goes to V11. There are zero cases of a run left stopped.
- The acceptance scenarios for the external integration category pass.
- The tests for the filter on the other ledger's side (it excludes linked issues from its assignment paths) pass.
- A merge command without a review `approve` is blocked by the policy plugin and a `policy` event is left. An `ask` decision during a run ends that run as one V9 question, and after the answer the next run passes the same command. If the policy plugin is turned off or raises an error, only built-in irreversible patterns are blocked.

Review and integration units of part B. Each unit is about half a day of work, is reviewed and merged on its own, in this order. The next unit starts after the local gate (build, tests, public gate) passes; failures of the hosted CI after a push are collected and fixed in batches. The success items above are split among them; the operation items are checked after B4b.

B1. Assignment entrance (merged)
- Goal: a user can hand a linked issue to KimBiseo and hand it back by command, and the hand-over survives an interruption.
- Deliverables: `kim take` and `kim release`, the S5 row of the coordinator on top of the intent record, the health signal `tracker.sync_lag`, the tracker module mounted in the server.
- Success definition: zero double executions in fault injection (stop after the intent record, after the mark, after task creation); `tracker.sync_lag` turns yellow or red with the plugin off and green after recovery.

B2a. Hook daemon core
- Goal: provider hook calls reach one receiver that records them and decides locally.
- Deliverables: `@kimbiseo/hookd` (receiving inside the server, connection point `/hook`), the `observe` and `guard` kinds, `guards.cache.json`, the health signal `hookd.fallback`.
- Success definition: hook call p95 ≤ 50 ms; with the server off, `observe` passes and `guard` decides from the cache, or from the built-in irreversible patterns when there is no cache.

B2b. Hook client and provider hooks
- Goal: a running provider session sends its hooks to the daemon through a thin client, with no new Node process per hook.
- Deliverables: `@kimbiseo/hook-client`, the `hooks` capability of one provider plugin (default `provider-claude`) and the settings it writes, injection of `guards` at command assembly.
- Success definition: no new Node process starts per hook (measured); with the server off the client falls back to the cache or to the built-in patterns only (the policy engine comes in B3a); zero runs are left stopped.

B3a. Policy call sites
- Goal: the policy engine decides at the two places where an agent acts.
- Deliverables: `policy` call sites in `hookd` and in `sessions` (the `command` action), the `ask` path as one V9 question, the fallback to built-in patterns when the policy plugin is off or fails.
- Success definition: an `ask` decision during a run ends that run as one V9 question and, after the answer, the next run passes the same command; a failing plugin blocks only built-in irreversible patterns; a run found in violation after the server returns ends as `policy` and goes to V11, and zero runs are left stopped.

B3b. Review gate
- Goal: a merge needs a review `approve`.
- Deliverables: the project `requireReview` and its policy link, git commit registration as `artifacts.kind=change`, the public pack `git-workflow` (general merge-gate policy; check commands are values).
- Success definition: a merge command without a review `approve` is blocked and a `policy` event is left; with `approve` the same command passes.

B4a. Fast-track flow
- Goal: a task handed over by chat runs from request to result with no judgment run.
- Deliverables: the fast-track flow (core 10.2) over `kim take`, the usage row per run, version-control external signals.
- Success definition: request → run start p50 ≤ 30 seconds; every run has a usage row; zero judgment-run turns on this flow; the external integration scenarios pass.

B4b. First packs and filter
- Goal: the first assistant functions arrive as packs, and the other ledger stops competing for linked issues.
- Deliverables: the minimal `secretary` pack (task description template, profile presets), the personal-values example, the adapter `guards` policy file, the filter on the other ledger's side.
- Success definition: the filter tests pass (it excludes linked issues from its assignment paths); `kim pack add secretary` with a values file works from an empty settings folder.

B3a changes shared schemas after B2; the `policy` contract itself already merged in part A. After B4b, and outside any unit's merge: zero double executions in real operation, the 3-day run of 10 fast-track tasks and 10 handed-over issues, and the public-switch question.

Depends on: M4, and part A. Parallel: M7, M8. Followed by: M6, M9.

### M5C. HTTP API provider

Goal:
- A provider plugin can reach a model over an HTTP API (the Anthropic Messages API, or a proxy that exposes it) in addition to CLI backends, with the same contract and the same detached-run lifetime.

Design note:
- The `provider` contract builds a command and parses its output, so an HTTP provider keeps that shape: `command` names a small bundled runner that sends one request (from stdin) to the configured base URL, writes the result as JSON lines, and exits. The sessions module needs no change: receipt, timeout, `exit.json` and reattachment work as for a CLI. The API key is read from an environment variable named in the account settings, never from a file value.

Review and integration units (each about half a day, reviewed and merged in this order):

C1. Messages API provider
- Goal: one run through `provider-anthropic-api` returns a structured result and usage.
- Deliverables: the plugin and its manifest (`structuredOutput`, `sessionId=false`, `resume=false`, `hooks=none`, `enforces.allowModels`), the bundled one-request runner, mapping of the response to `ParsedRun` and of HTTP status to `ErrorClass` (`429` → `rate`, `401` and `403` → `auth`, `5xx` → `api`), contract test bundle with a fake HTTP server in the test kit. On by default only as `available` (core 4.12).
- Success definition: the provider contract bundle passes with the fake server; the runner opens no console window on Windows; a missing key refuses at command assembly with a message that names the variable.

C2. Base URL and proxy
- Goal: the same plugin works through an API proxy.
- Deliverables: per-account `baseUrl` and key reference in `accounts/*.json` (versioned), optional extra headers by reference, usage mapping when the proxy reports cached input, an allowed-model check against the model the response reports, a measurement note in the docs.
- Success definition: with a fake proxy that changes the model name, the run is `invalid` and an alert is raised; usage rows are recorded for proxy runs; no secret appears in a trace event or a run file (test).

Depends on: M2, M3. Parallel: M5 part B, M7, M8.

Status: done. C1 and C2 are merged (`provider-anthropic-api`); the review closed with the sessions-level test `packages/core/sessions/test/api-provider.test.ts`, which runs the provider conformance suite and a detached run against a fake proxy. Differences from the text above, as built:
- The base URL and key reference are plugin options, one `plugins.json` entry per account or proxy, not `accounts/*.json`: a provider instance is the unit the dispatcher selects, so a second account is a second entry.
- A renamed model ends the run as `policy` (not `invalid`) with the `sessions.run.policy` alert, the same outcome as any other guard the run broke; it is not retried.
- The plugin is opt-in: it is not in the built-in list and is enabled by its `plugins.json` entry.
- A missing key is refused without naming the variable: a key typed by mistake in place of a variable name must not reach a log.
- The runner follows no redirect (a redirect would carry the key elsewhere), refuses a key a header cannot carry, and fails a response that names no model, so the allowed-model check never passes on an empty list.
- Remaining (P3): the measurement note of C2 (cost and latency of a proxy run against a CLI run) is not written; 4xx answers other than 401, 403 and 429 are classed `crash` and retried; `Retry-After` is not read; usage is proven on the run row and its trace event, not on a `tokens` row; the console window is covered only by the generic sessions window test.

### WC1. Worker isolation

Goal:
- A worker run cannot damage the source repository or another run's work through git. Cause: a worker ran `cd <removed worktree> && ...; git clean -fdXq`; the `cd` failed and the clean ran in the primary checkout, deleting ignored private files. A first design refused commands by their text (`confineCommand`); three reviews kept finding ways past it (variables that make git run a program: `GIT_EXTERNAL_DIFF`, `GIT_EDITOR`, `EDITOR`, `VISUAL`, `GIT_SSH_COMMAND`, `GIT_ASKPASS`, `export X=...; git ...`; and wrapper programs that hide git: `flock`, `chronic`, `strace -f`, `script -qc`). A text check cannot close that, so the boundary moved into the workspace.

Deliverables:
- `workspace-git-clone` (the boundary): each run gets its own clone (`git clone --shared --no-checkout --template=`, then a detached checkout of the base commit), so it has its own `.git` (refs, configuration, hooks, stash, worktree list) and shares nothing writable with the source; the remote is removed. The clone root must be outside the source's working tree. `prepare` returns the run's environment: its own git configuration (`GIT_CONFIG_GLOBAL`, holding only identity and line-ending keys copied from the source, and `GIT_CONFIG_NOSYSTEM=1`, so no credential helper), `XDG_CONFIG_HOME`, `GIT_CEILING_DIRECTORIES` at the root, `GIT_TERMINAL_PROMPT=0` and, on Windows, its own `HOME` (Claude Code and npm read `USERPROFILE`, so their sign-ins stay); and `unsetEnv`, the variables the run must not inherit from the server (`GIT_*`, `GH_TOKEN`, `GITHUB_TOKEN`, `GCM_*`, `SSH_AUTH_SOCK`, ...).
- Landing: the run never pushes. When it ends done, `finalize` checks the clone (no `.git/commondir`, `.git/config` and `.git/hooks` as they were after set-up), reads the commit from the clone's `HEAD` file, and the dispatcher fetches exactly that commit into `refs/kimbiseo/landing/<name>` of the source. Every git command of the dispatcher runs without the system and user configuration (`GIT_CONFIG_NOSYSTEM`, an empty `GIT_CONFIG_GLOBAL`), with `/dev/null` as its global configuration and, as its hooks path, an empty folder the process makes in the temp folder and checks empty before every call (a planted hook stops the landing instead of running; `/dev/null` is not usable there because Git for Windows resolves it to `<drive>:\dev\null`), `core.fsmonitor=false` and object checks on fetch, so a configuration file a run could write (for example a global `core.hooksPath`) never runs code in the dispatcher. The record (`<root>/.kimbiseo/<name>.json`, the one source of truth) holds `landing.state`: `none` (not attempted: the run did not end done), `empty` (no commit), `fetched` (sha and ref), or `rejected` (reasons; a commit that does not descend from the base is rejected too). `sessions` copies the landing into the `sessions.workspace.finalized` trace. Moving a branch to a landed commit (gate, then fast-forward) is a later step; until then the coordinator does it from the landing ref. So that the commit is not forgotten, the task shows it: `sessions.pendingLandings` asks each run's workspace plugin (`pendingLanding`), which reads the record and the repository and stores nothing. The task page, the result-review card and `kim show` draw its answer.

  | record `landing.state` | written by | shown on the task |
  |---|---|---|
  | `none`, `empty` | `prepare`, `finalize` | nothing |
  | `fetched` | `finalize` | "code not found on the base branch: <ref> <sha>", until the commit is found on the base (an ancestor of it, or every commit since the run's start has an equal patch there; a squash is not recognized) |
  | `rejected` | `finalize` | the rejection and its reasons, until that commit is found on the base |
  | either, and git cannot answer | (nothing is written) | "could not check whether code is on the base branch", with the ref and the reason |
- `contracts` and `sessions`: the workspace contract gains `unsetEnv` and the manifest capability `ownRepository` (`workspace-git-worktree` declares `false`: a worktree shares its `.git` with the source). `sessions` takes from a workspace only the variables in `WORKSPACE_ENV_KEYS` and well-formed `unsetEnv` names, keeps both for the schema re-request, and the wrapper drops the unset names (compared without case) before it adds the run's own variables.
- `verify` (detection, fail-closed): after the run, the source `.git/config` and `.git/hooks` are as they were and the run's commit is on no source branch; a violation ends the run as a policy outcome with a `sessions.run.policy` event, and nothing lands. The base is not checked: the owner may switch, rebase or force-push it, which is not the run's doing.
- Advisory layer: the `confineCommand` check and the `provider-claude` `PreToolUse` hook stay as an early warning that tells the model why (a clean or a `cd` out of its folder). The hook passes a call it cannot read, and a `--bare` run starts without it. A way past the check is a gap in a warning, not an escape.

Success definition (tests in `workspace-git-clone`): in a run clone, a forced clean of ignored files, a hard reset, `branch -D`, `stash drop` and `worktree prune`, with the review's variables set, leave the source's ignored files and branches and another run's files untouched; git in a folder of the root without its own `.git` finds no repository; `push` has no destination and no credential helper; a done run's commit is in the landing ref and the source branch has not moved; a changed clone hook or configuration, or a commit off the base, is rejected; a commit pushed to the source by its path is flagged by `verify`; programs named by the review's variables start in the clone; a global hooks path is not run by the landing. `sessions` tests: a source hook written during a run ends it as a policy outcome with the event; and: the wrapper drops the unset names; a run in a clone gets the environment and traces the landing.

Limits: a program running as the same operating-system user can still write any path it names (`node -e`, `git -C <source path>`, a push to the source's path with `--receive-pack`); only an operating-system boundary (a separate low-privilege user with folder permissions, or a sandbox) closes that, and it is remaining work. Until then `verify` catches the git-visible part afterwards. The plugin's records (`<root>/.kimbiseo/`) are in the same class: a run that writes `../.kimbiseo/...` could edit its own snapshot or landing state. The live `machines.json` still maps runs to `workspace-git-worktree` with its root inside the source; switching it is a configuration change outside this unit. `provider-codex` and `provider-gemini` load no hook; they get the same workspace boundary. Git LFS repositories need their `filter.lfs` keys in the run's configuration (not copied). Remaining, P3: a process the run leaves behind is not stopped before the landing (the commit is fixed first, so it cannot swap it); no check refuses file-write tools outside the clone (a hook for that is a possible later layer).

### M5R. Report storage interface

Goal:
- Reports and results are kept behind one storage contract, so a local Markdown folder, an Obsidian vault or another store can hold them. A task refers to a stored report only through its `artifacts` row (kind `report`, `path` = `report:<store>/<id>`); the `artifacts` collection stays the only place that links a task to a report. After cutover.

Review and integration units:

R1a. Report store contract
- Goal: one contract that every report store implements.
- Deliverables: the `reportstore` slot and its manifest zod; the contract (write, read, list, link, delete by tombstone; versioned metadata: task id, created, tags, content hash); the URI form `report:<store>/<id>`; the contract test bundle; a memory fake.
- Success definition: the bundle passes for the memory fake; writing the same report twice with the same key creates one version; the contract has no task field (the link is an `artifacts` row).

R1b. Local Markdown plugin and commands
- Goal: reports are written and read as Markdown files.
- Deliverables: `reportstore-markdown` (a folder of Markdown files with a front-matter block, atomic writes) and `kim report write|show|list`; `kim report link` registers an `artifacts` row of kind `report`; the files that MG2 copied under `<home>/reports/` are readable through the store.
- Success definition: the bundle passes for the plugin; `kim report show` resolves a task's report artifacts; no report body is stored in the ledger (test).

R2. Obsidian plugin
- Goal: the same contract over an Obsidian vault.
- Deliverables: `reportstore-obsidian` with two modes, a plain vault folder (files and links) and the local REST API of the app (address and key by reference); notes carry the same metadata as front matter; links are wiki links.
- Success definition: the same contract bundle passes in both modes (the REST mode against a fake server); the key never appears in an event or a file; if the app is not running, the folder mode still works.

Depends on: M0 (registry), M1 (`artifacts`). Starts after MG5.

### M5X. Import and export plugins

Goal:
- After the one-way importer of MG has proven itself, moving work between systems becomes one generic interface with plugins on both ends: a plugin can read tasks and reports from a source and write them into KimBiseo (import), or write KimBiseo data out (export). Concrete legacy readers stay private adapters; only generic file-based plugins are public. Starts after MG5.

Review and integration units:

E1a. Import and export contracts
- Goal: the two contracts and their report types are fixed.
- Deliverables: the `importer` and `exporter` slots and manifests; the contracts (list, read, map, write, dry-run report, idempotent re-run, id mapping table keyed by source and source id), built on `ledger.importTask` and the `portable-task` schema of MG1 and MG2; the contract test bundle and a memory fake.
- Success definition: the bundle passes for the fake; the dry-run report lists counts per kind, unmapped fields and conflicts; a second run writes nothing.

E1b. Portable JSON plugin
- Goal: KimBiseo's own data can be exported and imported back (backup and portability).
- Deliverables: `portable-json`, an exporter and importer of tasks, threads, artifacts and events as JSON plus Markdown reports; `kim export --plugin <id>` and `kim import --plugin <id> [--dry-run]`.
- Success definition: a round trip (export, then import into an empty ledger) gives the same tasks, states, threads and artifacts; the dry run writes nothing.

Depends on: MG1 and MG2 (E1a), E1a (E1b). Parallel: R1a, R1b.

### AU. Auditor

Goal:
- The core observes itself: the resource manager, the dispatcher and the session manager write structured events (U1a to U1c and U2), a scheduled pass analyzes them with code detectors, and what it finds becomes improvement proposals that the user approves. Nothing is applied automatically. The module id is `auditor`, the CLI is `kim audit`, and the persona is a colleague behind the KimBiseo front desk: its reports reach the user through KimBiseo and are signed with its display name, which is a value in the persona data (the default is set there, not in code). The `trace` log stays the one event stream; the auditor keeps only the finding lifecycle and the user's decision. After cutover, except D0a, U1a and U1b (on the critical path, above).

Review and integration units (each one deliverable and one boundary, in this order):

D0b. Rest of the design in the core docs (D0a is done)
- Goal: the whole auditor design is part of the core documents.
- Deliverables: a new core section (the auditor), additions to the trace event names, the settings file `auditor.json`, the health signal `auditor.detect_p95`, the judgment site J4 and the front-desk rule, the `supervisor` pack row, and this roadmap.
- Success definition: review agrees that the documents contain no contradiction with the existing sections. Docs only. D0a, the event part, has already merged before U1a.

U2. Resource manager emission
- Goal: the resource module records what a bottleneck analysis needs.
- Deliverables: `blocked` (`rank`, `headLeaseId`, `headReason`), `first_use`, `idle`, `released` (`heldMs`, `usedMs`, `leftovers`), `request.withdrawn`, `machine.state`; identical repeated holds collapse to one row plus the changes.
- Success definition: each new field is present in golden tests; a repeated identical hold writes one row. Starts with M7 (migrated tasks use no resources).

U3. Auditor core with one detector
- Goal: the finding lifecycle works end to end with one detector.
- Deliverables: `packages/core/auditor` (findings collection and transition table, one test per row; `auditor.json` loading; the periodic pass with deferral when the server's own load is red; `kim audit list|show|accept|reject|reopen`; a code-template proposal) and the `round-drift` detector only. Acceptance creates exactly one ordinary task with a deterministic command id.
- Success definition: replaying a recorded slow-round fixture opens a finding at the second pass; accepting twice creates one task; clearing and suppression follow the table.

U4. Detector slot
- Goal: detectors are plugins.
- Deliverables: the `detector` slot, its manifest zod, `conformance/detector`, `detector-core` as a default plugin, moving `round-drift` into it.
- Success definition: a fixture detector in a drop-in folder runs with no core change; a non-deterministic detector fails conformance.

U5. Resource detectors
- Goal: the resource bottleneck patterns are found.
- Deliverables: `queue-wait`, `idle-grant`, `hold-duration`, `head-of-line`, `idle-capacity`, `broad-block` in `detector-core`.
- Success definition: each field case that the detector names, replayed as a fixture, is flagged within its flag time. After U2 and U4.

U6. Session and server detectors
- Goal: request churn, leftovers, reachability and load patterns are found.
- Deliverables: `request-churn`, `release-leftover`, `machine-reachability`, `restart-loop`, `self-load`, `guard-identity`, `repeated-ask` in `detector-core`.
- Success definition: each pattern replayed as a fixture is flagged. After U4.

U7. Auditor persona and judgment site J4
- Goal: the proposal text is written by the colleague persona through KimBiseo.
- Deliverables: the `auditor` persona data, `persona.json` version 2, the signed relay through KimBiseo, `kim staff`, site J4 and its validation (every cited evidence id must be in the input), layer 3 keys.
- Success definition: without packs, J4 drafts a valid proposal; an invalid draft falls back to the template after two tries; the start context stays within the `judgment` budget. With M6.1.

U8. Verification
- Goal: a change is measured after it is made.
- Deliverables: `accepted → verifying → verified|regressed`, consuming ledger events, `kim audit report`.
- Success definition: a fixture where the metric improves after the task is done ends `verified`; one where it does not ends `regressed` and reopens with attempt 2. After U3.

U9. Notification and example pack
- Goal: proposals reach the user through channels and can be answered there.
- Deliverables: proposal batches through `notify`, accept and reject buttons, the `ops-tuning` example pack.
- Success definition: from an empty settings folder, `kim pack add ops-tuning` and a values file change a threshold and add a detector. With M6.3 and M6.5.

Open questions for the user (from the design): whether an accepted proposal of kind `setting` or `instruction` may be carried out by KimBiseo itself or must wait for the user; and whether event evidence (resource names, task titles) may go to the model provider as is or only as ids and numbers.

Depends on: U1a and U1b (emission), M4 (dispatcher), M6 for U7 and U9. U3 to U6 can run in parallel with M6 and M7 after cutover.

### M5D. Dashboards

Goal:
- The core has dashboards: interactive web pages over stored data, where filtering and sorting are the main actions. The core provides one generic viewer with data-driven components; what a dashboard shows and how its data is gathered is defined outside the core (a pack or the settings files). Producers output structured data, never rendered pages. After cutover; the first migrated task does not need it.

Design note:
- A producer outputs a data snapshot: rows with a typed column schema (`string`, `number`, `time`, `bool`, `enum`), plus a view spec (default sort, default filters, visible columns, chart type). It does not output HTML or Markdown. The viewer renders any snapshot with the same components: a table with column filter, sort and text search, basic charts (bar, line, pie), and view state encoded in the URL so a filtered view can be linked.
- The snapshot file is stored and a dashboard row in `artifacts` (kind `dashboard`, a new value of `ArtifactKind`) points to it. No second store. A dashboard belongs to no task: for this kind `taskId` is null (the column becomes nullable, with a core-schema row and an invariant note: only kind `dashboard` may have a null `taskId`).
- Retention is the row key, not data inside `meta`: the artifact `id` is `dashboard:<name>:<period>`, where `<period>` is `latest` (one row, replaced), `YYYY-MM-DD` (daily) or `YYYY-MM` (monthly). A write is an upsert on that id by a ledger command of its own (`putDashboard`) with a transition row, because `registerArtifact` is append-only. The latest daily or monthly snapshot is the maximum period key (derived, never stored twice).
- Retention modes apply to the data snapshots, and the viewer switches between the snapshots of one dashboard.

Review and integration units (each one deliverable and one boundary, in this order):

DB1a. Dashboard contract
- Goal: the data, view spec and row key are fixed in the shared contract.
- Deliverables: in `contracts`: the snapshot schema (typed columns, rows, view spec) with golden samples, the `dashboard` artifact kind with nullable `taskId` for that kind only, the id rule `dashboard:<name>:<period>`, the retention modes, the `putDashboard` request and response, and the core-schema rows.
- Success definition: golden samples validate; a row with a wrong column type, an unknown chart type or a period key that does not match the retention mode is refused with the field named; existing artifact contract tests still pass.

DB1b. Storage, retention and CLI
- Goal: a snapshot can be written, kept by its retention mode and read.
- Deliverables: the `putDashboard` handler (upsert on the id, one transition row, an `artifacts` row that holds the path to the snapshot file), and `kim dashboard list|show <name> [--period <key>]` (`show` prints the table in the default view) with `--json`.
- Success definition: writing the same period twice leaves one row; a new day or month adds a row and never touches an older one; `latest` leaves one row; `kim dashboard list` shows name, retention, period count and last update; no snapshot body is stored in the ledger (the row holds the path); a write to the same id with the same commandId changes nothing.

DB2. Web viewer
- Goal: a user opens a dashboard in the web app and filters, sorts and searches it.
- Deliverables: in `apps/web` (M8): a dashboard list with fast navigation by name, the generic viewer (table with column filter, sort and search; bar, line and pie charts), the default view from the view spec, URL-encoded view state, and snapshot switching.
- Success definition: a sample snapshot renders with its default sort and filters; changing a filter or a sort changes the URL and a copy of that URL opens the same view; switching to another period shows that snapshot; every value on screen comes from the snapshot file (no separate storage); screen path p95 ≤ 300 ms.

DB3. Scheduled producer
- Goal: a dashboard is refreshed on a schedule by code or by an instruction defined outside the core.
- Deliverables: a dashboard definition file (name, schedule, producer, retention) in the settings folder or in a pack (the pack manifest gains a `dashboards` list); the producer is either a `command` run that prints a snapshot (the pack permission check of M4 applies) or an instruction for a worker run that must return a snapshot; the definition creates a periodic job in the existing `schedules` path; the result is validated against the snapshot schema and written through DB1b; a failed or invalid producer keeps the previous content and records a failure event.
- Success definition: with a fake command producer and a fake provider, a definition makes the dashboard appear at the next scheduled time and refresh at each run; an output that is not a valid snapshot leaves the last good content and one failure event; removing the pack stops the schedule and leaves the stored rows; a definition with an unknown producer kind is refused at load with the file and field named.

DB4. Example dashboard pack
- Goal: one real dashboard proves the path from event stream to page.
- Deliverables: the public example pack `ops-dashboard`: a command producer that reads `trace` and `health` (the window events of U1b) and writes a snapshot with round time, queue age and run failure rate per window, and the open findings of the auditor when AU exists; retention `daily`.
- Success definition: from an empty settings folder, `kim pack add ops-dashboard` shows the dashboard in the viewer at the next schedule, and the table can be sorted and filtered; the content is derived from `trace` only (test: no separate store); with AU absent the findings part is omitted without an error.

Depends on: M4 (schedules, packs), M1 (`artifacts`); DB2 on M8 (the web app); DB4 on U1b. The report-store URI of M5R is used for the snapshot path when it exists (files first). Parallel: M5R, AU.

### RS. Resource spec gaps (design only)

Goal:
- Close the gaps between the resource design (core 4.6, core-schema 5.5, `resource.ts`, `grant.ts`) and what a busy day of field use needed. The cases and requirements are in [resource-cases.md](resource-cases.md) (17 cases, requirements R1 to R25, and a gap table). The deliverable of each unit is a design document, plus the changes to schemas and the transition table that the design needs. No code. After cutover, except the decisions that grants need (RS1, RS2, RS3 Q12, RS4), which are taken in RG1a before cutover; no gap blocks running the first migrated task.

Each unit answers the design questions below. A question is closed when the document states the decision, the schema or table change and a test case that would prove it.

RS1. Request life cycle and queue
- Q1. Amend and re-queue: which request fields may change in place (scope, reference, need list) while keeping id and queue position; what the immediate reply carries (wait reason, rank, next re-evaluation time). Success: the transition table has `amend` and `requeue` rows with guards; no cancel-and-resend is needed for a scope change.
- Q2. Head-of-line policy: `waitingAhead` refuses with `queue` (`grant.ts`, core-schema 5.5), so a held head blocks everything behind it. Decide the order policy (skip unrunnable, per-resource order, aging) and which hold reasons may block followers. Success: a table of hold reasons marked blocking or non-blocking; a test case where an unrunnable head does not delay a runnable request on a different resource.
- Q3. Single owner of request state: the resource module alone owns request identity and life cycle, admission never depends on another store, a mirror is derived and never a gate; a waiter subscribes to its own request and is notified at close, abort and expiry. Success: the doc names every consumer of request state and states that none is a gate.
- Q4. Typed vocabulary: a request declares only resources and modes; the reply lists the resources and conflicts that apply; guidance on resource granularity (`exclusiveWith`) and a default service-resource template. Success: free text never enters a decision.
- Q5. Preconditions: fixable preconditions (a workspace revision behind head) move into a prepare step inside the lease; requests may carry a moving reference (`head`); on a failed check the options are sync inside the lease or pin to the current revision. Success: the transition table shows the prepare step and the two options.

RS2. Admission and capacity
- Q6. Concurrency model per resource: capacity as a count; shared versus exclusive; whether readers and writers are limited separately. Success: the schema states `capacity`, `sharedMax` and `writers` semantics with examples.
- Q7. Application resources: whether several instances may run on one machine; one resource with capacity N versus one resource per instance; the binding of a holder to an instance (process id and start time). Success: one model is chosen and the other rejected with the reason; an example of an editor with a maximum of two instances.
- Q8. Per-machine limits: memory per instance, maximum instances, admission against measured free memory and disk by what the request will use; read-only requests pass; cleanup candidates from an allow list or reroute. Success: the request declares its expected use; the admission function is pure and listed with its inputs.
- Q9. Observation failure: `grant.ts` counts a failed observation as available. Decide fail-open versus `unknown` per resource kind, and what `unknown` does to admission. Success: a table per kind; `unknown` is never read as `busy` or as `available` without a stated rule.

RS3. Approvals, time windows and preemption
- Q10. One structured approval record (who, scope, target, validity window, link to the original words, source channel), produced by any channel and read by the decision code only; automatic expiry. Success: the schema and the rule that no decision reads free text.
- Q11. Time windows: when a machine may be used (for example reserved for its owner by day), pre-approved overrides, and how an approval changes a window without a config edit. Success: a window table and an override example.
- Q12. Preemption: whether an urgent request may displace a running lease and how (notice, grace, checkpoint). Success: a decision (allowed or not) and, if allowed, the transition rows.

RS4. Holders, reclaim and release
- Q13. Holder and actor: the owning task versus a list of acting workers or sub-agents; registration of an actor; guards that decide on process-ownership evidence, not on command text; which session kinds cannot be closed remotely, reported at lease time. Success: `LeaseRef` has an owner and an actor list; a sub-agent closing its own editor passes.
- Q14. Idle-lease reclaim: a lease that was granted and started but is never used; the signal that means "in use"; the deadline for first use; safe conditions for automatic reclaim. Success: a reclaim row in the transition table with its guard and the signal.
- Q15. Release: coupled to process exit (a surviving process keeps the lock); a leftover check (processes, workspace changes); cleanup of side effects (temporary files, open changes); the owner of cleanup before the next grant. Success: the `return` row has a leftover check and a follow-up state.
- Q16. Post-grant review values: use, delay and disagreement from source values. Success: the field list.

RS5. Machine state and scheduler load
- Q17. Machine state: available, busy, asleep, unreachable; wake on demand as a prepare step (including wake-on-network); reachability after wake; reroute when waking fails. Success: a state table with transitions and a reroute rule.
- Q18. Machine registration: a command and its fields (identity, capacity, windows, wake settings) and a health check. Success: the command and the settings file schema.
- Q19. Scheduler self-load budget: cycle time, CPU, headless session count and token rate as budgeted resources; at the cap, no new work is accepted; a watchdog that reaches its restart cap alerts a human; a repeated identical hold is recorded only on change. Success: a budget table and an alert row.
- Q20. Per-process liveness from the process's own signal; no signal means unknown. Success: each resource plugin declares its signal or `none`.
- Q21. "Cannot decide" holds: a deadline and a post-deadline action; requests supply the facts the code needs as attributes. Success: every hold reason has a deadline and an action.

Depends on: M7 design (core 4.6, core-schema 5.5). Parallel: everything else.

### WK. Task wake-up (#1970)

Goal:
- "Look at this again tomorrow" is kept by KimBiseo, not by a person: a task carries a wake time (once) or an interval (repeating), and at that time it becomes work again. The wake is stored in the ledger, so it survives a server restart.

Decision: a new nullable field on the task and two ledger events; the dispatcher's `schedules` are not reused.
- `schedules` make a **new task from a template** on a clock (pack data, not ledger state). A wake must act on **this task, with its thread and result**, also when it is `done`. A wait of kind `time` cannot hold a `done` task and has no repeat. A new task state is not needed: the task keeps the state it has, and the wake is a property of it (the rule "more state is more values or fields of the one source, not a second place").

Schema (`tasks`, one source of truth; the web page and `kim ls` only read it):

| Field | Type | Range | Meaning |
|---|---|---|---|
| `wakeAt` | timestamp, nullable, indexed | any future time when set | the next wake; null means no wake |
| `wakeEverySec` | int, nullable | 300 to 31536000 (5 minutes to 365 days), in seconds | repeat interval; null means once |
| `wakeNote` | text, nullable | at most 500 characters | why; copied to the next step and the thread at each wake |

A repeating wake always has `wakeAt` (the next time); `setWake` with only an interval starts the first wake one interval from now. Schema version of `ledger` 8; old rows read as null.

Transitions (the rows are V26 and V27 of core-schema; both keep `rev`, like V24; both are decided by code from the stored row):

| Row | Event | When | Who | Conditions | Result |
|---|---|---|---|---|---|
| V26 set | `set-wake` | `kim wake <id> --at/--in/--every [--note]` or `--clear` | any caller of the user class (owner, coordinator, session, declared) and a judgment run: a wake only says when to look again and `--clear` undoes it, so there is no owner check; the dispatcher acts only through V27 | any state; `wakeAt` is later than now (else `wake-in-past`); `everySec` in range (else `evidence-invalid:everySec`); an interval without a time means now + interval | the three fields are set or all cleared; one thread `note` (`wake <time>[ every <interval>]: <note>` or `wake cleared`), event `task.wake.changed` |
| V27 fire | `wake` | the dispatcher round finds `wakeAt <= now` | dispatcher only | task is not `running` (else `running-task`; it is tried again each round, so a wake never fires inside a run); `wakeAt` still equals the value in the evidence (a change in between wins) | by state, below; then the next wake or clear, in the same transaction |

V27 by state (one transaction, one thread `system` entry `woken: <note>`):

| State | Change |
|---|---|
| `done` | to `ready` like V18 (reopen), `nextStep` = `{kind: work, text: <note or "Woken on schedule">}` (always a work step, whatever step the closed task had) |
| `held` | as V16 (resume), then, when the result is `ready` and the task has no next step, the same work `nextStep` (an existing step is kept) |
| `backlog` | to `ready` through the specification gate of V2 (the gate's own patch and events apply); a refusal leaves `backlog`, writes the refusal in the entry, and the wake is still consumed (a repeating one moves to its next time) |
| `ready` | `nextStep` is set when it is empty, otherwise only the entry is written |
| `waiting` | only the entry is written; the wait and its question go on |

The portable task file does not carry the wake or the executor (they belong to this ledger, as the priority of an imported task does not leave it). After the change: `wakeEverySec` null: all three fields cleared. `wakeEverySec` set: `wakeAt` = the first `wakeAt + k * interval` (k at least 1) later than now (a long outage fires once, not once per missed slot, "catch up one"), `wakeNote` kept. A closed (`done`, V17) task keeps a repeating wake: it is reopened at each wake until the owner clears it. Reopening and `close` do not touch the fields.

The dispatcher reads due wakes with a new filter of `ledger.find` (`wakeDue: <time>`), at most 50 per round, in the first step of the round (`settle`, next to the waits); it adds no round step. A failure never stops the round. Command id `wake:<taskId>:<wakeAt>` makes a repeat harmless.

CLI first: `kim wake <id> (--at <time> | --in <n><m|h|d> | --every <n><m|h|d> [--at <first time>]) [--note <text>]`, `kim wake <id> --clear`, `kim wake <id>` (shows), and a `WAKE` column in `kim ls` and a `wake:` line in `kim show`. `--at` takes `2030-01-01T09:00` (local time of this machine) or a full ISO time. The web page shows the same fields and has no write path of its own.

Review and integration units:

WK1. Ledger: fields, V26, V27, `find` filter, contract and schema 8, golden fixture, tests for every row above (restart: a stored wake fires after a new ledger is created over the same storage).
WK2. Dispatcher round step and its trace events (`dispatcher.wake.fired`, `dispatcher.wake.refused`), tests with a fake clock including a long outage and a running task.
WK3. CLI (`kim wake`, `kim ls`, `kim show`) and the 1:1 read view in the web page (board card and opened task).

Success definition: a task set to wake in one minute is `done`, and after the minute and a round it is `ready` with the note as its next step; the same after a stop and start of the server in between; a repeating wake is `ready` again at each interval and is cleared by `--clear`; no wake fires while the task runs.

Depends on: M4. Parallel: the dual-execution units.

### M6. Wait engine, judgment, notification and chat

Goal:
- Work sent to KimBiseo finishes inside KimBiseo through waits, judgment and notification. Waits are released by code, and the assistant works only through judgment runs.

Deliverables:
- The full wait engine (core 5.2), judgment batches and the daily cap
- The `notify` package (events → channels), the `channel` slot zod schema (core 4.12), the default `channel-webhook` (`send-only`) and the default `channel-telegram` (`conversation`; chat ids and so on are user values)
- `--notify <channel-id>` on the entrances that create a task: a per-task notification channel (completion, question, failure) chosen from the channels registered in `channels/*.json`, webhooks included. The CLI takes no arbitrary callback URL
- The chat entrance `kim chat` (owned by CH2a; entries without a task go to `inbox`, entries on a task go to `thread`), turning entries from channel plugins into events, the supervisor judgment run (`health.level_changed` → judgment → improvement task `create`), and the health signal `ledger.inbox_age` (owned by CH2b-2)
- Core extensions (core 4.15): the `Channel` interface (capability `mode` `send-only` and `conversation`, inbound entries, sending replies, button answers), project `onDone` and `onResult` follow-up tasks, the `secrets` slot with `secrets-env`, and an adapter secret resolver
- Packs (packs.md): the full `secretary` (judgment prompts, notification rules), `supervisor`, `reports`, `roadmap`, `instruction-care` (instruction review, dreaming), `knowledge-harvest`, `usage-collectors`, and the bundle pack `secretary-kit`
- The built-in persona and the judgment slot (core 4.17): the `kimbiseo` persona data (identity, common rules, site prompts J1 to J3), `persona.json` (layer 1), overriding site prompts by packs (layer 3), the `judgment` slot and the default `judgment-llm`, pack roles (`provides.roles`) and binding a role to a channel

Success definition:
- For 7 days, all work sent to KimBiseo (created directly plus through tracker plugins) runs to the end in KimBiseo.
- Zero double executions are kept for 7 days.
- Zero cases of `tracker.sync_lag` staying red for more than an hour.
- The share of waits that resolved without user action after escalation was measured, and the `escalateAfter` multiple was adjusted (core 5.2).
- The share of non-`judgment` waits released by code is ≥ 90%.
- The assistant's LLM turns per day ≤ 300.
- The acceptance scenarios for human questions and answers and for notification pass.
- A Telegram reply enters the thread of the corresponding task, and a button enters as a V14 answer. Entries from senders that are not allowed are discarded. A follow-up task is created exactly once per completion.
- From an empty settings folder, `kim pack add secretary-kit` and a values file alone make morning reports, supervisor checks and Telegram notifications work.
- Without packs, J1 to J3 run with the built-in persona. The name and tone in `persona.json` appear in the judgment run prompt, and if two packs override the same site prompt the later pack wins and `server.config.shadowed` is left. The start context of a judgment run is at or below the `judgment` `startBudget` (16K) (measured).

Units CH1a to CH3 of the migration path already deliver the minimum of 6.1 (the `judgment` slot, `judgment-llm`, the persona with J1 and J2) and of 6.4 (`kim chat` and the minimal web page, the inbox and thread entrance, `ledger.inbox_age`); the units below then add the rest. Review and integration units of M6 (each is reviewed and merged on its own, in this order). 6.1 comes first because the judgment batches of 6.2 take the `judgment` slot and the resolved persona (core-extensions 4.17):

| Unit | Deliverables | Success items it proves |
|---|---|---|
| 6.1 Persona and judgment slot (the rest) | `persona.json`, pack site-prompt overrides, pack roles (the `judgment` slot, `judgment-llm` and the built-in persona with J1 and J2 are owned by CH1a and CH1b) | J1 to J3 without packs; the name and tone in `persona.json` appear in the prompt; later pack wins with `server.config.shadowed`; start context ≤ `startBudget` |
| 6.2 Wait engine | the full wait engine and the J3 judgment batch (the J1 and J2 batch and its daily cap are owned by CH2b-2) | wait release and escalation follow core 5.2 in tests |
| 6.3 Channels and notification | the `Channel` interface, `notify`, the `channel` slot, `channel-webhook`, `channel-telegram`, the per-task `--notify` choice, the `secrets` slot with `secrets-env`, the adapter secret resolver | notification scenarios; disallowed senders discarded |
| 6.4 Chat entrance and follow-ups (the rest) | channel entries as events, `onDone` / `onResult`, binding a role to a channel, the supervisor judgment run (`kim chat`, the V14 answers on the page and `ledger.inbox_age` are owned by CH2a, CH2b-2 and CH3) | replies enter the task thread; one follow-up task per completion; human question and answer scenarios |
| 6.5 Packs | the full `secretary`, `supervisor`, `reports`, `roadmap`, `instruction-care`, `knowledge-harvest`, `usage-collectors`, `secretary-kit` | empty settings folder + `kim pack add secretary-kit` + values file works |

6.1 status: done. `persona.json` (name, tone, appended instruction files, `recentCount`) is layer 1; a pack's `provides.persona` (name, tone, instruction files), `provides.judgmentPrompts.<site>` and `provides.roles` are layer 3; the config loader resolves them (`resolvePersonaLayers`), lists every losing value as `server.config.shadowed` and every refused role as `server.config.invalid`, and the dispatcher builds each site's persona from the result. Proven: the name and tone and a pack site prompt reach the prompt while the rules and allowed actions stay the core's; later pack wins; the start context of an inbox run is within the 16K budget. Left to the units that use them: J3 (the `wait` site prompt) comes with 6.2, and pack roles are loaded and checked here (ops within the site set, a channel role on `inbox`, a prompt file inside the pack; `kim pack test` makes the same check) but started by 6.4 (schedules, events, bound channels), which also checks that a role's `profile` and `wake.schedule` name something that exists. The 16K measurement covers the built-in persona; pack and settings additions over about 4K tokens (measured as the rest of the code measures, `estimateTokens`) are reported as a configuration warning (fail-open): the host logs every configuration warning as `server.config.warning` and prints it at start. Remaining P3: when `recentCount` is set both in `persona.json` and in `kimbiseo.json`, the shadowed entry labels the losing value `over: core` although it is a user setting.

6.2 status: done. The dispatcher's wait step (`waits.ts`, steps 1 and 2 of core-schema 5.6) reads the open waits once per `scanMs` (default 5 seconds) inside the `settle` step of the round and decides each by code: `time` (`at` reached), `task` (the task's `blockedBy`, all or any `done`), `lease` (every lease `granted`, read through the resources module), `file` (an absolute local path, never a network or device path, whose modification time is not older than `after`; a look at the disk that takes over 2 seconds counts as undecided) and `composite` (all or any of its parts). A met wait is released with `wait-met` (V12, V12h for a held task); a wait whose `until` came goes to `wait-expired`, where the ledger applies the stored policy (V13r recheck to `escalateAfter`, V13e user question, V13f fail). A wait the code cannot decide (`external`, a lease that cannot be read, a relative file path) is traced once (`dispatcher.wait.undecided`) and only rechecks at `until`, so it reaches the user at `escalateAfter`. The judgment batch has the wait site J3: a `judgment` wait queued by the ledger (`wait.judgment-queued`) wakes one run with the built-in `wait` site prompt and the one op `resolve-judgment` (`met`, `extend`, `escalate`), after the user sites J1 and J2 and before J4, with its own interval `judgment.waitMinGapMin` (default 10 minutes) and its own cap `judgment.waitDailyMax` (`judgmentDailyMax`, a code default of 48 a day, counted apart from the user sites' `dailyMax`; a J3 entry held back by them does not hold back J4); one decision per queueing (a `judgment_cursor` row `wait:<waitId>`), and the attempts, backoff and outage rules of J1 and J2. The host runs the ledger with `exhaustion: judgment`, so a task that used its retries goes to a judgment wait (V11) instead of being held (the first-slice exception is gone). Deviations and limits: the open waits are read whole (at most 1000, in the ledger's order) instead of following an event cursor, because that read is already one index lookup; an `external` wait is never released by code until the `signal(source, key, version)` path is built (an adapter does not have it yet); J3 reads the task and its last 10 thread entries, not the `trace`. Remaining P3 (review): follow the 5.6 event cursor and an index on due waits instead of the whole read; keep the J3 event scan position in a cursor row and prune handled `wait:<id>` rows (a restart rereads the ledger events); a test of J3 across a restart; an `extend` verdict given while the queueing already moved `until` to `escalateAfter` escalates up to one span early (ledger `resolve-judgment`); with no judgment engine a task that used its retries waits until `escalateAfter` (24 hours) before the user is asked.

6.3 status: first half (6.3a) done. The `channel` slot (`packages/contracts/src/channel.ts`: a channel kit opens one channel per `channels/<id>.json` with the secret resolver; a channel is `send-only` or `conversation`) and the `secrets` slot (`secrets-env`, the default: a secret name is an environment variable name; the host gives it the host's environment) are loaded by the registry and have conformance suites. `channel-webhook` posts each notification as JSON (`dedupeKey`, `text`, `taskId`, `askId`, `options`) to an https address (http only for this machine), redirects refused, 10 seconds per post; the address and each header are secret references (a plain address only for this machine). The notify module (`packages/core/notify`) follows the ledger events from the end of the log at its first start, tells `done`, `result`, `question` and `failed` (the user's own transitions never), at least once per event and channel (a `notify_deliveries` row `<seq>:<channelId>` whose id is the `dedupeKey`; three attempts with backoff; channels side by side, at most 15 seconds of sending per tick), to each channel whose `events` name the kind and to the channel a task chose (`setTaskChannel`); the notifier runs beside the dispatcher rounds, one tick at a time, so a slow channel never holds a round; an entry from a conversation channel is discarded unless its sender is in `allowFrom`, a pressed option the question offered answers it (V14 with `{choice}`), a reply goes to the task thread and anything else to the inbox. A channel that cannot open is left out with a warning; the server still starts. While any enabled channel file has `events` (even one that cannot open), the M18 stop-gap (`notify.json`) does not run and a `server.notify.stopgap_off` warning says so (step 1 of `notify-migration.md`). Not done yet (6.3b): `channel-telegram`, the `--notify <channel>` choice on the task-creating entrances, the notify trace names, and the adapter secret resolver. Open P3s: `notify_deliveries` rows are never pruned; when every channel file loses its `events`, the stop-gap resumes from its own old position and may tell events the module already told.

The channel file, `channels/<id>.json` (the id is lowercase letters, digits and dashes):

```json
{ "plugin": "channel-webhook", "events": ["done", "question", "failed"], "allowFrom": [], "enabled": true,
  "options": { "url": { "env": "KIM_HOOK_URL" }, "headers": { "authorization": { "env": "KIM_HOOK_TOKEN" } } } }
```

A secret is always a reference `{"env": "NAME"}`; a plain string under a secret-looking key is a configuration problem.

After 6.5, and outside any unit's merge, the operation items are checked unchanged: 7 days of all work running to the end in KimBiseo, 7 days of zero double executions, zero cases of `tracker.sync_lag` red for more than an hour, the `escalateAfter` measurement and adjustment, ≥ 90% of non-`judgment` waits released by code, and assistant LLM turns ≤ 300 per day.

Depends on: M5. Parallel: M9.

### M7. Resources

Goal:
- Move lease authority for machines and editors to KimBiseo, machine by machine. For the migration the part that grants need is done first (RG1a to RG1e) and the legacy system's grants are imported and stopped; the machine-by-machine path with an existing system that keeps requesting leases is the generic option for other adopters, not the path of this project.

Deliverables:
- `resources` (core 5.5)
- The `resource` slot zod schema (core 4.12)
- The remote runner `apps/runner` (core section 9): receiving run assignments, local liveness decisions, reporting receipts, heartbeats and results
- The resource plugin contract and `resource-process` (one-line registration in `resources.d/*.json`, existence only). The adapter registers machines and editors only by registration (core 4.6)
- The minimal release directive: from `requested`, `done` when `observe` sees it gone, and if nobody handles it, `expired → escalated` (a user question) after `ackBy`. The system does not kill processes. The `acked` and `failed` report APIs are M10
- Attribution of remote runs, and the health signal `resources.lease_overrun`
- An adapter connection that passes grant requests from an existing system to KimBiseo lease requests (generic option; for this project RG1e imports the grants and stops the legacy system instead)
- Core extensions (core 4.15): `observe.available` and `busyReason`, machine placement and lease binding `bind`, `workspace-p4` of the pack `p4` and its general submission-scope policy (path classification values are private), version-control change-list state `external` signals, and `health.signal` with machine memory and disk metrics
- Packs (packs.md): `desktop-editor`, `p4`, `desktop-presence`, `machine-health`, and the public pack `ci-routing` (CI and test results → tasks; address and job names are values)

Success definition:
- On a switched machine, for 7 days machine grants happen only as KimBiseo leases (requests from the existing system included).
- Reclaim of a lease that was not started and reclaim on expiry work in tests and in measurement.
- Zero forced terminations of the processes of user-protected resources.
- Adding a new process resource with one line shows its existence with no code change.
- A release directive that nobody handled turns into a user question after `ackBy`, and there are zero directives that stay in `requested` forever.
- The acceptance scenarios for the resource and machine category pass.
- While the user is using the PC (`available=false`), no lease on that PC's resources is granted. The context of a run that received an editor lease contains that editor's connection information. A submission outside the allowed scope is blocked by the policy plugin.

Depends on: packages M1, connection M4. Parallel: M5, M6, M8.

### M8. Web front end (optional)

Goal:
- Show on a screen, over the same contracts, what `kim` already does (tasks, runs, questions, reports, viewing and answering roadmaps). It is syntactic sugar and everything still works without it (core NOD 25).

Deliverables:
- A placement with the optional `http` transport (`transport-http`) turned on
- `apps/web`: lists, task detail, answering questions, run state, token status, report list, roadmap view
- Web chat: the default `channel-web` (`conversation`, core 4.15.7). Entries go to `inbox` and `thread`, and replies go to the thread on the same screen
- Health tiles at the top of the first screen (overall and per-module level, moving from a signal's reason to an event query)
- Dashboards: the web app hosts the dashboard viewer of M5D (DB2): a list with fast navigation by name and period
- Connection to the adapter display settings
- The screen part of the migration of linked tasks (showing external links on linked tasks)

Success definition:
- Answering an open question on screen causes V14. Every action on screen is the same contract call as the `kim` command of the same name (zero screen-only functions).
- Every value on screen is derived from the ledger (no separate storage).
- Screen path p95 ≤ 300 ms.

Depends on: M4. Parallel: M5, M6, M7, M9.

### M9. Jira plugin and wider integration

Goal:
- Connect Jira issues to KimBiseo with the public `tracker-jira`, and let Jira issues also be handed over by chat assignment. Any existing system keeps running.

Deliverables:
- `tracker-jira` (public): an implementation of the standard interface (chat assignment, state mapping table, status and comment writes, answer commands, periodic polling), and a fake Jira contract test. If a gap is found, widen the interface
- Adapter Jira settings (address, account reference, whether to write), and a check that the same issue is not linked through both a private local-ledger plugin and `tracker-jira`
- Core extensions (core 4.15): `tracker` calls `policy` (`tracker.write`) just before an external write. In the adapter, a content-policy plugin for a company Jira (refusing traces of a personal system; masking by `rewrite`). A `deny`ed write skips only that field with `tracker.sync_lag` reason `policy-deny`, and `ask` holds (`policy-ask`) with a notification. The core has no write-ban or content rules
- Packs (packs.md): `jira` (mapping presets), and the public pack `content-policy` + private values (banned patterns)

Success definition:
- For 7 days, work handed over from Jira finishes in KimBiseo and the status and comments on the Jira side match the projection (in an environment where writes are turned on).
- Zero cases where the same external issue came in through two trackers, and zero unhandled `conflict` links.
- The assistant's (judgment run) LLM turns per day on the KimBiseo side ≤ 100.
- The acceptance scenarios for external integration, observation and supervision, and operations pass.
- A Jira write that contains a prohibited string is blocked by the policy plugin, and a `policy` event and an alert are left. In an environment without the policy plugin, the same write goes out unchanged.

Depends on: M5. Parallel: M6, M7, M8.

### M10. Hardening

Goal:
- Grow the minimal versions of the items above on the basis of operating records. Each item starts separately, beginning with the ones where operation revealed a gap.

Deliverables:
- Observation: `kim trace explain` (explaining reasons through event chains), screen dashboards, OpenTelemetry export
- Hook daemon: the `context` and `notify` kinds, connecting other provider plugins that declare `hooks`, HTTP hooks where providers support them, policy hot reload
- Resources: an external handler API for release directives, plugin `stop`, and the default `resource-app-editor` plugin
- Settings: re-reading while running, viewing the change history
- Backup: a remote copy (at a place the user chooses)
- Health score: trends (recomputation per period), burn-rate alerts against targets, per-project scores, threshold calibration reports
- Tracker: importing external precedence relations, exporting a KimBiseo task as a new external issue, a setting to redefine the field source of truth, a synchronization history screen
- Core extensions (core 4.15): collection-freshness `health.signal`, and automatic rollback of `kim service upgrade`
- Packs: git tag signature verification, the view declaration `views`, re-reading packs while running, and the remaining packs (`google-chat`, `obsidian`, `backup-extra`, `mail-sources`)

Success definition:
- For every item there is evidence that it solved at least one gap recorded during operation of M0 to M9.
- The success criteria of the minimal versions still pass unchanged (zero regressions).

Depends on: the minimal-version milestone of each item (observation and health score M4, hooks M5, tracker M5 and M9, resources M7, settings and backup M4).

## Token goals and measurement

| Metric | End of M6 | End of M9 |
|---|---|---|
| Assistant LLM turns per day (judgment runs) | ≤ 300 turns | ≤ 100 turns |
| First-turn input of a short-lived run | ≤ 15k | ≤ 10k |
| LLM turns for wait re-evaluation | 0 | 0 |
| Dispatcher round | p95 ≤ 2 seconds | p95 ≤ 2 seconds |

- The assistant turn target is measured on judgment runs on the KimBiseo side.
- Every run leaves one line in `usage`. The daily total and the per-profile first-turn input are computed from it (derived values).
- M2 profile measurement: run the same task three times per combination and measure the first-turn `input + cachedInput`. Also record the list of tools and MCP servers actually loaded and the actual model value of the result.
  - Columns of the measurement table: combination, first-turn input, loaded tools and MCP, **whether safety devices work** (test tasks that deliberately violate the hooks, forbidden commands and allowed models of the profile `guards`, to see that they are blocked), and the actual model.
  - A combination for which safety devices do not work is not adopted even if it uses fewer tokens.
  - `provider-claude`: default, `--system-prompt-file`, plus restricted settings sources, plus `--strict-mcp-config`, plus a tool restriction, and `--bare` (only when an API key exists, and only for profiles without a hook guard).
  - `provider-codex`: default, a dedicated `CODEX_HOME`.
  - `provider-gemini`: default, a changed context file name.
  - Measurement is done per default plugin. The results go into each plugin's profile interpretation and manifest, and not into core code.
