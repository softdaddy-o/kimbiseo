import { createHash } from 'node:crypto';
import type { AskBrief, AskView, BriefFacts, BriefGap, Rec, Tx } from '@kimbiseo/contracts';
import { AskBriefInput, blocksTask, briefDue, briefFlaws, briefGaps, canonicalJson, goalTitle, unsearched } from '@kimbiseo/contracts';
import { isOwnerActor } from './model.js';

// The brief of an open question (docs/architecture/question-brief.md): which threads must be read before the owner is asked, what a judgment run is given to read, and the one
// place that stores what it found. Who sees a question is derived from `briefGaps` on every read; nothing here moves a task.

/** How long after a reading a new comment is let pile up before the question is read for again. */
export const BRIEF_REREAD_MS = 60 * 60 * 1000;
/** Tasks of the project that belong to no milestone: the most recently changed ones are read too, at most this many. */
const LOOSE_TASKS = 20;
/** What a run is given to read, in all, and of one comment. */
const READ_CHARS = 30_000;
const ENTRY_CHARS = 700;

export interface BriefReading {
  ask: AskView;
  title: string;
  /** The goal texts of the milestone, or the title of the task. */
  about: Rec;
  /** The threads that were read, to be given back in `searched`. */
  searched: Array<{ taskId: string; upTo: number }>;
  source: string | null;
  tasks: Array<{ id: string; title: string; state: string }>;
  /** Comments of the owner and of coordinators, newest first; `cut` says how many older ones did not fit. */
  comments: Array<{ taskId: string; seq: number; at: string; by: 'owner' | 'coordinator'; text: string }>;
  cut: number;
  /** The last entries of the question's own task by anyone. */
  lastThread: Array<{ by: string; at: string; text: string }>;
}

