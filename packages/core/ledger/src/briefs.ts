import { createHash } from 'node:crypto';
import type { AskBrief, AskView, BriefNews, BriefStanding, OwnerQuestions, Rec, Tx } from '@kimbiseo/contracts';
import { AskBriefInput, NO_NEWS, blocksTask, briefFlaws, briefGaps, briefReread, canonicalJson, goalTitle, holdsQuote, pagesIn, recordedWords, rowReadable, unsearched, wantsBrief } from '@kimbiseo/contracts';
import { isOwnerActor } from './model.js';
import { threadPage } from './thread.js';

// The brief of an open question (docs/architecture/question-brief.md): which threads must be read before the owner is asked, what a judgment run is given to read, and the one
// place that stores what it found. Who sees a question is derived from `briefGaps` on every read; nothing here moves a task.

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
  comments: Array<{ taskId: string; seq: number; at: string; by: 'owner' | 'coordinator'; text: string; ownerWords?: string[] }>;
  cut: number;
  /** The attached reports of the task and the addresses in what is read, as pages a person can open. */
  pages: Array<{ name: string; url: string }>;
  words: { limitWords: string[]; allMetWords: string[] };
  /** The last entries of the question's own task by anyone. */
  lastThread: Array<{ by: string; at: string; text: string }>;
  olderThread: number;
}

