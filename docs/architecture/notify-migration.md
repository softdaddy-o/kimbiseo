# Notify: moving the M18 notifier onto the 6.3 notify module

Status: plan. The M18 notifier (`apps/server/src/notifier.ts`) is a stop-gap that is on in the real home. The roadmap M6.3 notify module replaces it. This note keeps the two from sending twice and says what carries over.

## What the stop-gap does (and must keep doing)

- Reads the ledger only: open questions (`asks`, status open) and the ledger events from its own cursor.
- Tells once per question id; tells `task.transitioned` events with rule V6 (finished by itself) and V11 (judgment wait); skips events whose actor is `user`.
- First start tells nothing old (one line with the number of waiting questions). A failed send keeps the cursor and is retried; at most 5 messages per poll plus one summary line.
- State: `<home>/notify-state.json` `{afterSeq, told[]}`. Settings: `<config>/notify.json`. Secrets only from environment variables named in the settings.
- Wording: English keys translated through `<config>/web-strings.json`.
- `notify.json` also holds `diskAlert: { taskId }`, the task that gets the one comment of the disk alert (core-extensions 4.15.15). It is read whether or not the Telegram stop-gap is on, and its repeat-suppression state is `<home>/disk-alert-state.json`; the alert wording is English keys translated through `<config>/messages/*.json`. It is not part of the move to the 6.3 module.

## Mapping to the 6.3 module

| Stop-gap | 6.3 |
| --- | --- |
| `telegramChannel` (send only) | `channel-telegram` plugin, same bot, secret by name through the `secrets` slot |
| `notify.json` `channel` | `<config>/channels/<id>.json` `{plugin, events, options}` |
| env names `KIM_TELEGRAM_TOKEN`, `KIM_TELEGRAM_CHAT_ID` | secret names resolved by `secrets-env` (the same variables) |
| cursor `afterSeq` + told ids | the module's own cursor and dedupe key `<eventSeq>:<channelId>` |
| rules V6, V11, new open ask | the module's event mapping (done, result_review, open question, failure) |

## Cut-over steps (no double messages)

1. Land 6.3 with the module off by default. Both must never run at once: the server refuses to start the stop-gap when a channel with `events` is loaded (one line in `server.ts`), and logs why.
2. Create `channels/telegram.json` with the same bot variables; start the server; the module's first start records its cursor at the end of the log and tells nothing old.
3. Check one real question and one finished task arrive once each, in Korean.
4. Remove `notifier.ts`, its tests, the `notify.json` loading and the timer in `server.ts`; delete `notify.json` and `notify-state.json` from the home (backup first).

## Things the module must keep (regression list)

- No message for the user's own answers; no flood on first start; token never in a log, error or state file.
- A send times out (the stop-gap uses 10 s) so a stop never waits long.
- Korean wording stays in the translation map, not in code (public repository rule).
