# Cutover checklist (unit MG5, draft)

The steps that switch from the legacy ledger to KimBiseo, in order. Each line is one item that can be checked, with the command that checks it and the result that counts as pass. The roadmap (MG5, W6) holds the goal, the gates and the decisions; this file is the list that is walked once on a **copy** (sections 0 to 8) and then once for real (section 9).

How to use it:
- `kimh` stands for `KIMBISEO_HOME=<home> kim`. `kim` has no `--home` option: the home comes from the environment variable, and without it `kim` writes to the default home, which is the real one. On the copy, `<home>` is the copy; in section 9 it is the real home.
- **Home guard (H):** before every step that writes, run these three checks in the same shell, and write the result in the walk log. (1) `echo "$KIMBISEO_HOME"` prints `<home>` and `echo "$KIMBISEO_CONFIG_DIR"` prints nothing (that variable moves the configuration away from the home, so a copy walk could write into the real storage). (2) `KIMBISEO_HOME=<home> kim config check` prints `configuration ok (<home>/config)`. (3) The storage location in `<home>/config` is a folder under `<home>`. Pass only when all three hold. A step that writes without this guard having passed is not valid.
- Every step writes one line in the walk log (section 11). A step passes only on its stated result. A failed step stops the walk; the fix goes to the owner, then the walk resumes at that step. Only steps marked `idempotent` are repeated; the others run once.
- `<adapter>` is the private adapter. Its commands are in its own runbook (not in this repository); this list names the step and the result it must give.
- Commands marked `(MG6)` exist once unit MG6 (selection of the finished tasks) has merged. The selection options are always the same triple: `SEL` = `--select --exceptions <exceptions-file> --references <references-file>`. `verify` must be run with the same `SEL` as the import; without `--select`, every skipped finished file is reported as a difference.

Open item (the walk cannot be completed for real until it is done):
- **O1, closed: the hand-back of work done on the new side.** `kim export --since <time> --out <folder>` writes the work since a time as portable task files (read only), and the legacy adapter's hand-back tool puts that folder back into the legacy ledger (dry run first; it writes only with `--apply`, through the legacy system's own write paths). It is walked on the copy in R10.6.

## 0. Preconditions (nothing is started before all pass)

| Id | Item | Verify | Pass |
|---|---|---|---|
| P0.1 | Units of the path are merged: U1b, CH2b-2, SP1b, SP1c, SP1d, CH3, RG1a to RG1f, MG6 (with decision row 0, `already-imported`) | `git log origin/main --oneline` names each unit; roadmap W1 to W5 list no remaining unit; `npx vitest run -c vitest.unit.config.ts apps/cli/test/import-select.test.ts` passes the `already-imported` case | all present |
| P0.2 | The merged tree is green | `npm run ci` on `origin/main` (integration level included: this is milestone end) | exit 0 |
| P0.3 | Public gate and boundaries | `npm run check` | `public gate ok` |
| P0.4 | The adapter can read the legacy ledger | `<adapter> export --dry-run` | exit 0, counts printed |
| P0.5 | A backup tool works: the backup restores into a **different** empty home | `kimh backup --to <backup-dir>`; then `KIMBISEO_HOME=<empty-test-home> kim restore --from <backup-dir>/kimbiseo-<time>` (the folder inside the one given to `backup --to`; the command prints it) and `KIMBISEO_HOME=<empty-test-home> kim config check` | the restored home passes `config check`; `<empty-test-home>` was empty before (restore refuses a state folder that is not empty) |
| P0.6 | The provider plugin loads (for the real-provider gate) | `kimh plugin test <id>` | pass |
| P0.7 | The copy home is a new empty folder and the real home is not in the shell | the home guard (H) | all three checks pass with the copy path |

## 1. Adapter prerequisites (what the private adapter must write)

The public side reads typed fields only; no text decides anything.

