// The one wording of "what a task is doing" (held-and-waiting.md 5). The board, the CLI and the reports print it and keep no wording of
// their own. `key` is the English text with `{name}` slots, the key a locale translates like every other board text; `vals` fill the slots
// (a string, or `{ at: iso }` for a time the reader formats); `text` is the English text filled in. Pure: no clock, no store.
import { formatTaskId } from './task-id.js';

type Rec = Record<string, unknown>;

/** The parts of a wait the label reads (a `WaitView` fits). */
export interface LabelWait {
  kind: string;
  on: unknown;
  label?: string;
}

/** The hold of a held task, as `ledger.holds` derives it. */
export interface LabelHold {
  decider: string;
  reason: string;
}

export interface StateLabelInput {
  task: { state: string; blockedBy: readonly string[] };
  openWait: LabelWait | null;
  hold: LabelHold | null;
  /** Formats a time for `text` (`HH:MM` within the next 24 hours, else `MM-DD HH:MM`, local time). Default: `localTime(Date.now())`. */
  time?: (iso: string) => string;
  /** The longest reason kept; a longer one ends with an ellipsis. Default: whole. */
  reasonMax?: number;
}

export type LabelVal = string | { at: string };

export interface StateLabel {
  state: string;
  key: string;
  vals: Record<string, LabelVal>;
  text: string;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** `HH:MM` when `iso` is within 24 hours after `nowMs`, else `MM-DD HH:MM`, in the local time zone of the process. */
export function localTime(nowMs: number): (iso: string) => string {
  return (iso) => {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso;
    const d = new Date(ms);
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return ms >= nowMs && ms - nowMs < 24 * 3600_000 ? hm : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
  };
}

function cut(text: string, max: number | undefined): string {
  if (max === undefined || text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

type Part = { key: string; vals: Record<string, LabelVal> };

/** What one wait (or one part of a `composite`) waits for, without the leading "waiting — ". */
function waitPart(w: LabelWait, blockedBy: readonly string[], fill: (p: Part) => string): Part {
  const on = (w.on !== null && typeof w.on === 'object' ? w.on : {}) as Rec;
  switch (w.kind) {
    case 'time':
      return { key: 'until {time}', vals: { time: { at: String(on.at ?? '') } } };
    case 'task': {
      const names = blockedBy.map((id) => formatTaskId(id));
      if (names.length === 0) return { key: 'until its predecessors are done', vals: {} };
      if (names.length === 1) return { key: 'until {task} is done', vals: { task: names[0]! } };
      const vals = { tasks: names.slice(0, -1).join(', '), last: names[names.length - 1]! };
      return on.mode === 'any' ? { key: 'until {tasks} or {last} is done', vals } : { key: 'until {tasks} and {last} are done', vals };
    }
    case 'lease': {
      const name = w.label && w.label.trim() ? w.label.trim() : Array.isArray(on.leaseIds) ? (on.leaseIds as unknown[]).map(String).join(', ') : 'a resource';
      return { key: 'until {resource} is free', vals: { resource: name } };
    }
    case 'vcs': {
      // The wait the ledger writes (vcs-conflicts.md 4.1) is `{ machine, project, plugin, conflicts }`; the first conflict names what is held: a path, else the holder unit.
      // A reader that has derived the holding task (the ledger stores none) may put it on the conflict as `holderTask`.
      const first = (Array.isArray(on.conflicts) && on.conflicts.length > 0 && on.conflicts[0] !== null && typeof on.conflicts[0] === 'object' ? on.conflicts[0] : {}) as Rec;
      const resource = (first.resource !== null && typeof first.resource === 'object' ? first.resource : {}) as Rec;
      const holderUnit = ((first.holder as Rec | undefined)?.unit ?? {}) as Rec;
      const path = resource.type === 'path' && typeof resource.id === 'string' ? resource.id : typeof holderUnit.ref === 'string' ? holderUnit.ref : typeof resource.id === 'string' ? resource.id : w.label || 'a workspace unit';
      const holder = typeof first.holderTask === 'string' ? first.holderTask : undefined;
      return holder !== undefined ? { key: 'until {path} is released ({task})', vals: { path, task: formatTaskId(holder) } } : { key: 'until {path} is released', vals: { path } };
    }
    case 'judgment':
      return { key: 'for a judgment', vals: {} };
    case 'external':
      return { key: 'for a signal from {source}', vals: { source: typeof on.source === 'string' ? on.source : 'external' } };
    case 'file': {
      const path = typeof on.path === 'string' ? on.path : '';
      return { key: 'for file {name}', vals: { name: path.split(/[\\/]/).pop() || path } };
    }
    case 'composite': {
      // The parts are joined in English text: a locale translates the joined form only as one value.
      const parts = Array.isArray(on.parts) ? (on.parts as LabelWait[]) : [];
      const what = parts.map((p) => fill(waitPart(p, blockedBy, fill))).join(on.mode === 'any' ? ' or ' : ' and ');
      return { key: '{what}', vals: { what } };
    }
    default:
      return { key: '{what}', vals: { what: w.label || w.kind } };
  }
}

/** The state, the locale key with its values, and the English text a task shows (held-and-waiting.md 5). */
export function stateLabel(input: StateLabelInput): StateLabel {
  const { task, openWait, hold } = input;
  const time = input.time ?? localTime(Date.now());
  const fill = (p: Part): string => p.key.replace(/\{(\w+)\}/g, (all, name: string) => {
    const v = p.vals[name];
    return v === undefined ? all : typeof v === 'string' ? v : time(v.at);
  });
  const done = (state: string, p: Part): StateLabel => ({ state, key: p.key, vals: p.vals, text: fill(p) });
  if (task.state === 'held') {
    const h = hold ?? { decider: 'owner', reason: '' };
    const reason = h.reason.trim();
    const tail = reason ? '{reason}' : '(no reason)';
    const vals: Record<string, LabelVal> = reason ? { reason: cut(reason, input.reasonMax) } : {};
    if (h.decider.startsWith('person:')) return done('held', { key: `held — decider: {name} — ${tail}`, vals: { ...vals, name: h.decider.slice('person:'.length) } });
    if (h.decider.startsWith('session:')) return done('held', { key: `held — decider: session {id} — ${tail}`, vals: { ...vals, id: h.decider.slice('session:'.length).slice(0, 8) } });
    return done('held', { key: `held — decider: owner — ${tail}`, vals });
  }
  if (task.state === 'waiting' && openWait) {
    const p = waitPart(openWait, task.blockedBy, fill);
    return done('waiting', { key: `waiting — ${p.key}`, vals: p.vals });
  }
  return done(task.state, { key: task.state, vals: {} });
}
