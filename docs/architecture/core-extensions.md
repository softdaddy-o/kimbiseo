# KimBiseo Core Extension Points

This file continues [core.md](core.md) (section 4). It holds the core extension points (4.15), packs (4.16), the built-in persona and judgment slot (4.17) and data versions (4.18). The data model and transition tables are in [core-schema.md](core-schema.md).

### 4.15 Core extension points

- Purpose: places in the core where environment-specific behavior attaches (settings, private plugins, external processes, instructions) so that a full operating setup can be built without changing the core. The core holds only the places and the contracts, and environment-specific rules live outside.
- Staging principle: only the minimal version needed by the first operational flows (M5 fast track and chat assignment, M6 waits and chat, M7 resources) goes into that milestone, and the rest is postponed. The milestone placement is defined in [roadmap.md](roadmap.md).

#### 4.15.1 Workspace slot `workspace`

```ts
interface WorkspacePlugin {
  prepare(task: TaskRef, run: RunRef, options: unknown): Promise<{ cwd: string; ref: unknown }>; // before a run: prepare a worktree or change list
  finalize(ref: unknown, outcome: 'done'|'next'|'wait'|'fail'): Promise<{ kept: boolean; detail?: unknown }>; // after a run: clean up or keep
  classify(): Promise<Array<{ ref: unknown; state: 'active'|'idle'|'orphan' }>>; // classify leftover workspaces (cleanup only after a person confirms)
}
```

- A workspace is a property of a machine. The one source of truth is `machines.json` (4.7), with key (`machineId`, project id) and value `{plugin, options}`, the default workspace of that project on that machine. The same project has different paths on different machines. This key is used from the start (the single-machine stage). `projects` (the ledger) and tasks have no workspace field.
- Resolution (decided by code): for the machine `m` that will run it and `task.project` `p`, look up `machines.json[m][p]`. If `p` is null, use `machines.json[m]["*"]`, and if that is also absent, `workspace-none` (the run folder of `kimbiseo.json`). If `p` is set and that machine has no entry, that machine is not a run candidate for this task (4.15.2 placement). If no machine has it, the task does not start (it stays `ready`), and every round a trace event `dispatcher.candidate.skipped` (`reason=workspace-unmapped`, `taskId`, `project`) is recorded. `notify` tells once per (`taskId`, `project`), and may tell once more if `machines.json` changes. A run is never launched in a guessed folder.
- `machineId` differs from the host id in the 4.13 placement. `runs.host` of a run record is the executor (host) responsible for the liveness judgment of that run, and the `machineId` of the machine that executor runs on is the key for workspace resolution.
- Before S1 ④, `sessions` calls `prepare` of the resolved plugin and uses its `cwd` as `RunSpec.cwd`. A work session reads the project instructions in that `cwd` (`instructions=inherit`, 4.4). A judgment run (4.17) does not use this resolution (read-only sandbox, `instructions=none`).
- The project of a task is chosen by J1 (4.17.1) from the open project list (id, title, goal), and if it is not confident it asks. An LLM does not choose a workspace.
- Defaults: `workspace-none`, `workspace-git-worktree` (a detached worktree of the base branch; the naming rule is an option; it shares `.git` with the source), `workspace-git-clone` (a clone of its own per run, with its own git configuration and HOME; the dispatcher fetches a done run's commit into a landing ref, the run never pushes; roadmap WC1). The `p4` pack (4.16): `workspace-p4` (a new pending change list, never added to another person's change list). Server and client names of the version-control system live in a private values file.
- `finalize` does not perform irreversible cleanup (deleting a workspace). An `orphan` in the `classify` result is deleted only through a user question.

#### 4.15.2 Task resource needs, placement and lease binding

- `tasks.needs` (5.1): `[{resource | kind, mode: 'exclusive'|'shared'}]`. S1 ② calls `resources.request` with this list. If empty, the run starts without a lease.
- Placement: candidate machines are the machines that have a workspace entry for that task's project (4.15.1). For a task without a project, every machine is a candidate (`*` or `workspace-none`). If a required resource lives on a specific machine, the candidates narrow to that machine. The dispatcher sends the run to that machine's executor (`apps/runner`). On the same machine it uses local `sessions`.
- Lease binding: for each granted lease, the resource plugin produces a `binding` (`{env, contextLines}`, for example an editor tool port). S1 ④ carries it as `RunSpec.binding`. When the run ends, the binding ends.

#### 4.15.3 Whether a resource can be used now

- `ResourcePlugin.observe` returns `available: boolean` and `busyReason?: string` (4.6). Even if a resource is up, `available=false` when the user is using it.
- A lease is granted only when `available=true`. Environment decisions such as detecting user input idleness are made by a private plugin.

#### 4.15.4 Policy slot `policy`

```ts
interface PolicyPlugin {
  actions: string[];                                   // action kinds it decides: 'command' | 'tracker.write' | 'artifact.publish' | ...
  irreversible: string[];                              // those among actions that cannot be undone. On a plugin error they take the ask path
  check(action: { kind: string; payload: unknown }, ctx: { taskId?: string; runId?: string; actor: string; answer?: unknown }):
    Promise<{ verdict: 'allow' | 'deny' | 'ask'; reason: string; key?: string; rewrite?: unknown }>;
}
```

- Decisions that need to look at state ("submit only test and tool change lists", "a review mark exists", "the merge gate passed") are made by policy plugins. The core calls it just before an action and follows the result. `deny` blocks the action and emits a `policy` event.
- `rewrite`: used only together with `allow`. For `tracker.write` and `artifact.publish`, it changes the content to send out (for example masking traces of a personal system). The core sends the changed content and records the hashes of the original and the changed content in the `policy` event. It is ignored for `command` (a command is never changed behind the scenes).
- Call sites: the `hookd` guard and the `sessions` check before a command runs (`command`, during a run), just before an external write of `tracker` (`tracker.write`, the whole content to change is passed, outside a run), and artifact publishing (`artifact.publish`, outside a run).
- The meaning of `ask` differs by call site (so the 5.3a invariants are not broken):
  - During a run (`command`): that call is blocked as `deny`, and the provider gets a refusal reason telling it that user confirmation is needed and to end with `outcome=ask`. `sessions` leaves `policyAsk = {action, key, reason}` on the run. S2 applies the result of a run that has `policyAsk` as V9 regardless of the reported `outcome` (`subject='policy:<action>:<key>'`; the result the run produced is kept as a thread `note`). After the answer (V14) the next run does the same action again, and the policy receives that answer as `ctx.answer`. No question is opened in the middle of a run, so the combination "1 question and a live run" never occurs.
  - Outside a run (`tracker.write`, `artifact.publish`): that write is held. The hold is a record of that module (`tracker.policyHolds`: `key`, `taskId`, `action`, `payloadHash`, `state` (`pending`, `allowed`, `denied`), `at`). The push cursor skips only that field of that task, and the `tracker.sync_lag` reason is `policy-ask`. The user is told through `notify`, and the answer arrives with `kim policy allow|deny <key>` (channel buttons included). No ledger question is opened. Reason: a `running` task with 0 questions has a live run (I6, D1), opening a question on a `held` task would make the default V14 action release the hold, and `done`, `ready` and `backlog` cannot have a question (I7).
