import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

// A fake Jira REST v3 server on a loopback port, for the tests of the Jira plugin and of everything that runs it. Only the endpoints the plugin uses exist. Tests change the world the way a
// person or an automation would, and read what the plugin sent (the request log).

export interface FakeComment {
  id: string;
  /** ADF, as Jira sends it. */
  body: unknown;
  author: { displayName: string; accountId: string };
  created: string;
}

export interface FakeIssueRow {
  key: string;
  summary: string;
  description: unknown;
  priority: string;
  status: string;
  resolution: string | null;
  comments: FakeComment[];
  props: Record<string, unknown>;
  updated: number;
}

export interface RequestRecord {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  authorization: string | undefined;
}

const CATEGORY: Record<string, 'new' | 'indeterminate' | 'done'> = { 'To Do': 'new', Backlog: 'new', Open: 'new', 'In Progress': 'indeterminate', 'In Review': 'indeterminate', Done: 'done', "Won't Do": 'done' };

export const para = (text: string): unknown => ({ type: 'doc', version: 1, content: [{ type: 'paragraph', content: text ? [{ type: 'text', text }] : [] }] });

export class FakeJiraWorld {
  readonly issues = new Map<string, FakeIssueRow>();
  readonly requests: RequestRecord[] = [];
  /** When set, a request must carry exactly this Authorization header. */
  requireAuth: string | null = null;
  /** The next calls answer this status (then it clears), for failure tests. */
  failNext: { status: number; count: number } | null = null;
  /** Statuses a transition may lead to; `null` means any known status. */
  workflow: string[] | null = null;
  /** How many comments one page returns at most (to exercise paging). */
  pageLimit = 100;
  private n = 0;
  private tick = 1;

  /** Marks an issue as changed (Jira's `updated` moves on every write, comments included). */
  touch(row: FakeIssueRow): void {
    row.updated = this.tick++;
  }

  addIssue(over: Partial<FakeIssueRow> = {}): FakeIssueRow {
    const key = over.key ?? `PROJ-${++this.n}`;
    const row: FakeIssueRow = { key, summary: 'jira issue', description: para('do the work'), priority: 'Medium', status: 'To Do', resolution: null, comments: [], props: {}, updated: this.tick++, ...over };
    this.issues.set(key, row);
    return row;
  }

  get(key: string): FakeIssueRow {
    const r = this.issues.get(key);
    if (!r) throw new Error(`no fake issue ${key}`);
    return r;
  }

  /** A person edits the title, description or priority. */
  edit(key: string, patch: { summary?: string; descriptionText?: string; priority?: string }): void {
    const r = this.get(key);
    if (patch.summary !== undefined) r.summary = patch.summary;
    if (patch.descriptionText !== undefined) r.description = para(patch.descriptionText);
    if (patch.priority !== undefined) r.priority = patch.priority;
    r.updated = this.tick++;
  }

  /** A person moves the issue to a status (and, for a closing status, sets the resolution). */
  setStatus(key: string, status: string, resolution?: string): void {
    const r = this.get(key);
    r.status = status;
    r.resolution = CATEGORY[status] === 'done' ? (resolution ?? status) : null;
    r.updated = this.tick++;
  }

  comment(key: string, text: string, by = 'Some Person'): string {
    const r = this.get(key);
    const id = String(1000 + r.comments.length + 1);
    r.comments.push({ id, body: para(text), author: { displayName: by, accountId: `acc-${by}` }, created: `2030-01-01T00:00:${String(r.comments.length).padStart(2, '0')}.000+0000` });
    r.updated = this.tick++;
    return id;
  }

  /** Comment texts (plain, one ADF paragraph per line joined by newline). */
  commentTexts(key: string): string[] {
    return this.get(key).comments.map((c) => textOf(c.body));
  }

  writes(): RequestRecord[] {
    return this.requests.filter((r) => r.method !== 'GET');
  }
}

function textOf(adf: unknown): string {
  const doc = adf as { content?: Array<{ content?: Array<{ text?: string }> }> };
  return (doc.content ?? []).map((p) => (p.content ?? []).map((t) => t.text ?? '').join('')).join('\n');
}

export interface FakeJira {
  url: string;
  world: FakeJiraWorld;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : undefined;
}

