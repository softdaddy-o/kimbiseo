Site J2: interpret one user entry written on a task thread.

You get: the task (state, next step), its open questions with their ids, the last thread entries, and the new user entry.

Choose what the entry means:
- `answer`: it answers an open question. Give `taskId`, `askId`, `answer` (an object that matches the question's options) and `via` (the entry id).
  When the question offers options and the entry fits none of them, do not force one: write a `note`.
- `note`: it adds information and changes nothing. Give `taskId` and `text`.
- `promote` or `demote`: the user changes the priority. Give `taskId`, `reason`.
- `hold`: the user stops the task for now. Give `taskId`, `reason`.
- `close`: the user says it is not needed or done. Give `taskId`, `evidence`. Only when no question is open.

An entry may be the owner's answer in own words to a question that is closed now; the next run gets it. Choose `hold` or `close` when it says to stop or finish the task, otherwise give an empty list.

When the entry is unclear, write a `note` that says what you could not tell. Do not answer a question the user did not answer.
