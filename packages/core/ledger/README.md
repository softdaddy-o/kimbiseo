# @kimbiseo/ledger

A small task ledger you can use on its own: tasks, waits, questions, a post thread, an inbox, projects,
milestones, artifacts, and an append-only log of every state change. It needs only a storage handle.

What it guarantees:

- **One transition table.** Every state change is a row of `TRANSITION_TABLE` (`src/model.ts`), decided by code from the task, the open waits and the open question. Nothing is decided from free text.
- **Nine invariants** (at most one open wait, at most one open question, a waiting task has exactly one open wait, ...). They are checked at the end of every write transaction. A write that breaks one is rolled back whole.
- **Idempotent commands.** Every command carries a `commandId`. Sending the same one again returns the first answer and writes nothing.
- **Every change leaves a record.** A transition writes a `transitions` row, an `events` row and a `decision` trace event. A refusal writes a `failure` trace event. Both can be found by `taskId`.

## Use it alone

```ts
import { createLedger } from '@kimbiseo/ledger';
import { createInprocTransport, client, createMemoryStorage } from '@kimbiseo/sdk/testing';
import { ledgerContract } from '@kimbiseo/contracts';

const storage = await createMemoryStorage();                 // any Storage works
const ledger = await createLedger({ storage: storage.namespace('ledger') });
const t = createInprocTransport();
t.mount(ledgerContract, ledger.handlers);
const kim = client(ledgerContract, t);

const task = await kim.create({ commandId: 'c1', title: 'write the report', actor: 'user', ack: 'auto' });
if (!task.ok) throw new Error(task.reason);
await kim.transition({ commandId: 'c2', taskId: task.id, event: 'promote', rev: 1, actor: 'user' }); // backlog -> ready
console.log(await kim.transitions({ taskId: task.id }));
```

The same handlers run behind `inproc`, `stdio` and `socket` transports; the result is the same.

## Who may do what

`EVENT_ACTORS` lists, per event, which kinds of actor may send it: `user`, `dispatcher`, `judgment` (a judgment run), or `tracker:<id>`.
A judgment run does not change state itself. It sends actions through `applyJudgment`, and only ops the ledger has a schema for are applied (which ops a site may request is the dispatcher's policy, not the ledger's). Each action is its own transaction. A refused action is recorded and the others still run.

## Settings

`createLedger({ retry, waits, exhaustion })`:

| setting | default | meaning |
|---|---|---|
| `retry` | 5 min base, 1 h cap, 3 attempts | back-off for a failed run (V10) |
| `waits.spanMinMs` | 15 min | shortest recheck interval of a wait |
| `waits.escalateMinMs` | 24 h | shortest time before a wait is sent to the user |
| `waits.judgmentSpanMinMs` | 60 min | shortest span of a judgment wait |
| `exhaustion` | `reject` | with no retry left, `reject` leaves the choice to the caller; `judgment` opens a judgment wait (V11) |
