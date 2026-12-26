# KimBiseo Packs: a Reusable Outer Layer

This document defines the pack format of KimBiseo. The core design is in [core.md](core.md). A pack is the unit in which functions outside the core (recurring tasks, policies, channels, instructions, plugins) are installed and shared. Section numbers such as 4.12 refer to the core design.

## Terms: plugin and pack

- Plugin: a code unit that implements one core slot interface. It provides one capability (for example `channel-telegram` implements the `channel` slot, and `workspace-p4` implements the `workspace` slot). The sources and validation rules are in core 4.12.
- Pack: a distribution unit. It bundles several plugins, recurring task templates, policy rules, run profiles, and a value schema with presets so that they are installed in one step. Some packs hold only settings and no plugin. A bundle pack combines several packs.
- In one line: a plugin is "what can be done", and a pack is "what to install at once". A pack is a distribution unit that can also include several plugins.
- Values: the installer's instance settings (channel ids, paths, machines, names of secrets). They are not code. A personal configuration is, in principle, only values.

## Conclusion

- The unit of outer extension is one thing: the **pack**. A pack is an npm package (or folder) that holds plugins, recurring task templates, policies, channel connections, instruction bundles for KimBiseo runs (not host instructions), view declarations, a settings schema, defaults and tests.
- Installing a pack is **one settings overlay**. One line in `packs.json` and one values file `packs.values/<id>.json` finish the job. A pack does not edit the user's settings files. So removal is deleting that line, and undoing a removal is running `add` again from the same source (the values file is still there, so it continues as it was). `rollback` undoes only an upgrade (1.4).
- The sources, priority, `apiVersion` and security rules are exactly those of the plugin registry (core 4.12). What was added for packs is `kimbiseo.kind: "pack"` in the manifest and the default install method, a git address (`kim pack add <git-url>`; the received result is a drop-in folder). A store is left only as an extension point.
- A **bundle pack (meta-pack)** is a pack that has only a pack list and value presets. A public bundle pack `secretary-kit` installed with a filled values file gives a complete assistant setup.
- A personal layer holds only values. Code that can be shared is a default plugin or a public pack. For example the Telegram channel is the default plugin `channel-telegram`, and only the chat id and the name of the token secret are personal values.
- The core takes work and processes it through several short-lived runs, and has one built-in persona `kimbiseo`. The three core judgment sites (inbox, task entries, judgment waits) call only it. Customization is by three layers: settings values, a `judgment` plugin, and packs. Additional roles such as a supervisor or a conversation assistant are chosen by packs. Work runs with `kim run` alone, without any pack (1.8 and 1.9, core 4.17).
- Chat and notification are the same `channel` slot. The capability `mode` separates `send-only` (notification) from `conversation` (chat). Web chat, Telegram and team chat are implementations of it (core 4.15.7).
- Context management belongs to the core (core 4.2 context composition of run profiles and per-role start-context budgets, and core 4.9 `context.*` signals). Instruction review and "dreaming" are not core: they are the public pack `instruction-care`.

## Executive Summary

- Goal: make the outer functions a standard unit that other people can take and use, so that outer functions do not become a mess again.
- Scope: definitions of plugin and pack, the pack format (manifest, lifetime, distribution, bundle packs, public and private split), the boundary between the core and personas, and the list of public packs. The format is kept minimal and extension points are only marked (standardize first, implement per plugin, and extend when something is missing).
- Impact: the core has pack overlay loading (4.7, 4.12, 4.16), the context composition fields (4.2), the context-source record (4.4) and the `context.*` signals (4.9).
- Risk: fixing the pack format too early means changing it again after the first few packs. So M4 does only git-address install, drop-in, built-in and the overlay. Signing and view extensions are M10, and a store is an extension point opened when needed (it is not in the roadmap).

## Non-Obvious Decisions

