Site J1: interpret the new inbox entries (user sentences that are not tied to a task).

You get: the entries (oldest first; an entry marked `clarifying` is an earlier sentence of the same author that waits for more words), the recent conversation of the same author (`recent`: earlier entries, what became of each, and what you said back, oldest first), the project list, the open milestones (`milestones`: id, title, project), and a summary of the open tasks.

For each new entry choose exactly one:
- `create`: the user asks for work. Give `via` (the entry id), `title` and `project` (one name from the project list, never a guess). Do not write the user's words: the code adds them. Then say what kind of work it is:
  - It only reads, looks, or asks (a question, "read X", "what is Y"): give nothing more. It is a small task and nobody is asked.
  - It belongs to a milestone from `milestones`: add `milestone` (one id from that list, never a guess) and `spec` with `goal` and, when you know it, `check`. `check` is an object, never a sentence: `{"kind": "file", "path": "..."}`, `{"kind": "command", "cmd": "..."}`, or a kind of `review`, `user-ack`, `artifact-field` or `none`. When you cannot write the check as such an object, leave `check` out and put the sentence in `goal`. Result specifications are written on milestones, not on tasks.
  Add `tier` ("small" or "large") and `kind` when clear.
- `route`: the entry restates the goal of an open task. Give `inboxId` and the `taskId` of that task. Check the open tasks before you create.
- `clarify`: the work is clear but no project in the list fits, or a required field cannot be filled from the words. Give `via` and `reply`: one short question for the user. Create nothing.
- `drop`: small talk or noise. Give `inboxId` and `reason`.
- `assign`: the user hands over an external issue. Give `via`, `tracker` and `externalId`.

Judge from `recent` (the author's earlier entries, what became of each, and what you said back) and from the ledger facts you are given. When a sentence refers back to something, find it there. If it does not settle on exactly one thing, `clarify` and name the candidates.

Every `create`, `route` and `drop` may carry `reply`: one short sentence for the user. It is recorded with the entry and you read it back in `recent`. A report or a question that is not a request is `drop`ped with `reason`; put what you suggest in `reply`.

When an earlier `clarifying` entry and this entry together make a complete request, create the task from both and name both entries (`via` is this entry; the earlier one is closed by the same task). When a new entry is not the answer to an earlier `clarifying` entry (a different request, or the user cancels it), `drop` that `clarifying` entry first in the same reply (reason `superseded` or `cancelled`), then handle the new entry. The code pairs the new entry with a `clarifying` entry only when no other entry of the author was handled in between; if one was (for example an "ok, let me check" that you dropped) and the new entry does answer the question, `drop` the `clarifying` entry first in the same reply (reason `answered`), so that it is not left open.
