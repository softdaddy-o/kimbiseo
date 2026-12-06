// The task transition table as pure code. Rows follow the design numbering: V1, V4, V6, V10, V15.
import type { TaskView, TransitionEvent } from '@kimbiseo/contracts';

export interface RetryPolicy {
  baseMs: number;
  capMs: number;
  maxAttempts: number;
}

export const DEFAULT_RETRY: RetryPolicy = { baseMs: 5 * 60_000, capMs: 60 * 60_000, maxAttempts: 3 };

export interface TransitionInput {
  event: TransitionEvent;
  rev: number;
  evidence: Record<string, unknown>;
}

export type Decision =
  | { ok: false; reason: string }
  | { ok: true; rule: string; to: TaskView['state']; patch: Partial<Record<keyof TaskView, unknown>> };

const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** Decides one transition from the current task. No I/O, no clock reads (the caller passes `nowMs`). */
export function decide(task: TaskView, req: TransitionInput, nowMs: number, retry: RetryPolicy): Decision {
  if (task.rev !== req.rev) return { ok: false, reason: 'rev-mismatch' };
  const ev = req.evidence;
  switch (req.event) {
    case 'create':
      return { ok: false, reason: 'create-is-not-a-transition' };

    case 'run-start': // V4
      if (task.state !== 'ready') return { ok: false, reason: 'not-ready' };
      if (!nonEmpty(ev.runId)) return { ok: false, reason: 'evidence-missing-runId' };
      return { ok: true, rule: 'V4', to: 'running', patch: { state: 'running', runId: ev.runId, nextRunAt: null } };

    case 'run-end:result': // V6 (V5 needs questions and is outside the first slice)
      if (task.state !== 'running') return { ok: false, reason: 'not-running' };
      if (!nonEmpty(ev.runId) || ev.runId !== task.runId) return { ok: false, reason: 'run-mismatch' };
      if (task.ack !== 'auto') return { ok: false, reason: 'ack-user-unsupported' };
      return { ok: true, rule: 'V6', to: 'done', patch: { state: 'done', runId: null } };

    case 'run-end:fail':
    case 'run-end:invalid':
    case 'run-end:lost': {
      // V10
      if (task.state !== 'running') return { ok: false, reason: 'not-running' };
      if (!nonEmpty(ev.runId) || ev.runId !== task.runId) return { ok: false, reason: 'run-mismatch' };
      const attempt = ev.attempt;
      if (typeof attempt !== 'number' || !Number.isInteger(attempt) || attempt < 1) return { ok: false, reason: 'evidence-missing-attempt' };
      const retryable = req.event === 'run-end:fail' ? ev.retryable === true : true;
      if (!retryable || attempt >= retry.maxAttempts) return { ok: false, reason: 'retry-exhausted' };
      const delay = Math.min(retry.capMs, retry.baseMs * 2 ** (attempt - 1));
      return {
        ok: true,
        rule: 'V10',
        to: 'ready',
        patch: { state: 'ready', runId: null, nextRunAt: new Date(nowMs + delay).toISOString() },
      };
    }

    case 'hold': // V15
      if (task.state === 'done' || task.state === 'held') return { ok: false, reason: 'not-holdable' };
      if (!nonEmpty(ev.reason)) return { ok: false, reason: 'evidence-missing-reason' };
      return {
        ok: true,
        rule: 'V15',
        to: 'held',
        patch: { state: 'held', heldFrom: task.state, heldAt: new Date(nowMs).toISOString(), runId: null, nextRunAt: null },
      };
  }
}