1. **The name is "pack".** "Template" suggests only copying settings and loses the meaning that it holds code (plugins). "Extension" and "plugin" suggest only code, and in KimBiseo "plugin" is already the name of a slot implementation (core 4.12). "Bundle" is confused with a bundle pack. A pack reads as a unit that holds code, settings and instructions together.
2. **A pack does not write the user's settings files.** The installation result is a computed overlay (defaults < pack layer < user files). If a pack copied files in, they would mix with lines the user edited and could not be undone at removal or upgrade. The "duplicate, then change only the values" of a template is replaced by one values file.
3. **A pack uses the same registry path as a plugin.** The sources, priority, `enabled` and `apiVersion` rules are not written twice. The only difference is that a pack provides a settings layer.
4. **A permission declaration is for display, not isolation.** A plugin runs with host privileges (core 4.12 security). The `permissions` of a pack are shown and recorded at install time, and only `command` runs are checked against it by policy (core 4.16). No isolation is promised.
5. **Packs and the core do not handle host instruction files.** They never install, distribute or modify interactive host instruction files such as CLAUDE.md and AGENTS.md. The instruction bundles of a pack are carried only in KimBiseo run profiles. Host instruction files are only investigated by the `instruction-care` pack, which produces only a cleanup proposal (a review task).
6. **Dreaming is a pack.** The target is instructions outside the system, and the result goes out only as a review task (a proposal). The core emits only measurement signals (`context.*`).
7. **Chat is a form of notification channel.** No separate chat slot is made. The `channel` slot has the capability `mode` (`send-only`, `conversation`). The minimal contract of `conversation` is two things: an inbound message becomes an `inbox` or `thread` event, and sending a reply. Web chat (`channel-web`) is also one such implementation.
8. **A personal layer is only values.** Even what looks like personal code usually splits into general code + personal values (a company content policy = a general pattern policy + banned patterns; task routing from CI = general CI collection + an address). Only what cannot be split stays as a private pack. That lets others use the same setup by changing only values.
9. **The core has exactly one built-in persona.** The core judgment sites also need instructions, so instead of a neutral prompt the built-in persona `kimbiseo` exists. Additional roles (supervisor, conversation assistant) are packs. If several roles were in the core, others could not remove them, and with none there would be no place to set the tone and rules of the core judgment sites.
10. **The judgment LLM is not resident.** One persona definition + a per-site task prompt runs short-lived (core 4.17.2). A resident context is the main cost driver and makes decisions non-reproducible.

## 1. Pack model

### 1.1 What a pack can hold

| Content | Form | Place in the core |
|---|---|---|
| plugins | a plugin package of one of the 10 slots (subfolder or dependency package) | core 4.12 |
| recurring task templates | `schedules/*.json` (`every` or a five-field `cron`, template, `missedPolicy`), task templates `templates/*.json`. A schedule creates a `normal` lane task (the `fast` lane belongs to the user) by actor `dispatcher`, origin `local`, with `body.schedule` set to `<packId>/<id>` | core 5.1 `schedules`, 5.6, 4.15.10 |
| run profiles | `profiles/*.json` (model tier, context composition, instructions) | core 4.2 |
| roles (additional personas) | `provides.roles` (role id, prompt, profile, wake trigger) | core 4.17.4 |
| overriding judgment site prompts | `provides.judgmentPrompts.<site>` (one Markdown file per site: `inbox`, `thread`, `wait`) | core 4.17.3 layer 3 |
| persona defaults | `provides.persona` (`name`, `tone`, `instructions`: Markdown files appended after the common rules) | core 4.17.3 layer 3 |
| policies | a policy plugin + rule data | core 4.15.4 |
| channel connections | a channel plugin + a `channels/*.json` skeleton | core 4.15.7 |
| resource definition skeletons | `resources.d/*.json` skeletons | core 4.6 |
| run instruction bundles | `instructions/*.md`. The profile `instructions: files[]` points to them. Carried only in KimBiseo runs; host instruction files (CLAUDE.md, AGENTS.md, skill folders) are not used | core 4.15.13 |
| view declarations | `views/*.json` (a read-contract query + table columns). An extension point, M10 | `apps/web` |
| settings schema | `configSchema` (values the installer fills in) | 1.2 of this document |
| command-line commands | `provides.commands`: `commands/*.json`, each run as `kim <pack id> <name>`; see 1.10 | 1.10 of this document |
| defaults | values inside the files above and `defaults` | 1.3 of this document |
| tests | `test/` (pack tests: value validation, template rendering, plugin conformance) | `kim pack test` |