| Id | Item | Verify | Pass |
|---|---|---|---|
| A1.1 | `body.legacyClass` on each finished file: `idle-report`, `auto-alert`, `duplicate`, or absent | `kimh import select <dir> --json` (MG6): counts per `noise:<class>` | match the adapter's own count of those classes |
| A1.2 | `ref.legacyId` (or `ref.legacyIds`) on the thread entries of open tasks that name another legacy task | `kimh import select <dir> --json` (MG6): reason `referenced` appears | each named finished task decides `import` / `referenced` |
| A1.3 | The references file `{schema: "kimbiseo.import-references", version: 1, references: [{legacyId, by}]}` from the legacy roadmap | `kimh import select <dir> --references <file> --json` (MG6) | accepted, no unknown key |
| A1.4 | The exceptions file `{schema: "kimbiseo.import-exceptions", version: 1, include, exclude}` for the few tasks a person marks | `kimh import select <dir> --exceptions <file> --json` (MG6) | accepted; no key in both lists |
| A1.5 | The user's original instruction or decision is a thread entry of kind `decision`, by `user` | `kimh import select <dir> --json` (MG6): reason `user-decision` appears | a finished task with only a user decision decides `import` |
| A1.6 | Typed entry kinds (`decision`, `question`, `answer`, `result`, `comment`, `note`, `system`) and `importOutcome`, set from legacy fields, never from text | `kimh import dir <dir> SEL --dry-run --json` | no schema refusal; no unmapped field the adapter owns |
| A1.7 | SP1c draft fields on open tasks that have them: `body.purpose`, `body.detail`, `body.successDefinition` | `kimh import dir <dir> SEL --dry-run --json`; after the import, `kimh events` shows `spec.draft_imported` for those tasks | one draft per such open task, none for finished tasks, no question |
| A1.8 | Grants file `PortableGrantsV1` (held grants and the queue, in the old queue order) | `kimh import grants <file> --dry-run --json` | accepted; `orderDiffers` listed for each resource whose rule order differs |
| A1.9 | The adapter sets no `profile` (a file that declares one is refused) | `kimh import dir <dir> SEL --dry-run --json` | no `profile` refusal |
| A1.10 | The projects file `{schema: "kimbiseo.import-projects", version: 1, projects: [{id, title, status}]}` (`<dir>/meta/projects.json`) lists every project a task file names, with the status from the adapter's typed status map | `kimh import projects <dir>/meta/projects.json --tasks <dir> --dry-run --json` | accepted; `missing` is empty (every project a task file names is listed); `counts.create` = the adapter's project count on an empty home |

## 2. Export and dry run on the copy (idempotent)

| Id | Item | Verify | Pass |
|---|---|---|---|
| E2.1 | Export every legacy task to portable files | `<adapter> export --out <dir>` | file count = legacy task count |
| E2.2 | Selection dry run: candidates, decision and reason, counts add up, nothing written (MG6) | `kimh import select <dir> --exceptions <exceptions-file> --references <references-file> --json` | totals = open + kept + skipped |
| E2.2b | The owner confirms the candidate list of E2.2 before any real import | the owner's confirmation, logged with the list file | confirmed; no import step runs before this line is logged |
| E2.3a | Projects dry run, with the coverage check | `kimh import projects <dir>/meta/projects.json --tasks <dir> --dry-run --json` | no refusal; `missing` empty; `counts.create` recorded in the walk log; nothing written |
| E2.3 | Import dry run | `kimh import dir <dir> SEL --dry-run --json` | no refusal; open count = legacy open count |
| E2.4 | Grants import dry run | `kimh import grants <grants-file> --dry-run --json` | held and waiting counts = legacy active and queued counts |

## 3. First import on the copy

The home guard (H) passes before each write step.

