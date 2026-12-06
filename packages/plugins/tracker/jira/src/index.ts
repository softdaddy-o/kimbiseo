import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { MappedTaskState, PluginContext, Ref, RemoteIssue, RemoteViewInput, TrackerPlugin, TrackerPluginModule } from '@kimbiseo/contracts';
import { adfToText, textToAdf } from './adf.js';
import { AuthSchema, createClient } from './client.js';
import type { Client } from './client.js';
import { closureOf, isAssignable, priorityLevelsOf, priorityName, priorityOf, resolveMapping, sameName } from './mapping.js';
import type { JiraMapping } from './mapping.js';

export * from './mapping.js';
export { adfToText, textToAdf } from './adf.js';

export const manifest: TrackerPluginModule['manifest'] = {
  slot: 'tracker',
  // 1.1: the plugin uses the optional `priorityLevels` and `RemoteView.site`.
  apiVersion: '1.1.0',
  // Jira cannot write the mark and check "no session" in one step, so the mark is not conditional (core 4.10 then checks again after writing).
  capabilities: { mark: true, conditionalMark: false, versioned: true },
};

/** The first line of the one comment that carries the current-state summary. It is not shown to the core as a comment. */
export const SUMMARY_MARK = '[kimbiseo-status]';
/** The issue property that holds the link mark of a chat assignment. */
export const MARK_PROPERTY = 'kimbiseo.link';
const refMark = (localRef: string): string => `[kimbiseo-ref:${encodeURIComponent(localRef)}]`;
const REF_LINE = /\n?\[kimbiseo-ref:[^\]\n]*\]\s*$/;

const KEY = /^[A-Za-z][A-Za-z0-9_]*-\d+$/;
const FIELDS = 'summary,description,priority,status,resolution,updated';

export const OptionsSchema = z.object({
  /** The address of the Jira site (a setting value, never a default). */
  baseUrl: z
    .string()
    .url()
    .refine((u) => /^https?:$/.test(new URL(u).protocol), 'baseUrl must be http or https')
    .refine((u) => !new URL(u).username && !new URL(u).password, 'baseUrl must not carry credentials; use auth'),
  /** The account reference: names of environment variables only. */
  auth: AuthSchema.default({ type: 'none' }),
  /** Whether the plugin writes to Jira (status, comments, link mark). Off by default: pushes are skipped and the mark is refused. */
  write: z.boolean().default(false),
  /** Overlay on the built-in mapping table (core 4.18: carries its own `schemaVersion`). */
  mapping: z.unknown().optional(),
  /** Contract tests only: the project key `testSeed` creates issues in. Honoured only for a loopback address. */
  testProject: z.string().min(1).optional(),
  timeoutMs: z.number().int().min(100).max(120_000).default(15_000),
  pageSize: z.number().int().min(1).max(100).default(100),
});
export type JiraOptions = z.infer<typeof OptionsSchema>;

interface JiraIssue {
  key?: string;
  fields?: {
    summary?: string;
    description?: unknown;
    priority?: { name?: string } | null;
    status?: { name?: string; statusCategory?: { key?: string } } | null;
    resolution?: { name?: string } | null;
    updated?: string;
  };
  properties?: Record<string, { mark?: unknown } | undefined>;
}
interface JiraComment {
  id: string;
  body?: unknown;
  author?: { displayName?: string; accountId?: string; emailAddress?: string } | null;
  created?: string;
}
interface Raw {
  id: string;
  issue: JiraIssue;
  comments: JiraComment[];
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 16);

/**
 * The version of an issue: `<updated>~<content hash>`. `updated` only grows, so a value that returns to an earlier content (closed, reopened,
 * closed again) still gets a new version, and the core, which builds command ids from it, never replays an old command.
 * `expectVersion` compares the content part only: a comment moves `updated` too and must not make a state write look stale.
 */
function versionOf(i: JiraIssue): string {
  const f = i.fields ?? {};
  const hash = sha(JSON.stringify([f.status?.name ?? null, f.resolution?.name ?? null, f.summary ?? null, adfToText(f.description), f.priority?.name ?? null]));
  return `${f.updated ?? ''}~${hash}`;
}
const contentOf = (version: string): string => version.slice(version.lastIndexOf('~') + 1);

