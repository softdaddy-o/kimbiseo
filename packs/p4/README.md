# p4 (draft)

Workspaces and a submission-scope rule for projects kept in P4.

- `workspaces/p4.json`: the default workspace of a project on one machine (plugin `workspace-p4`: a new pending change
  list per task, never added to another person's change list).
- `policies/submission-scope.json`: the general rule. A session submits only when every changed path is in an allowed
  class, the change list is its own, the checks passed and an independent review passed. The path classification
  table and the allowed classes are values (private), not part of this pack.
- `signals/changelists.json`: change list state as `external` signals.

Status of the code: the `workspace-p4` plugin and the policy engine that reads the rule belong to the `workspace` and
`policy` slots (core 4.15.1 and 4.15.4), whose contracts are not in this milestone. This draft fixes the data they read.
Server and client names, the path table and the password secret name are filled in by the installer in the values file.

Format note: the file layout follows `docs/architecture/packs.md` as written before the pack installer (M4) fixed it.

## Submit readiness: `scripts/submit-ready.mjs`

Before a person is asked to hand in a change list, this script tells whether the submit would go through now. It only reads
(p4 queries; the content check reads files or the shelved revisions) and changes nothing in p4 or in the ledger. It is the
default `checkCommand` of this pack; its JSON is the evidence a reviewer attaches when it registers the change as `submit_ready`.

```
node scripts/submit-ready.mjs <change> [--p4 <bin>] [--server <addr>] [--user <name>] [--content-check <command>] [--json]
```

Other codes: `shelf-stale` (not-ready) and the warning `shelf-match-unknown` (see step 4); `p4-failed` (undecidable: a query of steps 3 to 5 failed; an exit with "no such file" is an empty result) and the
warning `client-unreadable` (the client could not be read; it is treated as local).

Exit code: 0 `ready`, 1 `not-ready`, 2 `undecidable` (p4 could not be read, or a usage error). A check that cannot be done is a
warning and never blocks (fail-open), except that nothing is called ready when the change list itself could not be read.

### Steps (all `p4 -ztag`, read only)

| Step | Query | Result when it fails |
|---|---|---|
| 1. The change list | `change -o <change>` (`Status`, `Client`, `User`, `Description`) | `submitted`: `already-submitted` (with the submitted number from `describe -s`); unknown number: `undecidable` |
| 2. Its client | `client -o <client>` (`Host`) | a `Host` that is not this machine's name (case-insensitive) makes the client remote; the queries of steps 3 to 5 always run as `-c <client of the change list>`, so a local change list of another workspace is read correctly; for a remote client they also carry `-H <Host>`, so it is read from the server like a local one |
| 3. Open files | `fstat -Ro -e <change> //...` | none: `no-open-files` |
| 4. Shelved files | `fstat -Rs -e <change> //...` | any: `shelved-files` (a submit is refused while the change list has shelved files; delete the shelf after checking it matches). for a local client the digests of the shelved revisions come from `describe -S -s <change>` (`depotFile<n>`, `digest<n>`); an open file whose digest (MD5, upper case, of the server-normalized content: CRLF read as LF for `text`, `unicode` and `utf8`, raw bytes otherwise) differs gives `shelf-stale`; files of type `utf16` or with the `+k` keyword cannot be compared and give the warning `shelf-match-unknown`; for a remote client the open content is not on the server, so the warning `shelf-match-unknown` is given and never blocks |
| 5. Resolve | `fstat -Ru -e <change> //...` | any: `needs-resolve` |
| 6. Head | the step 3 records: `haveRev < headRev` for a file that is not `add`, `move/add` or `branch` | any: `not-at-head` |
| 7. Locks | the step 3 records: `otherLock` | any: `locked-by-other`; `otherOpen` is only a warning |
| 8. Content | the `--content-check` command (a value, private), see below | an `error` finding: `content-check-failed` |

The script runs only these p4 commands: `opened`, `describe`, `fstat`, `resolve` (only with `-n`), `print`, `changes`, `change`
and `client` (the last two only with `-o`). Any other command is refused before it runs (`ALLOWED_COMMANDS` in the script), and a
refused call gives `undecidable` with `p4-failed`.

When the content comes from the shelf, `content.basis` is `"shelf"` and the text output says "content checked against the shelved
revisions".

### Content check

The content check is a command of the installation (for example a coding-rule checker). It gets one JSON document on stdin:
`{ "change": "<n>", "files": [{ "depotFile": "//...", "path": "<readable file>", "action": "edit" }] }` and prints one JSON
document: `{ "findings": [{ "file": "//...", "line": 1, "rule": "<id>", "severity": "error" | "warning", "message": "..." }] }`.
`add`, `move/add`, `edit`, `integrate` and `branch` files are checked; `delete` and `move/delete` files are not.

Where the file content comes from:
- A local client: the client file (`clientFile` of step 3).
- A remote client: the shelved revision (`p4 print -o <temp file> <depotFile>@=<change>`), so a change list on another machine is
  checked without that machine. The temporary folder is removed afterwards.
- A remote client with no shelved revision of a file: that file cannot be read here. The check runs on the rest and a warning
  `content-not-readable-here` names the files; this alone never makes the change list `not-ready`.

A remote change list has its content checked only while it is shelved. After the shelf is deleted it can be `ready` with only the
warning `content-not-readable-here`.

A content-check command that cannot run, exits with an error or prints no JSON gives the warning `content-check-undecidable`.

### Output (`--json`)

```
{ "schema": "kim.p4.submit-ready/1", "change": "<n>", "client": "<name>", "host": "<Host or null>", "remote": false,
  "verdict": "ready" | "not-ready" | "undecidable",
  "reasons":  [{ "code": "<code>", "detail": "<one line>", "files": ["//..."] }],
  "warnings": [{ "code": "<code>", "detail": "<one line>", "files": ["//..."] }],
  "content":  { "ran": true, "source": "local" | "shelf" | "mixed" | null, "basis": "shelf" | null, "findings": [] },
  "submitted": null }
```

`files` lists at most 8 paths and the detail says how many there are. Without `--json` the same is printed as short lines.
