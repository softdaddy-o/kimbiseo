import { z } from 'zod';
import type { PluginContext } from './provider.js';

// ---- The `tracker` slot (core 4.10, 4.12) ------------------------------------------------------

/** Where one external issue lives. */
export interface Ref {
  tracker: string;
  externalId: string;
}

/** What `fetch` returns: opaque to the core, read only through `mapRemote`. */
export type RemoteIssue = { id: string } & Record<string, unknown>;

export const RemoteCommentSchema = z.object({
  id: z.string().min(1),
  text: z.string(),
  by: z.string(),
  at: z.string().optional(),
});
export type RemoteComment = z.infer<typeof RemoteCommentSchema>;

/** The closed values of a request an external person can close. */
export const RemoteClosed = z.enum(['done', 'cancelled']);

/** The shape every tracker plugin maps its issues to. The core never reads a raw issue. */
export const RemoteViewSchema = z.object({
  id: z.string().min(1),
  title: z.string(),
  body: z.string(),
  priority: z.number().int().min(0).max(1000),
  closed: RemoteClosed.nullable(),
  /** True when the plugin knows the issue was reopened after a closure. The core also reopens a task it closed for an external closure when `closed` becomes null. */
  reopened: z.boolean().default(false),
  comments: z.array(RemoteCommentSchema),
  /**
   * Opaque version of the external record (the value `pushStatus` may check with `expectVersion`). It must differ after every change, also when
   * the content returns to an earlier value: the core builds the command ids of a pull from it. A plugin may compare only a part of it for `expectVersion`.
   */
  version: z.string(),
  /** The link mark the issue carries (a chat assignment writes it), or null. */
  linkMark: z.string().nullable(),
  /** The external state value as it is now. Compared with what `mapState` produced; null when the tracker has no mapped state. */
  state: z.string().nullable().default(null),
  /** A reason the issue cannot be handed over now (a live session in another system, not `ready` or `backlog`, and so on); null when it can. */
  assignBlock: z.string().nullable().default(null),
  url: z.string().nullable().default(null),
  /** Which installation of the tracker the issue lives in (for example the normalized host of a Jira site), or null when the plugin has one. Two issues with the same id on different sites are different issues. */
  site: z.string().nullable().default(null),
});
export type RemoteView = z.output<typeof RemoteViewSchema>;
export type RemoteViewInput = z.input<typeof RemoteViewSchema>;

/** The local task states a tracker plugin maps (the same words as the ledger). */
export type MappedTaskState = 'backlog' | 'ready' | 'running' | 'waiting' | 'held' | 'done';

export interface TrackerPlugin {
  id: string;
  /** Reads linked (or to-be-assigned) issues. An id that does not exist is left out of the answer. */
  fetch(ids: string[]): Promise<RemoteIssue[]>;
  mapRemote(r: RemoteIssue): RemoteViewInput;
  /** Local state to external state value. Null means leave the state and write only a comment. */
  mapState(s: MappedTaskState, ctx: { waitLabel?: string; askId?: string }): string | null;
  pushStatus(ref: Ref, v: { mapped: string | null; summary: string; expectVersion?: string }): Promise<{ version: string; /** True when the plugin wrote nothing (for example writes are turned off): the core does not count it as sent. */ skipped?: boolean }>;
  /** Idempotent by `localRef`: the same `localRef` twice returns the same external comment. */
  pushComment(ref: Ref, c: { localRef: string; text: string }): Promise<{ externalCommentId: string; /** True when nothing was written; the core keeps the comment unsent. */ skipped?: boolean }>;
  /**
   * Writes (value) or removes (null) the link mark of a chat assignment. A plugin that declares `conditionalMark`
   * writes only when no live or reserved session exists for the issue and otherwise answers `{ refused }`.
   */
  mark?(externalId: string, value: string | null): Promise<void | { refused: string }>;
  /**
   * Optional (added with the Jira plugin): the priority values the tracker can represent, when it has fewer than the 0 to 1000
   * of the ledger (named levels). `mapRemote` then returns one of them, and the contract tests expect the nearest to what they seeded.
   */
  priorityLevels?: readonly number[];
  /** Contract-test support: creates an issue in the plugin's own test world and returns its external id. */
  testSeed?(issue: { title: string; body: string; priority: number }): Promise<string>;
}

export const TrackerManifestSchema = z.object({
  slot: z.literal('tracker'),
  apiVersion: z.string(),
  capabilities: z.object({
    /** The plugin has `mark`. */
    mark: z.boolean(),
    /** `mark` writes only when no session is live for the issue, in one step on the external side. */
    conditionalMark: z.boolean(),
    /** `pushStatus` checks `expectVersion` and refuses a stale one. */
    versioned: z.boolean(),
  }),
});

export interface TrackerPluginModule {
  manifest: z.infer<typeof TrackerManifestSchema>;
  create(ctx: PluginContext): Promise<TrackerPlugin> | TrackerPlugin;
}

export interface TrackerCatalogEntry {
  id: string;
  capabilities: z.infer<typeof TrackerManifestSchema>['capabilities'];
}

/** Looks up a loaded tracker plugin by its plugin id. */
export interface TrackerLookup {
  get(id: string): TrackerPlugin | undefined;
  list(): TrackerCatalogEntry[];
}