const mentioned = (v: unknown): string[] => [...new Set([...JSON.stringify(v ?? '').matchAll(/#(\d{1,9})\b/g)].map((m) => m[1]!))];

const SAID_SCAN = 100_000;

export function createBriefs(d: { rowV: number; askView: (r: Rec) => Rec; settings: OwnerQuestions }) {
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
    // The thread that is to get the owner's words stays in the list until the question is read for again.
    if (ask.brief?.state === 'unrecorded') all.add(ask.brief.entry.taskId);
    if (project !== null) for (const t of await tx.find('tasks', { where: { project, milestone: { isNull: true } }, orderBy: [{ field: 'updatedAt', dir: 'desc' }], limit: LOOSE_TASKS })) all.add(t.id as string);
    return { near: [...near], all: [...all] };
  }

  /** What the question was asked from (`key`), and when that last changed. */
  async function sourceOf(tx: Tx, ask: AskView): Promise<{ key: string; at: string } | null> {
    if (ask.taskId !== null) {
      const t = await tx.get('tasks', ask.taskId);
      return t ? { key: `task:${String(t.rev)}`, at: String(t.updatedAt) } : null;
    }
    if (ask.ownerKind !== 'milestone' || !ask.ownerId) return null;
    const m = await tx.get('milestones', ask.ownerId);
    return m ? { key: `milestone:${String(m.specRev ?? 0)}:${createHash('sha256').update(canonicalJson(m.goal)).digest('hex').slice(0, 12)}`, at: '' } : null;
  }

  const others = new Set(d.settings.notByOwner);
  /** Who a comment is by: the owner, a coordinator, or nobody that counts (a worker, a judgment run, or somebody else under the owner's name). */
  const byOf = (e: Rec): 'owner' | 'coordinator' | null => (e.by === 'user' ? (others.has(Number(e.seq)) ? null : 'owner') : isOwnerActor(String(e.by)) ? 'coordinator' : null);
  /** The words of the owner in an entry: all of it when the owner wrote it, what it records as theirs when a coordinator did. */
  const ownerWordsOf = (e: Rec): string[] => (byOf(e) === 'owner' ? [String(e.text)] : byOf(e) === 'coordinator' ? (recordedWords(String(e.text), e.ref)?.words ?? []) : []);

  /** The comments of the owner and of coordinators in these threads (`since`: only the ones from then on), oldest first. */
  async function ownComments(tx: Tx, ids: readonly string[], since?: { gte: string }): Promise<Rec[]> {
    if (ids.length === 0) return [];
    return ((await tx.find('thread', { where: { taskId: { in: [...ids] }, kind: { in: ['comment', 'answer', 'decision'] }, ...(since ? { at: since } : {}) }, orderBy: [{ field: 'seq' }], limit: 100_000 })) as Rec[]).filter((e) => byOf(e) !== null);
  }
  const lastOf = (ids: readonly string[], comments: readonly Rec[]): Array<{ taskId: string; upTo: number }> => {
    const last = new Map(ids.map((id) => [id, 0]));
    for (const c of comments) last.set(c.taskId as string, Math.max(last.get(c.taskId as string) ?? 0, Number(c.seq)));
    return [...last].map(([taskId, upTo]) => ({ taskId, upTo }));
  };

  /** What came after the last reading. Only the comments from then on are looked for, so a list of questions stays cheap. */
  async function newsOf(tx: Tx, ask: AskView): Promise<BriefNews> {
    const brief = ask.brief;
    if (brief === null || !wantsBrief(ask)) return NO_NEWS;
    const read = new Map(brief.searched.map((s) => [s.taskId, s.upTo]));
    const { near, all } = await threadsOf(tx, ask);
    const isNear = (e: Rec): boolean => near.includes(e.taskId as string);
    const fresh = (await ownComments(tx, all, { gte: brief.at })).filter((e) => Number(e.seq) > (read.get(e.taskId as string) ?? 0));
    const first = (of: (e: Rec) => boolean): string | null => { const e = fresh.find(of); return e ? String(e.at) : null; };
    const source = await sourceOf(tx, ask);
    // A milestone keeps no time of its last change; the time of the reading stands for it.
    const changed = source !== null && brief.source !== null && source.key !== brief.source ? [source.at, brief.at].sort()[1]! : null;
    const said = first((e) => byOf(e) === 'coordinator' && isNear(e));
    return {
      owner: first((e) => byOf(e) === 'owner' && isNear(e)),
      record: first((e) => ownerWordsOf(e).length > 0 && (byOf(e) === 'coordinator' || !isNear(e))),
      other: said !== null && changed !== null ? [said, changed].sort()[0]! : (said ?? changed),
    };
  }

  /** Whether the question is put to the owner now, and why not. */
  async function standingOf(tx: Tx, ask: AskView, nowMs: number): Promise<BriefStanding> {
    const news = await newsOf(tx, ask);
    return { gaps: briefGaps(ask, ask.brief, news, nowMs), brief: ask.brief, rereadSince: briefReread(ask, ask.brief, news, nowMs)?.since ?? null };
  }

  /** What the owner did not see when answering from the sentence of `at`: the comments of coordinators near the question since then. */
  async function sinceOf(tx: Tx, ask: AskView, at: string | null): Promise<Array<{ taskId: string; seq: number; at: string; text: string }>> {
    const from = at ?? ask.brief?.at;
    if (from === undefined || !wantsBrief(ask)) return [];
    const { near } = await threadsOf(tx, ask);
    return (await ownComments(tx, near, { gte: from })).filter((e) => byOf(e) === 'coordinator' && String(e.at) > from).slice(-5).map((e) => ({ taskId: String(e.taskId), seq: Number(e.seq), at: String(e.at), text: String(e.text).slice(0, 300) }));
  }

  const open = async (tx: Tx, askId?: string): Promise<AskView[]> =>
    ((await tx.find('asks', { where: { status: 'open', ...(askId !== undefined ? { id: askId } : {}) }, orderBy: [{ field: 'createdAt' }], limit: 1000 })) as Rec[]).map((r) => d.askView(r) as AskView).filter((a) => blocksTask(a.kind) || a.kind === 'spec_gap');

  /** The questions a judgment run should read for now, oldest first; `key` changes when there is something new to read. */
  async function due(tx: Tx, nowMs: number, limit: number): Promise<Array<{ askId: string; taskId: string | null; key: string }>> {
    const out: Array<{ askId: string; taskId: string | null; key: string }> = [];
    for (const ask of await open(tx)) {
      if (out.length >= limit) break;
      if (briefReread(ask, ask.brief, await newsOf(tx, ask), nowMs)?.due !== true) continue;
      // The key counts the attempts of a run: it names the last comment that is read and the source, so a new comment or a change gives new attempts.
      const { all } = await threadsOf(tx, ask);
      const last = Math.max(0, ...(await ownComments(tx, all)).map((e) => Number(e.seq)));
      out.push({ askId: ask.id, taskId: ask.taskId, key: `brief:${ask.id}:${last}:${(await sourceOf(tx, ask))?.key ?? '-'}` });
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
      const marked = byOf(e) === 'coordinator' ? ownerWordsOf(e).map((w) => w.slice(0, ENTRY_CHARS)) : [];
      const size = text.length + marked.join('').length;
      if (size > room) break;
      room -= size;
      comments.push({ taskId: e.taskId as string, seq: Number(e.seq), at: String(e.at), by: byOf(e)!, text, ...(marked.length > 0 ? { ownerWords: marked } : {}) });
    }
    const tasks: BriefReading['tasks'] = [];
    for (const id of all) {
      const t = await tx.get('tasks', id);
      if (t) tasks.push({ id, title: String(t.title), state: String(t.state) });
    }
    const m = ask.ownerKind === 'milestone' && ask.ownerId ? await tx.get('milestones', ask.ownerId) : null;
    const goal = (m?.goal ?? {}) as Rec;
    const own = ask.taskId === null ? { rows: [] as Rec[], older: 0 } : await threadPage(tx, { taskId: ask.taskId, limit: 10 }, (r) => rowReadable(r, d.rowV));
    const reports = ask.taskId === null ? [] : await tx.find('artifacts', { where: { taskId: ask.taskId, kind: 'report' }, orderBy: [{ field: 'registeredAt', dir: 'desc' }], limit: 10 });
    return {
      ask,
      title: m ? goalTitle(goal, ask.ownerId as string) : (tasks.find((t) => t.id === ask.taskId)?.title ?? ask.subject),
      about: m ? { ...goal, detail: (m.spec as Rec | null)?.detail ?? null } : {},
      searched: lastOf(all, found),
      source: (await sourceOf(tx, ask))?.key ?? null,
      tasks,
      comments,
      cut: found.length - comments.length,
      pages: [
        ...reports.map((r) => ({ name: String((r.meta as Rec | null)?.title ?? r.path).replace(/\s+/g, ' ').slice(0, 80), url: `#/doc/${encodeURIComponent(String(r.taskId))}/${encodeURIComponent(String(r.id))}` })),
        ...pagesIn(own.rows.map((e) => String(e.text)).join('\n')),
      ],
      words: { limitWords: d.settings.limitWords, allMetWords: d.settings.allMetWords },
      lastThread: own.rows.map((e) => ({ by: String(e.by), at: String(e.at), text: String(e.text).slice(0, ENTRY_CHARS) })),
      olderThread: own.older,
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
    const flaws = briefFlaws(ask, given, d.settings);
    if (flaws.length > 0) return { ok: false, reason: 'brief-flawed', detail: flaws };
    const entry = async (r: { taskId: string; seq: number }): Promise<Rec | undefined> => ((await tx.find('thread', { where: { taskId: r.taskId, seq: r.seq }, limit: 1 })) as Rec[])[0];
    if (given.state === 'unrecorded') {
      const e = await entry(given.entry);
      if (!e || !all.includes(given.entry.taskId) || byOf(e) !== 'coordinator' || ownerWordsOf(e).length > 0) return { ok: false, reason: 'not-an-unmarked-report', detail: [`${given.entry.taskId}:${given.entry.seq}`] };
    }
    if (given.state === 'answered') {
      const e = await entry(given.answer);
      // The owner's own entry, or the words a coordinator's entry records as theirs (`ref.ownerWords`); what an agent says the owner meant is no answer.
      if (!e || !holdsQuote(ownerWordsOf(e), given.answer.quote)) return { ok: false, reason: 'quote-not-found', detail: [`${given.answer.taskId}:${given.answer.seq}`] };
    }
    // What the writer read counts: a change of the task or the milestone while it was read has the question read for again.
    const brief = { ...given, source: given.source !== undefined ? given.source : ((await sourceOf(tx, ask))?.key ?? null), by: a.by, at: a.at } as AskBrief;
    await tx.update('asks', ask.id, { brief });
    await tx.append('events', { v: d.rowV, type: 'question.brief', taskId: ask.taskId ?? `milestone:${String(ask.ownerId)}`, actor: a.by, payload: { askId: ask.id, askKind: ask.kind, state: brief.state, searched: brief.searched.length }, at: a.at });
    return { ok: true, state: brief.state };
  }

  /** What the question of a run lacks to be put to the owner (its names), or its brief. */
  async function ofRun(tx: Tx, ask: AskView, brief: unknown, by: string, at: string): Promise<{ brief: AskBrief } | { lacks: string[] }> {
    const parsed = AskBriefInput.safeParse(brief ?? {});
    if (!parsed.success || parsed.data.state !== 'ready') {
      const b = (typeof brief === 'object' && brief !== null ? brief : {}) as Rec;
      const names = AskBriefInput.safeParse({ ...b, state: 'ready' });
      return { lacks: names.success ? ['state'] : [...new Set(names.error.issues.map((i) => String(i.path[0] ?? 'brief')))] };
    }
    const { near, all } = await threadsOf(tx, ask);
    const missed = unsearched(parsed.data.searched, lastOf(all, await ownComments(tx, all)).filter((r) => near.includes(r.taskId) || r.upTo > 0));
    const lacks = [...briefFlaws(ask, parsed.data, d.settings), ...missed.map((id) => `searched #${id}`)];
    // Opening the question changes the task itself, so its revision says nothing here: only comments have this one read for again.
    return lacks.length > 0 ? { lacks } : { brief: { ...parsed.data, source: null, by, at } as AskBrief };
  }

  /** What the owner said from `since` on, over every task, by the same rule as above; newest first. */
  async function said(tx: Tx, since: string, limit: number): Promise<{ entries: Array<{ taskId: string; seq: number; at: string; words: string[] }>; cut: number }> {
    const found = (await tx.find('thread', { where: { kind: { in: ['comment', 'answer', 'decision'] }, at: { gte: since } }, orderBy: [{ field: 'seq', dir: 'desc' }], limit: SAID_SCAN })) as Rec[];
    const all = found.map((e) => ({ taskId: e.taskId as string, seq: Number(e.seq), at: String(e.at), words: ownerWordsOf(e) })).filter((e) => e.words.length > 0);
    // A full scan may have left entries behind: that is said too, never `cut: 0`.
    return { entries: all.slice(0, limit), cut: Math.max(all.length - limit, found.length >= SAID_SCAN ? 1 : 0) };
  }

  return { standingOf, sinceOf, due, read, write, ofRun, said };
}
