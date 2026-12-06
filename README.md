# KimBiseo

**Welcome to Singletasking.** The more AI agents you run, the more your attention splinters.
KimBiseo aims to give you one point of contact: you tell it what you need, it remembers
what was handed off, spreads the work across workers and models, and reports back with evidence.
Read the full pitch in [docs/singletasking.html](docs/singletasking.html). It describes the goal;
what exists today is in the Status paragraph below. The design is in
[docs/architecture](docs/architecture/README.md).

KimBiseo is a small task ledger plus dispatcher that runs supervised, short-lived
agent CLI sessions and records what happened. It is a monorepo of small modules that
only talk through validated JSON contracts, with plugins for providers and storage.

Status: M0 (foundation) and M1 (task ledger) are done; every stored format carries a version.
The ledger enforces a data-defined transition table and invariants. `kim do "<task>"` creates a task, runs it once through a provider
plugin, records the result and token usage, and `kim trace --task <id>` shows the
chain of decisions and actions. Storage, transports and providers are plugins behind a registry.

## Quick start

```sh
npm ci
npm run build
node apps/cli/dist/bin.js do "say hello in one word"
node apps/cli/dist/bin.js trace --task <id>
```

State lives under `~/.kimbiseo` (override with `KIMBISEO_HOME`).

## Layout

- `packages/contracts`: interfaces, per-module contracts, plugin manifest schemas, trace event schema
- `packages/core/<module>`: ledger, trace, sessions, tokens, dispatcher; registry (plugin sources, manifest checks, per-slot contract tests); host (configuration, module layout, backup, plugin commands, and the in-process composition of the built-in modules)
- `packages/plugins/<slot>/<name>`: built-in plugins: `provider/claude`, `storage/{pglite,memory,remote}`, `transport/{inproc,stdio,socket}`
- `packages/sdk`: testing kit (scripted stand-in CLI and fake provider, fake modules, golden replay, `createTestRegistry`); `@kimbiseo/sdk/testing` also re-exports the shared contract test suites
- `apps/cli`: the `kim` command; `apps/kim-tools`: stand-alone tools that serve a module layout or one module over stdin and stdout
- `tools/`: folder-based import-boundary check and the public gate
- `docs/`: notes that are not code (name collision record)

Import rules, enforced by `npm run check:boundaries` for sources, package manifests and tests:

- `contract-only`: core modules and plugins import only `contracts`; `core/host` is the composition root and may also import core
- `no-core-to-plugin`: nothing but a package manifest of an app names a plugin; plugins are reached at run time through the registry
- `sdk` imports `contracts` and `core/registry` only, so tests reach plugins through `createTestRegistry` (by package name or folder)
- nothing imports an app
- tests import only `contracts`, their own package and `@kimbiseo/sdk/testing` (app tests may also import core);
  golden fixtures live in each module's `test/fixtures`
- no provider or storage id literal in core or app sources

npm package names are flat (`@kimbiseo/ledger`, `@kimbiseo/provider-claude`, ...).

### The one exception: runtime helpers in contracts

`contracts` holds types and schemas, plus a few small runtime helpers that every module needs and that
cannot live in a module without breaking the import rules. This list is complete; anything else
that runs belongs in a core module:

- `defineContract`, `client`, `ContractError` and the storage error classes
- the shared storage field rule (`checkField`), the configuration error type and its helpers
- clock, id, logger, `redact`, `deepFreeze` and `sleep` helpers
- process helpers (liveness by pid and start time, tree kill)
- trace outbox helpers

## Configuration, backup and plugins

The state folder is `~/.kimbiseo` (`KIMBISEO_HOME`); settings are files under its `config` folder:

| File | Holds |
|---|---|
| `kimbiseo.json` | folders, retry and polling settings, backup target |
| `profiles/<name>.json` | one run profile per file |
| `resources.d/*.json` | resource definitions |
| `plugins.json` | declared plugins (`id`, `package` or `path`, `options`, `enabled`) and extra `pluginDirs` |
| `kimbiseo.topology.json` | which host runs which module, storage per module, transports |

Every file is validated at start. A bad file refuses the start and each problem is reported with its file, field and
reason (`kim config check` does only that). Secrets are never written in a file: a string under a key such as
`token` or `password` is refused; write `{"env": "NAME"}` and keep the value in the environment.

`kim backup [--to <dir>]` writes the database dump and the whole configuration folder, with checksums, into a
new folder; `kim restore --from <backup folder>` puts both back into an empty state folder and refuses anything else.
Both need the database to be free (no other `kim` process using it).

Plugins come from three sources, in this priority: `plugins.json` (explicit), the drop-in folder
`<home>/plugins/<id>/` and `pluginDirs`, and the built-in list. Each plugin folder has a `package.json` with a
`kimbiseo` field (`slot`, `apiVersion`, `entry`, optional `id`). A higher source hides a lower one of the same id and
a warning says so. If the highest-priority plugin of an id fails to load, it stays failed: the registry never falls back to a lower source (intended, so a broken override is seen, not silently replaced). `enabled: false` switches any plugin off; a plugin built for another major API version is refused.
`kim plugin list|add|remove|test` shows, registers (after contract tests), removes and tests plugins; changes apply at the
next start.

## Module layouts

Modules talk through contracts over a transport. `kimbiseo.topology.json` says which host runs which module, so the same
modules run in one process (`inproc`) or in several (`stdio`, or `socket` on 127.0.0.1 only) by changing that file only.
`kim-tools serve --topology <file> --host <name>`, `kim-tools module <path|package>` and `kim-tools check <file>`
serve, run alone and validate them. The built-in modules (ledger, tokens, sessions, dispatcher, trace) run in one
process for now.

## Development

`npm run ci` runs the boundary check, the public gate and the tests (Windows and Linux in CI). Tests never call a
real model; they use a fake provider CLI. Install the commit hook once with
`git config core.hooksPath .githooks`.

## License

Apache-2.0
