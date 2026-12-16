# machine-health (draft)

A scheduled `command` that prints the free disk space of one machine as external health measurements
(core-extensions 4.15.15 `health.signal`, stored by the server as `health.external`). `scripts/collect.mjs` uses only Node.

Output: one JSON document `{ formatVersion: 2, machine, signals: [{ id, value, at, source }], notes }`. The id is
`machine.disk_free_gib:<machine>:<drive>` and the value is GiB free. A disk that cannot be read leaves a note and no figure.
Thresholds are not part of the pack: they are `health.json` values under the same id (`{ yellow, red }`, below is worse).
Percent figures and memory are not emitted: nothing reads them.

Ingest: `emits: "health.signal"` means the document is put into the health module with
`node scripts/collect.mjs --machine <id> --paths <folders> | kim health signal --from-json -`. This build has no executor for a
schedule that carries a `command` step (the schedule is left out with a warning), so until it has one, run the pipe from an OS
scheduler on that machine. A machine without a pack and with an ssh link is measured by the server itself (the stopgap of
machine-transport.md 4.2, owning task #2003).

Format note: the file layout follows `docs/architecture/packs.md` as written before the pack installer (M4) fixed it.
