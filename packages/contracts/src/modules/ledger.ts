import { z } from 'zod';
import { defineContract } from '../contract.js';
import { traceOutboxOps } from '../trace.js';

export const TaskState = z.enum(['backlog', 'ready', 'running', 'waiting', 'held', 'done']);
export type TaskState = z.infer<typeof TaskState>;

const ts = z.string();

export const TaskView = z.object({
  id: z.string(),
  state: TaskState,
  rev: z.number().int(),
  lane: z.enum(['fast', 'normal']),
  priority: z.number().int(),
  title: z.string(),
  body: z.record(z.string(), z.unknown()),
  ack: z.enum(['auto', 'user']),
  tier: z.enum(['small', 'large']),
  nextRunAt: ts.nullable(),
  blockedBy: z.array(z.string()),
  project: z.string().nullable(),
  origin: z.string(),
  heldFrom: z.string().nullable(),
  heldAt: ts.nullable(),
  /** The run that currently holds the task: set by run-start, cleared when the run's result is applied. */
  runId: z.string().nullable(),
  createdAt: ts,
  updatedAt: ts,
});
export type TaskView = z.infer<typeof TaskView>;

export const TransitionEvent = z.enum(['create', 'run-start', 'run-end:result', 'run-end:fail', 'run-end:invalid', 'run-end:lost', 'hold']);
export type TransitionEvent = z.infer<typeof TransitionEvent>;

export const TransitionRow = z.object({
  seq: z.number().int(),
  taskId: z.string(),
  from: z.string().nullable(),
  to: z.string(),
  /** Transition table row, e.g. `V4`. */
  rule: z.string(),
  event: z.string(),
  actor: z.string(),
  rev: z.number().int(),
  evidence: z.record(z.string(), z.unknown()),
  commandId: z.string(),
  at: ts,
});
export type TransitionRow = z.infer<typeof TransitionRow>;

export const LedgerEventRow = z.object({
  seq: z.number().int(),
  type: z.string(),
  taskId: z.string(),
  actor: z.string(),
  payload: z.record(z.string(), z.unknown()),
  at: ts,
});

const Rejected = z.object({ ok: z.literal(false), reason: z.string(), state: TaskState.nullable().default(null), rev: z.number().int().nullable().default(null) });

export const CreateReq = z.object({
  commandId: z.string(),
  title: z.string().min(1),
  body: z.record(z.string(), z.unknown()).default({}),
  lane: z.enum(['fast', 'normal']).default('normal'),
  actor: z.string(),
  ack: z.enum(['auto', 'user']).default('user'),
  tier: z.enum(['small', 'large']).default('small'),
  priority: z.number().int().min(0).max(1000).default(500),
  project: z.string().nullable().default(null),
  origin: z.string().default('local'),
  /** Requested start state for a normal lane task. Fast lane tasks always start `ready`. */
  state: z.enum(['backlog', 'ready']).optional(),
});
export const CreateRes = z.union([
  z.object({ ok: z.literal(true), id: z.string(), state: TaskState, rev: z.number().int() }),
  Rejected,
]);

export const TransitionReq = z.object({
  commandId: z.string(),
  taskId: z.string(),
  event: TransitionEvent,
  rev: z.number().int(),
  actor: z.string(),
  evidence: z.record(z.string(), z.unknown()).default({}),
});
export const TransitionRes = z.union([
  z.object({ ok: z.literal(true), taskId: z.string(), state: TaskState, rev: z.number().int(), transitionSeq: z.number().int() }),
  Rejected,
]);

export const ledgerContract = defineContract({
  module: 'ledger',
  version: '1.0.0',
  commands: {
    create: { req: CreateReq, res: CreateRes },
    transition: { req: TransitionReq, res: TransitionRes },
    ...traceOutboxOps.commands,
  },
  queries: {
    get: { req: z.object({ id: z.string() }), res: TaskView.nullable() },
    find: {
      req: z.object({
        states: z.array(TaskState).optional(),
        /** Only tasks whose `nextRunAt` is empty or not later than this time. */
        dueBy: z.string().optional(),
        limit: z.number().int().min(1).max(1000).default(200),
      }),
      res: z.array(TaskView),
    },
    transitions: { req: z.object({ taskId: z.string() }), res: z.array(TransitionRow) },
    events: { req: z.object({ afterSeq: z.number().int(), limit: z.number().int().min(1).max(1000).default(200) }), res: z.array(LedgerEventRow) },
    ...traceOutboxOps.queries,
  },
});
