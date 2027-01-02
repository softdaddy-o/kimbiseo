import { ContractError, DEFAULT_OWNERS } from '@kimbiseo/contracts';
import type { Handlers, OverviewSettings, serverContract } from '@kimbiseo/contracts';
import { awayDocument, overviewDocument, parseReportSince, parseSince, progressDocument, readOwnerCards } from '@kimbiseo/reports';
import type { RunReader } from '@kimbiseo/reports';
import type { OverviewSource, ReportSource } from '@kimbiseo/reports';

/**
 * The two report queries of the `server` module (`kim report progress` and `kim report away`, docs/architecture/reports.md). The server builds the document
 * with the code of the command (@kimbiseo/reports) from the queries of its own host, so the web page and the command show one document. Nothing is stored.
 */
/**
 * The failure of a read becomes a warning in the document, and the document goes to the web caller: a message from inside the host can hold paths or query text,
 * so only a contract error (a message written for the caller) keeps its text; any other failure is told in fixed words and the cause goes to `log`.
 */
export function guardSource(src: ReportSource, log: (what: string, cause: unknown) => void = () => {}): ReportSource {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [mod, methods] of Object.entries(src as unknown as Record<string, Record<string, unknown>>)) {
    out[mod] = {};
    for (const [name, fn] of Object.entries(methods)) {
      if (typeof fn !== 'function') continue;
      out[mod]![name] = async (...args: unknown[]) => {
        try {
          return await (fn as (...a: unknown[]) => Promise<unknown>).apply(methods, args);
        } catch (e) {
          if (e instanceof ContractError) throw e;
          log(`${mod}.${name}`, e);
          throw new Error('the query failed on the server');
        }
      };
    }
  }
  return out as unknown as ReportSource;
}

export function reportHandlers(source: () => ReportSource, now: () => Date = () => new Date()): Pick<Handlers<typeof serverContract>, 'reportProgress' | 'reportAway' | 'ownerCards'> {
  const when = (at: string | undefined): { at: string; date: Date } => {
    const iso = at === undefined ? now().toISOString() : parseSince(at);
    if (iso === null) throw new ContractError('at is not an ISO time with a zone');
    return { at: iso, date: new Date(iso) };
  };
  return {
    async ownerCards() {
      // The cards of the owner's own items: the same read as `kim todo --full` (readOwnerCards), so the web has no field of its own.
      const src = source();
      const notes: Array<{ source: string; message: string }> = [];
      let items: Awaited<ReturnType<typeof src.ledger.todo>> = [];
      try {
        items = await src.ledger.todo({ actor: DEFAULT_OWNERS[0] as string, limit: 1000 });
      } catch (e) {
        // The list itself could not be read: no cards, and the page says so (a note), as for every other source.
        notes.push({ source: 'ledger.todo', message: e instanceof Error ? e.message : String(e) });
      }
      const cards = await readOwnerCards(src.ledger, items, (s, message) => notes.push({ source: s, message }), src.sessions as unknown as Partial<RunReader>);
      return { cards: Object.fromEntries(cards), notes } as never;
    },
    async reportProgress(req) {
      const { at } = when(req.at);
      return (await progressDocument(source(), { at, ...(req.limit !== undefined ? { limit: req.limit } : {}), ...(req.projects !== undefined ? { projects: req.projects } : {}) })) as never;
    },
    async reportAway(req) {
      const { at, date } = when(req.at);
      let since: string | null = null;
      if (req.since !== undefined) {
        const p = parseReportSince(req.since, date);
        if (typeof p !== 'string') throw new ContractError(p.error.replace(/--since/g, 'since'));
        since = p;
      }
      return (await awayDocument(source(), { at, since, ...(req.limit !== undefined ? { limit: req.limit } : {}) })) as never;
    },
  };
}

/** The query `server.overview`: the document of `kim overview`. `settings` is read at each call, so a change of `overview.json` needs no restart. */
export function overviewHandler(source: () => OverviewSource, settings: () => OverviewSettings | null, now: () => Date = () => new Date()): Pick<Handlers<typeof serverContract>, 'overview'> {
  return {
    async overview(req) {
      const at = req.at === undefined ? now().toISOString() : parseSince(req.at);
      if (at === null) throw new ContractError('at is not an ISO time with a zone');
      return (await overviewDocument(source(), { at, company: req.company, tag: req.tag, sort: req.sort, settings: settings() })) as never;
    },
  };
}
