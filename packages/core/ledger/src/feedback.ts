// Feedback requests (docs/architecture/feedback-requests.md, state table in section 3). Each command is one transaction: judge the caller, then the remembered command id, then the write on
// the stored meta. The meta of the artifact is the one place of the list, the drafts, the sent texts and the state.
import { createHash } from 'node:crypto';
import {
  FEEDBACK_ACTORS, FeedbackInput, FeedbackMeta, MAX_FEEDBACK_ITEM_TEXTS, MAX_FEEDBACK_TEXT, MAX_OPEN_FEEDBACK, canonicalJson, feedbackCounts, feedbackEntry, feedbackTurn, hasUnsent, isFeedbackOwner, newFeedbackMeta, principalString, sentTexts, withoutDrafts,
} from '@kimbiseo/contracts';
import type { CallContext, FeedbackItem, Rec, Storage, Tx } from '@kimbiseo/contracts';

export interface FeedbackDeps {
  storage: Storage;
  now: () => Date;
  ids: () => string;
  eventVersion: number;
  /** The name of the caller: the principal of the connection, else the name the host gave. */
  callerOf(named: string, ctx: CallContext | undefined): string;
  judgedThenReplayed(tx: Tx, commandId: string, guard: () => unknown): Promise<unknown | undefined>;
  remember(tx: Tx, commandId: string, result: unknown, at: string, by: string): Promise<void>;
  /** The owner wrote: a finished task is open again with the words as its next step. */
  reopenForOwner(tx: Tx, taskId: string, text: string, commandId: string): Promise<void>;
  /** The entry needs no reading by KimBiseo. */
  markRead(tx: Tx, seq: number, at: string): Promise<void>;
}

type No = { ok: false; reason: string; state: null; rev: null } & Rec;
const no = (reason: string, extra: Rec = {}): No => ({ ok: false, reason, state: null, rev: null, ...extra });
class Refused extends Error {
  constructor(readonly answer: No) {
    super(answer.reason);
  }
}
const refuse = (reason: string, extra: Rec = {}): never => {
  throw new Refused(no(reason, extra));
};

/** The stored request as everybody but the owner reads it. A row that cannot be read gives nothing of what it holds. */
export function sharedFeedbackMeta(meta: unknown): Rec {
  const m = FeedbackMeta.safeParse(meta);
  return m.success ? (withoutDrafts(m.data) as unknown as Rec) : { unreadable: true };
}

export interface FeedbackTodoRow { id: string; taskId: string; by: string; title: string; items: number; written: number; drafts: number; since: string }
/** The open requests whose turn is the owner's: one item of `todo` each. A damaged row gives none. */
export async function feedbackTodo(tx: Tx): Promise<FeedbackTodoRow[]> {
  return (await tx.find('artifacts', { where: { kind: 'feedback' }, limit: 100_000 })).flatMap((r) => {
    const m = FeedbackMeta.safeParse(r.meta);
    return m.success && feedbackTurn(m.data) === 'owner' ? [{ id: r.id as string, taskId: r.taskId as string, by: m.data.by, title: m.data.title, ...feedbackCounts(m.data), since: String(r.registeredAt) }] : [];
  });
}

