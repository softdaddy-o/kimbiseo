import { z } from 'zod';
import { defineContract } from '../contract.js';
import { traceOutboxOps } from '../trace.js';
import { TrackerManifestSchema } from '../tracker.js';

export const LinkState = z.enum(['ok', 'lagging', 'conflict', 'unlinked']);
export type LinkState = z.infer<typeof LinkState>;

const ts = z.string();

export const LinkView = z.object({
  id: z.string(),
  taskId: z.string(),
  tracker: z.string(),
  externalId: z.string(),
  externalUrl: z.string().nullable(),
  linkedAt: ts,
  remoteVersion: z.string().nullable(),
  /** Hash of the last synchronized value per field (echo detection). */
  fieldHashes: z.record(z.string(), z.string().nullable()),
  syncState: LinkState,
  lastPullAt: ts.nullable(),
  lastPushAt: ts.nullable(),
  conflictCount: z.number().int(),
  error: z.string().nullable(),
  /** Overwrite times per field inside the cap window. */
  overwrites: z.record(z.string(), z.array(ts)),
  attempts: z.number().int(),
  failingSince: ts.nullable(),
  nextAttemptAt: ts.nullable(),
  /** The mark value the chat assignment wrote on the external issue. */
  mark: z.string().nullable(),
  /** True from a local event until the projection of that task was pushed. */
  dirty: z.boolean(),
  /** Last local thread row already pushed. */
  threadSeq: z.number().int(),
  /** External comment id to the local reference it is paired with. */
  commentPairs: z.record(z.string(), z.string().nullable()),
});
export type LinkView = z.infer<typeof LinkView>;

export const AssignmentView = z.object({
  id: z.string(),
  commandId: z.string(),
  tracker: z.string(),
  externalId: z.string(),
  via: z.string(),
  state: z.enum(['assigning', 'done', 'cancelled']),
  at: ts,
  taskId: z.string().nullable(),
  reason: z.string().nullable(),
});
export type AssignmentView = z.infer<typeof AssignmentView>;

export const PolicyHoldView = z.object({
  id: z.string(),
  key: z.string(),
  taskId: z.string(),
  action: z.string(),
  field: z.string(),
  payloadHash: z.string(),
  state: z.enum(['pending', 'allowed', 'denied']),
  at: ts,
  reason: z.string(),
});
export type PolicyHoldView = z.infer<typeof PolicyHoldView>;

const Failed = z.object({ ok: z.literal(false), reason: z.string() });

export const SyncReport = z.object({
  pulled: z.number().int(),
  pushed: z.number().int(),
  applied: z.number().int(),
  failures: z.number().int(),
  conflicts: z.number().int(),
  recovered: z.number().int(),
});

export const trackerContract = defineContract({
  module: 'tracker',
  version: '1.2.0',
  commands: {
    /** Chat assignment (saga S5). `via` is the user entry that handed the issue over. */
    assign: {
      req: z.object({ commandId: z.string(), tracker: z.string(), externalId: z.string(), via: z.string() }),
      res: z.union([z.object({ ok: z.literal(true), taskId: z.string(), linkId: z.string() }), Failed]),
    },
    /** The user sends the work back: removes the mark, the link becomes `unlinked`, the task is held. */
    release: {
      req: z.object({ commandId: z.string(), tracker: z.string(), externalId: z.string() }),
      res: z.union([z.object({ ok: z.literal(true) }), Failed]),
    },
    /** A person fixed the cause: `conflict` or `unlinked` returns to `ok`. */
    relink: {
      req: z.object({ commandId: z.string(), tracker: z.string(), externalId: z.string() }),
      res: z.union([z.object({ ok: z.literal(true) }), Failed]),
    },
    /** One round: pull due links, push changes. Repeating a round is harmless. An unfinished assignment is continued by `assign` with its own `commandId` (the coordinator's S5 row), not here. */
    sync: { req: z.object({}).default({}), res: SyncReport, naturallyIdempotent: true },
    /** The answer to a held external write (`kim policy allow|deny <key>`). */
    policyAnswer: {
      req: z.object({ commandId: z.string(), key: z.string(), verdict: z.enum(['allow', 'deny']) }),
      res: z.union([z.object({ ok: z.literal(true) }), Failed]),
    },
    ...traceOutboxOps.commands,
  },
  queries: {
    links: {
      req: z.object({ tracker: z.string().optional(), taskId: z.string().optional(), syncState: LinkState.optional(), limit: z.number().int().min(1).max(1000).default(200) }),
      res: z.array(LinkView),
    },
    assignments: { req: z.object({ state: AssignmentView.shape.state.optional(), limit: z.number().int().min(1).max(1000).default(200) }), res: z.array(AssignmentView) },
    policyHolds: { req: z.object({ state: PolicyHoldView.shape.state.optional() }), res: z.array(PolicyHoldView) },
    /** The loaded tracker plugins (1.1): what `kim take` reads to choose the tracker when none is named. */
    plugins: {
      req: z.object({}).default({}),
      res: z.array(z.object({ id: z.string(), capabilities: TrackerManifestSchema.shape.capabilities })),
    },
    /** Input of the health signal `tracker.sync_lag`. */
    status: {
      req: z.object({}).default({}),
      res: z.object({
        links: z.record(z.string(), z.number().int()),
        /** Seconds the oldest failing link has been failing. A link of a finished task and a link whose plugin is not configured do not count (see `missingPlugins`). */
        maxLagSec: z.number().int(),
        /** The trackers that have a link of an unfinished task but no configured plugin: a configuration fault, not a lag (input of `tracker.plugin_missing`). */
        missingPlugins: z.array(z.string()).default([]),
        /** The links that need somebody: `lagging` or `conflict`, and whose task is not finished. The one list `tracker.sync_lag` reads for its conflict count, its listed links and their tasks (`links` above stays a raw count for display only). */
        openLinks: z.array(z.object({ id: z.string(), taskId: z.string(), syncState: z.enum(['lagging', 'conflict']) })).default([]),
        /** Why anything lags: `plugin-error`, `policy-ask`, `policy-deny`, `policy-recheck` (the user allowed a held write, but another policy still asks about it before sending), `policy-unavailable` (the policy could not judge a write and it is held for another try). */
        reasons: z.array(z.string()),
      }),
    },
    ...traceOutboxOps.queries,
  },
});
