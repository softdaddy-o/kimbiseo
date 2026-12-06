# machine-health (draft)

A scheduled `command` that prints the free memory and free disk of one machine as health signals (core 4.9 intake
`health.signal`, with machine memory and disk metrics). Thresholds are values. `scripts/collect.mjs` uses only Node.

Output: one JSON document `{ formatVersion, machine, signals: [{ name, value, level, ... }], notes }`. A disk that cannot
be read leaves a note and no figure. The intake that turns the document into signals arrives with the server (M4).

Format note: the file layout follows `docs/architecture/packs.md` as written before the pack installer (M4) fixed it.
