import { z } from 'zod';
import { MILESTONE_TEXT_KEYS } from './project-edit.js';

// Write requests (docs/architecture/write-requests.md): a worker asks for a roadmap write it may not make. The request is an artifact of kind `request`; this file is the
// one definition of its closed vocabulary, its arguments and its stored meta. Pure: no I/O.

/** The closed vocabulary of operations a request may ask for. A new operation is a code change, never data. */
export const RequestOp = z.enum(['milestone.add', 'milestone.set', 'project.goal.set']);
export type RequestOp = z.infer<typeof RequestOp>;

const id = z.string().min(1).max(200);
const text = z.string().max(8000);

const MilestoneTexts = z.object({ title: z.string().optional(), goal: text.optional(), deliverable: text.optional(), success: text.optional() }).strict();
const ProjectSet = z
  .object({ title: z.string().optional(), text: text.optional(), group: z.string().nullable().optional(), rank: z.number().int().nullable().optional(), addTags: z.array(z.string()).optional(), removeTags: z.array(z.string()).optional() })
  .strict();
const ProjectExpectArgs = z
  .object({ title: z.string().optional(), text: z.string().optional(), group: z.string().nullable().optional(), rank: z.number().int().nullable().optional(), tags: z.array(z.string()).optional() })
  .strict();

/** The arguments of each operation, strict: a key outside the schema is refused. `expect` is the stored value the requester saw (the stale rule of `project-edit.ts`). */
export const RequestArgs = {
  'milestone.add': z.object({ projectId: id, id, title: z.string().min(1), goal: text, deliverable: text, success: text, dependsOn: z.array(id) }).strict(),
  'milestone.set': z.object({ id, set: MilestoneTexts, expect: MilestoneTexts }).strict(),
  'project.goal.set': z.object({ id, set: ProjectSet, expect: ProjectExpectArgs }).strict(),
} as const;

/**
 * A `set` request names the stored value for every field it changes (`expect-required` otherwise): one key per changed field; for a project, `tags` stands for `addTags`
 * and `removeTags`. Returns null when the request names them all, else the first missing key.
 */
export function missingExpect(op: RequestOp, args: { set?: Record<string, unknown>; expect?: Record<string, unknown> }): string | null {
  if (op === 'milestone.add') return null;
  const set = args.set ?? {};
  const expect = args.expect ?? {};
  const wanted = new Set<string>();
  for (const k of Object.keys(set)) {
    if (set[k] === undefined) continue;
    wanted.add(k === 'addTags' || k === 'removeTags' ? 'tags' : k);
  }
  if (wanted.size === 0) return 'set';
  for (const k of wanted) if (expect[k] === undefined) return k;
  for (const k of Object.keys(expect)) if (expect[k] !== undefined && !wanted.has(k)) return k;
  return null;
}

export const RequestState = z.enum(['open', 'applied', 'rejected', 'withdrawn']);
export type RequestState = z.infer<typeof RequestState>;

export const RequestResolution = z
  .object({
    by: z.string(),
    at: z.string(),
    reason: z.string().max(500).nullable(),
    result: z.object({ ok: z.boolean(), reason: z.string().nullable(), changed: z.array(z.string()) }).strict(),
  })
  .strict();

const DryRun = z.object({ ok: z.boolean(), reason: z.string().nullable(), diff: z.record(z.string(), z.object({ from: z.unknown(), to: z.unknown() }).strict()) }).strict();
const metaOf = <O extends RequestOp, A extends z.ZodType>(op: O, args: A) => z.object({ op: z.literal(op), by: z.string().min(1), args, state: RequestState, dryRun: DryRun, resolution: RequestResolution.nullable() }).strict();

/**
 * The stored `meta` of an artifact of kind `request`, one strict shape per operation: `args` is checked by the schema of the `op` that names it (a key outside it, or a wrong field, is refused),
 * and every nested object is strict. `by` is the requester (the bound principal, written by the engine, never taken from the request); the state is stored here once.
 */
export const RequestMeta = z.discriminatedUnion('op', [
  metaOf('milestone.add', RequestArgs['milestone.add']),
  metaOf('milestone.set', RequestArgs['milestone.set']),
  metaOf('project.goal.set', RequestArgs['project.goal.set']),
]);
export type RequestMeta = z.infer<typeof RequestMeta>;

/** The most `open` requests one requester may hold (a flood guard: a count that cannot be read lets the filing through). */
export const MAX_OPEN_REQUESTS = 20;
/** The most serialized bytes of the arguments of one request. */
export const MAX_REQUEST_ARGS_BYTES = 8192;

/**
 * Who may do what with a request, as data (write-requests.md 3). `file` lists the caller kinds of a bound principal; `resolve` (apply, reject) is `isOwnerActor` (the user or a
 * coordinator); `withdraw` adds the requester. Changing who may apply is changing this constant.
 */
export const REQUEST_ACTORS = {
  file: ['user', 'coordinator', 'session', 'declared'],
  resolve: 'owner-or-coordinator',
  withdraw: 'requester-or-owner-or-coordinator',
} as const;

/** The text keys of a milestone a request may set (the same four as `editMilestone`). */
export const REQUEST_MILESTONE_KEYS = MILESTONE_TEXT_KEYS;