const squeeze = (s: string): string => s.replace(/\s+/g, ' ').trim();
const mentioned = (v: unknown): string[] => [...new Set([...JSON.stringify(v ?? '').matchAll(/#(\d{1,9})\b/g)].map((m) => m[1]!))];

export function createBriefs(d: { rowV: number; askView: (r: Rec) => Rec }) {
  /** `near`: the threads whose next comment makes a reading old. `all`: the threads that must have been read. */
  async function threadsOf(tx: Tx, ask: AskView): Promise<{ near: string[]; all: string[] }> {
    const near = new Set<string>();
    const all = new Set<string>();
    const ofMilestone = async (id: string, to: Set<string>[]): Promise<void> => {
      for (const t of await tx.find('tasks', { where: { milestone: id }, limit: 1000 })) for (const s of to) s.add(t.id as string);
    };
    let project: string | null = null;
    if (ask.taskId !== null) {
      const task = await tx.get('tasks', ask.taskId);
      if (!task) return { near: [], all: [] };
      near.add(ask.taskId);
      all.add(ask.taskId);
      for (const b of (task.blockedBy as string[] | null) ?? []) all.add(b);
      if (typeof task.milestone === 'string') await ofMilestone(task.milestone, [all]);
    } else if (ask.ownerKind === 'milestone' && ask.ownerId) {
      const m = await tx.get('milestones', ask.ownerId);
      if (!m) return { near: [], all: [] };
      project = m.projectId as string;
      await ofMilestone(ask.ownerId, [near, all]);
      // A task that the milestone's own text names is part of it (an order of the owner is often filed under another project).
      for (const id of mentioned(m.goal)) if (await tx.get('tasks', id)) { near.add(id); all.add(id); }
      for (const dep of (m.dependsOn as string[] | null) ?? []) await ofMilestone(dep, [all]);
    }
    if (project !== null) for (const t of await tx.find('tasks', { where: { project, milestone: { isNull: true } }, orderBy: [{ field: 'updatedAt', dir: 'desc' }], limit: LOOSE_TASKS })) all.add(t.id as string);
    return { near: [...near], all: [...all] };
  }

  async function sourceOf(tx: Tx, ask: AskView): Promise<string | null> {
    if (ask.taskId !== null) return `task:${String((await tx.get('tasks', ask.taskId))?.rev ?? '')}`;
    if (ask.ownerKind !== 'milestone' || !ask.ownerId) return null;
    const m = await tx.get('milestones', ask.ownerId);
    return m ? `milestone:${String(m.specRev ?? 0)}:${createHash('sha256').update(canonicalJson(m.goal)).digest('hex').slice(0, 12)}` : null;
  }

  /** The comments of the owner and of coordinators in these threads (`since`: only the ones from then on), oldest first. */
  async function ownComments(tx: Tx, ids: readonly string[], since?: { gt?: string; gte?: string }): Promise<Rec[]> {
    if (ids.length === 0) return [];
    return ((await tx.find('thread', { where: { taskId: { in: [...ids] }, kind: { in: ['comment', 'answer', 'decision'] }, ...(since ? { at: since } : {}) }, orderBy: [{ field: 'seq' }], limit: 100_000 })) as Rec[]).filter((e) => isOwnerActor(String(e.by)));
  }
  const lastOf = (ids: readonly string[], comments: readonly Rec[]): Array<{ taskId: string; upTo: number }> => {
    const last = new Map(ids.map((id) => [id, 0]));
    for (const c of comments) last.set(c.taskId as string, Math.max(last.get(c.taskId as string) ?? 0, Number(c.seq)));
    return [...last].map(([taskId, upTo]) => ({ taskId, upTo }));
  };

  /** Whether the result of a review question has a conclusion line (the dispatcher records what the text lacks, `meta.lacks`); a result without that record is read for. */
  async function concluded(tx: Tx, ask: AskView): Promise<boolean> {
    const runId = /^result-review:(.+)$/.exec(ask.subject)?.[1];
    if (runId === undefined || ask.taskId === null) return false;
    // Every record of the run must say so: a worker can register a second result for its own run.
    const results = (await tx.find('artifacts', { where: { taskId: ask.taskId, kind: 'result' }, limit: 1000 })).filter((x) => x.runId === runId);
    return results.length > 0 && results.every((x) => { const lacks = (x.meta as Rec | null)?.lacks; return Array.isArray(lacks) && !lacks.includes('conclusion'); });
  }

  /** What `briefGaps` needs to judge a question now. Only comments after the last reading (or, with none, after the question) are looked for, so a list of questions stays cheap. */
  async function factsOf(tx: Tx, ask: AskView): Promise<BriefFacts> {
    const brief = ask.brief;
    if (brief === null && ask.kind !== 'result_review') return { required: [], source: null };
    if (brief === null && !(await concluded(tx, ask))) return { required: [], source: null, concluded: false };
    const { near } = await threadsOf(tx, ask);
    return { concluded: true, required: lastOf(near, await ownComments(tx, near, brief === null ? { gt: ask.createdAt } : { gte: brief.at })), source: await sourceOf(tx, ask) };
  }

  async function gapsOf(tx: Tx, ask: AskView): Promise<BriefGap[]> {
    return briefGaps(ask, ask.brief, await factsOf(tx, ask));
  }

  const open = async (tx: Tx, askId?: string): Promise<AskView[]> =>
    ((await tx.find('asks', { where: { status: 'open', ...(askId !== undefined ? { id: askId } : {}) }, orderBy: [{ field: 'createdAt' }], limit: 1000 })) as Rec[]).map((r) => d.askView(r) as AskView).filter((a) => blocksTask(a.kind) || a.kind === 'spec_gap');

  /** The questions a judgment run should read for now, oldest first; `key` changes when there is something new to read. */
  async function due(tx: Tx, nowMs: number, limit: number): Promise<Array<{ askId: string; taskId: string | null; key: string }>> {
    const out: Array<{ askId: string; taskId: string | null; key: string }> = [];
    for (const ask of await open(tx)) {
      if (out.length >= limit) break;
      if (!briefDue(await gapsOf(tx, ask), ask.brief, nowMs, BRIEF_REREAD_MS)) continue;
      // The key counts the attempts of a run: it names the last comment near the question and its source, so a new comment or a change gives new attempts.
      const { near } = await threadsOf(tx, ask);
      const last = Math.max(0, ...(await ownComments(tx, near)).map((e) => Number(e.seq)));
      out.push({ askId: ask.id, taskId: ask.taskId, key: `brief:${ask.id}:${last}:${(await sourceOf(tx, ask)) ?? '-'}` });
    }
    return out;
  }

  /** What there is to read for one question, as one snapshot; null when it is not open any more. */
  async function read(tx: Tx, askId: string): Promise<BriefReading | null> {
    const ask = (await open(tx, askId))[0];
    if (!ask) return null;
    const { near, all } = await threadsOf(tx, ask);
    const found = await ownComments(tx, all);
    const comments: BriefReading['comments'] = [];
    let room = READ_CHARS;
    // The threads nearest to the question first, each newest first: what does not fit is the oldest of the farthest.
    const order = [...found].sort((a, b) => Number(near.includes(b.taskId as string)) - Number(near.includes(a.taskId as string)) || Number(b.seq) - Number(a.seq));
    for (const e of order) {
      const text = String(e.text).slice(0, ENTRY_CHARS);
      if (text.length > room) break;
      room -= text.length;
      comments.push({ taskId: e.taskId as string, seq: Number(e.seq), at: String(e.at), by: e.by === 'user' ? 'owner' : 'coordinator', text });
    }
    const tasks: BriefReading['tasks'] = [];
    for (const id of all) {
      const t = await tx.get('tasks', id);
      if (t) tasks.push({ id, title: String(t.title), state: String(t.state) });
    }
    const m = ask.ownerKind === 'milestone' && ask.ownerId ? await tx.get('milestones', ask.ownerId) : null;
    const goal = (m?.goal ?? {}) as Rec;
    const own = ask.taskId === null ? [] : ((await tx.find('thread', { where: { taskId: ask.taskId }, orderBy: [{ field: 'seq', dir: 'desc' }], limit: 10 })) as Rec[]).reverse();
    return {
      ask,
      title: m ? goalTitle(goal, ask.ownerId as string) : (tasks.find((t) => t.id === ask.taskId)?.title ?? ask.subject),
      about: m ? { ...goal, detail: (m.spec as Rec | null)?.detail ?? null } : {},
      searched: lastOf(all, found),
      source: await sourceOf(tx, ask),
      tasks,
      comments,
      cut: found.length - comments.length,
      lastThread: own.map((e) => ({ by: String(e.by), at: String(e.at), text: String(e.text).slice(0, ENTRY_CHARS) })),
    };
  }

  /** B3: stores what a reading found. Refused, with the names, when the question is closed, a thread was not read to its end, the sentence has a flaw, or the quoted words are not in the entry. */
  async function write(tx: Tx, a: { askId: string; brief: unknown; by: string; at: string }): Promise<{ ok: true; state: AskBrief['state'] } | { ok: false; reason: string; detail: string[] }> {
    const ask = (await open(tx, a.askId))[0];
    if (!ask) return { ok: false, reason: 'no-open-question', detail: [] };
    const parsed = AskBriefInput.safeParse(a.brief);
    if (!parsed.success) return { ok: false, reason: 'brief-invalid', detail: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`) };
    const given = parsed.data;
    const { near, all } = await threadsOf(tx, ask);
    // A far thread that nobody commented on may have joined the list while the writer read (the most recently changed tasks): it holds no answer, so it is not asked for.
    const missed = unsearched(given.searched, lastOf(all, await ownComments(tx, all)).filter((r) => near.includes(r.taskId) || r.upTo > 0));
    if (missed.length > 0) return { ok: false, reason: 'unsearched', detail: missed };
    const flaws = briefFlaws(ask, given);
    if (flaws.length > 0) return { ok: false, reason: 'brief-flawed', detail: flaws };
    if (given.state === 'answered') {
      const e = ((await tx.find('thread', { where: { taskId: given.answer.taskId, seq: given.answer.seq }, limit: 1 })) as Rec[])[0];
      if (!e || !isOwnerActor(String(e.by)) || !squeeze(String(e.text)).includes(squeeze(given.answer.quote))) return { ok: false, reason: 'quote-not-found', detail: [`${given.answer.taskId}:${given.answer.seq}`] };
    }
    const brief = { ...given, source: await sourceOf(tx, ask), by: a.by, at: a.at } as AskBrief;
    await tx.update('asks', ask.id, { brief });
    await tx.append('events', { v: d.rowV, type: 'question.brief', taskId: ask.taskId ?? `milestone:${String(ask.ownerId)}`, actor: a.by, payload: { askId: ask.id, askKind: ask.kind, state: brief.state, searched: brief.searched.length }, at: a.at });
    return { ok: true, state: brief.state };
  }

  return { gapsOf, due, read, write };
}
