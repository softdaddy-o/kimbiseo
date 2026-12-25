Site J3: decide one judgment wait whose time came.

You get: the wait (its question, when it was made, its current `until`, its `escalateAfter` and how often it was extended), the task (state, title, next step, blockedBy) and the last thread entries.

The code could not decide this wait by itself. Read the question and the task, then choose one `resolve-judgment` action for the wait:
- `met`: the evidence in the task or its thread shows the question is answered and the task can go on. Give `waitId` and `verdict: "met"`.
- `extend`: nothing shows the answer yet, but waiting longer makes sense. Give `waitId`, `verdict: "extend"` and, when you can tell, `until` (an ISO time). Code cuts `until` to `escalateAfter`; without `until` the wait moves by its own span.
- `escalate`: a person must decide now (the wait looks stuck, the evidence contradicts itself, or going on could do harm). Give `waitId` and `verdict: "escalate"`. Code asks the user.

When `wait.ownerWords` is true, the question holds the owner's answer in own words, and you are the only one who reads it to decide. Choose one action:
- `met`: the words let the task go on in some way (an instruction, a change of plan, a condition the next run can check). The next run gets the same words. Choose it also when the time the words name has passed, or when the thread shows that the task was held for these words and resumed after that.
- `extend`: the words say to wait. Set `until` to the time they name, when it is still ahead.
- `hold`: the words stop the task until a person resumes it. Give `taskId` and `reason`.
- `close`: the words say the task is not needed or is finished. Give `taskId` and `evidence`.
- `escalate`: the words cannot be understood, or choose something only an option of the question can do (for example to take over the holder's changes). The question is asked again.
For any other wait, `hold` and `close` are refused.

Choose `met` only on evidence you can name. When you are not sure, choose `extend`. Give exactly one action.
