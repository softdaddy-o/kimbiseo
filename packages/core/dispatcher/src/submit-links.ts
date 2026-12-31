/**
 * The link to the page where the owner submits a change list, for a page that serves several workspaces (plugin option `submitLink` with `{workspace}`).
 *
 * The page itself is the one source of which workspace a change list belongs to: it is asked for its workspaces (`submitWorkspaces.list`), then for the change list in each of them
 * (`submitWorkspaces.check`). The workspace that answers for this change list gives the link. No answer, an error or a second match gives no link: a missing link is better than one that
 * leads to a refusal. Nothing is stored; the answers are kept in memory for a short time, because the pages ask at every load.
 */
export interface SubmitPage {
  /** A template with `{change}` and maybe `{workspace}`. */
  link: string;
  /** Answers `{ workspaces: [{ id }] }`. */
  list?: string | undefined;
  /** A template with `{change}` and `{workspace}`: status 200 and the same `change` in the answer when this workspace holds it; any other status when it does not. */
  check?: string | undefined;
}

export interface SubmitLinksOptions {
  now: () => number;
  warn: (message: string, facts: Record<string, unknown>) => void;
  fetch?: typeof fetch;
  /** How long a page waits for the links; the search goes on and its answer is there for the next load. */
  waitMs?: number;
  requestMs?: number;
}

const FOUND_MS = 10 * 60_000;
const NOT_FOUND_MS = 60_000;
const AT_ONCE = 4;
const MAX_WORKSPACES = 64;
const CHANGE = /^[1-9][0-9]{0,9}$/;
const WORKSPACE = /^[A-Za-z0-9_-]{1,64}$/;

const fill = (template: string, change: string, workspace?: string): string => {
  const s = template.split('{change}').join(change);
  return workspace === undefined ? s : s.split('{workspace}').join(workspace);
};

/** The page of a workspace entry, from its options; null: the entry names none. */
export function submitPageOf(options: Record<string, unknown> | undefined): SubmitPage | null {
  if (typeof options?.submitLink !== 'string') return null;
  const w = options.submitWorkspaces as { list?: unknown; check?: unknown } | undefined;
  return { link: options.submitLink, list: typeof w?.list === 'string' ? w.list : undefined, check: typeof w?.check === 'string' ? w.check : undefined };
}

export function createSubmitLinks(opts: SubmitLinksOptions) {
  const get = opts.fetch ?? fetch;
  const waitMs = opts.waitMs ?? 3000;
  const requestMs = opts.requestMs ?? 5000;
  const known = new Map<string, { until: number; workspace: string | null }>();
  const running = new Map<string, Promise<string | null>>();
  /** The searches run one after the other: each asks the page once per workspace, and the page starts a program for each question. */
  let last: Promise<unknown> = Promise.resolve();

  async function read(url: string): Promise<{ status: number; body: unknown }> {
    const res = await get(url, { redirect: 'error', signal: AbortSignal.timeout(requestMs) });
    return { status: res.status, body: res.status === 200 ? await res.json() : (await res.body?.cancel(), null) };
  }

  async function search(page: SubmitPage, change: string): Promise<string | null> {
    if (!page.list || !page.check) throw new Error('submitLink names {workspace}, but submitWorkspaces.list and .check are not both set');
    const check = page.check;
    if (!check.includes('{change}') || !check.includes('{workspace}')) throw new Error('submitWorkspaces.check must name {change} and {workspace}');
    const listed = await read(page.list);
    const rows = (listed.body as { workspaces?: unknown } | null)?.workspaces;
    if (!Array.isArray(rows)) throw new Error(`the submit page did not list its workspaces (status ${listed.status})`);
    const ids = [...new Set(rows.map((r) => (r as { id?: unknown } | null)?.id).filter((id): id is string => typeof id === 'string' && WORKSPACE.test(id)))].slice(0, MAX_WORKSPACES);
    const matches: string[] = [];
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < ids.length) {
        const id = ids[next++]!;
        // A workspace that cannot be read does not hide the one that holds the change list.
        const answer = await read(fill(check, change, id)).catch(() => null);
        if (answer?.status === 200 && String((answer.body as { change?: unknown } | null)?.change) === change) matches.push(id);
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, worker));
    return matches.length === 1 ? matches[0]! : null;
  }

  /** The workspace of a change list: from memory, else one search for all who ask at the same time. It never fails. */
  function workspaceOf(page: SubmitPage, change: string): Promise<string | null> {
    const key = JSON.stringify([page.list, page.check, change]);
    const have = known.get(key);
    if (have && have.until > opts.now()) return Promise.resolve(have.workspace);
    const already = running.get(key);
    if (already) return already;
    const turn = last.then(() => search(page, change));
    last = turn.catch(() => undefined);
    const p = turn
      .catch((e: unknown) => {
        opts.warn('the workspace of a change list could not be read from the submit page, so it gets no link', { event: 'dispatcher.submit_link_failed', change, error: e instanceof Error ? e.message : String(e) });
        return null;
      })
      .then((workspace) => {
        const now = opts.now();
        for (const [k, v] of known) if (v.until <= now) known.delete(k);
        known.set(key, { workspace, until: now + (workspace === null ? NOT_FOUND_MS : FOUND_MS) });
        running.delete(key);
        return workspace;
      });
    running.set(key, p);
    return p;
  }

  return {
    /** One link per item, in the order given; null: the change list stays text. */
    async links(items: ReadonlyArray<{ change: string; page: SubmitPage | null }>): Promise<Array<string | null>> {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<null>((done) => { timer = setTimeout(() => done(null), waitMs); });
      try {
        return await Promise.all(items.map(async ({ change, page }) => {
          if (!page) return null;
          if (!page.link.includes('{workspace}')) return fill(page.link, change);
          if (!CHANGE.test(change)) return null;
          const workspace = await Promise.race([workspaceOf(page, change), late]);
          return workspace === null ? null : fill(page.link, change, workspace);
        }));
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
