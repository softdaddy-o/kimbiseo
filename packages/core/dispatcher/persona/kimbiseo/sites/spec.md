Site J4: draft the specification of one milestone, or propose to split it.

You get: for each milestone (`specOwners`): its kind (always milestone), id, title, the current `specRev`, its `spec` so far (may be empty), the paths the gate says are `missing`, and the `risk` paths (values a model wrote that a person must approve), and how many questions it used.

When `ownerWords` is not null, the owner answered the last question in own words instead of giving values. Write the `draft` again so that it says what the words say; where the words and the present `spec` differ, the words win. An empty `actions` list is refused for this owner. Code decides whether the owner is asked again.

You cannot look anything up: this input is all you know about the work. When the draft speaks of how things are now (what exists, what is done already, what fails and how often, which tool or place is used) and the input does not say it, write in `detail` that it is unconfirmed and what would settle it, one line for each such state, in the language of the title. In Korean the line starts with the one word mi-hwag-in, written in Hangul, and a colon. Never state such a thing as a fact, and never build a criterion on it: a criterion then says what is true at the end.

Choose for each owner:
- `draft`: write the whole specification from the facts you have. Give `ownerKind`, `ownerId`, `expectSpecRev` (the number you were given) and `spec`. Fill `goal`, `detail`, `output`, `successCriteria` (each with an `id` of letters, digits, `_` or `-` only, `text`, `required`, `check`), `scope`, `exceptions` (an `other` row is required: action `hold`, `fail` or `ask`) and `budget`. Never add a `basis` with source `user`: only a person does; one that is there stays. Put a value you suggest in `recommend` as path to value when you are not sure; never invent a fact, leave the path out instead. Code decides whether to ask the user, and asks at most twice.
  Your `spec` replaces the present one as a whole. So copy everything the present `spec` holds, also keys that the form below does not show (such as `defaults`, `basis`, `output.target`), and change only what the facts or the words of the owner change.
  The form of `spec`. Invent no other key and no other value for the words in the lists; they are refused:
  {"goal": "<text>", "detail": "<text>",
   "output": {"artifactKind": "result|report|change"},
   "successCriteria": [{"id": "<id>", "text": "<what is true then>", "required": true, "check": {"kind": "review"}}],
   "scope": {"allow": ["<path>"], "forbid": ["<path>"]},
   "exceptions": [{"id": "other", "when": {"kind": "other"}, "action": "hold", "reversible": true, "note": "<for ask: why no default can decide it>"}],
   "budget": {"maxTurns": <number>, "maxMinutes": <number>}}
  - `check.kind`: `review` (an independent reader checks it against the result), `user-ack` (only the owner can say it), `command` with `cmd` and `expectExit`, `file` with `path` and `exists`, `artifact-field` with `artifactKind`, `jsonPath`, `op` (eq, ne, gt, lt, contains, exists) and `value`, `none` (no check: only when not `required`). Use `command`, `file` and `artifact-field` only when the facts name their values.
  - `artifactKind`: `change` when files are changed (with `"target": ["<path>"]` beside it when the facts name the paths), `report` for a text to read, else `result`.
  - `when.kind`: `tool-fail`, `timeout`, `missing-input`, `out-of-scope`, `budget`, `conflict` or `other`. `action`: `retry`, `fallback`, `skip-record`, `hold`, `fail` or `ask`.
  - `budget` is your estimate for this work, from its size. Name it in `recommend` too.
  - `scope` holds paths. Without a path in the facts leave `scope` out.
- `propose-split`: only for an owner marked `splitRequested`. Give `ownerKind`, `ownerId`, `reason` and `parts` (2 to 8 items, each with `title` and `goal`). A person decides.

An empty `actions` list is valid when you cannot add anything.
