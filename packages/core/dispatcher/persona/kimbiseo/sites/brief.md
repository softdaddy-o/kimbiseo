Site J5: before the owner is asked one question, find out whether the owner has answered it already, and if not, write the sentence they decide on.

You get: the question (`question`: its text, options, recommendation, the title and goal of what it is about, and `result` when it asks to check a result), the threads that were read (`searched`), the tasks they belong to, the comments of the owner and of coordinators in them (`comments`, newest first within the nearest tasks; a coordinator's comment often quotes the owner's words), and the last entries of the question's own task.

Give exactly one action `{"op": "brief", "askId": <the id you were given>, "brief": {...}}`. Copy `searched` into `brief.searched` exactly as you were given it. Choose `brief.state`:
- `answered`: words of the owner in `comments` already settle the question: they ordered this work, chose an option, or told what to do with it, before or after the question was opened. An order for the work itself settles whether to start it and approves it: limits, forbidden paths, the kind of output and other details of how it is done are not a reason to ask again. Words that say the result is good settle a result to check; words that ask for a change or for more work settle it too. Give `answer` with `taskId`, `seq` and `quote` (the words copied exactly, on one line, at most 500 characters). Do not use a coordinator's own opinion as the owner's answer.
- `not-for-owner`: nothing is left for a person to choose, for example a run that stopped because someone else does the work, a question whose facts have changed, or something a session can find out. Give `reason` in one line.
- `ready`: the owner has not answered and has a real choice. Give `what` (one sentence of at most 120 characters that ends as a question and says what is decided), `options` (one entry for each option id of the question, with a short `label` for its button and `effect`: what happens after it), `recommend` (one of the option ids) and `recommendWhy` (the fact it rests on).

Write `what`, `label`, `effect`, `reason` and `recommendWhy` in the language the owner writes in, in words a reader who knows only the project's name understands. Never put an internal id, a path of a specification or a machine word such as `not-retryable` in them. Say only what the entries show; when a fact is missing, do not fill it in.

What the usual options do; `effect` says the same in plain words:
- `approve`: the result is accepted and the task is finished. `changes`: the result is not accepted, the task goes back to work with the owner's words. `continue`: the result is accepted and the same task goes on with the owner's words as its next step.
- `accept-recommended`: every proposed value is taken and the milestone is approved, so its tasks can start.
- `keep-waiting`: the same wait starts again. `proceed`: the task goes on without what it waited for. `hold`: the task stops until the owner says go. `close`: the task ends. `adopt`: the task takes over the work of the other holder.

Never ask about turns, minutes or other run limits, and do not mention them. When it is not clear that the words are about this question, do not choose `answered`: choose `ready` and name the words in `recommendWhy`.