| Id | Item | Verify | Pass |
|---|---|---|---|
| I3.0 | Projects first: `import dir` refuses a task whose project is missing | `kimh import projects <dir>/meta/projects.json --tasks <dir> --json`; run again | first run: `counts.create` as recorded in E2.3a; second run: zero created |
| I3.1 | Bulk import (open in full, selected finished as history). This is **the first import**: later "new" means created after it | `kimh import dir <dir> SEL --resume --json` | exit 0; counts as in E2.3 |
| I3.2 | A second run changes nothing (idempotent) | the same command | zero new, zero changed |
| I3.3 | Verification | `kimh import verify <dir> SEL --seed <seed> --json` | zero differences; skipped files not reported |
| I3.4 | Spot check by a person | the list printed by I3.3 | each sampled task matches the legacy task |
| I3.5 | **Copy only, never on the real home before the freeze:** one imported open task keeps progressing; the SP1d rule holds (a `ready` task runs with no gate call; a stale spec gap is reported) | `kimh show <task>`, `kimh run`, `kimh events` | the task runs from its imported state and run context. On the real home a run before the freeze would let the legacy system and KimBiseo both run the same task, and a task changed locally takes no later source state |
| I3.6 | Imported open tasks carry the draft and no question | `kimh events` filtered to `spec.draft_imported`; `kimh status` | as A1.7; no open `spec_gap` question comes from an import |
| I3.7 | Profiles recorded at the first import | `kimh import verify` uses the import record's profile | open tasks `full`, finished `history` |

## 4. Freeze rehearsal on a copy of the legacy ledger

The real freeze is S9.4. This section walks the same steps against a **copy** of the legacy ledger.

| Id | Item | Verify | Pass |
|---|---|---|---|
| F4.0 | The legacy copy is made **after** E2.1 and I3.1 (so the first export predates it) and its time is recorded | `<adapter> copy-ledger --to <legacy-copy>` | copy written; the time is later than E2.1 and I3.1 |
| F4.0b | The rehearsal changes are added to the copy, so that the delta has content: one new open task, one new entry on an imported open task, one imported open task finished, one new finished task | `<adapter> add-test-changes --target <legacy-copy>` | the adapter lists the four changes; they are the expected counts of D5.3 |
| F4.1 | The adapter is pointed at the legacy **copy**, not the real ledger | `<adapter> status --target` | prints the copy |
| F4.2 | Freeze the legacy copy | `<adapter> freeze` | exit 0 |
| F4.3 | A write to the frozen copy is refused | `<adapter> write-probe` (a write that must fail) | refused, nothing changed |
| F4.4 | The freeze point is recorded: freeze time, legacy task count, entry count and state counts at that time. The freeze time is taken **after** F4.0b, so that the rehearsal changes are before it and the hand-back of R10.3 starts from it | the walk log | recorded; these counts are the baseline of D5.3 |

## 5. Final delta import on the copy (once, after F4.4)

| Id | Item | Verify | Pass |
|---|---|---|---|
| D5.1 | Export again from the frozen legacy copy. The export happens after the freeze, so nothing written between the freeze and the export can be missing | `<adapter> export --out <dir2>` | file count = legacy count at F4.4 |
| D5.2 | **Before** the delta import: the tasks that were imported in full and finished before the freeze are listed, so that the selection cannot drop them (decision row 0 of MG6) | `kimh import select <dir2> --exceptions <exceptions-file> --references <references-file> --json` (MG6; `import select` has no `--select` option) | those tasks show `already-imported`; the count equals the adapter's count of tasks imported in full that finished since the first export |
| D5.2b | Projects added since the first export are created; a project that exists is never changed (a `differs` warning goes to the walk log for a person) | `kimh import projects <dir2>/meta/projects.json --tasks <dir2> --json` (dry run first with `--dry-run`, before the freeze window ends) | exit 0; `missing` empty; `counts.create` = projects new since the first export |
| D5.3 | The delta import appends only what is new since the first import, in three counts: new tasks, new entries on tasks that already exist, state changes on tasks that already exist; each task of D5.2 receives its new entries and its final state | `kimh import dir <dir2> SEL --resume --json`; `kimh show <task>` for each task of D5.2 | each of the three counts equals the adapter's own count of the same since the first export (`<adapter> delta-counts --since <first-export>`); each task of D5.2 shows its new entries and state; nothing else changed |
| D5.4 | A task keeps the profile of its import record (a task imported in full stays `full`) | `kimh import verify <dir2> SEL --json` | zero differences; no `full` task reduced |
| D5.5 | A second delta run changes nothing (idempotent) | the D5.3 command | zero new, zero changed |
| D5.6 | Verification of the whole result | `kimh import verify <dir2> SEL --seed <seed> --json` | zero differences under the rules of MG4 |
| D5.7 | Spot check by a person, and no new open `spec_gap` question from the delta | the list printed by D5.6; `kimh status` | each sampled task matches; no such question |

