# Testing with fakes

A package test names the fakes of its neighbors and nothing else. Fakes are plugins: they live in their own package, are loaded through the registry and pass the conformance suite of their slot, so a fake cannot drift from the contract.

| Slot | Fake used in tests | Scripted through options |
|---|---|---|
| provider | `@kimbiseo/provider-fake` (runs a scripted stand-in CLI that ships in the package) | prompt markers such as `[fail]`, `[rate]`, `[crash]`, `[sleep=ms]`, `[sleepfirst=ms]`, `[mark=file]`; option `executable` |
| storage | `@kimbiseo/storage-memory` | none |
| transport | `@kimbiseo/transport-inproc` | none |
| tracker | `@kimbiseo/tracker-fake` | the `world` object (down, failNext, versions) |
| policy | `@kimbiseo/policy-content` | its rule options |
| workspace | `@kimbiseo/workspace-none` | none |
| resource | `@kimbiseo/resource-fake` | `world` (what `observe` answers per resource id), `failing` |
| usage | `@kimbiseo/usage-fake` | `readings` per account id (kinds limited to the manifest windows), `failing`, `empty`; an unscripted account gets one reading per window |
| judgment | `@kimbiseo/judgment-fake` | `script` (one step per call) |
| machine-link | `@kimbiseo/link-fake` (run folders in memory, no process starts) | the `world` it exposes on the link: `failNext`, `reachable`, `files`, `processes` |

`tools/test/fakes.test.ts` holds this table as data. It fails when a slot has no row, and for each row it loads the plugin through the registry and runs its conformance suite with nothing skipped.

## Using a fake

```ts
const registry = await createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/usage-fake', options: { readings: { a1: [{ kind: '5h', usedPct: 40 }] } } }] });
const reader = registry.usage.get('fake');
```

Boundary rules apply: a test imports contracts, its own package and `@kimbiseo/sdk/testing`, and reaches plugins through the registry.

Core tests get the provider fake through `loadFakeProvider` of `@kimbiseo/sdk/testing`, which loads the plugin through the registry. There is no second copy.

## Test levels

| Command | What it runs | Rule |
|---|---|---|
| `npm run test:unit` | every test file except the ones listed in `integration.json`, with files in parallel in shared workers | no child process and no listening socket; storage is the memory plugin. It builds first (tests run against `dist`, so a clean checkout and a source change are both covered); the 10 second bar is the test run itself, measured by `vitest` and by running `node node_modules/vitest/vitest.mjs run -c vitest.unit.config.ts` on a built tree. The incremental build adds a few seconds |
| `npm run test:integration` | the files listed in `integration.json`: command line against a real server, transports, the database engine, real plugin loading, git | run once at the end of a milestone, not on every change |
| `npm test` | both | the union |

The unit level is enforced at run time. `tools/vitest/no-process.ts` is loaded before every unit file and makes `child_process` calls (`spawn`, `exec`, `execFile`, `fork` and their sync forms) and `net` listen and connect throw. A test that needs one of them fails with a message that names the call, even when the code under test caught the error (the guard records every refusal and an `afterEach` fails the test); the fix is to move the file to `integration.json` (kept sorted, checked by `tools/test/unit-guard.test.ts`) or to replace the call with a fake.

`createTestStorage` returns the memory plugin, which passes the same storage contract suite as the database plugin. A test that needs the real engine (a data folder, locks, restart, index strictness) calls `createDatabaseStorage` and is an integration file. The database engine is loaded only on that call, because its WebAssembly start costs seconds. A test file that is named for the database (`decision-db`, `tracker-db`, resources `versions`) uses it explicitly and is an integration file.

Time limits are guards against a hang, never a measure of speed. A test that waits for a process, a file or a state polls for that condition up to `WAIT_LIMIT_MS` (`@kimbiseo/sdk/testing`), and a run that must still be alive at some point waits for a release file or is started far longer than any wait, so a busy PC makes a test slow and not red. The default test timeouts stand in the two vitest configurations; a new test sets its own only to go above them, and an older, lower one is removed when it is touched.

