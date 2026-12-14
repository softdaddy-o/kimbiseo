import { stat } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Clock, ContractClient, TaskView, TraceInput, WaitView, ledgerContract, resourcesContract } from '@kimbiseo/contracts';
import { iso } from '@kimbiseo/contracts';

// ---- The wait engine (roadmap M6 6.2, core-schema 5.2 and 5.6 steps 1 and 2): code releases every wait it can decide -------------

/** Defaults of the wait step. `scanMs` spaces the reads of the open waits; the round itself runs at most every 2 seconds. */
export const WAIT_DEFAULTS = { scanMs: 5_000, limit: 1000 } as const;
/** The longest a file wait's look at the disk may take. */
export const FILE_STAT_TIMEOUT_MS = 2_000;

export interface WaitEngineOptions {
  /** Milliseconds between two looks at the open waits. Default 5 seconds. */
  scanMs?: number;
}

/** What the code reads to decide a wait. Each reader answers `null` when it cannot tell (the wait then only rechecks at its `until`). */
export interface WaitFacts {
  /** The state of a task, or null when there is no such task. */
  taskState(id: string): Promise<string | null>;
  /** The state of a lease (`granted` and the others), or null when it cannot be read. */
  leaseState(id: string): Promise<string | null>;
  /** The modification time of a file in milliseconds, `undefined` when the file does not exist, null when it cannot be read. */
  fileMtimeMs(path: string): Promise<number | undefined | null>;
}

type Part = { kind: string; on: Record<string, unknown> };

/**
 * Is the condition of a wait (or of one part of a composite wait) true (core-schema 5.2)? `null` when the code cannot tell now:
 * an `external` wait (the signal path is not built), a `judgment` wait (only a judgment run decides it), a lease the resources module
 * cannot read, a file path that is not absolute. An undecided wait is never released; it rechecks at `until` and then escalates.
 */
export async function decidePart(part: Part, task: Pick<TaskView, 'blockedBy'>, nowMs: number, facts: WaitFacts): Promise<boolean | null> {
  const on = part.on;
  switch (part.kind) {
    case 'time': {
      const at = Date.parse(String(on.at));
      return Number.isFinite(at) ? nowMs >= at : null;
    }
    case 'task': {
      // The targets are the task's `blockedBy`, the only source of truth (5.2). An empty list is never met.
      if (task.blockedBy.length === 0) return false;
      const done: boolean[] = [];
      for (const id of task.blockedBy) done.push((await facts.taskState(id)) === 'done');
      return on.mode === 'any' ? done.some(Boolean) : done.every(Boolean);
    }
    case 'lease': {
      const ids = Array.isArray(on.leaseIds) ? (on.leaseIds as unknown[]).filter((x): x is string => typeof x === 'string') : [];
      if (ids.length === 0) return null;
      let unknown = false;
      for (const id of ids) {
        const s = await facts.leaseState(id);
        if (s === null) unknown = true;
        else if (s !== 'granted') return false;
      }
      return unknown ? null : true;
    }
    case 'file': {
      const path = typeof on.path === 'string' ? on.path : '';
      const after = Date.parse(String(on.after));
      // A network or device path (`\\host\share`, `//host`, `\\?\`) is never opened: the host would connect to a server a worker named.
      if (!isAbsolute(path) || /^[\\/]{2}/.test(path) || !Number.isFinite(after)) return null;
      const m = await facts.fileMtimeMs(path);
      if (m === null) return null;
      return m !== undefined && m >= after;
    }
    default:
      return null;
  }
}

/** The whole wait: a composite is all or any of its parts (depth 1); an undecided part keeps it undecided unless the others already decide it. */
export async function decideWait(w: Pick<WaitView, 'kind' | 'on'>, task: Pick<TaskView, 'blockedBy'>, nowMs: number, facts: WaitFacts): Promise<boolean | null> {
  if (w.kind !== 'composite') return decidePart({ kind: w.kind, on: (w.on ?? {}) as Record<string, unknown> }, task, nowMs, facts);
  const on = (w.on ?? {}) as { mode?: string; parts?: Part[] };
  const parts = Array.isArray(on.parts) ? on.parts : [];
  if (parts.length === 0) return null;
  const results: Array<boolean | null> = [];
  for (const p of parts) results.push(await decidePart(p, task, nowMs, facts));
  if (on.mode === 'any') return results.includes(true) ? true : results.every((r) => r === false) ? false : null;
  return results.includes(false) ? false : results.every((r) => r === true) ? true : null;
}

