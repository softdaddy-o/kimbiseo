# What the audit checks

This text is read by the audit itself, in plain language. To change it, edit `audit.md` in the settings folder (`kim audit checks --write` puts a copy of this text there). Each `## ` heading is one check: add one, change one or delete one. The next audit works by the new text; nothing has to be built or restarted.

The audit sees these facts: tasks at work (state, who does it, hours since the last change, last entry, what it waits for, open questions, failed runs, whether it has a report), tasks finished in the last 3 days, projects with their milestones and number of tasks, live runs, granted resources, open questions. The backlog is only counted. A check that needs another fact cannot work.

How serious:
- critical: somebody loses work, time on a machine or a deadline now.
- warning: it stands still and nobody will notice by himself.
- info: worth knowing, nothing is lost by waiting.

Who acts: `owner` only when no one else can do it. `coordinator` when it must be arranged. `worker` when the one who does the task can end it. `resource-holder` for a granted resource.

Report the most important things. When more than 10 subjects meet the same check, report the 10 that matter most.

## Task stands still

A task is `running`, has no open question, and had no change and no entry for more than 24 hours. Or it is `waiting` and the end of its wait has passed (`waitEndsInHours` is below 0). A task that waits for a time that is still ahead is fine, and so is a reminder.

## Held and forgotten

A task is `held` for more than 7 days. When the last entry gives a reason that still holds, it is fine.

## Run without a sign

A live run gave no sign for more than 2 hours. A run of a person or the owner gives no signs and is fine.

## Runs keep failing

Two or more runs of one task failed in the last day. Say what the last entry gives as the cause.

## Active project without work

A project is `active`, has a milestone that is not done, and has no task at work. Name the milestone that has no open task, or the project when it has no milestone at all. A project that is `planned` or `parked` is fine.

## Grant past its plan

A granted resource is more than 2 hours past its plan. It is `critical` when the holder gave no sign for more than an hour, because the machine then stands idle.

## Question waits too long

A question is open for more than 24 hours. `who` is the one in `askedOf`: a question with the coordinator has not reached the owner yet. Name the task and what depends on it.

## Owner asked without a report

A question asks the owner to decide or to check a result, and its task has no report to read.

## Finished without a result

A task was finished in the last 3 days and has neither a result nor a report. A task that was cancelled or abandoned is fine.

## Instruction not followed

The last entry of a task shows that a rule was not followed. Examples: it says that something is done and names nothing that proves it; it promises to do better and names no change; the owner asked for something and the entries go on without it. Quote the words that show it.
