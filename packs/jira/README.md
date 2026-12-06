# jira pack (draft)

Connects KimBiseo to a Jira site with the public `tracker-jira` plugin.

- `mapping.json` is the preset of the state table: local task state to Jira status, assignable statuses, priority names, cancelled resolutions. It carries `schemaVersion`. Copy the file and change a value to fit your workflow; a state mapped to `null` leaves the status alone and only updates the summary comment.
- `values.example.json` shows the values you fill in. The account is never a value: `userEnv` and `tokenEnv` only name environment variables.
- `write` is `false` until you turn it on. While it is off, KimBiseo only reads, and a chat assignment is refused because it would have to write the link mark.
- Pair it with the `content-policy` pack when the Jira site must not receive some content.

The pack format is a draft. It follows `docs/architecture/packs.md` and changes with the pack loader.