const isLoopback = (baseUrl: string): boolean => ['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname);

export interface JiraTracker extends TrackerPlugin {
  readonly mapping: JiraMapping;
}

export function create(ctx: PluginContext): JiraTracker {
  const o = OptionsSchema.parse(ctx.options);
  const mapping = resolveMapping(o.mapping);
  const http: Client = createClient({ baseUrl: o.baseUrl, auth: o.auth, timeoutMs: o.timeoutMs });
  /** The site the issues live in: the host (and a non-default port) of the configured address, lower case. */
  const site = new URL(o.baseUrl).host.toLowerCase();
  const issuePath = (key: string): string => `/rest/api/3/issue/${encodeURIComponent(key)}`;

  const getIssue = async (key: string): Promise<JiraIssue | null> => {
    if (!KEY.test(key)) return null;
    return (await http.request('GET', issuePath(key), { query: { fields: FIELDS, properties: MARK_PROPERTY } })) as JiraIssue | null;
  };

  /** Every comment of an issue, page by page. */
  const getComments = async (key: string): Promise<JiraComment[]> => {
    const all: JiraComment[] = [];
    for (let startAt = 0; ; ) {
      const page = (await http.request('GET', `${issuePath(key)}/comment`, { query: { startAt, maxResults: o.pageSize, orderBy: 'created' } })) as { comments?: JiraComment[]; total?: number } | null;
      const got = page?.comments ?? [];
      all.push(...got);
      startAt += got.length;
      if (got.length === 0 || startAt >= (page?.total ?? 0)) break;
    }
    return all;
  };

  const need = async (key: string): Promise<JiraIssue> => {
    const i = await getIssue(key);
    if (!i) throw new Error(`the Jira issue ${key} was not found`);
    return i;
  };

  const commentText = (c: JiraComment): string => adfToText(c.body);

  return {
    id: ctx.id,
    mapping,
    priorityLevels: priorityLevelsOf(mapping),

    async fetch(ids) {
      const out: RemoteIssue[] = [];
      for (const id of ids) {
        const issue = await getIssue(id);
        if (!issue) continue;
        const raw: Raw = { id, issue, comments: await getComments(id) };
        out.push(raw as unknown as RemoteIssue);
      }
      return out;
    },

    mapRemote(r): RemoteViewInput {
      const { id, issue, comments } = r as unknown as Raw;
      const f = issue.fields ?? {};
      const status = f.status?.name ?? null;
      const closedByStatus = f.status?.statusCategory?.key === 'done' || Boolean(f.resolution);
      const closed = closedByStatus ? closureOf(mapping, f.resolution?.name) : null;
      const mark = issue.properties?.[MARK_PROPERTY]?.mark;
      return {
        id,
        title: f.summary ?? '',
        body: adfToText(f.description),
        priority: priorityOf(mapping, f.priority?.name),
        closed,
        reopened: false,
        comments: comments
          .filter((c) => !commentText(c).startsWith(SUMMARY_MARK))
          .map((c) => ({ id: c.id, text: commentText(c).replace(REF_LINE, ''), by: c.author?.displayName ?? c.author?.accountId ?? 'unknown', ...(c.created ? { at: c.created } : {}) })),
        version: versionOf(issue),
        linkMark: typeof mark === 'string' ? mark : null,
        state: status,
        assignBlock: closed || status === null || isAssignable(mapping, status) ? null : `the issue is ${status}`,
        url: `${http.baseUrl}/browse/${encodeURIComponent(id)}`,
        site,
      };
    },

    mapState(s: MappedTaskState) {
      return mapping.states[s];
    },

    async pushStatus(ref: Ref, v) {
      const key = ref.externalId;
      const issue = await need(key);
      const current = versionOf(issue);
      if (!o.write) return { version: current, skipped: true };
      if (v.expectVersion !== undefined && contentOf(v.expectVersion) !== contentOf(current)) throw new Error(`stale version ${v.expectVersion}, the issue is at ${current}`);

      const from = issue.fields?.status?.name ?? '';
      if (v.mapped !== null && !sameName(from, v.mapped)) {
        const list = (await http.request('GET', `${issuePath(key)}/transitions`)) as { transitions?: Array<{ id: string; to?: { name?: string } }> } | null;
        const hit = list?.transitions?.find((t) => t.to?.name && sameName(t.to.name, v.mapped as string));
        if (!hit) throw new Error(`Jira offers no transition from "${from}" to "${v.mapped}" for ${key}`);
        await http.request('POST', `${issuePath(key)}/transitions`, { body: { transition: { id: hit.id } } });
      }

      // The summary: one comment, edited in place, so the issue does not fill with status lines.
      const text = `${SUMMARY_MARK}\n${v.summary}`;
      const existing = (await getComments(key)).find((c) => commentText(c).startsWith(SUMMARY_MARK));
      if (!existing) await http.request('POST', `${issuePath(key)}/comment`, { body: { body: textToAdf(text) } });
      else if (commentText(existing) !== text) await http.request('PUT', `${issuePath(key)}/comment/${encodeURIComponent(existing.id)}`, { body: { body: textToAdf(text) } });

      return { version: versionOf(await need(key)) };
    },

    async pushComment(ref: Ref, c) {
      if (!o.write) return { externalCommentId: `skipped:${c.localRef}`, skipped: true };
      const mark = refMark(c.localRef);
      const prev = (await getComments(ref.externalId)).find((x) => commentText(x).includes(mark));
      if (prev) return { externalCommentId: prev.id };
      const made = (await http.request('POST', `${issuePath(ref.externalId)}/comment`, { body: { body: textToAdf(`${c.text}\n${mark}`) } })) as { id?: string } | null;
      if (!made?.id) throw new Error(`Jira did not return the id of the new comment on ${ref.externalId}`);
      return { externalCommentId: made.id };
    },

    async mark(externalId, value) {
      if (!o.write) return { refused: 'writes to Jira are turned off for this tracker' };
      const prop = `${issuePath(externalId)}/properties/${encodeURIComponent(MARK_PROPERTY)}`;
      await need(externalId);
      if (value === null) {
        await http.request('DELETE', prop);
        return;
      }
      // Best effort: Jira cannot do the check and the write in one step, so the core checks again after this write.
      const now = (await http.request('GET', prop)) as { value?: { mark?: unknown } } | null;
      const held = now?.value?.mark;
      if (typeof held === 'string' && held !== value) return { refused: 'the issue already carries a link mark' };
      await http.request('PUT', prop, { body: { mark: value } });
    },

    async testSeed(issue) {
      if (!o.testProject) throw new Error('testSeed needs the option testProject');
      if (!isLoopback(o.baseUrl)) throw new Error('testSeed creates issues, so it only runs against a loopback address');
      const made = (await http.request('POST', '/rest/api/3/issue', {
        body: { fields: { project: { key: o.testProject }, summary: issue.title, description: textToAdf(issue.body), issuetype: { name: 'Task' }, priority: { name: priorityName(mapping, issue.priority) } } },
      })) as { key?: string } | null;
      if (!made?.key) throw new Error('the Jira site did not return the key of the new issue');
      return made.key;
    },
  };
}
