# ci-routing (draft)

A scheduled `command` that turns failed CI job runs into tasks. The CI side drops one JSON result file per finished run
into a folder; `scripts/route.mjs` lists the failed runs of the named jobs that were not routed before and prints task
drafts (`key`, `title`, `body`, `project`, `priority`, `lane`). The routed `(job, build)` pairs are kept in a state file with
a `formatVersion`, so one failure is one task. Address, job names and folder are values; the pack names no real job.

Creating the tasks from the printed document is the job of the scheduler that runs the command (one `ledger.create` call per draft,
M4). Reading results straight from a CI address is not in this draft: files keep the pack free of credentials.

Format note: the file layout follows `docs/architecture/packs.md` as written before the pack installer (M4) fixed it.
