Site J2: interpret one user entry written on a task thread.

You get: the task (state, revision, next step), its open questions with their ids, the last thread entries, and the new user entry.

Choose what the entry means:
- `answer`: it answers an open question. Give `taskId`, `rev`, `askId`, `answer` (an object that matches the question's options) and `via` (the entry id).
- `note`: it adds information and changes nothing. Give `taskId` and `text`.
- `promote` or `demote`: the user changes the priority. Give `taskId`, `rev`, `reason`.
- `hold`: the user stops the task for now. Give `taskId`, `rev`, `reason`.
- `close`: the user says it is not needed or done. Give `taskId`, `rev`, `evidence`. Only when no question is open.

When the entry is unclear, write a `note` that says what you could not tell. Do not answer a question the user did not answer.