- A `deny`ed write outside a run: only that field of that task is skipped, and the other fields and other tasks keep synchronizing. A `policy` event and an alert are raised, and the `tracker.sync_lag` reason is `policy-deny`. The same content (`payloadHash`) is not judged again, and if the content changes it is judged again.
- The core has no write-ban or content rules. Rules such as not sending traces of a personal system to a company tracker, the submission scope of a version-control system, and merge gates are all private policy plugins. Without a policy plugin, writes go out unchanged.
- If there are several policy plugins, all are called and the strictest verdict is used (`deny` > `ask` > `allow`; `rewrite` is applied in order).
- A policy that could not judge outside a run (`tracker.write`): an `ask` that comes from a plugin error or timeout (`fallback`) is not a question for the user. The write is held and judged again at the next round, and after three failures in a row for the same content it is denied (`tracker.sync_lag` reasons `policy-unavailable`, then `policy-deny`). When a failed plugin and another plugin's real `ask` come together, the result is also treated as a failure and retried: the real question is raised only once the failed plugin answers, and persistent failure ends in `deny`. A held write that the user allowed is judged again just before it is sent and goes out only on an explicit `allow` (the rewrite of that judgment is what is sent); while another plugin still asks, the hold stays allowed and `status` shows `policy-recheck`.
- Plugin error or timeout: actions in that plugin's `irreversible` take the `ask` path above (by call site). A built-in pattern cannot replace a state-dependent decision such as "submission outside the allowed scope", but a command that matches a built-in irreversible pattern is still denied (`deny` is stricter than `ask`). Other actions pass with only the built-in irreversible patterns blocked, as in 4.5. Every case emits a `policy.fallback` event, and a rewrite emits `policy.rewrite` with the two hashes. Either way the run does not stop.

#### 4.15.5 Independent review stage

- When the project setting `requireReview: true` is set, one review run is attached to the result of a work run. The review is a different `step` (`review`) of the same task and runs with the profile `review`. The transitions are V7r, V5, V6 and V7c of 5.3:
  - When a work run ends with `outcome=result`, V7r: `running → ready`, `nextStep = {kind: 'review', resultArtifact, authorRunId, by, at}` (the 5.1 discriminated form). While waiting for review, the task is `ready` (not a question or a wait).
  - The review run (`step=review` when `nextStep.kind=review`, a new `runKey`) produces `outcome=result` in the result schema with `review: {verdict: 'approve'|'changes', of: resultArtifact, notes}`. The review deliverable is an `artifacts` entry (`kind=review`, `meta.verdict`).
  - `approve`: V5 (`ack=user`) or V6 (`ack=auto`). The evidence is the original deliverable plus the review deliverable.
  - `changes`: V7c: `running → ready`, `nextStep = {kind: 'work', text: review summary, reviewArtifact, by, at}`. `resultArtifact` and `authorRunId` are cleared here. The next work run receives the review content as context.
  - If the review run ends with `next`, `wait`, `ask` or `fail`, it takes the general transitions (V7 to V11). V7 leaves `resultArtifact` and `authorRunId` of a `nextStep` with `kind=review` unchanged and changes only `text`, `by` and `at`. So the next run also reviews the same original deliverable and the author exclusion stays.
- Constraint of the profile `review`: `excludeAuthor`. Candidate selection (5.6 steps 6 to 8) reads `account` and `sessionId` (and optionally `provider`) of the run `nextStep.authorRunId` through the `sessions` read contract, and passes them to `tokens.reserve` as `excludeAccounts` and to `sessions.start` as no-resume. If the run could run only on the same account or session, it drops out of the candidates and `dispatcher.candidate.skipped` (`reason=review-author`) is recorded. `allowModels` (banning a specific model) is an adapter policy.
- An `approve` record is read by the policy plugin as the "review mark" (4.15.4).

#### 4.15.6 Allowed models with scope and period

- Entries of `guards.allowModels` are `{model, scope?: {task?, project?}, from?, to?}`. Without scope or period they always apply. The adapter policy file fills them in.
- One decision function is shared by `tokens.reserve` (the pre-run argument) and the post-run `modelsUsed` check (4.2).

#### 4.15.7 The `Channel` interface

```ts
interface Channel {
  capabilities: { mode: 'send-only' | 'conversation'; interactive: boolean; dedupe: boolean };
  send(msg: { dedupeKey: string; text: string; taskId?: string; askId?: string; options?: string[]; replyTo?: string }): Promise<{ ok: boolean; externalId?: string }>;
  onInbound?(handler: (m: { from: string; text: string; replyTo?: string; option?: string; at: string }) => Promise<void>): void;
}
```

- Inbound messages: only allowed senders in the channel settings are accepted. A reply to a task goes to `thread`, otherwise to `inbox` (`by=user`, `channel=<id>`). An option button of a question is a V14 answer (`actor=user`, `evidence.via=channel:<id>`).
- Chat and notification are this one slot. `send-only` implements only `send` (notification). `conversation` implements `onInbound` and answers with the `replyTo` of `send` (chat). The minimal contract is only two things: an inbound message becomes an `inbox` or `thread` event, and sending a reply. Conversation features such as editing, reactions and files are not included (they are added as capabilities when needed).
- `notify` sends to both kinds. A reply to a user entry (a `thread` entry) goes back to the `conversation` channel that the entry came from, with `replyTo` attached.
- Implementations: `channel-webhook` (default, `send-only`), `channel-web` (default, `conversation`, receiving and sending of the `apps/web` chat screen), `channel-telegram` (default, `conversation`; the chat id, allowed senders and the secret name of the token are `channels/*.json` values), and a team-chat channel pack (webhooks are `send-only`, and an app style `conversation` when needed). `kim chat` is not a channel but a core command entrance.

#### 4.15.8 Steps without an LLM

