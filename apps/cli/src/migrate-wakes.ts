// W2 deploy step (held-and-waiting.md 7): a wake kept in the old task fields becomes a time wait through V26 (`kim task migrate-wakes`).
// A past wake fires a minute from now. A repeating wake, a waiting or a running task is reported and left alone. Dry run unless `apply`.
import type { ContractClient, ledgerContract } from '@kimbiseo/contracts';

export interface WakeMigrationRow {
  taskId: string;
  state: string;
  wakeAt: string;
  /** the time of the new wait, null when the task is left */
  at: string | null;
  action: 'would-wait' | 'waiting' | 'left' | 'refused';
  reason?: string;
}

export async function migrateWakes(ledger: ContractClient<typeof ledgerContract>, o: { apply: boolean; nowMs: number; commandId: (n: number) => string }): Promise<WakeMigrationRow[]> {
  const tasks = await ledger.find({ wakeDue: '9999-12-31T23:59:59.999Z', limit: 1000 });
  const soon = new Date(o.nowMs + 60_000).toISOString();
  const rows: WakeMigrationRow[] = [];
  for (const [i, t] of tasks.entries()) {
    const wakeAt = t.wakeAt!;
    const at = Date.parse(wakeAt) > o.nowMs + 60_000 ? wakeAt : soon;
    const leave = t.wakeEverySec !== null ? 'repeating' : t.state === 'running' ? 'running-task' : t.state === 'waiting' ? 'already-waiting' : null;
    if (leave) rows.push({ taskId: t.id, state: t.state, wakeAt, at: null, action: 'left', reason: leave });
    else if (!o.apply) rows.push({ taskId: t.id, state: t.state, wakeAt, at, action: 'would-wait' });
    else {
      const r = await ledger.setWake({ commandId: o.commandId(i), taskId: t.id, actor: 'user', at, ...(t.wakeNote ? { note: t.wakeNote, for: 'task' as const } : {}) });
      rows.push(r.ok ? { taskId: t.id, state: r.state, wakeAt, at, action: 'waiting' } : { taskId: t.id, state: t.state, wakeAt, at, action: 'refused', reason: r.reason });
    }
  }
  return rows;
}