### 1.2 Manifest

- A pack declares itself with the `kimbiseo` field of `package.json`. It adds `kind: "pack"` to the same field as plugins (core 4.12).

```json
{ "name": "@kimbiseo-packs/reports", "version": "0.4.0",
  "kimbiseo": {
    "kind": "pack", "id": "reports", "apiVersion": "1.0",
    "requires": { "core": ">=1.2 <2", "slots": ["channel"], "packs": { "secretary": { "source": "https://<git-host>/<owner>/secretary.git", "range": "^0.3" } } },
    "provides": { "plugins": [], "schedules": ["schedules/*.json"], "templates": ["templates/*.json"],
                  "profiles": ["profiles/*.json"], "policies": [], "channels": [], "instructions": ["instructions/*.md"], "views": [] },
    "configSchema": "config.schema.json",
    "permissions": { "exec": ["node"], "network": [], "files": ["${values.reportDir}/**"] },
    "secrets": ["REPORTS_WEBHOOK_URL"],
    "presets": {}
  } }
```

- Fields:
  - `id`, `version`, `apiVersion`: `apiVersion` is the version of the pack format. A pack is loaded only if its major version equals the host's pack-format major version. Plugins inside a pack follow their own slot `apiVersion` (core 4.12).
  - `requires`: the core version range, required slots, and other packs (git address and tag range). If the core or a slot is missing, installation is refused and what is missing is printed. A missing pack is fetched from its address.
  - `provides`: the content paths of 1.1. Settings files use the same names as the folder layout of core 4.7.
  - `configSchema`: a JSON Schema (can be generated from zod). The values file is validated against it. `${values.<key>}` inside pack files is where a value goes.
  - `permissions`: a declaration of executables, network hosts and file ranges. It is shown at install time and recorded in the `pack.added` event. A `command` run is checked against this declaration (core 4.16).
  - `secrets`: only the names of secrets. Values are resolved by the `secrets` slot (core 4.15.14). If a secret value is put into a pack or a values file, `kim pack test` fails.
  - `presets`: value presets for bundle packs (1.6).
- Extension point: the keys of `provides` are an open list. Unknown keys are warned about and ignored (the minor-version rule, the same as core 4.12).

### 1.3 Installation and overlay

- There are two installation records. Both are in the settings folder (`<configDir>`, core 4.7).
  - `packs.json`: `[{ "id", "source", "enabled", "valuesFile" }]`. A declaration that people read and edit. `source` is an object with exactly one key: `{ "git": "<url>#<tag>" }`, `{ "package": "<npm name>[@<range>]" }` or `{ "path": "<folder>" }`. Built-in packs have no `source` (`packs/<id>/`). Any other form is rejected at start and a `server.config.invalid` event is recorded.
  - `packs.lock.json`: resolved versions, integrity hashes and install times. Written by `kim pack`.
  - Values file `packs.values/<id>.json`: values filled in by the installer. Personal values live only here.
- Load order (decided by code, later wins): core defaults → pack layer (the order of `packs.json`, dependency packs first) → user settings files (core 4.7). If the same file and the same key overlap, the later layer wins and a `server.config.shadowed` event is recorded.
- Plugins that a pack provides are found by the registry as if the pack folder were in `pluginDirs`. So the priority is the same as drop-in, and an explicit declaration (`plugins.json`) wins (core 4.12 table). No new layer is made.
- When it applies: pack changes apply at the next server start (the same as `plugins.json`; re-reading while running is M10).

### 1.4 Lifecycle commands