- `runs.kind` has the value `command` (5.1). It uses the same run lifetime (hidden watcher wrapper, receipt, heartbeat, timeout, result file) and skips the provider and the token reservation.
- The result is the exit code and an optional result file (the result schema). A `schedules` template can create a `command` step. Scheduled scripts such as backup, collection and report generation come here.

#### 4.15.9 Service installation and upgrade

- `kim service install|uninstall|status|upgrade`. On Windows it starts after logon or reboot through a hidden entry point (a `wscript` `Run(cmd,0,True)` wrapper or an S4U scheduled task). It never opens a console window.
- `kim service upgrade` runs with no arguments from a deploy checkout: the install step defaults to `tools/deploy-run.mjs` of that checkout (fast-forward to origin/main, `npm ci` when the lock file changed, build, point the global `kim` at the checkout; a checkout that predates the script uses `service/deploy-run.mjs` in the home), and the expected version defaults to the version the checkout builds (`packages/core/host/package.json`, read after the install step). `--install-cmd` and `--expect` override both (for a package install: `--install-cmd "npm install -g @kimbiseo/cli@latest" --expect <version>`). `KIMBISEO_DEPLOY_DIR` names another checkout. Before anything is stopped the command checks that it runs from a checkout (not a package install; otherwise it asks for both flags) and runs `deploy-run.mjs --check` (fetch, clean tree, fast-forwardable, not a linked worktree; `KIMBISEO_ALLOW_WORKTREE_DEPLOY=1` overrides the last), so a refusal changes nothing. A failure after the stop says how to go back (`kim restore`, and for the default install the old sha). While the package version does not change between two commits, the default `--expect` is not a real check of which code runs; the server entry of the service wrapper must be under the same checkout. `server.json` holds the token of the local pipe: `kim` reads the file to connect and does not print that token, but a person or session that looks into it during an install prints only the single field they need (for example `pid`), never the whole file.
- Installation first checks the runtime and settings, and on failure removes any partial registration and ends with a non-zero code. A single-instance lock prevents duplicate runs.
- Manual upgrade (M4): stop new starts → install the new version → restart the server → the watcher wrapper keeps the running runs alive and the new server reattaches with `adopt` → check the version metric. If the check fails, tell the user and stop. Rolling back means installing the previous version plus restoring the backup taken just before the upgrade (after a migration the database and settings are in the new format, so the previous version cannot open them, 4.18). An upgrade always makes that backup before it starts. The runner (`apps/runner`) uses the same command.
- Automatic rollback (M10): if the check fails, return automatically by installing the previous version and restoring the latest backup, and record a `server.upgrade.rolled_back` event.

#### 4.15.10 Follow-up steps after completion

- Project settings `onDone` and `onResult`: a list of task templates (for example knowledge harvest, milestone update). The dispatcher creates them from the ledger event subscription (the transition number of the `transition` event). They are created exactly once with commandId `followup:<taskId>:<rev>:<i>`.
  - `onResult` trigger: the transitions V5 and V6 in which a deliverable is registered (after `approve` if there is a review).
  - `onDone` trigger: the transitions V6 and V14 (`result_review` approval) that reach `done` as a result. V17 (close, cancel), `done` from the answer to an escalation question (V14 `close`) and a duplicate close after V18 are not triggers.

#### 4.15.11 Deliverable kinds and the read contract

- `artifacts.kind` adds `change` (`{vcs, ref, state}`: a commit or change list and its state) and `review` (4.15.5). The state of a `change` changes through `external` signals (for example shelved, submitted).
- The ledger contract has `artifacts.list({taskId?, kind?, since?})` and `artifacts.get(id)`. `kim artifact list|get`. Report renderers (web servers, note applications, document publishing) are external processes and read only this contract.

#### 4.15.12 Project queue policy in candidate selection

- Project setting `queuePolicy`: `gate` (candidates only while this project is `active`), `exempt` (candidates regardless of state). The default is `exempt`. Step 6 of 5.6 applies it, and a blocked candidate is recorded as `dispatcher.candidate.skipped` (`reason=project-gate`).
- A personal rule such as "work on only one active project" is a value of this setting. The core has no counting rule.

#### 4.15.13 Instructions carried into a run