Timer waits in a unit test use fake timers (`vi.useFakeTimers`), never a real sleep. A file that waits on real time, a real port or a real process belongs to the integration level.

The tests that took more than one second before this change, with their causes, are listed in the W0b receipt.

## CI levels

The CI workflow (`.github/workflows/ci.yml`) follows the same split, so a unit is not held up by the integration level:

| Trigger | What runs |
|---|---|
| push of a branch other than `main` (the `ci/*` branches of the integration flow), pull request | build, import boundaries and the unit level on Windows and Ubuntu, and the gate |
| push to `main` | the gate only; `main` only moves by fast-forward to a commit that already passed on its `ci/*` branch |
| push of a `milestone/<id>` tag, or a manual run (`workflow_dispatch`, on any branch including `main`) | everything above plus the integration level on both systems |

At the end of a milestone the integrator tags the `main` commit `milestone/<id>` and pushes the tag; the milestone is done only when that run passes. A failure there is fixed by a new unit, and the tag is moved by a new tag name (`milestone/<id>-2`), never by a force push.

The milestone tag is pushed by a person (or with a personal token): a tag pushed with the workflow token of another workflow starts no run. The gate-only rule for `main` relies on the integration flow: `main` moves only by `git push origin origin/ci/<unit>-<sha>:refs/heads/main` after the graph check (`git merge-base --is-ancestor` and a 0/1 left-right count), so the commit on `main` is the one that passed. `tools/test/ci-levels.test.ts` pins the job and step conditions.

## Changed-package runs

`npm run test:changed` runs the unit tests of the packages whose files changed against a base commit (`--base`, default `origin/main`; committed, staged, unstaged and untracked files all count) and of every package that depends on them, directly or through others. It builds first, then runs vitest with the unit configuration on exactly those files. `--level integration` or `--level all` select the other levels, and `--list` prints the selection without running it.

Dependencies are every `@kimbiseo/*` package that a package names, in its manifest (`dependencies`, `devDependencies`) or in any source, test or fixture file of the package: import specifiers (sub paths such as `@kimbiseo/sdk/testing` included) and the `package: '...'` strings that load plugins by name, in code and in JSON, YAML or TOML configuration files (the shipped plugin list `plugins.default.json` is one). So a package that imports the testing entry without declaring it still depends on the sdk, and the sdk depends on the plugins it loads. The `tools` folder counts as a package that depends on all the others, because its tests load them. A script under `tools/` that a package test names by file name also selects that package.

The selector fails open: when it cannot tell what a change touches, it selects everything and prints why. That happens when a global file changed (the root `package.json` and lock file, `tsconfig*.json`, `vitest*.config.ts`, `integration.json`, `tools/vitest/`, the selector itself), when a file lies outside every package and is not a known document (`docs/`, root `*.md`, `LICENSE*`, `.gitignore`, `images/`; a pack data file that a test reads is an example), and when there is no usable base commit. Only the known documents select nothing. A rename counts as a delete plus an add, so both packages are seen, and paths are read with `-z`, so non-ASCII paths are kept as they are.

`tools/test/changed.test.ts` checks the selection on a small fake workspace and on this repository (including the sdk testing entry, a pack file and a `tools` script); `tools/test/changed-git.test.ts` checks the list of changed files against a scratch git repository (integration level).

Known limits of the selector: a reference without a file extension or built from pieces at run time is not seen, and a script that calls another script is followed only one level (by the file name written in a test). Over-selection is accepted; under-selection from these limits is not expected today (a sweep of the repository found no such case).

## Receipts

A unit is handed to review with a receipt: `npm run receipt` (`tools/receipt.mjs`) runs the gate and the tests it is told to run on the current commit and writes `.kimbiseo/receipts/<commit>.json` (ignored by git, `--out` picks another file).

