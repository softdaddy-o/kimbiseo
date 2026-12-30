import type { ContractClient, ThreadPage, ThreadView, ledgerContract } from '@kimbiseo/contracts';

type Ledger = ContractClient<typeof ledgerContract>;

/** What a page leaves out. `total` and `older` are null when the server is an older one: it cannot count, and whether there are older entries is not known. */
export interface ThreadCut {
  total: number | null;
  older: number | null;
  newer: number;
}

/** The server is an older one without this operation (a command line or a script that is newer than the server it talks to). */
export const lacksOperation = (e: unknown): boolean => /is not in the contract/.test(String((e as Error)?.message ?? e));

/** The newest entries of a thread, or the ones before `beforeSeq`, oldest first, and what is left out; on an older server read with the query it has. */
export async function threadTail(ledger: Pick<Ledger, 'threadPage' | 'thread'>, q: { taskId: string; limit: number; beforeSeq?: number }): Promise<{ rows: ThreadView[]; cut: ThreadCut }> {
  let page: ThreadPage;
  try {
    page = await ledger.threadPage(q);
  } catch (e) {
    if (!lacksOperation(e)) throw e;
    if (q.beforeSeq !== undefined) throw new Error('this server cannot page back through a thread yet (it is older than this command)');
    const newest = await ledger.thread({ taskId: q.taskId, order: 'desc', limit: q.limit });
    return { rows: newest.reverse(), cut: { total: null, older: null, newer: 0 } };
  }
  const { rows, ...cut } = page;
  return { rows, cut };
}

/** The line above the entries in `kim show`: how many are shown and what is left out; null for a thread that is known to be empty. */
export function threadHeading(taskId: string, rows: readonly ThreadView[], { total, older, newer }: ThreadCut): string | null {
  if (total === null || older === null) return `thread (${rows.length} shown; this server cannot count: older entries may exist):`;
  if (total === 0) return null;
  const left = [older > 0 ? `${older} older not shown${rows[0] ? `: kim show ${taskId} --before ${rows[0].seq}` : ''}` : '', newer > 0 ? `${newer} newer not shown: kim show ${taskId}` : ''].filter((x) => x !== '');
  return `thread (${rows.length}${left.length > 0 ? ` of ${total}; ${left.join('; ')}` : ''}):`;
}