| Command | What it does |
|---|---|
| `kim pack add <git-url>[#<tag>] [--values <file>]` (also accepts a folder path or an npm name) | check the manifest, `requires` and `permissions` → create a values file skeleton (if absent, from `configSchema` defaults) → one line in `packs.json` and the lock file → pack tests → applies at the next start |
| `kim pack init-values <id>` | recreate the values file skeleton (with a comment explaining each value) |
| `kim pack list` | id, version, source, `enabled`, value validation result, shadowed settings |
| `kim pack test <id> [--public]` | value validation, template rendering, conformance tests of included plugins (core 4.12), a check that no secret is included. `--public` also runs the public gate deny-list check (core 1.5) |
| `kim pack upgrade <id> [--to <ver>]` | fetch the new version → check the `configSchema` difference (stop if a new required value is empty) → update the lock file. The previous lock is kept in `packs.lock.history/` |
| `kim pack remove <id>` | delete the line from `packs.json`. Files received by drop-in or git are moved to `.trash/`. The values file stays. To undo, run `kim pack add` from the same `source` (the remaining values file is used as it is) |
| `kim pack rollback <id>` | upgrade only. It returns to the previous lock in `packs.lock.history/`, fetches that lock's version and commit again, and replaces the drop-in folder. It does not touch the `packs.json` declaration or the values file. It cannot be used on a removed pack |

- Ledger records that a pack created (tasks, threads, deliverables) remain after removal. The scheduled jobs of a removed pack no longer run (the `schedules` definitions disappear).

### 1.5 Distribution and trust

- The sources are exactly the three of core 4.12 (built-in, drop-in, explicit). Priority, `enabled` and shadowing events also follow the core 4.12 table.
  - Built-in: `packs/<id>/` of the KimBiseo repository (public packs). A default-list data file `packs.default.json` exists, but no pack is enabled by default (it is turned on by installing).
  - Drop-in: `<KIMBISEO_HOME>/packs/<id>/`.
  - Explicit: the `source` of a `packs.json` entry (one of `git`, `package` and `path` in 1.3). `path` reads that folder as an explicit source. `git` and `package` are unpacked into the drop-in folder when received and follow that source's rules. In that case `source` is a record of the origin used for re-fetching, upgrading, and running `add` again after removal.
- How to receive: the default is a git repository address (`kim pack add https://<host>/<owner>/<pack>.git#<tag>`). The commit hash is left in the lock file. A folder path or an npm package is also accepted. Everything received becomes a drop-in folder (the same way as `kim plugin add <pkg>`, core 4.12).
- What may be a source: a git address (`https://`, `ssh://`, `git@host:path`, or a local `file://` repository) with an optional `#tag-or-commit`, a folder, a `.tgz` file, or a registry package written as `name` or `name@version` (a plain version, `^` or `~`, or a dist-tag). Anything else that npm would take (a git or URL form inside the package spec, ranges with operators, aliases) is refused. A source that one pack names for another (`requires.packs.*.source`) is text from the pack, not from the user, so only a git address or a registry package is accepted there, never a bare folder or tarball, and it is checked before anything is fetched. Programs run without a shell (no `cmd.exe`, no `sh`), npm runs with `--ignore-scripts`, and `git clone` takes the address after `--`.
- A store (a list that returns a git address and tag for a name) is left only as an extension point. It is opened when it becomes necessary. It is not in the roadmap.
- Trust: at install time the source, version, commit hash and `permissions` are shown and recorded. Git tag signature verification is M10. Until then pinning the commit hash is the only integrity device.
- Security is the same as core 4.12: plugins in a pack run with host privileges. Install only packs from sources you trust.

### 1.6 Bundle packs (meta-pack)

- A bundle pack has only `requires.packs` and `presets`. It does not directly hold plugins or templates. A missing included pack is fetched from the git address in `requires.packs` (1.2).
- `presets`: value presets per included pack. At install time the value file skeleton of each pack is pre-filled with the preset values. The user fills in only the remaining (personal) values.
- Flow (the same shape as duplicating a document template): `kim pack add secretary-kit` → value file skeletons appear → a person fills in only values such as names, channels and folders → `kim pack test secretary-kit` → restart the server.

### 1.7 Public and private

- Public packs: zero personal or company information. `kim pack test --public` checks them against the public gate deny-list. Example values are only generic values (`<your-name>` and so on).
- Personal values: only in values files (`<configDir>/packs.values/`, outside the public repository).
- The principle is that the personal layer is only values. A private pack holds only personal code that cannot be split. It is installed from a drop-in folder or a private git address, and has the same format as a public pack.

### 1.8 The core and personas