- Profile `instructions`: `inherit` (read the user and project instructions of the workspace in the provider's default way), `none`, or `files[]` (only the given files). It is passed as `RunSpec.instructions`, and the provider plugin interprets it as settings sources and context file names (4.2). The base folder is the workspace `cwd` (4.15.1).

#### 4.15.14 Secret resolution slot `secrets`

- `interface SecretResolver { resolve(name: string): Promise<string | undefined> }`. The default is `secrets-env` (environment variables). A private plugin reads an OS secret store or a secret file.
- Values are used only in memory and pass through `redact` before being recorded. Settings files contain only names (4.7).

#### 4.15.15 External observation input

- `tokens.observe({account, kind, usedPct, resetAt, source})` (the same signature as the public API in section 3): puts usage outside KimBiseo (interactive sessions and so on) into the account window. `kim tokens observe`. This is the manual input path. It stays when a usage reader exists (4.15.16), and it goes through the same merge rule as a reader's readings.
- `health.signal({id, value, at, source})`: metrics from outside the modules, such as machine memory and disk and collection freshness. Only the latest values are kept in the namespace `health.external` (an input to the derived computation, 4.9). Thresholds are in `health.json`. Built for the disk family (#2003); the command is named `health.observe` because the query `health.signal` already reads one derived signal. `kim health signal --id <id> --value <n> [--at <iso>] [--source <s>]` calls it, and `--from-json <file|->` takes the document of a collector.
  - Stored value: one row per id in `health.external`: `value` (finite number of at least 0), `at` (ISO time of the measurement, kept as UTC), `source` (collector id). An input that fails the schema, or whose `at` is over 5 minutes ahead of the clock, is refused and the stored row stays. A value whose `at` is older than the stored one is not stored. Replaying a call changes nothing.
  - Disk family: id `machine.disk_free_gib:<machine>:<drive>`, value in GiB. The report derives one signal per drive in the module `machines` (below is worse: `value < red` is red, `value < yellow` is yellow). Thresholds are `health.json` `signals` under the same id; an id with no thresholds is measured and shown but never alerts. A sample older than 30 minutes makes the signal `unknown` and unavailable: it never ages to yellow, so a collector that fails is silent. Levels and views are never stored.
  - Alert (server, code only): when a disk signal changes into yellow or red and no `lowSince` exists for its id, one thread comment goes to the task named by `diskAlert.taskId` in `config/notify.json` (none: no post), with a deterministic command id. Only then `lowSince` is recorded (`<home>/disk-alert-state.json`, which only suppresses repeats and never decides a level). A failed post records nothing and is tried again at the next evaluation. With `lowSince` set nothing is posted again. A sample of at least max(yellow, red) + 5 GiB clears `lowSince`, with no post. The user only edits the thresholds and the target task.

| Extension point | Minimal version | The rest |
|---|---|---|
| `workspace` slot | M2 (`workspace-none`, `workspace-git-worktree`) | `workspace-p4` (pack `p4`) M7 |
| `tasks.needs`, placement, `binding` | M1 field, M4 local resource request | machine placement and `binding` M7 |
| `observe.available` | M7 | — |
| `policy` slot (`command`) | M5 | submission-scope policy of a version-control system (the generic policy of pack `p4`; path classification values are private) M7 |
| review stage | M4 (profile `review`, `excludeAuthor`, `kind=review`) | `requireReview` + policy link M5 |
| allowed models with scope and period | M3 | — |
| `Channel` | M6 | — |
| `runs.kind=command` | M4 | — |
| `kim service` | M4 (install, start, manual upgrade) | automatic rollback M10 |
| `onDone`, `onResult` | M6 | — |
| `policy` slot (`tracker.write`) | M9 (together with `tracker-jira` writes) | tracker content policy (public pack `content-policy` + private pattern values) M9 |
| `artifacts.kind=change` | M5 (git commit) | version-control change-list state signals M7 |
| `artifacts.list`, `artifacts.get` | M1 | — |
| `queuePolicy` | M4 | — |
| profile `instructions` | M2 | — |
| `secrets` slot | M6 (`secrets-env`, together with the Telegram channel) | private resolver M6 |
| `tokens.observe` | M3 | — |
| `usage` slot (`readUsage`) | M3 (`usage-claude` and the slot rules; a Codex reader follows `provider-codex`) | a reader for a team account (adapter) |
| `available` plugin state | M3 | — |
| `health.signal` (`health.observe`) | disk family built (#2003); the rest of the machine metrics M7 | collection freshness M10 |

#### 4.15.16 Account usage reading slot `usage` and the budget decision

- Purpose: `tokens` must know how full each account window is. A plugin in the slot `usage` reads it directly, so no person has to type it in. The slot is a plugin place because how to read it depends on the provider and on the environment (a team account needs its own lookup).
- Interface (`contracts`): `interface UsageReader { id: string; readUsage(account: {id, provider, options}): Promise<Array<{kind, usedPct, resetAt, source, at}>> }`. `kind` is a window kind name, `usedPct` is 0 to 100, `resetAt` is a time or null, `source` names who measured (opaque), `at` is when it was measured. The manifest capabilities are `providers` and `windows` (4.12). When the account option `conformance` is `true` (set only by the conformance suite), a reader must not contact any real account: it returns no readings or rejects.
- Which reader serves an account (candidate selection, decided by code):
  1. The account setting `usage.reader` (a plugin id) names it: only that plugin is a candidate. If it is not loaded, the account is unmeasurable.
  2. Otherwise the candidates are the loaded `usage` plugins whose manifest `providers` contains the account's provider, in plugin id order. The first one that answers is used. This is how the default plugin of a provider serves its accounts and a separate plugin serves a special environment.
- Merge rule (one rule for readings from a reader and for `observe`): a reading is a row for (account, kind, source). It is applied only when its `at` is newer than the stored row of the same key. A reading with `at` more than 60 seconds in the future is refused. The effective value of (account, kind) is the newest `at` among the rows that are neither stale (older than the account's `staleAfterSec`, default 900) nor past their `resetAt`; on a tie the larger `usedPct` wins. When every row is stale but one still has a `resetAt` ahead, the largest such `usedPct` is used as a **lower bound** (usage only grows inside a window); this is the state `bound`.
- When it reads: `observe` is applied when it arrives. `tokens.refresh({account})` calls the reader. `reserve` calls it for an account that has no effective value for a window, with a time limit (`usage.timeoutSec`, default 10). A reader that fails, times out or returns nothing leaves that window **unmeasured** (fail-open, below). It never fails the reservation. The values a reader returns are checked like any input (`usedPct` 0 to 100, `at` and `resetAt` valid times, `kind` among the manifest `windows`): a bad value is that plugin's error, not "cannot measure". The whole answer is dropped, a `tokens.usage.read_failed` trace with reason `invalid-reading` is written, and the next candidate is asked. A reader may also refuse an account whose type it cannot measure correctly (`usage-claude` does so for any subscription type that is not verified, such as a team plan: the error starts with `unsupported-account` and says a separate usage plugin is needed); that is a failed read, so the account stays unmeasured instead of being stored as 0%.
- Budget decision of `tokens.reserve` (data: `packages/core/tokens/test/fixtures/decision-table.json`, one test per row). A window is a kind in the account setting `windows`, each with `capacityTokens`. For each candidate account of the provider (not disabled, not in `excludeAccounts`):

| Row | Condition | Result |
|---|---|---|
| D1 | the model is not allowed (4.15.6) | refuse, `model-not-allowed`, `retryAt` = the next `from` of a matching entry, or null |
| D2 | the provider has no account in settings | permit as account `default`, `unmeasured` |
| D3 | accounts exist but all are disabled or excluded | refuse, `no-account` |
| D4 | a window has an effective value and `usedPct` + (held reservations + tokens recorded since the value + estimate) ÷ `capacityTokens` × 100 is at most `ceilingPct` (default 100) | this window permits |
| D5 | the same, but the sum is over `ceilingPct` | the account is refused for this window, `budget-exhausted`, `retryAt` = the `resetAt` of the refusing window (the latest one when several refuse) |
| D6 | a window has no effective value: never observed, stale with no reset time, or past its reset | this window does not limit, and the permit is marked `unmeasured` |
| D6b | a window has only stale values and one has a `resetAt` still ahead (`bound`) | the largest such `usedPct` is a lower bound. Over `ceilingPct` by the D4 sum: refuse as D5. Otherwise this window permits and the permit is marked `unmeasured` (a bound does not rank as a measured headroom in D8) |
| D7 | the account has no window in settings | `unmeasured` permit |
| D8 | several accounts permit | choose the one with the largest remaining headroom over its measured windows. A measured account wins over an unmeasured one. A tie goes to the first account in settings order |
| D9 | no account permits | refuse. `budget-exhausted` with the earliest `retryAt` |

  - A held reservation counts only until its `expiresAt` (default now + 1 hour, the setting `reservationTtlSec`). The remaining headroom shown to people is never below 0.
  - Within one round the reservations are serial and each one sees the earlier ones as held, so the total never passes the remaining budget (5.6 step 8).
  - Fail-open applies only to D2, D6 and D7 (measurement is impossible). A measured value over the limit is always refused, and so is a lower bound over the limit (D6b).
  - The same `commandId` gives a permit the same answer and writes nothing, while the reservation of that permit is still held and before its end, and also after the run settled it (the run's tokens are recorded, so deciding again would count them twice). A reservation that ended without being settled (released, or past `expiresAt`) is decided again as a new one: a refusal is answered as a refusal, and a permit reuses the existing row of the same `runKey` (unique) and holds it again.
  - `reserve` does not read an account again for 30 seconds after an attempt that failed or returned nothing (`refreshBackoffSec`).
- Post-run check: `tokens.checkModels({models, taskId?, project?, allowModels})` uses the same decision function as D1 and returns the models that were not allowed (including a permission whose period has passed). Sessions or the dispatcher call it with `ParsedRun.modelsUsed`.
- Price table: a data file (`prices.default.json`, per model, USD per million tokens, a user file overlays it). A usage row with a reported cost is `reported`. Without one, a known model is `priced` and an unknown model is `none`.
- Stored data (versioned, 4.18): `accounts/*.json` has `schemaVersion`; the `tokens` namespace has `_schema` (version 2 adds `windows` rows with `source`, and `provider`, `tier` and `expiresAt` on reservations).

### 4.16 Packs (installation unit and settings overlay)

- Purpose: bundle functions outside the core (recurring tasks, policies, channels, instructions, plugins) into an installation unit that other people can take and use. The format, lifetime and distribution are defined in [packs.md](packs.md). The core has only the places below.
- Manifest: the `package.json` `kimbiseo` field with `kind: "pack"`, `id`, `version`, `apiVersion` (pack format), `requires`, `provides`, `configSchema`, `permissions`, `secrets` (names only). `core/registry` reads it and validates with zod. Unknown keys in `provides` are warned about and ignored.
- Overlay: at server start the settings loader computes the pack layer (the application order of 4.7). `${values.<key>}` in pack files is filled from the values file and validated with `configSchema`. A pack that fails validation is left out and the server starts (`failure` event, fail-open). The failure of a pack that provides a `storage` plugin refuses the start, as in the 4.12 rule.
- Commands: `kim pack add|remove|upgrade|rollback|list|test|init-values` (packs.md). Changes apply at the next start. Removing a pack leaves the ledger records that the pack created.
- Extension points that came from the pack design:
  - Message list: thread and notification wording that the core produces is emitted as keys, and `messages/*.json` (the pack layer and the user layer) overrides the display wording. Role display names work the same way.
  - Per-host values: values under `hosts.<hostId>` in a values file override the values above on that host (the host id of the 4.13 placement).
  - View declaration: `provides.views` is a reserved key. `apps/web` reads it in M10.
  - Permission check: a `runs.kind=command` run (4.15.8) that a pack created is checked against that pack's `permissions.exec` and `files`, and if outside them it ends with a `policy` result. This is a declaration check, not isolation.
- Host instruction files (CLAUDE.md, AGENTS.md and the like): the core and packs do not install, distribute or modify them. The `instruction-care` pack only produces an investigation and a cleanup proposal.
- Stages: M4 = the manifest, overlay, value validation, lock file, the seven commands, git-address install (default), folder, npm, the `--public` check, the message list, per-host values and the permission check. M5 to M9 = moving existing feature packs ([roadmap.md](roadmap.md)). M10 = git tag signing, re-reading while running, and `views`. A store is left only as an extension point and is not in the roadmap.

### 4.17 Built-in persona and the judgment slot (the core's LLM sites)

- Purpose: gather in one place the sites where core code calls LLM judgment. Define with what instructions that LLM starts and how far a user can customize it.

#### 4.17.1 All core LLM sites

- The only way the core calls an LLM is a judgment run (`runs.kind=judgment`). The sites are split into three by wake trigger.

| Site | Wake trigger | Input | Output (allowed actions, 4.3) | Frequency (default) | Code default on failure |
|---|---|---|---|---|---|
| J1 inbox interpretation | `inbox` (a user entry without a task that is not a structured command) | `new` entries, summary of open tasks and questions, the recent conversation of the same author (`recent`: earlier entries, what became of each and what the assistant said back, bounded by count and tokens, read from the ledger records and never stored as a copy; a pointing sentence such as "do that" is read against it) | `create` (a complete task for its tier, core-schema 5.3b: title, goal, one completion check, detail, the user's words and a project from the project list; or `clarify` with one question when no project matches), `route` (including to an open task with the same goal), `drop`, `clarify`, `assign` (import issue) | per user entry (subject to the minimum interval and daily cap) | the entry stays `new`. `ledger.inbox_age` (4.9) turns yellow or red and `notify` tells the user |
| J2 task-thread interpretation | a user entry on a task `thread` that needs interpretation (section 9) | the task context bundle (4.3), that entry | `answer`, `promote`, `demote`, `hold`, `close`, `note` | per user entry | no state change. The entry stays in the thread and the open questions stay open |
| J3 judgment-wait decision | a `judgment` wait (V11 failure cap or forbidden model, V8 `keep-waiting`, V13r) | the wait `on.question`, the task context bundle, recent `trace` | `resolve-judgment` (`met`, `extend`, `escalate`) | per batch with `judgmentMinGapMin` (10 minutes) spacing and `judgmentDailyMax` | `until` advances up to `escalateAfter`, then the V13e user question (5.2) |
| J4 specification draft (core-schema 5.3b) | a milestone (per project the active ones, or the first open one) whose specification is `draft` | the ledger and repository facts it may read, the project `specDefaults`, the template of the `kind`, the earlier draft and answers | `draft`, `propose-split` | per owner (subject to the 2-question limit); after J1 and J2 (the lowest priority); the wake key is the owner and its `specRev` | the owner stays `draft`; no question is asked by the run (code asks after the draft is gated); an unusable reply counts as an attempt of the key |
| J5 reading for a question ([question-brief.md](question-brief.md)) | an open question the owner decides on that nobody has read for, or that something new was said about | the question, the threads that must be read with the comments of the owner and of coordinators, the result it asks to check | `brief` | one question per run; after J3 and before J4; the wake key is the question, its last read entry and its source; again at once for words of the owner, else an hour after the last reading | the question stays with the coordinator; after two hours the health signal `ledger.held_back_questions` is yellow |
| Audit ([audit-persona.md](audit-persona.md)) | 6 hours since the last audit and a change since then, or `kim audit run` | the checks (`audit.md` of the user, else the built-in text) and the facts code collected | `finding` | at most one per 6 hours; after J4; profile `audit` | nothing is recorded; two runs per 6 hours at most, each with one more try for a refused answer |

- J3 (roadmap M6 6.2) is a site of the same batch. The ledger queues a `judgment` wait at its `until` (V13r, the event `wait.judgment-queued`); the batch reads those events, and the oldest queueing that was not handled wakes one run with the built-in `wait` site prompt, the wait, the task and its last 10 thread entries, and the one op `resolve-judgment`. It comes after J1 and J2 and before J4, keeps its own interval `judgment.waitMinGapMin` (default 10 minutes) and its own cap `judgment.waitDailyMax` (default 48 in 24 hours, apart from `judgment.dailyMax`); when either holds it back, J4 may still run. One decision per queueing: its mark in `judgments` (core.md, "Settling a judgment run"); a reply that is empty or refused is a content failure with the attempts and backoff below. When the attempts are used, the queueing is passed over and the wait stays open: the ledger queues it again at its next `until`, and at `escalateAfter` the code asks the user with no judgment run (V13e).
- The batch of J1 and J2 (roadmap CH2b-2) lives in the dispatcher (`judgment-batch.ts`). One judgment run at a time, started in the background by the round: the oldest `new` inbox entry (with the `clarifying` entries of its author) wakes J1, and the oldest comment of the owner (`user`) on a task that J2 has not handled (its mark in the ledger, `judgments`) wakes J2. The comments are chosen by comment and not by task (`ledger.ownerComments`, after one read position in the thread log), so the number of open tasks does not matter; the position starts at the newest entry the first time, and it stops before the first comment that is still to be handled. A comment that waits out its backoff holds back the later ones of its task only. A comment whose task was closed before it was read is read all the same (the run can only add a note then). An imported comment is history: the import marks it as settled. Comments of sessions, coordinators, workers and unknown callers wake nobody: they are reports, about 300 a day, and a caller that has an answer gives it with `kim todo answer`. A run starts only when the last start is at least `judgment.minGapSec` old (default 10) and fewer than `judgment.dailyMax` (default 200) started in the last 24 hours; otherwise the entries stay `new`, and the first deferral of each reason and entry is traced (`dispatcher.judgment.deferred`). The run is a `runs` row of kind `judgment` with no task; a judgment run left by an earlier process is cancelled and its entries are asked again. Every try on an entry (an inbox entry or a thread comment) is followed by a wait of `judgment.backoffBaseSec` (60) doubling up to `judgment.backoffMaxSec` (1800), so one entry that cannot be handled never uses the cap or blocks the others. Only a content failure uses an attempt: a reply that is not valid, or one whose actions are all refused or empty. After `judgment.maxAttempts` (default 3) of these, an inbox entry is NOT dropped: it stays `new` (so `ledger.inbox_age` keeps counting it and turns yellow, then red) with the mark `given-up` in the ledger and is not asked again until its author writes a new entry, which reopens it (`ledger.reopenJudgment`); a thread comment is passed over; a specification draft is tried again once in two days (once a day when the owner's words wait to be read); each with one `ledger.judgment.settled` event, reason `attempts-used`. For a thread comment, a reply of which every action is refused by the ledger is a content failure too: the comment is asked again after the wait, and it is passed over after the last attempt (an empty reply is J2's decision that nothing is to be done, and settles it). A judgment run that was started and then failed (it did not end, or ended with no result) costs tokens, so it is counted too, with its own limit `judgment.maxRunFailures` (default 6), and the entry is then stopped as above. It is counted only when the provider has been seen to work since the previous try on that entry, that is, a judgment run for another entry ended with a result in between (the log row `runok`). Without that proof the failure is taken as an outage of the provider (usage window used up, expired login, a 5xx) and, like any other failure of the engine or the run, it uses nothing: the entry only waits, however long the outage lasts. For a first try the proof must be newer than the arrival of the entry, and a proof dated after the present (a clock set back) is taken as now. An entry in which more provider runs were started than `maxAttempts` plus `maxRunFailures` allow together, and for which no run has ended with a result since its last try, is a probe: of all such entries only one is asked per `judgment.backoffMaxSec` (30 minutes; the time of the last probe is in the log and survives a restart), always the one tried longest ago, so that a poison entry never starves the others, and an entry that is not a probe goes before every probe (also a thread comment before an inbox probe), so a long outage or any number of poison entries use at most 48 runs a day, and after the outage the first probe that ends with a result is the proof that returns the others to the normal backoff (an entry is asked again 30 minutes after its last try at the latest). A failure of the engine or the run (engine failed, timeout, run failed, no provider, an exception) uses no attempt and only makes the entry wait, so an outage of any length leaves the entries `new` and they are asked again when it ends. This is the failure default of the J1 row: the entry stays `new`. A `clarifying` entry with no follow-up (no later `new` entry of the same author and channel) is closed by code, with no judgment run, once the time since the question passes `judgment.clarifyExpireHours` (default 72, at least 1; read from the ledger event `inbox.clarifying`, so a late judgment does not shorten the time to answer, and rebuilt from the events after a restart): it becomes `dropped` with the reason `clarify-expired` and a one-line note, and one `ledger.judgment.settled` event (reason `clarify-expired`) is written; the check reads only the ledger, so it survives a restart and runs on every round (at the thread scan interval). The ledger accepts `drop` for a `clarifying` entry for this (and for the paired drop); `route` still needs a `new` entry. A `route` of an entry also closes the earlier `clarifying` entry of the same author and channel (the question that entry answers), as `create` does. The question is paired with an entry only when the judgment has handled no other entry of that author and channel between them (an "ok thanks" that was dropped breaks the pair): then the question is neither closed nor added to the words of the new task, and J1 is told to `drop` a question that the new entry does not answer (reason `superseded` or `cancelled`) and also one that it does answer when the code did not pair them (reason `answered`). A `drop` does not: the dropped entry may be "ok thanks" and no answer, so the question stays open (and expires on its own) unless J1 names the question in its own `drop`. `kim chat` shows an open `clarifying` question on its first look and tells once per entry (a display memory in the data home, `chat-expiry-shown.json`, not ledger state) of an entry closed for lack of an answer in the last week; the question line names the words it is about. The run asks `tokens` for a reservation and records its usage like a work run, and with no room in the account the entry waits (`dispatcher.judgment.deferred`, no attempt used). These values have no stated source in the documents (the 10 minutes of `judgmentMinGapMin` is for J3), so they are code defaults set in `config.json`.

- Sites kept as code (they do not call an LLM):

| Candidate | How it is decided | Reason |
|---|---|---|
| tracker state classification and conflicts | state mapping table and conflict rules (4.10) | external states are a finite enumeration. LLM classification loses reproducibility |
| tracker entry summaries | not done | the projection is the state plus a link to the original. If a summary is needed, it is a recurring task of a pack |
| dispatcher blocked or stalled decisions | `until` and `escalateAfter` (5.2) | in an earlier system, LLM re-evaluation only extended the wait |
| resource release and reclaim | `observe` and expiry (4.6) | decided from observed values |
| token permits | numeric decision (5.6 step 8) | it is a numeric decision |
| policy decisions | policy plugins (4.15.4). `ask` is a user question | safety decisions must be deterministic |
| health diagnosis | pure function (4.9) | diagnostic prose is produced by the supervisor role of a pack |
| notification batching and summaries | batching rules (`notify`) | if prose summaries are needed, it is a pack |

- Work runs and review runs (4.15.5) are not core judgment. They start from the task profile and the project instructions and do not carry the built-in persona.

#### 4.17.2 Run form

| Option | Tokens | Decision reproducibility | Failure isolation |
|---|---|---|---|
| (a) per-site short-lived call + independent instructions per site | the common rules are carried separately for each site. The front parts differ, so prompt-cache reuse is weak | good within a site. Rules easily diverge between sites | good |
| (b) one resident LLM session | the context keeps growing, with cache rewrite and compaction cost on every turn. Measurements show that the resident context is the main cost driver | bad. Decisions depend on the earlier conversation and cannot be rerun with the same input | bad. If one session stops, all judgment stops and reattachment is needed |
| (c) one persona definition + per-site task prompts, short-lived calls (`wakeKey` batches) | the fixed front part (identity, common rules) is identical, so it rides the prompt cache. Context is small per run | good. The input bundle and prompt hash are in `trace` (4.4), so the same input can be rerun | good. If one run fails, the next batch is a new run |

- Recommended: (c). Use the current judgment run structure (short-lived, batched, result schema) as it is, and fix the prompt order as "identity → common rules → appended instructions → site prompt → input bundle". The unchanging front part rides the cache.
- The prompt names the answer shape once, after the allowed actions and before the input: one JSON object `{summary, actions: [{op, ...}]}`. Without it a model guesses the key (a real-model run wrote `action` for `op` on every first try). A provider has no authentication of its own; it follows the environment the run starts in.
- There are four reasons not to make resident the default: the resident-context cost, decisions that are not reproducible because of conversation history, a single point of failure, and the principle "every session is short lived" (Conclusion). A user who needs a resident approach adds it only as a `judgment` slot plugin (4.17.3 layer 2).

#### 4.17.3 The built-in persona `kimbiseo` and customization layers

- The core has one built-in persona: default display name `KimBiseo`, a tone (conclusion first, short declarative sentences), common judgment rules (request only allowed actions, keep user instructions in `via`, write a `note` or ask a question when not confident, ask before anything irreversible), and the site prompts J1 to J3.
- Location: `packages/core/dispatcher/persona/kimbiseo/` (`identity.md`, `rules.md`, `sites/{inbox,thread,wait}.md`). These are data files. The per-site allowed op sets are not a data file: they are `JUDGMENT_SITE_OPS` in `contracts` (the sets of the 4.17.1 table; the list in the code is the one source), the one place that the ledger checks and the dispatcher reads. When the dispatcher builds a judgment batch, it puts the result of applying the layers (`ResolvedPersona`) into the batch.
- There are only three customization layers.

| Layer | What it changes | Where it goes | What it cannot change |
|---|---|---|---|
| 1 settings values | display name and tone, instruction files to append (`persona.instructions`) | `<configDir>/persona.json` (4.7) | common judgment rules, site prompts, the result schema, allowed actions |
| 2 plugin | the whole judgment engine (replace the `judgment` slot: different prompt assembly, rule-based judgment, a different run method) | the `judgment` slot entry of `plugins.json` | result schema validation, allowed actions, transition conditions (the core checks after the engine output) |
| 3 pack | overriding site prompts (`provides.judgmentPrompts.<site>`), appended instructions, default name and tone, additional roles (4.17.4) | pack | common judgment rules, the result schema, allowed actions |

- Priority and conflicts (decided by code):

| Item | Rule |
|---|---|
| display name and tone | built-in < pack (application order: a pack's dependencies first, then the order of `packs.json`; later wins) < settings values. A losing value is recorded as a `server.config.shadowed` event |
| site prompt | built-in < pack (application order, later wins). Settings values only append and never change a site prompt |
| appended instructions | after the common rules, pack instructions (pack order) are attached first and the settings `persona.instructions` next. They do not replace |
| common judgment rules | changed only by a layer 2 plugin |
| judgment engine | only one `judgment` slot plugin is loaded (4.12 priority). Even when the engine changes, the `ResolvedPersona` with layers 1 and 3 applied is passed as input. Whether to use it is the engine's decision |
| result schema and allowed actions | no layer can change them |

- Size budget (part of the `judgment` profile `startBudget`, 4.2): identity + common rules ≤ 2K tokens, a site prompt ≤ 1K, pack and settings additions in total ≤ 4K. The default `startBudget` of the `judgment` profile is 16K (a judgment run must be small, so it is set lower than the default of half the compaction limit). Exceeding it does not block the run (fail-open) and is surfaced through the per-source sizes of `context.base_tokens` (4.9) and `sessions.run.context` (4.4).
- The `judgment` slot interface (minimal; the types are in `contracts`, `judgment.ts`. `prepare` takes `{ site, persona, bundle: { entries, context }, resultSchema }` and the manifest declares `capabilities.llm`; `consultJudgment` asks the engine with a time limit and turns a failing, silent or malformed engine into a failure that writes nothing, and `ledger.applyJudgment` checks every returned action against the site):

```ts
interface JudgmentEngine {
  capabilities: { llm: boolean };
  prepare(input: { site: string; persona: ResolvedPersona; bundle: JudgmentBundle; resultSchema: object }):
    Promise<{ kind: 'run'; runSpec: RunSpec } | { kind: 'result'; result: JudgmentResult }>;
}
```

- `runSpec` check (decided by code, after the engine output and before `sessions.start`): fields that the core decides are overwritten (`profile=judgment`, `guards` = the `judgment` profile values, `schema` = the result schema of that site, `instructions=none`, no `resumeSessionId`, `cwd` = a read-only sandbox, `runId` and `timeoutSec`). The `tools` and `model` that the engine picks must be inside the `judgment` profile's `guards.allowTools` and `allowModels` (4.2, data). If not, the run is not launched, `dispatcher.judgment.runspec_rejected` (`field`, `engine`) is recorded, and the flow goes to that site's code default on failure (4.17.1 table). So a layer 2 engine cannot gain wider authority than the built-in persona. The Claude provider starts every run of the role `judgment` with `--restricted`: its file tools see only that sandbox folder, and the settings and instruction files of the user are not loaded. What a site needs to answer, the form of its answer too, is therefore in its prompt. The runs of the sites `inbox` and `spec` get an empty tool list, whatever the profile gives: with Claude no tool at all, while Codex still reads files in its read-only sandbox, as in [audit-persona.md](audit-persona.md); the sites of comments, waits and questions keep the tools of the profile (in a comparison of recorded inputs their answers without the tools differed a little more often than two runs with them; #2168). A Claude program that does not know `--restricted` does not start: the run ends with the reason `confinement`, uses up no attempt of its entry, and `dispatcher.judgment_refused` is red until a judgment ends with an answer again. This is one place where stopping is right: without the limit such a run could read the token of the server.
- The default `judgment-llm` returns a `run`. The prompt follows the order above and the profile is `judgment`. `sessions` executes it (short-lived, receipt). An engine that returns a `result` directly (rule based and so on) goes through the same result check.

#### 4.17.4 Pack roles (additional personas)

- A pack adds roles (`provides.roles`: role id, prompt, profile, wake trigger, `site`, `ops`). `site` is the site the role handles (`inbox`, `thread`, `wait`), and a role bound to a channel is `inbox`. `ops` must be a subset of that site's set (`JUDGMENT_SITE_OPS`). Otherwise the role is not loaded at pack load time and `server.config.invalid` is recorded (`kim pack test` makes the same check). A judgment run of a role also goes through the `runSpec` check above. Examples: a supervisor (`supervisor`), a conversation assistant.
- Boundaries:
  - The core sites J1 to J3 call only the built-in persona (with layers 1 and 3 applied). A pack role does not intercept a core site on its own.
  - A pack role starts only on three triggers: a recurring task of the pack (`schedules`), an event the pack subscribed to (for example `health.level_changed`), and a `conversation` channel to which the user bound the role (`role` in `channels/*.json`). Entries on a bound channel are handled by that role instead of J1. Entries on an unbound channel go to J1 (built-in). Binding a role to a channel is a user setting.
  - A pack role run also uses the same result schema, allowed actions and daily cap as `runs.kind=judgment`. It has no wider authority than the built-in persona.
- Stages: M6 = the built-in persona, layers 1 and 3, the `judgment` slot and `judgment-llm`, pack roles (supervisor, conversation assistant). A layer 2 third-party engine example is M10.

### 4.18 Data versions (NOD 26)

- Purpose: make it possible to read and migrate existing data even when formats change after going live. The format is never guessed. It is decided by a version value (a code decision).
- Targets and where each version lives (complete):

| Data | Version location | Rule for the reader |
|---|---|---|
| Settings files (all of 4.7, pack values files included) | top-level `schemaVersion` (integer) of the file | If lower, convert step by step in memory, then validate, and record a `server.config.migrated` event. `kim config migrate` rewrites the file to the new version (after a backup). If higher, refuse to start |
| Database (per-module namespace) | a meta collection `_schema` in each namespace (`namespace`, `version`, `appliedAt`, `appVersion`) | At start: lock → backup → ordered forward migrations → record the version. If one step fails, roll back that transaction and refuse to start. If the database version is higher than the code, refuse to start |
| json fields inside the database (`body`, `nextStep`, `goal`, `settings`, `evidence` and so on) | covered by that collection's `_schema.version`. No per-field version | When the format changes, the collection migration rewrites them together |
| Append-only records (`events`, `transitions`, `thread`, `trace`) and exported compressed logs (JSONL.gz) | `v` (integer) per row. There is no separate source of truth: for event and trace rows it is the major version of that event contract (4.13 semver) at write time, and for `transitions` and `thread` rows it is the `_schema.version` of that collection at write time | They are not rewritten. The reader interprets them by discriminating on the version. An unknown higher version is preserved as raw text and skipped |
| Run-folder structure files (`spec.json`, `receipt.json`, `exit.json`, `result.json`, the wrapping of `stdout.jsonl`) | top-level `formatVersion` of the file | The watcher wrapper and the server may be on different versions (`adopt` during an upgrade). The server accepts a known range of versions and, outside it, leaves that run as `unknown` |
| Local retry queue of the CLI (when the server is down, M4) | `formatVersion` per item | An unknown version is not sent and is left in place with a warning |
| Lock files (server and storage exclusive locks) | `formatVersion` | An unknown version is treated as someone else's lock and is not taken over. Refuse to start and report the location |
| Derived caches (`guards.cache.json` and so on) | `formatVersion` | If the version differs, rebuild from the source |
| Backup bundles (the `config.json` bundle, `db.tar.gz`) | bundle header `formatVersion`, `appVersion`, per-namespace `_schema` versions, and the database engine and its major version (`engine`, `engineVersion`, for example the Postgres major version of PGlite) | A restore checks the versions. If lower, run the same migrations after the restore. If higher, refuse. If the engine major version differs, do not restore the files as they are and refuse (the engine dump path is the job of that storage plugin) |
| Not versioned | text logs that are not interpreted (`stderr.log`, `kim.log`) and marker files whose only meaning is existence or mtime (`heartbeat`, `cancel`) | Their content format is not read, so they have no version. If their content becomes interpreted, add a row to this table |
| Module contracts, plugins, packs | existing: contract semver (4.13), manifest `apiVersion` (4.12), pack `apiVersion` (4.16) | the existing rules |

- Conversions and migrations are an ordered list of steps in code (data), and each step has a test (an old-version fixture → the new version). There are no backward migrations. Going back is a backup restore.
- A change that creates a new data format adds a row to this table. A storage format without a version location is blocked by a contract check (a version field is required in the zod schema).
- Stages: now (right after M1) = version locations and version checks for the formats that already exist (settings files, database `_schema`, the `v` of event, transition and trace rows, run-folder files, backup bundles). Doing it before data accumulates costs the least. M4 = `kim config migrate`, linked to the upgrade procedure (4.15.9).
