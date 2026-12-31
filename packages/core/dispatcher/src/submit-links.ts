/**
 * The link to the page where the owner submits a change list, for a page that serves several workspaces (plugin option `submitLink` with `{workspace}`).
 *
 * The page itself is the one source of which workspace a change list belongs to: it is asked for its workspaces (`submitWorkspaces.list`), then for the change list in each of them
 * (`submitWorkspaces.check`). The workspace that answers for this change list gives the link. No answer, an error or a second match gives no link: a missing link is better than one that
 * leads to a refusal. Nothing is stored; the answers are kept in memory for a short time, because the pages ask at every load.
 *
 * What a broken page can cost is bounded per page, not per change list: its workspaces are read once a minute, also when that fails; a workspace that does not answer is left out for a
 * minute; and a search that has waited its turn for half a minute is given up.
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
/** How long a search may wait for its turn; after that the change list counts as not found, and a later load asks for it. So a slow page never builds a queue longer than this. */
const TURN_MS = 30_000;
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
  /** What each submit page said about its workspaces, and which of them did not answer. */
  const pages = new Map<string, { until: number; ids: Promise<string[]>; silent: Map<string, number> }>();
  /** The searches run one after the other: each asks the page once per workspace, and the page starts a program for each question. */
  let last: Promise<unknown> = Promise.resolve();

  async function read(url: string): Promise<{ status: number; body: unknown }> {
    const res = await get(url, { redirect: 'error', signal: AbortSignal.timeout(requestMs) });
    return { status: res.status, body: res.status === 200 ? await res.json() : (await res.body?.cancel(), null) };
  }

  async function workspacesOf(page: SubmitPage): Promise<string[]> {
    if (!page.list || !page.check) throw new Error('submitLink names {workspace}, but submitWorkspaces.list and .check are not both set');
    if (!page.check.includes('{change}') || !page.check.includes('{workspace}')) throw new Error('submitWorkspaces.check must name {change} and {workspace}');
    const listed = await read(page.list);
    const rows = (listed.body as { workspaces?: unknown } | null)?.workspaces;
    if (!Array.isArray(rows)) throw new Error(`the submit page did not list its workspaces (status ${listed.status})`);
    return [...new Set(rows.map((r) => (r as { id?: unknown } | null)?.id).filter((id): id is string => typeof id === 'string' && WORKSPACE.test(id)))].slice(0, MAX_WORKSPACES);
  }

  /** The state of a page, read again when it is older than a minute. A failure is kept as long as an answer, and is logged once. */
  function stateOf(page: SubmitPage) {
    const key = JSON.stringify([page.list, page.check]);
    const have = pages.get(key);
    if (have && have.until > opts.now()) return have;
    const ids = workspacesOf(page).catch((e: unknown): string[] => {
      opts.warn('the workspaces of the submit page could not be read, so its change lists get no link', { event: 'dispatcher.submit_link_failed', error: e instanceof Error ? e.message : String(e) });
      return [];
    });
    const state = { until: opts.now() + NOT_FOUND_MS, ids, silent: have?.silent ?? new Map<string, number>() };
    pages.set(key, state);
    return state;
  }

  async function search(page: SubmitPage, change: string): Promise<string | null> {
    const { ids, silent } = stateOf(page);
    const asked = (await ids).filter((id) => (silent.get(id) ?? 0) <= opts.now());
    const matches: string[] = [];
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < asked.length) {
        const id = asked[next++]!;
        try {
          const answer = await read(fill(page.check!, change, id));
          if (answer.status === 200 && String((answer.body as { change?: unknown } | null)?.change) === change) matches.push(id);
        } catch {
          // A workspace that does not answer does not hide the one that holds the change list, and does not cost every change list its time limit.
          silent.set(id, opts.now() + NOT_FOUND_MS);
        }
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
    const giveUp = opts.now() + TURN_MS;
    const p = last.then(() => (opts.now() > giveUp ? null : search(page, change))).then((workspace) => {
      const now = opts.now();
      for (const [k, v] of known) if (v.until <= now) known.delete(k);
      known.set(key, { workspace, until: now + (workspace === null ? NOT_FOUND_MS : FOUND_MS) });
      running.delete(key);
      return workspace;
    });
    last = p;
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
          if (!page || !CHANGE.test(change)) return null;
          if (!page.link.includes('{workspace}')) return fill(page.link, change);
          const workspace = await Promise.race([workspaceOf(page, change), late]);
          return workspace === null ? null : fill(page.link, change, workspace);
        }));
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
