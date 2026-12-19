# Roadmap view: list, detail, grouping and order (#1969)

## Executive Summary

- Goal: the owner reads the roadmap as a short list first (one line per project) and opens one project for the detail, in the CLI and on the web, with grouping and an order between projects.
- Scope: two levels (`kim roadmap` list, `kim roadmap show <project>` detail); three project attributes (`group`, `tags`, `rank`) kept in the project's `goal` JSON; one CLI writer (`kim project set`); no new contract and no migration.
- Impact: projects without the new keys still list: `group` falls back to the imported `track`, `rank` is the imported `order`.
- Risk: the list reads one `milestones` query per project (58 now). It is fast today (80 ms) and goes to one call if the optimization proposed for `ledger.milestones` is approved.

## Non-Obvious Decisions

- **No new field in the ledger.** A project's `goal` is free JSON that already carries `text`, `order` (the owner's priority list, smaller first) and `track` (`personal` or `team`). The new keys sit beside them. A separate column would need a migration for three display attributes and would give two places for the order.
- **`rank` is `order`.** The order between roadmaps already exists as `goal.order`; `kim project set --rank` writes that key. There is no second key.
- **`group` is one value, `tags` are many.** One value gives a clean grouped list (every project in exactly one group); tags cross-cut (a project may be `p4` and `ue5`). A list groups by `group` by default; `--group-by tag` repeats a project under each of its tags.
- **The workspace is not a grouping key.** Where work happens is a property of the machine (placement.md); the project does not know it, so it cannot group by it.
- **The owner sets them, nobody else.** The writer is the owner's CLI command. A judgment run or worker may not (`putProject` is not reachable by them, core-schema 5.1).

## 1. Data (`project.goal`, free JSON; the new keys are optional)

| Key | Type | Meaning | Default when absent |
|---|---|---|---|
| `group` | non-empty string, at most 40 characters, not `-` | the category the list groups by | `track`, else `-` (ungrouped) |
| `tags` | array of at most 10 strings, each 1 to 30 characters, no blank | cross-cutting labels | none |
| `order` | integer | the position among roadmaps, smaller first (the key the roadmap import already writes); shown as `rank` | none: sorts after every ranked project, then by id |
| `track` | `personal` or `team` (existing, set by the import) | the coarse origin; read only | none |

All four are read by one function; the list shows the effective group and the tags.

## 2. Writes: `kim project set <id>`

| Option | Effect on `goal` |
|---|---|
| `--group <name>` / `--group none` | set / remove `group` |
| `--tag <t>` (repeatable) | add to `tags` (a duplicate is ignored) |
| `--untag <t>` (repeatable) | remove from `tags` |
| `--rank <n>` / `--rank none` | set / remove `order` |

Transition: read the project (`ledger.projects`), change only those keys in a copy of `goal`, write it back with `ledger.putProject` using the stored title, status and settings. Other `goal` keys are untouched. A value that breaks the table above is refused before anything is written (exit 2). An unknown project is refused. `putProject` takes a command id, so a repeated command is harmless. The write is by the owner, so the status and the settings of the project do not change.

## 3. Reads, one concept in the CLI and the web

| Surface | What | Source |
|---|---|---|
| `kim roadmap [--group-by group\|tag\|status\|none] [--sort rank\|title\|progress\|tasks] [--status s,..] [--group g] [--tag t] [--all] [--json]` | the list: one line per project: rank, title, group, tags, status, milestones done/total, the current milestone, open tasks | `ledger.projects`, `ledger.milestones` (all projects, one call), `ledger.counts` (open states) |
| `kim roadmap status <project> <milestone> <pending\|active\|done\|dropped>` | the owner's correction of one milestone's status (the roadmap is otherwise read-only): goal, order, dependencies and specification stay; the import mark is cleared; one `milestone.status_changed` event records author, old and new status; no specification or task rule is checked (SV7 and SV17 are not applied: this is a manual override of the ledger where the work happened) | `putMilestone` |
| `kim roadmap add-milestone <project> <id> --title --goal --deliverable --success [--after <m>] [--depends-on ids] [--state pending\|active]` | adds one milestone in one ledger transaction (`insertMilestone`): the place is computed inside it, the later milestones move down by one place and keep every other field including the import mark, and the new row is written; the same content again answers `unchanged` (dependencies compared as a set), other content for an existing id is refused (`exists-other-content`); two writers cannot take the same place | `insertMilestone` |
| `kim task milestone <task> <milestone\|none>` | links a task to a milestone of its project (`ledger.setMilestone`), refused while the task is running or when the milestone is unknown or of another project | `setMilestone` |
| `kim roadmap show <project>` | the detail: goal text, milestones with goal, deliverable, success, state and linked task counts | the same three queries |
| web `#/roadmap` | the list with the same options as controls: group-by (group, tag, status, none), sort, status filter, search; the "Same in the CLI" line names the command of the current choice | the same three queries |
| web `#/roadmap/<project>` | the detail | the same three queries |

The list hides `retired` and `done` projects unless `--all` (or the status filter names them). Order inside a group: by the chosen sort, ties by `rank` then id. Groups are ordered by the smallest `rank` they hold, so the owner's priority list also orders the groups; the group `-` is last.

The JSON row of the list (the text line shows the group only as the heading and leaves out `now:` when there is none): `rank`, `id`, `title`, `group`, `tags`, `status`, `done/total` (milestones with status `done` over those not `dropped`), `current` (the first milestone by `order` that is `pending` or `active`, as its title; `-` when none), `openTasks` (tasks in `backlog`, `ready`, `running`, `waiting`; `held` and `done` are not open).

## 4. Initial grouping

The first values for the existing projects are proposed to the owner outside this repository and written with `kim project set` after the owner approves them. Nothing is written by the program itself.

## 5. Not in this unit

- Drag and drop ordering in the web; the order is set by `kim project set --rank`.
- Grouping by workspace.
- Writes from the web for places (drag and drop, group, tags): phase 2 of web-edit.md. Names and texts are written from the page since phase 1.

## insertMilestone: why one transaction is enough, and the order invariant (I13)

- Serialization (verified, not assumed): one PGlite instance per data directory, held by an exclusive lock file (`packages/plugins/storage/pglite/src/index.ts` `acquireLock`, `create`); `db.transaction` runs under PGlite's transaction mutex (`@electric-sql/pglite` 0.6.1 `_runExclusiveTransaction`), so two ledger transactions never interleave; ledger writes happen only in the server process (the CLI calls the server).
- Invariant I13: the `order` of a milestone is unique inside its project. `putMilestone` checks the written milestone against the others; `insertMilestone` checks the whole project after the shift. A violation throws `InvariantError`, which rolls the transaction back. There is no unique index: an existing duplicate would fail the migration (read-only scan of the live ledger on 2026-12-18: no duplicate in the 49 listed projects; the 12 hidden ones were not listed).
- One dependency check (`dependsOnProblem`, `invariants.ts`) serves both ops: every dependency is a milestone of the project, and none leads back to the written milestone.
- Old server: the CLI ends with `error: ledger.insertMilestone is not in the contract`, exit code 1 (observed against the running pre-restart server with a nonexistent project, nothing written).
- Order check at the end of the transaction: `putMilestone` checks the whole project after its write; the roadmap import writes all its milestones through `putMilestones` (one transaction, one check per touched project at the end), so a reordering is judged by its final order and an import that ends with a duplicate order, or has any refusal, writes none (`order-not-unique`, or the refusal reason with the milestone `id`). No path skips the check.