- The core takes work and processes it through several short-lived runs: ledger, dispatcher, sessions, resources, tokens, observation, and the judgment-run mechanism.
- The core has exactly one built-in persona `kimbiseo`. The three core judgment sites (J1 inbox interpretation, J2 task-entry interpretation, J3 judgment-wait decision) call only it. The source of truth for the site list, the run form, customization layers and the size budget is core 4.17.
- There are only three customization layers: (1) settings values (`persona.json`: name, tone, instructions to append), (2) plugins (replace the `judgment` slot), and (3) packs (overriding site prompts, appending, additional roles). No layer can change the result schema or the allowed actions.
- Additional personas (supervisor, conversation assistant) are pack roles. They start only from a recurring task of a pack, an event the pack subscribed to, and a conversation channel to which the user bound the role.

| What the core provides | What a pack (or user settings) decides |
|---|---|
| the judgment-run mechanism: judgment batches, the result schema, applying allowed actions (core 4.3) | prompts, principle files and tone of additional roles |
| the built-in persona `kimbiseo` and the site prompts J1 to J3 (core 4.17) | overriding and appending site prompts (layer 3), name and tone (layer 1) |
| the `judgment` slot and the default engine `judgment-llm` | another engine (layer 2) |
| wake triggers: event subscription (`wakeKey`: task events, `inbox`, `health.level_changed`, wait expiry) | which additional role wakes on which trigger |
| scheduling (`schedules`) | periodic check and report intervals |
| channels (`channel` slot, notification and chat, core 4.15.7) | what to send to which channel, which role to bind to which channel |
| message keys | display wording |
| health signals (`health`, core 4.9) | the rules by which a supervisor role reads signals and creates improvement tasks |

- Check without packs: from an empty settings folder, a task created through `ledger.create` → `kim run` → V1 → the dispatcher runs it with the default profile → result → V5 and V14 or V6 → `done`. Only code decisions and the default profile are used. The M4 success definition in the roadmap ("with a fake provider, V1→V4→V5→V14→done works with `kim` commands alone") is this check.

### 1.9 Persona use cases

- Concept: the core takes work and sessions process it. Which pack personas to have is free.

| Case | LLMs that run and their instructions |
|---|---|
| (i) the built-in KimBiseo only, no packs | J1 to J3: the built-in `kimbiseo` (identity + common rules + site prompt), profile `judgment`. Work runs: the task profile + project instructions. There is no other LLM |
| (ii) `secretary-kit` installed (conversation assistant + supervisor) | J1 to J3: the built-in `kimbiseo` + pack additions and site prompts (layer 3). Conversation assistant: the pack role prompt, for every entry on the channel the role is bound to. Supervisor: the pack role prompt, on every `health.level_changed` and periodic check. Reports and dreaming: work runs of the pack's recurring tasks |

- The default display name (`KimBiseo`) and the tone wording of the built-in persona are proposals of this design and not fixed values.

### 1.10 Pack commands

A pack adds command-line commands without any change to the core. The command line has one general path: it reads the
pack layer (the enabled packs of `packs.json`, as the server does) and registers each declared command. No pack name, tool
name or command name is written in the core.

Declaration: `provides.commands` lists file patterns (`commands/*.json`). One file per command:

```
{ "schemaVersion": 1,
  "name": "ready",                          // lowercase letters, digits, dashes
  "description": "one line for kim --help",
  "entry": "scripts/submit-ready.mjs",       // a Node script inside the pack folder
  "args": [{ "name": "change", "required": true, "description": "..." }],
  "options": [{ "flag": "--json", "description": "..." },
              { "flag": "--content-check", "value": "command", "description": "...", "default": "${values.contentCheckCommand}" }] }
```

Rules (enforced when the layer is loaded; a refused command is left out with a warning, the rest of the pack still applies):

| Rule | Refused when |
|---|---|
| Name space | the command is `kim <pack id> <name>`. A pack whose id equals a built-in top-level command (`task`, `report`, `grant`, ...) gets none of its commands registered |
| Unique | two command files of one pack have the same `name` |
| Entry inside the pack | `entry` is absolute, contains `..`, or its real path (symbolic links and junctions resolved) is not inside the real path of the pack folder, or it is not a file |
| Values | a `${values.x}` in a default must be a string value of the pack's values (another type is refused); the filled text is passed as one argument |