export async function startFakeJira(world = new FakeJiraWorld()): Promise<FakeJira> {
  const send = (res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void => {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const body = await readBody(req);
      const query = Object.fromEntries(url.searchParams.entries());
      world.requests.push({ method: req.method ?? 'GET', path: url.pathname, query, body, authorization: req.headers.authorization });
      if (world.requireAuth !== null && req.headers.authorization !== world.requireAuth) return send(res, 401, { errorMessages: ['You are not authenticated'] });
      if (world.failNext && world.failNext.count > 0) {
        world.failNext.count -= 1;
        const status = world.failNext.status;
        if (world.failNext.count === 0) world.failNext = null;
        return send(res, status, { errorMessages: [`injected failure ${status}`] }, status === 429 ? { 'Retry-After': '30' } : {});
      }
      const m = req.method ?? 'GET';
      const path = url.pathname;

      if (m === 'POST' && path === '/rest/api/3/issue') {
        const f = (body as { fields: { summary: string; description?: unknown; priority?: { name: string } } }).fields;
        const row = world.addIssue({ summary: f.summary, description: f.description ?? para(''), priority: f.priority?.name ?? 'Medium' });
        return send(res, 201, { id: String(row.updated), key: row.key });
      }
      const mm = /^\/rest\/api\/3\/issue\/([^/]+)(?:\/(comment|transitions|properties)(?:\/(.+))?)?$/.exec(path);
      if (!mm) return send(res, 404, { errorMessages: ['no such endpoint'] });
      const key = decodeURIComponent(mm[1]!);
      const row = world.issues.get(key);
      if (!row) return send(res, 404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
      const sub = mm[2];
      const rest = mm[3] ? decodeURIComponent(mm[3]) : undefined;

      if (!sub && m === 'GET') {
        const props = (query.properties ?? '').split(',').filter(Boolean);
        return send(res, 200, {
          key: row.key,
          fields: {
            summary: row.summary,
            description: row.description,
            priority: { name: row.priority },
            status: { name: row.status, statusCategory: { key: CATEGORY[row.status] ?? 'indeterminate' } },
            resolution: row.resolution ? { name: row.resolution } : null,
            updated: `2030-01-01T00:00:${String(row.updated).padStart(2, '0')}.000+0000`,
          },
          properties: Object.fromEntries(props.filter((p) => p in row.props).map((p) => [p, row.props[p]])),
        });
      }
      if (sub === 'comment') {
        if (m === 'GET') {
          const startAt = Number(query.startAt ?? 0);
          const max = Math.min(Number(query.maxResults ?? 50), world.pageLimit);
          return send(res, 200, { startAt, maxResults: max, total: row.comments.length, comments: row.comments.slice(startAt, startAt + max) });
        }
        if (m === 'POST') {
          const id = String(1000 + row.comments.length + 1);
          row.comments.push({ id, body: (body as { body: unknown }).body, author: { displayName: 'KimBiseo Account', accountId: 'acc-kb' }, created: `2030-01-01T00:01:${String(row.comments.length).padStart(2, '0')}.000+0000` });
          world.touch(row);
          return send(res, 201, { id });
        }
        if (m === 'PUT' && rest) {
          const c = row.comments.find((x) => x.id === rest);
          if (!c) return send(res, 404, { errorMessages: ['no such comment'] });
          c.body = (body as { body: unknown }).body;
          world.touch(row);
          return send(res, 200, { id: c.id });
        }
      }
      if (sub === 'transitions') {
        const targets = (world.workflow ?? Object.keys(CATEGORY)).filter((s) => s !== row.status);
        if (m === 'GET') return send(res, 200, { transitions: targets.map((s) => ({ id: `t-${s}`, name: s, to: { name: s, statusCategory: { key: CATEGORY[s] } } })) });
        if (m === 'POST') {
          const id = (body as { transition: { id: string } }).transition.id;
          const to = targets.find((s) => `t-${s}` === id);
          if (!to) return send(res, 400, { errorMessages: ['Transition is not valid for this issue'] });
          world.setStatus(key, to);
          return send(res, 204);
        }
      }
      if (sub === 'properties' && rest) {
        if (m === 'GET') return rest in row.props ? send(res, 200, { key: rest, value: row.props[rest] }) : send(res, 404, { errorMessages: ['no such property'] });
        if (m === 'PUT') {
          row.props[rest] = body;
          world.touch(row);
          return send(res, 200);
        }
        if (m === 'DELETE') {
          if (!(rest in row.props)) return send(res, 404, { errorMessages: ['no such property'] });
          delete row.props[rest];
          world.touch(row);
          return send(res, 204);
        }
      }
      return send(res, 405, { errorMessages: ['method not allowed'] });
    })().catch((e: unknown) => send(res, 500, { errorMessages: [String((e as Error).message)] }));
  });

  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    world,
    close: () => new Promise<void>((ok) => (server.closeAllConnections(), server.close(() => ok()))),
  };
}
