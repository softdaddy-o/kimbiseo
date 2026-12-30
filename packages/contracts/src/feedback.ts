import { z } from 'zod';

// Feedback requests (docs/architecture/feedback-requests.md): a session asks the owner to write about a list of documents, one text per document. The request is an artifact of kind
// `feedback` owned by a task; its meta is the one place of the list, the drafts, the sent texts and the state. This file is the one definition of what a session may file and of the stored
// meta. Pure: no I/O.

export const FeedbackState = z.enum(['open', 'closed', 'withdrawn']);
export type FeedbackState = z.infer<typeof FeedbackState>;

/** The most items of one request, and the most `open` requests one requester may hold. */
export const MAX_FEEDBACK_ITEMS = 40;
export const MAX_OPEN_FEEDBACK = 20;
/** The most characters of one text (a draft, or what one sending adds) and of everything sent on one item. Longer words are refused, never cut. */
export const MAX_FEEDBACK_TEXT = 10_000;
export const MAX_FEEDBACK_ITEM_TEXTS = 40_000;

const text = (max: number) => z.string().trim().min(1).max(max);
/** A full web address: the owner opens it from the phone. */
const link = z.string().trim().max(500).regex(/^https?:\/\/[^\s/?#]+([/?#]\S*)?$/, 'a full web address');
const words = z.string().max(MAX_FEEDBACK_TEXT).refine((s) => s.trim() !== '', 'blank');

const itemFields = {
  title: text(120),
  summary: text(600).nullable().default(null),
  /** Where the document is. Null: it is not on the web. */
  link: link.nullable().default(null),
  questions: z.array(text(300)).max(5).default([]),
  /** What the owner sent about it before, on another page, as the requester brings it. It counts as written. */
  sentBefore: z.object({ text: words, at: z.string().datetime() }).strict().nullable().default(null),
  /** What the owner typed there and did not send. The field starts with it while nothing was ever written in it here. */
  typedBefore: words.nullable().default(null),
};

/** What a session files. The ledger numbers the items in their order. */
export const FeedbackInput = z.object({ title: text(120), intro: text(1000).nullable().default(null), items: z.array(z.object(itemFields).strict()).min(1).max(MAX_FEEDBACK_ITEMS) }).strict();
export type FeedbackInput = z.infer<typeof FeedbackInput>;

export const FeedbackItem = z
  .object({
    /** `1` to `40`, by place. */
    id: z.string().regex(/^[1-9][0-9]?$/),
    ...itemFields,
    /** What the owner typed and did not send, as typed; null: nothing. */
    draft: words.nullable(),
    draftAt: z.string().nullable(),
    /** Grows with each change of the draft and each sending. A write names the one it was made on, so that a phone and a PC never overwrite each other. */
    rev: z.number().int().min(0),
    /** What was sent, oldest first. It is never changed; more is added. */
    texts: z.array(z.object({ text: words, at: z.string() }).strict()),
  })
  .strict();
export type FeedbackItem = z.infer<typeof FeedbackItem>;

/** The stored `meta` of an artifact of kind `feedback`, strict at every level. `by` is the requester (the bound principal, never taken from the request). */
export const FeedbackMeta = z
  .object({
    v: z.literal(1),
    by: z.string().min(1),
    state: FeedbackState,
    title: text(120),
    intro: text(1000).nullable(),
    items: z.array(FeedbackItem).min(1).max(MAX_FEEDBACK_ITEMS),
    /** Who ended it, when, and why when a reason was given. */
    closedAt: z.string().nullable(),
    closedBy: z.string().min(1).nullable(),
    closeReason: text(200).nullable(),
  })
  .strict()
  .superRefine((m, ctx) => {
    if ((m.closedAt === null) !== (m.state === 'open') || (m.closedBy === null) !== (m.state === 'open')) ctx.addIssue({ code: 'custom', path: ['closedAt'], message: 'an open request has no end, any other has one' });
  });
export type FeedbackMeta = z.infer<typeof FeedbackMeta>;

export function newFeedbackMeta(input: FeedbackInput, by: string): FeedbackMeta {
  return {
    v: 1,
    by,
    state: 'open',
    title: input.title,
    intro: input.intro,
    items: input.items.map((i, n) => ({ id: String(n + 1), ...i, draft: null, draftAt: null, rev: 0, texts: [] })),
    closedAt: null,
    closedBy: null,
    closeReason: null,
  };
}

/** Every text the owner sent about one document, oldest first: the one from before, then the ones of this request. */
export const sentTexts = (i: Pick<FeedbackItem, 'texts' | 'sentBefore'>): FeedbackItem['texts'] => (i.sentBefore ? [i.sentBefore, ...i.texts] : i.texts);

/** Words of the owner about this document that are not sent: a draft, or what they typed before while the field was never saved here. */
export const hasUnsent = (i: Pick<FeedbackItem, 'draft' | 'typedBefore' | 'rev'>): boolean => i.draft !== null || (i.typedBefore !== null && i.rev === 0);

/** Whose turn an open request is, derived and stored nowhere: the owner's while an item has no sent text or has a draft; else the requester's. Null: it is not open. */
export function feedbackTurn(m: Pick<FeedbackMeta, 'state' | 'items'>): 'owner' | 'requester' | null {
  if (m.state !== 'open') return null;
  return m.items.some((i) => sentTexts(i).length === 0 || hasUnsent(i)) ? 'owner' : 'requester';
}
export const feedbackCounts = (m: Pick<FeedbackMeta, 'items'>): { items: number; written: number; drafts: number } => ({
  items: m.items.length,
  written: m.items.filter((i) => sentTexts(i).length > 0).length,
  drafts: m.items.filter(hasUnsent).length,
});
/** The meta as everybody but the owner reads it: a text that was not sent is nobody else's. */
export const withoutDrafts = (m: FeedbackMeta): FeedbackMeta => ({ ...m, items: m.items.map((i) => ({ ...i, draft: null, draftAt: null, typedBefore: null })) });

/**
 * Who may do what, as data (feedback-requests.md 3). `file` lists the caller kinds of a bound principal; `write` (a draft, a sending) is the owner alone: the caller whose name is `user`,
 * never a coordinator, a session or a host name; `end` (close, withdraw) is the requester or the owner.
 */
export const FEEDBACK_ACTORS = { file: ['user', 'coordinator', 'session', 'declared'], write: 'owner', end: 'requester-or-owner' } as const;
export const isFeedbackOwner = (caller: string): boolean => caller === 'user';

/** The entry a sending leaves in the thread of the task: the title of the request, then each document with the owner's words as typed. No words of the program are added. */
export const feedbackEntry = (title: string, sent: ReadonlyArray<{ id: string; title: string; text: string }>): string => [title, ...sent.map((s) => `${s.id}. ${s.title}\n${s.text}`)].join('\n\n');

/** The id of the feedback request behind an item id (`feedback:<id>`), else null. */
export const feedbackIdOfItem = (itemId: string): string | null => (itemId.startsWith('feedback:') && itemId.length > 9 ? itemId.slice(9) : null);