## 6. Resource grants on the copy (gate 2; RG1e freeze steps)

| Id | Item | Verify | Pass |
|---|---|---|---|
| G6.1 | Active and queued grants and the lock state are read **at the freeze point** and written as the grants file (repeated at the real freeze, S9.9) | `<adapter> export-grants --out <grants-file>` | file written, schemaVersion 1; its time is not before F4.4 |
| G6.2 | The import at the freeze | `kimh import grants <grants-file> --json` | each active grant held, each queued request queued |
| G6.3 | The imported queue order equals the order in the file; waiting requests are compared with the native queue | `kimh grant list --json`; compare with the `orderDiffers` ids of A1.8 | same order; each `orderDiffers` id reviewed by a person |
| G6.4 | Running the import twice changes nothing (idempotent) | the G6.2 command | zero new |
| G6.5 | A request in the legacy REQ form is answered with a GRANT by the adapter, from `requestStatus` | `<adapter> req-probe`, then `kimh grant status <request-id>` | granted; the adapter wrote the GRANT line |
| G6.6 | One request is granted and released by the resource manager (`grant wait` needs the server: start it as in C7.1 first) | `kimh server start`; `kimh grant request ...`, `kimh grant wait <request-id>`, `kimh grant release <request-id>` | granted, then released |
| G6.7 | An imported holder keeps its lease alive | `kimh grant heartbeat <request-id> --session <id>`, `kimh grant extend <request-id> --session <id> --eta <min>` | both accepted; a lease past `etaMin` with no sign of life is reclaimed after `inactiveMin` (unit M-2) |
| G6.8 | Machine and editor resources observe | `kimh health`; for each machine and editor resource file, `kimh plugin test <resource-plugin> --resource <resource-id>` (the generic probe does not fit the machine plugin's `match`) | no resource signal; pass |
| G6.9 | Nothing is left on the legacy system | `<adapter> grants-left` | zero active, zero queued |

## 7. Entrance gate on the copy (gate 1; chat and specification)

| Id | Item | Verify | Pass |
|---|---|---|---|
| C7.1 | The server runs on the copy | `kimh server start`; `kimh health` | started, no red signal |
| C7.2 | With a scripted judgment plugin: "read X" creates one task with no question | `kimh chat "read X" --wait 30 --json` | one new task, tier `micro`, zero open questions |
| C7.3 | A sentence that starts a change is drafted and asked once | `kimh chat "<sentence that starts a change>" --wait 30 --json` | one milestone draft, one `spec_gap` question, no second question |
| C7.4 | An answer is applied by code | `kimh chat "<answer>" --task <id> --wait 30 --json` | the question closes, an `answer` entry exists |
| C7.5 | The same walk once with the real provider | C7.2 to C7.4 with the real judgment plugin | same results |
| C7.6 | The phone page loads through the private-network address | open it from a phone; save a screenshot as `<walk-dir>/c7-6.png` | the file shows the page at 360 px width |
| C7.7 | A sentence typed on the phone is interpreted | type it on the phone; `kimh events` | one `inbox` or `thread` event and a judgment run; the event line is saved to the walk log |
| C7.8 | An open question is answered with its button | tap the button on the phone; save a screenshot as `<walk-dir>/c7-8.png`; `kimh events` | the question closes; an `answer` entry exists |

## 8. Legacy message box (decided: not kept)

| Id | Item | Verify | Pass |
|---|---|---|---|
| M8.1 | List the users of the legacy per-session message box | `<adapter> message-box-users` | list in the walk log |
| M8.2 | Point each user to its replacement: push to resident sessions becomes a thread entry or a question; read and acknowledge with evidence becomes a wait or an `answer`; the worker's context is the run context of MG3 | each user has a recorded replacement | no user without one |
| M8.3 | No message box is started on the new side | `kimh config check` | no box setting |

## 9. The real cutover (once, after sections 0 to 8 pass on the copy)

The shell uses `KIMBISEO_HOME=<real-home>` and the adapter is pointed at the **real** legacy ledger. The order matters: dry runs only while the legacy system is live (nothing is written to the real home), then the freeze, then one export taken after the freeze and **the first and only import** from it, then the grants, then the switch. Decided on 2026-12-11 (option C): the real first import comes after the freeze, because the real home's dispatcher would run an imported `ready` task while the legacy system still runs it (I3.5). The import adds about 2 minutes and the verification about 1 minute to the freeze window. The delta path (section 5) is still walked on the copy; on the real home a second run of the import is the idempotency check. To undo the decision, put the import back before the freeze (S9.3 as first import, S9.7 as delta) and hold the imported open tasks by another means.

| Id | Item | Verify | Pass |
|---|---|---|---|
| S9.1 | Home guard (H) on the real home: `KIMBISEO_HOME=<real-home>`, `KIMBISEO_CONFIG_DIR` empty, config path `<real-home>/config`, storage under `<real-home>` | the three checks of the home guard | all pass |
| S9.2 | The real home is backed up | `kimh backup --to <backup-dir>` | backup written |
| S9.3 | Dry runs on the real home, nothing written: E2.1 on a read-only copy of the live legacy ledger, E2.2 and E2.2b (the owner confirms the list for the real run too), E2.3a and E2.3 with `<home>` = real | the same commands | as in section 2; the real home's task count is unchanged |
| S9.4a | Freeze precondition: no grant is held on the legacy system. Wait for the active jobs to release, or hand each held lease over explicitly (it then comes over by the grants import of S9.9) | `<adapter> grants-left` (held count) | zero held, or every held lease listed with its explicit hand-over in the walk log |
| S9.4b | Before the legacy grant engine is stopped: on a copy home with the real resource files, the resource manager grants and releases a real machine resource end to end with a no-op holder (a read lease granted, then released; a write lease of a second session waits, is handed over on the first release, and is released) | `kimh server start`; `kimh grant request <resource> --mode read ...`, `kimh grant wait`, `kimh grant release ... --contract-protection free --outcome ok`; the same with two sessions on one write resource | granted and released; the waiting request is granted after the release |
| S9.4 | **The real freeze.** The adapter is pointed at the real legacy ledger; sessions that use the legacy system are told the time and the expected length of the gap, including about 3 minutes for the import and its verification (the legacy ledger refuses writes from S9.5, `kim` takes requests from S9.11), and what to do meanwhile: wait, or write the request down for S9.11; then freeze | `<adapter> status --target` prints the real ledger; announcement logged; `<adapter> freeze` | exit 0 |
| S9.5 | A write to the real frozen ledger is refused | `<adapter> write-probe` | refused, nothing changed |
| S9.6 | The freeze point of the real ledger is recorded: time, task count, entry count, state counts | the walk log | recorded; baseline of S9.7 |
| S9.7 | Export taken **after** S9.5, then the first and only import on the real home: E2.1 (from the frozen ledger), E2.2 (this is not a confirmation step: the owner approved the selection rule at E2.2b, so tasks that finished since then and are skipped by the same rule are applied as they are, and the difference from the approved list is only attached to the walk record; an item outside the rule, such as an open task that is skipped, goes to the coordinating session), E2.3a, E2.3, then I3.0 to I3.4, I3.6 and I3.7 with `<home>` = real (not I3.5: S9.12 runs a task) | the commands of sections 2 and 3 | as in sections 2 and 3; a second run of I3.1 changes nothing |
| S9.8 | Verification of the whole real result | `kimh import verify <dir2> SEL --seed <seed> --json` | zero differences |
| S9.9 | The grants file is **regenerated at the real freeze** (G6.1) and imported: G6.1, E2.4, G6.2, G6.4, G6.5 and G6.9 with `<home>` = real | the commands of section 6 | as in section 6; the file is not the one of the copy |
| S9.10 | Server and health on the real home | `kimh server start`; `kimh health` | started, no red signal |
| S9.11 | The sessions and the user use `kim` (chat, grant) instead of the legacy entrances | `kimh events` shows requests from the sessions; `<adapter> counters` shows the legacy entrance counters flat for the agreed time | as stated |
| S9.12 | Run an imported open task on the real home (I3.5, now allowed because the legacy ledger is frozen) | `kimh run` | the task runs from its imported state |
| S9.13 | The legacy system is stopped | `<adapter> stop` | stopped, no process, no scheduled task |
| S9.14 | Health after one working day | `kimh health` | no red signal |

## 10. Rollback

| Id | Item | Verify | Pass |
|---|---|---|---|
| R10.1 | Before S9.4 nothing of the legacy ledger and nothing of the real home is changed (S9.3 is dry runs only): stop the walk | `<adapter> status`; the real home's task count equals the one before S9.3 | not frozen; count unchanged |
| R10.2 | After S9.4 and before S9.13: **first** list the work done on the new side since the freeze (tasks, entries, answers, grants) | `kimh status`, `kimh events`, `kimh grant list --json` since the freeze time of S9.6 | the list is saved in the walk log |
| R10.3 | Export that work and hand it back to the legacy ledger: `kim export --since <freeze time of S9.6> --out <new folder>`, then the legacy adapter's hand-back tool on that folder, first as a dry run (its plan is compared with the list of R10.2), then with `--apply`. The import of S9.7 happens after the freeze too: a task whose only change on the new side is that import must show no change in the dry-run plan (it is the legacy task itself). The hand-back covers new tasks, state changes, thread entries and result or report files; grants, run records and health signals stay on the R10.2 list for a person to judge | the dry-run plan lists every task of the export folder; after `--apply` a second run of the tool changes nothing | every item of R10.2 is in the legacy ledger, or is on the manual list that the tool prints |
| R10.4 | Back up the current real home, then move it aside so that the restore finds an empty state folder | `KIMBISEO_HOME=<real-home> kim backup --to <backup-dir-2>`; then rename `<real-home>` to `<real-home>.rolled-back-<time>` and create an empty `<real-home>` | backup written; `<real-home>` exists and is empty; the renamed folder holds the old home |
| R10.5 | Home guard (H) on the empty real home, restore the S9.2 backup, and unfreeze the legacy ledger | the home guard; `KIMBISEO_HOME=<real-home> kim restore --from <backup-dir>/kimbiseo-<time>`; `<adapter> unfreeze` | the restored home equals the backup; the legacy system accepts writes |
| R10.6 | The rollback is walked once on the copy (R10.2 to R10.5) before the real cutover. The hand-back runs on a writable clone of the frozen legacy copy (it opens the database in its own journal mode, which a read-only file refuses), and a fresh walk home is used whenever the adapter changed since the last walk | the walk log | recorded |
| R10.7 | After S9.13 the legacy ledger is no longer the source: a rollback is a new cutover, decided by the owner | not applicable | recorded |

## 11. Walk log

One line per step: `<step id> | <time> | <command run> | <result> | <who>`. The log is a file of the walk. The success definition of MG5 is met when:
- the delta after the freeze adds exactly the entries created after the first import: new tasks, new entries on existing tasks and state changes, and `verify` shows zero differences (D5.3, D5.6);
- a write to the frozen source is refused (F4.3 on the copy, S9.5 for real);
- the entrance gate passes with a scripted plugin and once with the real provider (C7.2 to C7.5), and on a phone (C7.6 to C7.8);
- the grant gate passes on the copy (G6.2 to G6.6);
- every step of this list has a log line.
