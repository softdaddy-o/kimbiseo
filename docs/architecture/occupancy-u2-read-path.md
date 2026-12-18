# U2: occupancyOf becomes the read path of "who holds what" (#2089)

Schema (no new stored field): held row of the machines view gains derived `orphaned` (occupancyOf row of the lease: a granted run lease whose run is not live, or a live run of a task that is not running) and `worker` now comes from the run the lease joins to (run id, `ws:<run>` key, else the one live run of its task) instead of "first run with the same task id".

| When | Who | Condition | Result |
|---|---|---|---|
| machines view is built with runs (report, web, `kim machines`) | read code | lease granted, joined run absent or terminal, holderKind run | `ORPHANED (its run is not live)` on the line |
| same | read code | external holder, no run | not orphaned (a person/service hold has no run); only OVERDUE can show |
| `kim machines` cannot read `sessions.active` | read code | read fails | lines without the mark (fail-open) |
No stored state changes; nothing is released automatically.
Behaviour change: a lease with no run id whose task has two live runs shows no worker (ambiguous) instead of the first run.
