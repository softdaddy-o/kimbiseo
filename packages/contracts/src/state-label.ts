// The one wording of "what a task is doing" (held-and-waiting.md 5). The board, the CLI and the reports print it and keep no wording of
// their own. `words.key` is the English text with `{name}` slots, the key a locale translates like every other board text; `words.vals` fill the slots
// (`LabelVal`); `text` is the English text filled in. Every key is written out here, never put together: the test of the page's texts reads
// them from this file. Pure: no clock, no store.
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

/** What fills a slot: text as it is, a time the reader formats, an actor the reader names, or another sentence with its own key. */
export type LabelVal = string | { at: string } | { who: string } | { say: LabelPart };
export interface LabelPart {
  key: string;
  vals: Record<string, LabelVal>;
}

export interface StateLabel {
  state: string;
  words: LabelPart;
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

const NO_VALS: Record<string, LabelVal> = {};

/** The English words for who decides on a held task. */
function whoText(actor: string): string {
  if (actor.startsWith('person:')) return actor.slice('person:'.length);
  return actor.startsWith('session:') ? `session ${actor.slice('session:'.length).slice(0, 8)}` : 'owner';
}

/** What one wait (or one part of a `composite`) waits for, without the leading "waiting — ". */
function waitPart(w: LabelWait, blockedBy: readonly string[]): LabelPart {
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
      const name: LabelVal = w.label && w.label.trim() ? w.label.trim() : Array.isArray(on.leaseIds) ? (on.leaseIds as unknown[]).map(String).join(', ') : { say: { key: 'a resource', vals: NO_VALS } };
      return { key: 'until {resource} is free', vals: { resource: name } };
    }
    case 'vcs': {
      // The wait the ledger writes (vcs-conflicts.md 4.1) is `{ machine, project, plugin, conflicts }`; the first conflict names what is held: a path, else the holder unit.
      // A reader that has derived the holding task (the ledger stores none) may put it on the conflict as `holderTask`.
      const first = (Array.isArray(on.conflicts) && on.conflicts.length > 0 && on.conflicts[0] !== null && typeof on.conflicts[0] === 'object' ? on.conflicts[0] : {}) as Rec;
      const resource = (first.resource !== null && typeof first.resource === 'object' ? first.resource : {}) as Rec;
      const holderUnit = ((first.holder as Rec | undefined)?.unit ?? {}) as Rec;
      const path: LabelVal = resource.type === 'path' && typeof resource.id === 'string' ? resource.id : typeof holderUnit.ref === 'string' ? holderUnit.ref : typeof resource.id === 'string' ? resource.id : w.label || { say: { key: 'a workspace unit', vals: NO_VALS } };
      const holder = typeof first.holderTask === 'string' ? first.holderTask : undefined;
      return holder !== undefined ? { key: 'until {path} is released ({task})', vals: { path, task: formatTaskId(holder) } } : { key: 'until {path} is released', vals: { path } };
    }
    case 'judgment':
      return { key: 'for a judgment', vals: {} };
    case 'external':
      return { key: 'for a signal from {source}', vals: { source: typeof on.source === 'string' ? on.source : { say: { key: 'external', vals: NO_VALS } } } };
    case 'file': {
      const path = typeof on.path === 'string' ? on.path : '';
      return { key: 'for file {name}', vals: { name: path.split(/[\\/]/).pop() || path } };
    }
    case 'composite': {
      const parts = (Array.isArray(on.parts) ? (on.parts as LabelWait[]) : []).map((p) => waitPart(p, blockedBy));
      if (parts.length === 0) return { key: 'for several things', vals: NO_VALS };
      return parts.reduce((a, b) => (on.mode === 'any' ? { key: '{a} or {b}', vals: { a: { say: a }, b: { say: b } } } : { key: '{a} and {b}', vals: { a: { say: a }, b: { say: b } } }));
    }
    default:
      return { key: '{what}', vals: { what: w.label || w.kind } };
  }
}

/** The state, the locale key with its values, and the English text a task shows (held-and-waiting.md 5). */
export function stateLabel(input: StateLabelInput): StateLabel {
  const { task, openWait, hold } = input;
  const time = input.time ?? localTime(Date.now());
  const show = (v: LabelVal): string => (typeof v === 'string' ? v : 'at' in v ? time(v.at) : 'who' in v ? whoText(v.who) : fill(v.say));
  const fill = (p: LabelPart): string => p.key.replace(/\{(\w+)\}/g, (all, name: string) => (p.vals[name] === undefined ? all : show(p.vals[name]!)));
  const done = (state: string, p: LabelPart): StateLabel => ({ state, words: p, text: fill(p) });
  if (task.state === 'held') {
    const h = hold ?? { decider: 'owner', reason: '' };
    const reason = h.reason.trim();
    const who = /^(person|session):/.test(h.decider) ? h.decider : 'owner';
    return done('held', { key: 'held — decider: {who} — {reason}', vals: { who: { who }, reason: reason ? cut(reason, input.reasonMax) : { say: { key: '(no reason)', vals: NO_VALS } } } });
  }
  if (task.state === 'waiting' && openWait) return done('waiting', { key: 'waiting — {what}', vals: { what: { say: waitPart(openWait, task.blockedBy) } } });
  return done(task.state, { key: task.state, vals: {} });
}
