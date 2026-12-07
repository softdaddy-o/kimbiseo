import type { MappedTaskState, PluginContext, Ref, RemoteIssue, RemoteViewInput, TrackerPlugin, TrackerPluginModule } from '@kimbiseo/contracts';

export const manifest: TrackerPluginModule['manifest'] = {
  slot: 'tracker',
  apiVersion: '1.0.0',
  capabilities: { mark: true, conditionalMark: true, versioned: true },
};

export interface FakeComment {
  id: string;
  text: string;
  by: string;
  localRef: string | null;
}

export interface FakeIssue {
  id: string;
  title: string;
  body: string;
  priority: number;
  /** The issue's own workflow status, which only the fake's world changes (a chat assignment needs `ready` or `backlog`). */
  status: string;
  /** The state value a push wrote. */
  state: string | null;
  closed: 'done' | 'cancelled' | null;
  reopened: boolean;
  comments: FakeComment[];
  version: number;
  linkMark: string | null;
  /** A session of the other system is live for this issue. */
  liveSession: boolean;
  /** Which installation the issue lives in (`RemoteView.site`); null when the fake names none. */
  site?: string | null;
  summaries: string[];
}

/** The outside world of the fake tracker: tests change it the way a person or an external automation would. */
export class FakeWorld {
  readonly issues = new Map<string, FakeIssue>();
  /** While true every plugin call fails, like an unreachable tracker. */
  down = false;
  /** The number of calls left to fail (then calls work again). */
  failNext = 0;
  /** Every write the plugin received, in order, for assertions. */
  readonly writes: Array<{ op: 'status' | 'comment' | 'mark'; id: string; detail: unknown }> = [];
  private n = 0;

  addIssue(over: Partial<FakeIssue> = {}): FakeIssue {
    const id = over.id ?? `EXT-${++this.n}`;
    const issue: FakeIssue = {
      id,
      title: 'external issue',
      body: 'do the work',
      priority: 500,
      status: 'ready',
      state: null,
      closed: null,
      reopened: false,
      comments: [],
      version: 1,
      linkMark: null,
      liveSession: false,
      summaries: [],
      ...over,
    };
    this.issues.set(id, issue);
    return issue;
  }

  get(id: string): FakeIssue {
    const i = this.issues.get(id);
    if (!i) throw new Error(`no fake issue ${id}`);
    return i;
  }

  /** A person edits the title, body or priority. */
  edit(id: string, patch: Partial<Pick<FakeIssue, 'title' | 'body' | 'priority'>>): void {
    Object.assign(this.get(id), patch);
    this.get(id).version += 1;
  }

  /** External automation (or a person) changes the state value that KimBiseo writes. */
  setState(id: string, state: string): void {
    const i = this.get(id);
    i.state = state;
    i.version += 1;
  }

  comment(id: string, text: string, by = 'someone'): string {
    const i = this.get(id);
    const cid = `c${i.comments.length + 1}`;
    i.comments.push({ id: cid, text, by, localRef: null });
    return cid;
  }

  close(id: string, kind: 'done' | 'cancelled' = 'done'): void {
    const i = this.get(id);
    i.closed = kind;
    i.version += 1;
  }

  reopen(id: string): void {
    const i = this.get(id);
    i.closed = null;
    i.reopened = true;
    i.version += 1;
  }

  /** Someone removes the link mark by hand. */
  removeMark(id: string): void {
    this.get(id).linkMark = null;
    this.get(id).version += 1;
  }

  /** Throws when the world is down or a failure is queued. */
  gate(): void {
    if (this.down) throw new Error('the fake tracker is unreachable');
    if (this.failNext > 0) {
      this.failNext -= 1;
      throw new Error('the fake tracker failed this call');
    }
  }
}

export interface FakeTracker extends TrackerPlugin {
  world: FakeWorld;
}

const STATE_VALUES: Record<MappedTaskState, string> = {
  backlog: 'backlog',
  ready: 'ready',
  running: 'in-progress',
  waiting: 'waiting',
  held: 'on-hold',
  done: 'resolved',
};

export function create(ctx: PluginContext): FakeTracker {
  const world = ctx.options.world instanceof FakeWorld ? ctx.options.world : new FakeWorld();
  // `options.issues` (a list of partial issues, for example from plugins.json) seeds the world, so a command line test has something to take.
  if (Array.isArray(ctx.options.issues)) for (const seed of ctx.options.issues) world.addIssue(seed as Partial<FakeIssue>);
  const touch = (i: FakeIssue): string => {
    i.version += 1;
    return String(i.version);
  };
  return {
    id: ctx.id,
    world,
    async fetch(ids) {
      world.gate();
      return ids.flatMap((id) => {
        const i = world.issues.get(id);
        return i ? [i as unknown as RemoteIssue] : [];
      });
    },
    mapRemote(r): RemoteViewInput {
      const i = r as unknown as FakeIssue;
      const blocked = i.liveSession ? 'a session of the other system is live for this issue' : i.status !== 'ready' && i.status !== 'backlog' ? `the issue is ${i.status}` : null;
      return {
        id: i.id,
        title: i.title,
        body: i.body,
        priority: i.priority,
        closed: i.closed,
        reopened: i.reopened,
        comments: i.comments.map((c) => ({ id: c.id, text: c.text, by: c.by })),
        version: String(i.version),
        linkMark: i.linkMark,
        state: i.state,
        assignBlock: blocked,
        url: `fake://${i.id}`,
        site: i.site ?? null,
      };
    },
    mapState(s, c) {
      if (s === 'waiting' && c.waitLabel) return `waiting:${c.waitLabel}`;
      return STATE_VALUES[s];
    },
    async pushStatus(ref: Ref, v) {
      world.gate();
      const i = world.get(ref.externalId);
      if (v.expectVersion !== undefined && v.expectVersion !== String(i.version)) throw new Error(`stale version ${v.expectVersion}, the issue is at ${i.version}`);
      if (v.mapped !== null) i.state = v.mapped;
      i.summaries.push(v.summary);
      world.writes.push({ op: 'status', id: i.id, detail: { mapped: v.mapped, summary: v.summary } });
      return { version: touch(i) };
    },
    async pushComment(ref: Ref, c) {
      world.gate();
      const i = world.get(ref.externalId);
      const prev = i.comments.find((x) => x.localRef === c.localRef);
      if (prev) return { externalCommentId: prev.id };
      const id = `c${i.comments.length + 1}`;
      i.comments.push({ id, text: c.text, by: 'kimbiseo', localRef: c.localRef });
      world.writes.push({ op: 'comment', id: i.id, detail: { localRef: c.localRef, text: c.text } });
      return { externalCommentId: id };
    },
    async mark(externalId, value) {
      world.gate();
      const i = world.get(externalId);
      if (value === null) {
        i.linkMark = null;
        i.version += 1;
        world.writes.push({ op: 'mark', id: i.id, detail: null });
        return;
      }
      // Conditional, as one step on the external side: refuse while a session is live or another command holds the mark.
      if (i.liveSession) return { refused: 'a session of the other system is live for this issue' };
      if (i.linkMark !== null && i.linkMark !== value) return { refused: 'the issue already carries a link mark' };
      i.linkMark = value;
      i.version += 1;
      world.writes.push({ op: 'mark', id: i.id, detail: value });
    },
    async testSeed(issue) {
      return world.addIssue(issue).id;
    },
  };
}