/** Facts read through the ledger, the resources module (optional) and the file system. Every read failure is `null`: fail-open means "cannot tell", never "met". */
export function liveFacts(ledger: ContractClient<typeof ledgerContract>, resources: ContractClient<typeof resourcesContract> | undefined): WaitFacts {
  return {
    async taskState(id) {
      try {
        return (await ledger.get({ id }))?.state ?? null;
      } catch {
        return null;
      }
    },
    async leaseState(id) {
      if (!resources) return null;
      try {
        return (await resources.lease({ leaseId: id }))?.state ?? null;
      } catch {
        return null;
      }
    },
    async fileMtimeMs(path) {
      // A slow disk never holds the round: no answer within the limit is "cannot tell".
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<null>((res) => {
        timer = setTimeout(() => res(null), FILE_STAT_TIMEOUT_MS);
      });
      const read = stat(path).then(
        (s) => s.mtimeMs,
        (e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? undefined : null),
      );
      try {
        return await Promise.race([read, late]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

interface Deps {
  ledger: ContractClient<typeof ledgerContract>;
  facts: WaitFacts;
  clock: Clock;
  opts?: WaitEngineOptions;
  trace: (t: Omit<TraceInput, 'component' | 'actor'>) => Promise<unknown>;
}

export interface WaitEngine {
  /** One look at the open waits: releases the met ones (V12) and handles the due ones (V13). Returns the number of transitions applied. */
  tick(): Promise<number>;
}

/**
 * Steps 1 and 2 of the round (core-schema 5.6). One indexed read of the open waits per `scanMs`:
 * - a wait whose condition the code finds true is released with `wait-met` (V12, or V12h for a held task);
 * - a wait whose `until` has come is handed to `wait-expired`, and the ledger applies the stored policy (V13r recheck, V13e escalation, V13f fail);
 *   a `judgment` wait is put in the judgment queue there (the event `wait.judgment-queued`) and J3 decides it.
 * The decisions are code only; no model is called. Every transition has a deterministic command id, so a repeat writes nothing.
 */
export function createWaitEngine(d: Deps): WaitEngine {
  const scanMs = d.opts?.scanMs ?? WAIT_DEFAULTS.scanMs;
  let lastScanMs = Number.NEGATIVE_INFINITY;
  /** One trace per wait and reason, so a wait that cannot be decided does not write an event every round. */
  const said = new Set<string>();

  async function once(key: string, t: Omit<TraceInput, 'component' | 'actor'>): Promise<void> {
    if (said.has(key)) return;
    said.add(key);
    await d.trace(t);
  }

  async function tick(): Promise<number> {
    const nowMs = d.clock.now().getTime();
    if (nowMs - lastScanMs < scanMs) return 0;
    lastScanMs = nowMs;
    let applied = 0;
    // A failing read never stops the round (the other steps go on); the waits are looked at again after `scanMs`.
    let open: WaitView[];
    try {
      open = await d.ledger.waits({ open: true, limit: WAIT_DEFAULTS.limit });
    } catch (e) {
      await once(`read:${(e as Error).message}`, { kind: 'failure', name: 'dispatcher.wait.refused', reason: 'read-failed', inputs: { detail: (e as Error).message }, outcome: 'unchanged' }).catch(() => {});
      return 0;
    }
    for (const w of open) {
      try {
        const task = await d.ledger.get({ id: w.taskId });
        if (!task || (task.state !== 'waiting' && task.state !== 'held')) continue;
        const due = Date.parse(w.until) <= nowMs;
        if (w.kind !== 'judgment') {
          const met = await decideWait(w, task, nowMs, d.facts);
          if (met === true) {
            const r = await d.ledger.transition({ commandId: `wait-met:${w.id}`, taskId: task.id, event: 'wait-met', rev: task.rev, actor: 'dispatcher', evidence: { waitId: w.id, kind: w.kind } });
            if (r.ok) {
              applied++;
              continue;
            }
            // A refused release still lets the deadline work, so a wait never stalls on a refusal.
            await once(`met:${w.id}:${r.reason}`, { kind: 'failure', name: 'dispatcher.wait.refused', taskId: task.id, reason: r.reason, inputs: { waitId: w.id, kind: w.kind, event: 'wait-met' }, outcome: 'refused' });
          }
          if (met === null && !due) await once(`undecided:${w.id}`, { kind: 'decision', name: 'dispatcher.wait.undecided', taskId: task.id, reason: w.kind, inputs: { waitId: w.id, kind: w.kind, until: w.until }, outcome: 'recheck-at-until' });
        }
        // A held task has no deadline processing (5.1): only a met condition closes its wait.
        if (!due || task.state !== 'waiting') continue;
        const r = await d.ledger.transition({ commandId: `wait-expired:${w.id}:${w.until}`, taskId: task.id, event: 'wait-expired', rev: task.rev, actor: 'dispatcher', evidence: { waitId: w.id, until: w.until } });
        if (r.ok) applied++;
        else await once(`expired:${w.id}:${w.until}:${r.reason}`, { kind: 'failure', name: 'dispatcher.wait.refused', taskId: task.id, reason: r.reason, inputs: { waitId: w.id, kind: w.kind, event: 'wait-expired', until: w.until }, outcome: 'refused' });
      } catch (e) {
        await once(`error:${w.id}`, { kind: 'failure', name: 'dispatcher.wait.refused', taskId: w.taskId, reason: 'error', inputs: { waitId: w.id, kind: w.kind, detail: (e as Error).message, at: iso(d.clock.now()) }, outcome: 'unchanged' }).catch(() => {});
      }
    }
    return applied;
  }

  return { tick };
}