export function feedbackHandlers(d: FeedbackDeps) {
  const stamp = (): string => d.now().toISOString();
  /** One transaction; a refusal inside it writes nothing and is the answer. */
  async function command(fn: (tx: Tx, at: string) => Promise<Rec>): Promise<Rec> {
    try {
      return await d.storage.transaction((tx) => fn(tx, stamp()));
    } catch (e) {
      if (e instanceof Refused) return e.answer;
      throw e;
    }
  }
  async function read(tx: Tx, id: string): Promise<{ row: Rec; meta: FeedbackMeta }> {
    const row = await tx.get('artifacts', id);
    if (!row || row.kind !== 'feedback') return refuse('unknown');
    const m = FeedbackMeta.safeParse(row.meta);
    return m.success ? { row, meta: m.data } : refuse('unreadable');
  }
  const openOnly = (m: FeedbackMeta): void => {
    if (m.state !== 'open') refuse('not-open', { current: { state: m.state } });
  };
  const write = async (tx: Tx, id: string, next: FeedbackMeta): Promise<void> => {
    await tx.update('artifacts', id, { meta: FeedbackMeta.parse(next) });
  };
  const ownerOnly = (caller: string) => (): null => (isFeedbackOwner(caller) ? null : refuse('not-owner'));
  const itemOf = (m: FeedbackMeta, id: string): FeedbackItem => m.items.find((i) => i.id === id) ?? refuse('no-such-item');
  const standing = (i: FeedbackItem): Rec => ({ item: i.id, rev: i.rev, draft: i.draft, sent: i.texts.length });

  /** F4 and F5: the requester or the owner ends an open request. What was typed and not sent stays in the meta, so no word is lost. */
  async function end(req: { commandId: string; id: string; by: string; reason?: string | undefined }, ctx: CallContext | undefined, state: 'closed' | 'withdrawn'): Promise<Rec> {
    return command(async (tx, at) => {
      const caller = d.callerOf(req.by, ctx);
      const { row, meta } = await read(tx, req.id);
      const early = await d.judgedThenReplayed(tx, req.commandId, () => (isFeedbackOwner(caller) || caller === meta.by ? null : refuse('not-owner')));
      if (early) return early as Rec;
      openOnly(meta);
      // Closing says "this is all". Words that were typed and not sent would be left behind without a word about it, and a requester would take the owner's turn away.
      if (state === 'closed' && meta.items.some(hasUnsent)) refuse('draft-not-sent');
      if (state === 'closed' && !isFeedbackOwner(caller) && feedbackTurn(meta) === 'owner') refuse('owner-turn');
      await write(tx, req.id, { ...meta, state, closedAt: at, closedBy: caller, closeReason: req.reason ?? null });
      const taskId = row.taskId as string;
      await tx.append('events', { v: d.eventVersion, type: `feedback.${state}`, taskId, actor: caller, payload: { artifactId: req.id }, at });
      if (caller !== meta.by) await tx.append('thread', { v: d.eventVersion, taskId, at, by: 'ledger', kind: 'system', text: JSON.stringify({ event: `feedback.${state}`, feedbackId: req.id, by: caller, ...(req.reason !== undefined ? { reason: req.reason } : {}) }), runId: null, ref: null });
      const result = { ok: true as const, id: req.id };
      await d.remember(tx, req.commandId, result, at, caller);
      return result;
    });
  }

  return {
    /** F1. A task has one open request at a time: the owner gets one list, not several halves. */
    async fileFeedback(req: { commandId: string; taskId: string; by: string; feedback: unknown }, ctx?: CallContext): Promise<Rec> {
      return command(async (tx, at) => {
        const caller = d.callerOf(req.by, ctx);
        const early = await d.judgedThenReplayed(tx, req.commandId, () => {
          if (caller === 'unknown') refuse('identity-required');
          const kind = caller === 'user' ? caller : /^([a-z]+):./.exec(caller)?.[1];
          return kind !== undefined && (FEEDBACK_ACTORS.file as readonly string[]).includes(kind) ? null : refuse('caller-not-allowed');
        });
        if (early) return early as Rec;
        const parsed = FeedbackInput.safeParse(req.feedback);
        if (!parsed.success) return refuse('evidence-invalid:feedback', { detail: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.') || 'request'}: ${i.message}`) });
        const task = await tx.get('tasks', req.taskId);
        if (!task) refuse('no-such-task');
        if (task!.state === 'done') refuse('task-closed');
        const open = (await tx.find('artifacts', { where: { kind: 'feedback' }, limit: 100_000 })).filter((r) => (r.meta as Rec).state === 'open');
        const onTask = open.find((r) => r.taskId === req.taskId);
        if (onTask) refuse('open-feedback-exists', { existing: onTask.id });
        if (open.filter((r) => (r.meta as Rec).by === caller).length >= MAX_OPEN_FEEDBACK) refuse('too-many-open');
        const meta = FeedbackMeta.parse(newFeedbackMeta(parsed.data, caller));
        const id = d.ids();
        await tx.insert('artifacts', { id, taskId: req.taskId, projectId: null, runId: null, kind: 'feedback', path: '', hash: createHash('sha256').update(canonicalJson(meta)).digest('hex'), meta, registeredAt: at });
        await tx.append('events', { v: d.eventVersion, type: 'feedback.filed', taskId: req.taskId, actor: caller, payload: { artifactId: id }, at });
        const result = { ok: true as const, id };
        await d.remember(tx, req.commandId, result, at, caller);
        return result;
      });
    },

    /**
     * F2: keeps what the owner typed. It is written every few seconds, so it leaves no event and no command result: `rev` alone guards it. The same text again is taken as the repeat it is.
     */
    async draftFeedback(req: { commandId: string; id: string; by: string; item: string; text: string; rev: number }, ctx?: CallContext): Promise<Rec> {
      return command(async (tx, at) => {
        ownerOnly(d.callerOf(req.by, ctx))();
        const { meta } = await read(tx, req.id);
        openOnly(meta);
        const item = itemOf(meta, req.item);
        const text = req.text.trim() === '' ? null : req.text;
        if (text !== null && text.length > MAX_FEEDBACK_TEXT) refuse('text-too-long');
        if (item.draft === text) return { ok: true, rev: item.rev, at: item.draftAt };
        if (item.rev !== req.rev) refuse('stale', { current: standing(item) });
        const next: FeedbackItem = { ...item, draft: text, draftAt: text === null ? null : at, rev: item.rev + 1 };
        await write(tx, req.id, { ...meta, items: meta.items.map((i) => (i.id === item.id ? next : i)) });
        return { ok: true, rev: next.rev, at: next.draftAt };
      });
    },

    /** F3: one or more texts, all or none. They are added to the sent texts of their items, their drafts end, and the thread gets one comment of the owner. */
    async sendFeedback(req: { commandId: string; id: string; by: string; items: Array<{ item: string; text: string; rev: number }> }, ctx?: CallContext): Promise<Rec> {
      return command(async (tx, at) => {
        const caller = d.callerOf(req.by, ctx);
        const early = await d.judgedThenReplayed(tx, req.commandId, ownerOnly(caller));
        if (early) return early as Rec;
        const { row, meta } = await read(tx, req.id);
        openOnly(meta);
        const sent = new Map(req.items.map((s) => [s.item, s]));
        if (sent.size !== req.items.length || sent.size === 0) refuse('answer-shape');
        for (const s of req.items) {
          const item = itemOf(meta, s.item);
          if (s.text.trim() === '') refuse('answer-empty');
          if (s.text.length > MAX_FEEDBACK_TEXT) refuse('text-too-long');
          if (item.rev !== s.rev) refuse('stale', { current: standing(item) });
          if (sentTexts(item).reduce((n, t) => n + t.text.length, s.text.length) > MAX_FEEDBACK_ITEM_TEXTS) refuse('item-full');
        }
        const items = meta.items.map((i): FeedbackItem => {
          const s = sent.get(i.id);
          return s ? { ...i, draft: null, draftAt: null, rev: i.rev + 1, texts: [...i.texts, { text: s.text, at }] } : i;
        });
        const next = { ...meta, items };
        await write(tx, req.id, next);
        const taskId = row.taskId as string;
        const written = items.filter((i) => sent.has(i.id));
        const words = feedbackEntry(meta.title, written.map((i) => ({ id: i.id, title: i.title, text: sent.get(i.id)!.text })));
        const seq = await tx.append('thread', { v: d.eventVersion, taskId, at, by: caller, kind: 'comment', text: words, runId: null, ref: { feedbackId: req.id, items: written.map((i) => i.id) } });
        // The requester waits for the whole list, so KimBiseo reads the entry that gives the turn back, not each one before it.
        const turn = feedbackTurn(next);
        if (turn === 'owner') await d.markRead(tx, seq, at);
        await d.reopenForOwner(tx, taskId, words, req.commandId);
        await tx.append('events', { v: d.eventVersion, type: 'feedback.sent', taskId, actor: caller, payload: { artifactId: req.id, items: written.map((i) => i.id) }, at });
        const result = { ok: true as const, id: req.id, seq, turn, revs: Object.fromEntries(written.map((i) => [i.id, i.rev])) };
        await d.remember(tx, req.commandId, result, at, caller);
        return result;
      });
    },

    closeFeedback: (req: { commandId: string; id: string; by: string; reason?: string | undefined }, ctx?: CallContext): Promise<Rec> => end(req, ctx, 'closed'),
    withdrawFeedback: (req: { commandId: string; id: string; by: string; reason?: string | undefined }, ctx?: CallContext): Promise<Rec> => end(req, ctx, 'withdrawn'),

    /** One request with whose turn it is. Only the owner reads the drafts. */
    async feedback(req: { id: string }, ctx?: CallContext): Promise<Rec | null> {
      const row = await d.storage.transaction((tx) => tx.get('artifacts', req.id));
      if (!row || row.kind !== 'feedback') return null;
      const m = FeedbackMeta.safeParse(row.meta);
      if (!m.success) return null;
      const meta = isFeedbackOwner(ctx ? principalString(ctx.principal) : 'user') ? m.data : withoutDrafts(m.data);
      return { id: req.id, taskId: row.taskId, at: row.registeredAt, turn: feedbackTurn(m.data), ...feedbackCounts(m.data), request: meta };
    },
  };
}
