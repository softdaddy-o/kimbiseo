# Editor tool-call log reading

Status: built (reader and tests, this repository). No writer is needed anywhere. Part of #2089 (L4). Liveness words and the table are in `resource-liveness.md`.

## Executive Summary

- Goal: tell an editor that an agent is driving from an editor that nobody uses, so the first is never reclaimed and the second can be after the quiet window.
- Scope: one reader in the editor resource plugin. It derives the time of the newest tool call from the editor's own log. No stored field, no new enum, no new lease state, no change in the game client or the engine.
- Impact: only the reading of an editor resource that sets `options.editorLog`; every other resource is unchanged. Without a usable log the reading is `unknown`, so nothing is reclaimed (fail-open).
- Risk: a log line format change in the engine, or call lines switched off, would hide calls. Mitigation: a canary line of the same category and verbosity must be in the file, else the signal is unread; the rollout is `warn` first (L5).

## Non-Obvious Decisions

- The single source of the fact "the last tool call" is the engine's own log line per call (`ModelContextProtocolServer.cpp` logs `Running tool: '<name>'` at `Log` verbosity for every call, and the registry adapter logs `Dispatching toolset tool: 'X.Y'`). The reader derives the value; nothing is copied. An earlier plan was a stamp file written by the game client; it needed an engine hook (the engine is kept unmodified) and a second writer, so it is not built. If a writer is ever added, its value would be one more input to the same `LivenessReading`.
- A raw file time is noise (the editor writes the log for many reasons); only lines of the call format count.
- The log has no process id. The log of this process is told by its first line (`Log file open, <local time>`), which must be within a minute of the process start time of the lease's process. The log of an earlier editor is never counted.
- The whole file is read once, then only the appended bytes (an in-memory read position, lost on restart and rebuilt by reading again). A file that became smaller, or is another file now (another file index, creation time or first line, whatever its size), is a new editor start: nothing of the old state is kept and the file is read from the start.
- Operating-system input idle is not used (decision of the coordination session, 12-19: it may only protect, never reclaim; it is not part of this reading).

## 1. The lines the reader uses

| Line | Where it comes from | Use |
|---|---|---|
| `[2026.12.19-07.53.02:058][806]LogModelContextProtocol: Running tool: '<name>'` (UTC time) | server request handler, every tool call including `call_tool` and `list_toolsets` | the call time |
| `LogModelContextProtocol: Running ToolsetRegistry tool: '<name>'` | registry adapter | the call time |
| `LogModelContextProtocol: Tool search enabled|disabled ...` or `Starting MCP server ...` | written once at start, same category and verbosity | canary: call lines are being logged |
| `Log file open, 12/19/26 16:50:21` (local time) | first line of every editor log | tells which process wrote the file |
| `Listing tools (n)` and every other line | | ignored |

The editor writes the current log as `<project>/Saved/Logs/<Project>.log` and renames it to `...-backup-<time>.log` at the next start. The resource file names the current log: `options.editorLog` (an absolute path).

## 2. Reader: transition table (`liveness` of plugin `app-editor`)

The plugin builds a `LivenessReading`; the module's one table (`livenessState`) turns it into a state.

| Condition | `process` | `useReadable` | `lastUseAt` | State once the quiet window has passed |
|---|---|---|---|---|
| the list of editor processes cannot be read | `unreadable` | false | none | `unknown` |
| no editor process matches the lease's process record (closed, or relaunched with another start time) | `absent` | false | none | `gone` |
| `options.editorLog` not set | `present` | false | none | `unknown` |
| the log is missing or unreadable, has no canary line, has no open line, or opened more than a minute away from the process start | `present` | false | none | `unknown` |
| a call line has a time that is not a real calendar time (month 13, day 31 of a short month, year 0000, ...), or the newest call time is more than 5 minutes ahead of the clock | `present` | false | none | `unknown` (a parse or clock error is never read as "no call") |
| the log is this process's, newest call at or after the grant time | `present` | true | that call | `alive` inside the quiet window, else `idle` |
| the log is this process's, no call, or only calls before the grant | `present` | true | none | `idle` after the grant's first window |

`idle` is what the sweep may reclaim, and only for a resource whose `reclaimMode` is `on` (L5 sets `warn` first, then `on` after the `would-end` traces show no wrong idle). Reading never writes anything.

## 3. Order of work

1. This document and the reader with tests (`packages/plugins/resource/editor/test/editor.test.ts`), checked against real logs: done.
2. L5: `options.editorLog`, `quietMin` 5 and `reclaimMode` (`warn`, then `on`) in the editor resource file, only after `would-end` traces show no wrong `idle` reading. The path of the current log is project data and stays in the machine's own config, not in this repository.
