import { z } from 'zod';
import { Assignees } from '../actors.js';
import { ExecutorInput } from './ledger.js';
import { RunView, WorkerKind } from './sessions.js';
import { ResultKindSchema } from '../result-kind.js';
import { defineContract } from '../contract.js';
import { UnitType } from '../vcs-conflicts.js';
import { traceOutboxOps } from '../trace.js';

/** The session grants of the claimer for the task when a claim ends: given back by the server unless `keepGrants`, or still held (occupancy-u8-workarounds.md item 5). */
export const ClaimGrants = z.object({
  released: z.array(z.object({ leaseId: z.string(), resourceId: z.string() })).default([]),
  held: z.array(z.object({ leaseId: z.string(), resourceId: z.string(), state: z.string() })).default([]),
});
export type ClaimGrants = z.infer<typeof ClaimGrants>;

export const TickReport = z.object({
  /** Number of runs whose result was applied this round. */
  applied: z.number().int(),
  /** Number of runs started this round. */
  started: z.number().int(),
  /** Set when due work exists but nothing could be started (no provider, start failures). */
  stalled: z.string().nullable(),
});

export const dispatcherContract = defineContract({
  module: 'dispatcher',
  version: '1.24.0',
  commands: {
    /** One round. Every step uses deterministic command ids, so repeating a round is harmless. */
    tick: { req: z.object({}).default({}), res: TickReport, naturallyIdempotent: true },
    /** Asks for an audit judgment now, whatever changed since the last one (audit-persona.md). Owner or coordinator. The run starts in one of the next rounds. */
    auditRun: { req: z.object({ commandId: z.string(), actor: z.string() }), res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null) }), naturallyIdempotent: true },
    /** The owner or a coordinator has seen an open finding: it is not told again while it lasts. */
    auditAck: { req: z.object({ commandId: z.string(), actor: z.string(), id: z.string() }), res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null) }), naturallyIdempotent: true },
    /**
     * V25 with a check the ledger cannot make: the executor of a task is refused while any run of the task is live (`task-has-live-run`).
     * The request goes to the ledger with the caller's principal as `actor`, so the owner check of the ledger applies to the caller and not to the dispatcher.
     */
    setExecutor: {
      req: z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), executor: ExecutorInput.nullable(), reason: z.string().default('') }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), state: z.string().nullable().default(null), rev: z.number().int().nullable().default(null) }),
    },
    /** A1 with the same check as `setExecutor`: the assignees of a task are refused while any run of the task is live (`task-has-live-run`). `assignees` null inherits the project's set. The caller's principal is the actor. */
    setAssignees: {
      req: z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), assignees: Assignees.nullable(), reason: z.string().default('') }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), state: z.string().nullable().default(null), rev: z.number().int().nullable().default(null) }),
    },
    /**
     * V31 (vcs-conflicts.md 4.2): the task owns an existing unit (`unit`) or a new one the plugin makes (`unit: null`, a session may ask for this only while it holds the task's live run).
     * The dispatcher asks the workspace plugin of the task's project on this machine (`describeUnit` or `createUnit`) and then writes the ledger step as the actor `dispatcher`.
     * `machine` is null (this machine); another machine is refused `machine-unsupported` until the remote protocol carries it.
     */
    claimUnit: {
      req: z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), unit: z.object({ type: UnitType, ref: z.string().min(1).max(200) }).nullable().default(null), machine: z.string().nullable().default(null) }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), state: z.string().nullable().default(null), rev: z.number().int().nullable().default(null), unitKey: z.string().nullable().default(null), ref: z.string().nullable().default(null) }),
    },
    /** V31 release: the owner or a coordinator gives a unit up; the unit key is the one `claimUnit` answered. */
    releaseUnit: {
      req: z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), unitKey: z.string().regex(/^[0-9a-f]{16}$/) }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), state: z.string().nullable().default(null), rev: z.number().int().nullable().default(null) }),
    },
    /** V32 with the check the ledger cannot make: the tier of a task is refused while any run of the task is live (`task-has-live-run`). The caller's principal is the actor. */
    setTier: {
      req: z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), tier: z.enum(['small', 'large']), reason: z.string().default('') }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), state: z.string().nullable().default(null), rev: z.number().int().nullable().default(null) }),
    },
    /** V28 with the check the ledger cannot make: the project of a task is refused while any run of the task is live (`task-has-live-run`). The caller's principal is the actor. */
    setProject: {
      req: z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), project: z.string().min(1).nullable(), reason: z.string().default('') }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), state: z.string().nullable().default(null), rev: z.number().int().nullable().default(null) }),
    },
    /**
     * X2 and X2d (dual-execution.md section 13): a worker outside the dispatcher takes a `ready` task whose effective executor is `external`. The saga opens an
     * `external` run and then sends V4 with the evidence `{ runId, claimedBy }`; a refused V4 cancels the new run. The caller is the principal: a session or
     * declared caller claims for itself; `workerKind` person needs a user or coordinator caller and owner needs the user. A repeat by the claimer returns the same run.
     */
    claim: {
      req: z.object({
        commandId: z.string(),
        taskId: z.string(),
        actor: z.string(),
        workerKind: WorkerKind.default('session'),
        /** `person:<name>` for a person; absent for a session and the owner. */
        workerId: z.string().min(1).nullable().default(null),
        /** Lease of a session claim in seconds (default 3600); ignored for a person or the owner, who have none. */
        ttlSec: z.number().int().min(300).max(86_400).nullable().default(null),
        due: z.string().nullable().default(null),
        provider: z.string().default('other'),
        model: z.string().default('unknown'),
        account: z.string().nullable().default(null),
        host: z.string().default(''),
        cwd: z.string().default(''),
      }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), run: RunView.nullable().default(null), state: z.string().nullable().default(null), rev: z.number().int().nullable().default(null) }),
    },
    /** X12: the claimer (or the owner or a coordinator, who may take a run from anyone) gives the running task to a person or to the owner: the old run ends, a new external run starts for the new worker. */
    handover: {
      req: z.object({
        commandId: z.string(),
        taskId: z.string(),
        actor: z.string(),
        /** `person:<name>` or `owner`. */
        to: z.string().min(1),
        note: z.string().default(''),
        due: z.string().nullable().default(null),
        usage: z.object({ input: z.number(), cachedInput: z.number(), output: z.number(), costUsd: z.number().optional() }).nullable().default(null),
        /** Keep the session grants this claimer holds for the task (the next step uses the same machine). Default: they are given back when the claim ends. */
        keepGrants: z.boolean().default(false),
      }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), run: RunView.nullable().default(null), state: z.string().nullable().default(null), rev: z.number().int().nullable().default(null), grants: ClaimGrants.default({ released: [], held: [] }) }),
    },
    /** X4 to X6: the claimer ends its run with a result, a next step or a failure; the result is applied to the task by the same call. */
    submit: {
      req: z.object({
        commandId: z.string(),
        taskId: z.string(),
        actor: z.string(),
        outcome: z.enum(['result', 'next', 'fail']),
        /** The text of the result, of the next step, or the failure detail. */
        text: z.string().default(''),
        summary: z.string().default(''),
        ack: z.enum(['user', 'auto']).default('auto'),
        /** What the result concludes: `done`, `progress` or `blocked` (default `done`). */
        resultKind: ResultKindSchema.default('unstated'),
        /** Required for a review step, refused for a work step. */
        verdict: z.enum(['approve', 'changes']).nullable().default(null),
        usage: z.object({ input: z.number(), cachedInput: z.number(), output: z.number(), costUsd: z.number().optional() }).nullable().default(null),
        /** Keep the session grants this claimer holds for the task (the next step uses the same machine). Default: they are given back when the claim ends. */
        keepGrants: z.boolean().default(false),
      }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), state: z.string().nullable().default(null), rev: z.number().int().nullable().default(null), grants: ClaimGrants.default({ released: [], held: [] }) }),
    },
    /**
     * X11 and X8: gives the task back (the task goes `ready` with the note as its next step). `to: 'kim'` also sets the executor to `kim` and is for the owner or a
     * coordinator. `force` releases a run someone else holds (owner or coordinator). The claimer or, for a person or owner run, the user may hand back.
     */
    handback: {
      req: z.object({ commandId: z.string(), taskId: z.string(), actor: z.string(), note: z.string().default(''), to: z.literal('kim').nullable().default(null), force: z.boolean().default(false), usage: z.object({ input: z.number(), cachedInput: z.number(), output: z.number(), costUsd: z.number().optional() }).nullable().default(null), waitFor: z.object({ kind: z.enum(['time', 'task']), on: z.record(z.string(), z.unknown()), until: z.string().optional(), label: z.string().optional(), /** Who a time wait with a note is for, as in `ledger.setWake`: `owner` assigns the task to the owner in the step that ends the run (owner or coordinator only). */ for: z.enum(['owner', 'task']).optional() }).nullable().default(null) , keepGrants: z.boolean().default(false), /** A5: who is asked next; `assignees: null` is inherit. Applied in the same ledger step that ends the run (the result of the end carries it), for the owner or a coordinator; not with `to`. */ assignTo: z.object({ assignees: z.array(z.string().min(1)).nullable() }).nullable().default(null) }),
      res: z.object({ ok: z.boolean(), reason: z.string().nullable().default(null), state: z.string().nullable().default(null), rev: z.number().int().nullable().default(null), grants: ClaimGrants.default({ released: [], held: [] }) }),
    },
    ...traceOutboxOps.commands,
  },
  queries: {
    /** How far the judgment batch has read the thread of each task: an entry after `seq` is still new to it. */
    judgmentPositions: { req: z.object({}).default({}), res: z.array(z.object({ taskId: z.string(), seq: z.number().int() })) },
    status: {
      req: z.object({}).default({}),
      res: z.object({
        activeRuns: z.number().int(),
        /** Ready tasks this dispatcher is responsible for (effective executor kim); tasks for an external worker are not counted. */
        ready: z.number().int(),
        running: z.number().int(),
        /** Cross-module inconsistencies found by the last reconciliation step (09 4.14); the source of `saga.inconsistency_age`. */
        /** `taskId` is null for an unfinished chat assignment (S5): no task exists yet, and `assignmentId` names its intent row (1.1). */
        inconsistencies: z.array(z.object({ row: z.string(), taskId: z.string().nullable(), runId: z.string().nullable(), ageSec: z.number(), assignmentId: z.string().nullable().default(null) })).default([]),
        oldestInconsistencyAgeSec: z.number().nullable().default(null),
        /** Set while the newest judgment run was refused because the program cannot keep a judgment inside its limits; null after a judgment that ended with an answer. The source of `dispatcher.judgment_refused`. */
        judgmentRefused: z.object({ at: z.string(), detail: z.string() }).nullable().default(null),
      }),
    },
    /** The findings of the audit (the newest record of each), its last judgment and the instruction it works by. `enabled` is false where the server runs no background work. */
    audit: {
      req: z.object({}).default({}),
      res: z.object({
        enabled: z.boolean(),
        instruction: z.object({ source: z.enum(['file', 'built-in']), checks: z.array(z.string()), text: z.string() }).nullable(),
        lastRound: z.object({ at: z.string(), summary: z.string(), reported: z.number().int(), opened: z.number().int(), resolved: z.number().int(), tokens: z.object({ input: z.number(), cachedInput: z.number(), output: z.number() }).nullable(), /** The subjects (`kind:id`) that did not fit into what it read: it says nothing about them. */ leftOut: z.array(z.string()).default([]) }).nullable(),
        /** A judgment that failed after the last good one, as long as the server runs. */
        lastFailure: z.object({ at: z.string(), why: z.string() }).nullable(),
        findings: z.array(
          z.object({
            id: z.string(), check: z.string(), subject: z.object({ kind: z.string(), id: z.string() }), taskId: z.string().nullable(), severity: z.enum(['info', 'warning', 'critical']), who: z.string(), reason: z.string(), next: z.string(),
            state: z.enum(['open', 'acknowledged', 'resolved']), firstSeenAt: z.string(), at: z.string(), note: z.string().nullable(),
          }),
        ),
      }),
    },
    /**
     * The ready tasks in the order the dispatcher takes them, each with what the last round did with it. `executor` is the effective executor; `external`
     * is never started here. `skipped` is the reason code the round recorded when it passed the task over (`since` is when); `next` is a task no round has passed over.
     */
    queue: {
      req: z.object({ limit: z.number().int().min(1).max(500).default(100) }).default({ limit: 100 }),
      res: z.object({
        rows: z.array(
          z.object({
            taskId: z.string(),
            title: z.string(),
            project: z.string().nullable(),
            priority: z.number().int(),
            executor: z.enum(['kim', 'external']),
            /** The effective set of actors asked to perform the task (the task's own, else its project's, else `kimbiseo:auto`). */
            assignees: z.array(z.string()).default([]),
            /** Not due yet (`nextRunAt` in the future). */
            notBefore: z.string().nullable(),
            status: z.enum(['next', 'skipped', 'external', 'not-due']),
            reason: z.string().nullable(),
            detail: z.string().nullable(),
            since: z.string().nullable(),
            /** R1: the task waits for a review that nobody can give (the owner wrote the result and is the only asked actor); the owner clears it by adding an assignee. Derived on every read, never stored. */
            noEligibleReviewer: z.boolean().default(false),
          }),
        ),
        total: z.number().int(),
      }),
    },
    /**
     * The owner's pending change lists in the workspaces of this machine whose plugin lists them (read-only, kept 60 seconds). `available` is false when no workspace
     * of this machine can list change lists. `workspace` is the key of the machines file.
     */
    pendingChanges: {
      req: z.object({}).default({}),
      res: z.object({
        available: z.boolean(),
        error: z.string().nullable().default(null),
        rows: z.array(z.object({ workspace: z.string(), change: z.string(), description: z.string(), files: z.number().int(), ready: z.boolean(), notReady: z.array(z.string()), link: z.string().nullable() })),
      }),
    },
    /**
     * Where the owner submits each change list: the plugin option `submitLink` of the workspace entry that serves the project of its task on this machine (the same entry a run of that project uses), `{change}` replaced by the ref. No entry or no option: a null link. An item without a project (not given, null or empty) gets a null link, never a guess; also when the machine has a `*` entry.
     * A template with `{workspace}` belongs to a submit page that serves several workspaces: the page is asked which one holds the change list (plugin option `submitWorkspaces`); when none answers for it, the link is null.
     * KimBiseo lists no change lists for it, so the answer does not depend on a listing.
     */
    changeLink: {
      req: z.object({ items: z.array(z.object({ ref: z.string(), project: z.string().nullable().optional() })).max(1000).default([]) }).default({ items: [] }),
      res: z.object({ rows: z.array(z.object({ ref: z.string(), link: z.string().nullable() })) }),
    },
    /**
     * What the running server loaded from `machines.json` and how much of it is in use now (placement.md 3): per provider its cap and live runs, per machine
     * its cap and live runs, and the workspace keys mapped there (plugin id only: options may hold paths or user names and are never sent).
     */
    placement: {
      req: z.object({}).default({}),
      res: z.object({
        providers: z.array(z.object({ id: z.string(), maxRuns: z.number().int().nullable(), live: z.number().int() })),
        machines: z.array(
          z.object({
            id: z.string(),
            local: z.boolean(),
            /** The plugin id of its link, `runner` for a resident runner, or null for the local machine. */
            via: z.string().nullable(),
            maxRuns: z.number().int().nullable(),
            /** The cap the dispatcher applies now: its `maxRuns`, else the default (1 on a linked machine; on the local machine 1 unless several places are enabled), or null for no cap. */
            effectiveMax: z.number().int().nullable(),
            live: z.number().int(),
            /** The time of day in which no run is alive there (placement.md 2b), or null. */
            quietHours: z.object({ from: z.string(), to: z.string(), until: z.string() }).nullable().default(null),
            workspaces: z.array(z.object({ key: z.string(), plugin: z.string() })),
          }),
        ),
      }),
    },
    ...traceOutboxOps.queries,
  },
});
