# content-policy pack (draft)

A general policy for what KimBiseo writes to an external tracker. The rule engine is public; the rules are your values.

- `rules.schema.json` is the format of the rules file (`schemaVersion` 1). `rules.example.json` has made-up example values only.
- Put your real rules in a file outside any public repository and point `rulesFile` (see `values.example.json`) at it.
- A rule has an `id`, a `match` (`text`, `word` or `regex`) and an `action`: `deny` skips that field of that write, `ask` holds the write until you answer (`kim policy allow|deny <key>`), `mask` writes it with the match replaced. When several rules match, the strictest wins: deny, then ask, then mask.
- A reason, an event or an error names the rule `id` and the field, never the matched text.
- With no policy plugin loaded, writes go out unchanged: this pack is what turns the protection on.

The pack format is a draft. It follows `docs/architecture/packs.md` and changes with the pack loader.
