# KimBiseo

KimBiseo is a small task ledger plus dispatcher that runs supervised, short-lived
agent CLI sessions and records what happened. It is a monorepo of small modules that
only talk through validated JSON contracts, with plugins for providers and storage.

Status: first slice. `kim do "<task>"` creates a task, runs it once through a provider
plugin, records the result and token usage, and `kim trace --task <id>` shows the
chain of decisions and actions.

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
- `packages/core/<module>`: ledger, trace, sessions, tokens, dispatcher, registry (plugin loading, default plugin list, in-process transport), host (opens storage, loads plugins and mounts the modules in one process; a thin server app can wrap it later)
- `packages/plugins/<slot>/<name>`: built-in plugins (`provider/claude`, `storage/pglite`)
- `packages/sdk`: testing kit (scripted stand-in CLI and fake provider, golden replay, fixtures); `@kimbiseo/sdk/testing` also re-exports the test storage and transport wiring and is the only place that imports plugins for tests
- `apps/cli`: the `kim` command, which starts the host in-process
- `tools/`: folder-based import-boundary check and the public gate

Import rules, enforced by `npm run check:boundaries` for sources, package manifests and tests:

- core modules and plugins import only `contracts`; `core/host` is the composition root and may also import core
- apps import `contracts` and core; plugins are loaded at run time through the registry (an app's
  `package.json` may list the built-in plugins so they get installed, its sources may not import them)
- nothing imports an app
- tests import only `contracts`, their own package and `@kimbiseo/sdk/testing` (app tests may also import core);
  golden fixtures live in each module's `test/fixtures`

npm package names are flat (`@kimbiseo/ledger`, `@kimbiseo/provider-claude`, ...).

### The one exception: runtime helpers in contracts

`contracts` holds types and schemas, plus a few small runtime helpers that every module needs and that
cannot live in a module without breaking the import rules. This list is complete; anything else
that runs belongs in a core module:

- `defineContract`, `ContractError` and the storage error classes
- clock, id, logger, `redact`, `deepFreeze` and `sleep` helpers
- process helpers (liveness by pid and start time, tree kill)
- trace outbox helpers

## Development

`npm run ci` runs the boundary check, the public gate and the tests. Tests never call a
real model; they use a fake provider CLI. Install the commit hook once with
`git config core.hooksPath .githooks`.

## License

Apache-2.0
