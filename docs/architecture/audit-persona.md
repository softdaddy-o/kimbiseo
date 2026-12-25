# Audit persona

## Schema

`AuditFinding` is the single ledger-facing record. `id` is deterministic from `kind` and `subjectId`. `kind` is one of stalled-task, stalled-session, empty-roadmap, idle-milestone, instruction-violation, grant-held-too-long, result-unsubmitted, chair-item-missing-report. `severity` is info, warning, or critical. `taskId` identifies the target task when one exists. `source` names the ledger collection, keys, and observation time. `evidence` contains only code-derived values. `owner` is coordinator, worker, chair, or resource-owner. `action` is always `kim chat` with a reason code. `state` starts open. `firstSeenAt` is the round that first saw it (again, when it was gone); `lastSeenAt` is the round that stored this record, not the last round that saw it. The thread entry of a finding is written once, also when it comes back.

The ledger collections are the source of truth. Findings are a derived audit record and are written back as a system thread entry on the target task through `addThread`. The audit detector never edits a run, grant, task, or session. The LLM may summarize finding records after detection and cannot create or suppress a finding.

## Transition table

| When | Who | Condition | Transition |
|---|---|---|---|
| Every 30-minute due slot | scheduler | `auditSchedule` slot is due | read ledger snapshot and run detector |
| Detection | audit code | rule predicate is true | create the deterministic finding; store it when it is new or back, or when its severity, owner, task or evidence (an age left out) is not that of its newest record; else store nothing |
| No detection of a stored finding | audit code | its newest record is not `resolved` | store the finding with the state `resolved` |
| The facts cannot be read | audit code | a read fails | the round is left out and said in the log; nothing is stored, so nothing looks gone |
| Finding with task target | audit code | target task exists | append system `kim chat` entry with finding evidence |
| Human or coordinator response | coordinator/chair | ledger command acknowledges or resolves | finding lifecycle is updated by the ledger command |

The schedule is window-less and uses the existing dispatcher clock and slot state. The detector is pure and therefore testable without an editor, process, or LLM.
