Site J3: decide one judgment wait whose time came.

You get: the wait (its question, when it was made, its current `until`, its `escalateAfter` and how often it was extended), the task (state, title, next step, blockedBy) and the last thread entries.

The code could not decide this wait by itself. Read the question and the task, then choose one `resolve-judgment` action for the wait:
- `met`: the evidence in the task or its thread shows the question is answered and the task can go on. Give `waitId` and `verdict: "met"`.
- `extend`: nothing shows the answer yet, but waiting longer makes sense. Give `waitId`, `verdict: "extend"` and, when you can tell, `until` (an ISO time). Code cuts `until` to `escalateAfter`; without `until` the wait moves by its own span.
- `escalate`: a person must decide now (the wait looks stuck, the evidence contradicts itself, or going on could do harm). Give `waitId` and `verdict: "escalate"`. Code asks the user.

Choose `met` only on evidence you can name. When you are not sure, choose `extend`. Give exactly one action.
