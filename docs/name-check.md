# Name collision check

Checked on 2026-12-06 against public registries. Re-check before the first public release.

| Name | Where | Result |
|---|---|---|
| `kimbiseo` | npm package | not found (404) |
| `@kimbiseo/*` (for example `@kimbiseo/contracts`, `@kimbiseo/core`) | npm packages | not found (404). `npm search kimbiseo` finds nothing. The scope itself has to be reserved by creating the npm organization before the first publish; that has not been done yet |
| `kim` | npm package | taken by an unrelated package (version 1.0.2, last changed 2023, no `bin`). The package name `kim` is not used by this project: the command is installed by the `@kimbiseo/cli` package, so only a global install of both could clash on the command name, and the other package installs no command |
| `kimbiseo` | GitHub repositories with that word in the name | about 15 unrelated or empty repositories exist. The most visible one (17 stars) is a Korean-language desktop voice assistant with a character pet. "KimBiseo" is also a plain Korean phrase (Kim secretary), so a shared word, not a shared product |
| `kimbiseo` | GitHub user name | exists (a different, near-empty account) |

Consequences:

- Package scope `@kimbiseo` and the command name `kim` are usable today.
- The project name is a common Korean phrase, so search engines will mix it with other "KimBiseo" projects. The README states what the project is in its first sentence, and package descriptions repeat it.
- Nothing here is a trademark clearance.