To land a commit on `origin/main` use `npm run land` (`tools/land.mjs`), not a hand-built shell chain (a pipe can swallow the exit code of the receipt). It refuses a dirty tree or a HEAD that is not a fast-forward of `origin/main`, runs the receipt, requires the receipt file of HEAD's exact commit to be `ok` and `clean` and to pass `verifyReceipt`, checks again that `origin/main` did not move, and only then runs `git push origin HEAD:main`; it prints the sha and the steps. One land runs at a time on the machine: it takes a lock file `locks/land.lock.json` under `KIMBISEO_HOME` (or `~/.kimbiseo/locks`), holding pid, sha, worktree and start time; a land that finds it held prints who holds it and waits, takes over a lock whose pid is dead, and releases its own lock however it ends. A lock that cannot be read or written is a hard refusal because proceeding could allow concurrent lands. `tools/test/land.test.ts` checks the refuse paths and two concurrent lands.

| Step | Command |
|---|---|
| `typecheck` | `tsc -b --force` (every build output is written again from the commit) |
| `boundaries` | `tools/check-boundaries.mjs` |
| `gate-tree`, `gate-commits`, `gate-history` | `tools/public-gate.mjs` with `--tree`, and `--commits` and `--history` over `<base>..HEAD` (`--base`, default `origin/main`) |
| `test-1`, `test-2`, ... | each `--test "<command>"` in order; without one, two steps: `tools/changed-tests.mjs --base <base>` (unit level) and the same with `--level integration` (the integration files of the changed packages and their dependents; a level that selects no file passes at once). `--verify` refuses a receipt that has the unit step but no integration step |

- The receipt names the commit, the tree, the base (ref and resolved commit), Node and the platform, and per step the command, exit code, time and the last 30 lines of output. Every step runs even after a failure; `ok` is true only when all passed.
- `gate-commits` also fails on an author or committer email that is not a GitHub noreply address, so a commit made in a worktree without the repository's `user.email` fails the receipt before it is pushed. Every worker writes a receipt before pushing; no extra hook is needed.
- A test command is split on spaces and started without a shell; `node` and `npm` run on the current Node. So `--test "npm run test:unit"` and `--test "node tools/changed-tests.mjs --level integration"` both work; a command with quotes is refused.
- The receipt is bound to the commit only when `git status` shows no change (tracked or untracked) before and after the run, the installed packages match `package-lock.json` (`node_modules/.package-lock.json`: version, integrity, workspace link target, nothing missing or extra), and `HEAD` and its tree are the same at the end. Of the ignored files, the build outputs are rewritten by `typecheck` and the packages are compared; the gate reads no other ignored path. A working tree with changes is refused before the run; a run that changes the tree or moves `HEAD` gives a failed receipt with `clean: false` and the list of changes. `--allow-dirty` writes the receipt anyway; a receipt with `clean: false` is never `ok` and never verifies.
- The reviewer runs `npm run receipt -- --verify <file>` (with `--commit <ref>` for a commit other than `HEAD`): it checks the format, that the commit and tree match, that the tree was clean, that the first steps are exactly the gate rebuilt from the recorded base (names and commands, in order), that the rest are `test-1`, `test-2`, ... with at least one, and that every step passed. Running the writer again on the same commit reproduces the receipt, apart from times and output.
- `tools/test/receipt.test.ts` checks the plan, the receipt and the verification with a scripted git and runner (unit level).

## Known limits of the unit guard

- It does not stop disk use: unit tests may create temp folders and files of their own.
- It does not cover `process.kill`, `worker_threads` or `dgram`; no unit file uses them today.
- The memory plugin differs from the database engine in ways the storage contract suite does not test yet: the range of `int` (the database rejects values above 2147483647), the order of `find` without `orderBy` after an update, whether a rolled-back log append gives its `seq` back, a unique index added over existing duplicates, and `strictIndexes`. A behavior that depends on one of these needs a database-level test in an integration file.
- `@kimbiseo/sdk/testing` resolves `@kimbiseo/provider-fake` and the other fake plugins through the workspace; the main `@kimbiseo/sdk` entry needs none of them. `createFakeProvider` is gone from the main entry; `loadFakeProvider` of the testing entry replaces it.