Running: the command line starts `node <entry> <args...> <options...>` with an argument array and no shell, so a value
can never be read as shell syntax. An option given on the command line wins over its default; an option with an empty
default and no command-line value is not passed. The working folder is the pack folder. The environment variable `KIM_CLI` holds the script of the command line that started it, so a pack script calls `kim` as `node $KIM_CLI ...` whatever the PATH holds. The exit code and the output of
the script are passed through unchanged. A removed or disabled pack has no commands at the next start.

## 2. Public packs (proposal)

| Pack | What it holds | Values to fill in at install |
|---|---|---|
| `secretary` | a conversation-assistant role (the user binds it to a `conversation` channel, core 4.17.4), a task description template, notification rule presets (60-minute summary, unanswered alert), run profile presets (model tiers) | display name, path of the principle summary file, model tier table, summary interval |
| `supervisor` | a supervisor role (prompt, profile, wake trigger `health.level_changed`, core 4.17.4), a periodic check schedule, an incident report template | check interval, path of the principle file, default priority of improvement tasks |
| `reports` | recurring tasks for morning, away and progress reports, a report rendering `command`, source-freshness signals | report time and time zone, report folder, list of collection sources, delivery channel |
| `roadmap` | roadmap loop and milestone check schedules, project queue policy presets (`queuePolicy`), a direction-question template | queue policy (the `gate` and `exempt` project lists) |
| `git-workflow` | `workspace-git-worktree` settings, `requireReview` preset, a general merge-gate policy (check commands, review mark) | repository path, base and integration branches, check commands |
| `instruction-care` | shipped in a first form: a weekly task whose run reads what the owner said and decided (`kim instruction-care facts`) and proposes at most three changes with one decision. Later: a cleanup proposal that reads the `context.*` signals | interval, days back, your own copy of the rules; later: list of instruction sources, budget |
| `knowledge-harvest` | an `onDone` follow-up task template (knowledge cleanup after work) | knowledge folder, target projects |
| `desktop-editor` | `resource-app-editor` settings skeleton, an editor lease profile, `bind` (tool port), a release actor (dirty check) | editor executable and project path, tool port range |
| `p4` | the `workspace-p4` plugin, version-control state as `external` signals, a general submission-scope policy (allowed per path class), a submit-readiness check `command` | server and client names, path classification table |
| `desktop-presence` | a resource plugin that sets `available` from user input idleness | machines to protect, idle criteria |
| `machine-health` | a disk collection `command` that prints `machine.disk_free_gib:<machine>:<drive>` figures (GiB) → `health.signal` (`kim health signal --from-json -`; no executor for a schedule `command` step exists yet, so an OS scheduler runs the pipe) | machine, folders; thresholds are `health.json` values |
| `usage-collectors` | collection of interactive-session usage → `tokens.observe` | accounts, collection folders |
| `google-chat` | `channel-google-chat` (webhooks are `send-only`, an app style `conversation` when needed) | webhook secret name |
| `jira` | `tracker-jira` mapping presets, a query-condition skeleton | address, project key, account secret name |
| `backup-extra` | scheduled `command` jobs for encrypted repository backup and secret-file backup | target path, key secret name |
| `content-policy` | a general policy plugin that refuses or masks tracker writes (`tracker.write`) by string and pattern | list of banned patterns, masking rules |
| `ci-routing` | scheduled `command` jobs (task creation through the ledger contract) that read CI job results and test result files and create tasks | CI address, job names, result folder, target project |
| `mail-sources` | IMAP, POP3 and Gmail collection → `reports` sources | account and server, secret names |
| `obsidian` | recurring tasks that write a daily agenda and weekly review into a vault | vault path |
| `secretary-kit` (bundle) | the packs `secretary`, `supervisor`, `reports`, `roadmap`, `git-workflow`, `instruction-care`, `knowledge-harvest` and `usage-collectors` above, with presets. Channels use default plugins such as `channel-telegram`, and only values are filled in | the remaining values of each pack, channel values |
