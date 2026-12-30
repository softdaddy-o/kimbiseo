import type { Rec, ThreadPage, Tx } from '@kimbiseo/contracts';

/**
 * One page of a task's thread: the newest `limit` entries (the ones before `beforeSeq`, when given), oldest first, and how many entries of the
 * thread are not in it on either side.
 */
export async function threadPage(tx: Tx, q: { taskId: string; beforeSeq?: number | undefined; limit: number }, keep: (r: Rec) => boolean): Promise<{ rows: Rec[] } & Omit<ThreadPage, 'rows'>> {
  const all = (await tx.find('thread', { where: { taskId: q.taskId }, orderBy: [{ field: 'seq' }] })).filter(keep);
  const end = q.beforeSeq === undefined ? all.length : all.filter((r) => Number(r.seq) < q.beforeSeq!).length;
  const start = Math.max(0, end - q.limit);
  return { rows: all.slice(start, end), total: all.length, older: start, newer: all.length - end };
}

/** The first `limit` entries that can be read after `afterSeq` (oldest first), or the newest `limit` ones (`desc`, newest first). Less than `limit` means that there are no more. */
export async function threadWalk(tx: Tx, q: { taskId: string; afterSeq?: number | undefined; limit: number; order: 'asc' | 'desc' }, keep: (r: Rec) => boolean): Promise<Rec[]> {
  const out: Rec[] = [];
  let after = q.afterSeq;
  let before: number | undefined;
  for (;;) {
    const seq = { ...(after === undefined ? {} : { gt: after }), ...(before === undefined ? {} : { lt: before }) };
    const batch = await tx.find('thread', { where: { taskId: q.taskId, ...(Object.keys(seq).length > 0 ? { seq } : {}) }, orderBy: [{ field: 'seq', dir: q.order }], limit: q.limit });
    out.push(...batch.filter(keep));
    if (batch.length < q.limit || out.length >= q.limit) return out.slice(0, q.limit);
    const last = Number(batch.at(-1)!.seq);
    if (q.order === 'asc') after = last;
    else before = last;
  }
}
