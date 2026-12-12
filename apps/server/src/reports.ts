import { ContractError } from '@kimbiseo/contracts';
import type { Handlers, serverContract } from '@kimbiseo/contracts';
import { awayDocument, parseReportSince, progressDocument } from '@kimbiseo/reports';
import type { ReportSource } from '@kimbiseo/reports';

/**
 * The two report queries of the `server` module (`kim report progress` and `kim report away`, docs/architecture/reports.md). The server builds the document
 * with the code of the command (@kimbiseo/reports) from the queries of its own host, so the web page and the command show one document. Nothing is stored.
 */
export function reportHandlers(source: () => ReportSource, now: () => Date = () => new Date()): Pick<Handlers<typeof serverContract>, 'reportProgress' | 'reportAway'> {
  const when = (at: string | undefined): { at: string; date: Date } => {
    const date = at === undefined ? now() : new Date(at);
    if (Number.isNaN(date.getTime())) throw new ContractError('at is not a time');
    return { at: date.toISOString(), date };
  };
  return {
    async reportProgress(req) {
      const { at } = when(req.at);
      return (await progressDocument(source(), { at, ...(req.limit !== undefined ? { limit: req.limit } : {}), ...(req.projects !== undefined ? { projects: req.projects } : {}) })) as never;
    },
    async reportAway(req) {
      const { at, date } = when(req.at);
      let since: string | null = null;
      if (req.since !== undefined) {
        const p = parseReportSince(req.since, date);
        if (typeof p !== 'string') throw new ContractError(p.error);
        since = p;
      }
      return (await awayDocument(source(), { at, since, ...(req.limit !== undefined ? { limit: req.limit } : {}) })) as never;
    },
  };
}
