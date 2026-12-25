import { z } from 'zod';

// Decision requests (docs/architecture/decision-requests.md): a session that needs the owner to choose files one decision on a task. The decision is an artifact of kind `decision`;
// this file is the one definition of what a session may file and of the stored meta. Pure: no I/O.

/** The letters the ledger gives to the options of a decision, in order. At most six options. */
export const DECISION_OPTION_IDS = ['A', 'B', 'C', 'D', 'E', 'F'] as const;
export const DecisionOptionId = z.enum(DECISION_OPTION_IDS);
export type DecisionOptionId = z.infer<typeof DecisionOptionId>;

export const DecisionState = z.enum(['open', 'decided', 'withdrawn']);
export type DecisionState = z.infer<typeof DecisionState>;

/** The most `open` decisions one requester may hold (a flood guard: a count that cannot be read lets the filing through). */
export const MAX_OPEN_DECISIONS = 20;
/** The most serialized bytes of the stored meta of one decision. */
export const MAX_DECISION_BYTES = 16384;
/** The most characters of the owner's own answer (as the comment box of a task), and of the note that goes with an option. Longer words are refused, never cut. */
export const MAX_DECISION_ANSWER = 4000;
export const MAX_DECISION_NOTE = 400;

const text = (max: number) => z.string().trim().min(1).max(max);
/** One evidence link of the owner card (owner-card.md 2): a short label and where it is (a report ref, a link, a change list). */
export const DecisionEvidence = z.object({ label: text(80), ref: text(300), images: z.boolean().optional() }).strict();
export type DecisionEvidence = z.infer<typeof DecisionEvidence>;
/** The most evidence entries one decision carries. */
export const MAX_DECISION_EVIDENCE = 6;

// The owner-card fields are optional to PARSE (rows filed before them read as null or empty) and required to FILE (`decisionFieldsMissing`).
const optionOf = <T extends z.ZodRawShape>(extra: T) => z.object({ label: text(120), pros: z.array(text(200)).max(5), cons: z.array(text(200)).max(5), effect: text(160).nullable().default(null), ...extra }).strict();
const cardFields = {
  whyNow: text(200).nullable().default(null),
  waitCost: text(200).nullable().default(null),
  undo: text(200).nullable().default(null),
  evidence: z.array(DecisionEvidence).max(MAX_DECISION_EVIDENCE).default([]),
  noEvidence: text(200).nullable().default(null),
  noImages: text(200).nullable().default(null),
};

/** What a session files: the options carry no id (the ledger assigns the letters). */
export const DecisionInput = z
  .object({
    question: text(300),
    context: text(2000),
    options: z.array(optionOf({})).min(2).max(DECISION_OPTION_IDS.length),
    recommend: DecisionOptionId.nullable(),
    recommendWhy: text(400).nullable(),
    reversible: z.boolean(),
    ...cardFields,
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.recommend !== null && DECISION_OPTION_IDS.indexOf(d.recommend) >= d.options.length) ctx.addIssue({ code: 'custom', path: ['recommend'], message: 'not an option' });
    if (d.recommend !== null && d.recommendWhy === null) ctx.addIssue({ code: 'custom', path: ['recommendWhy'], message: 'required with a recommendation' });
    if (d.recommend === null && d.recommendWhy !== null) ctx.addIssue({ code: 'custom', path: ['recommendWhy'], message: 'only with a recommendation' });
  });
export type DecisionInput = z.infer<typeof DecisionInput>;

/**
 * The stored `meta` of an artifact of kind `decision`, strict at every level. `by` is the requester (the bound principal, written by the engine, never taken from the request). The
 * choice, who chose and when are stored here and nowhere else: the event and the thread line of a decision carry only its id (decision-requests.md 3).
 */
export const DecisionMeta = z
  .object({
    v: z.literal(1),
    by: z.string().min(1),
    state: DecisionState,
    question: text(300),
    context: text(2000),
    options: z.array(optionOf({ id: DecisionOptionId })).min(2).max(DECISION_OPTION_IDS.length),
    recommend: DecisionOptionId.nullable(),
    recommendWhy: text(400).nullable(),
    reversible: z.boolean(),
    ...cardFields,
    /** The answer of a `decided` decision is exactly one of `chosen` (an option, `note` may go with it) and `answer` (the owner's own words, kept as typed: never trimmed). */
    chosen: DecisionOptionId.nullable(),
    note: text(MAX_DECISION_NOTE).nullable(),
    /** Present only on a decision answered in the owner's own words, so every other row is the same as before this field. */
    answer: z.string().max(MAX_DECISION_ANSWER).refine((s) => s.trim() !== '', 'blank').optional(),
    decidedBy: z.string().min(1).nullable(),
    decidedAt: z.string().nullable(),
    closedAt: z.string().nullable(),
    /** Who closed it (D3) and why, when a reason was given: the requester taking it back, or the owner dismissing a wrong request. Rows written before these fields read as null. */
    closedBy: z.string().min(1).nullable().default(null),
    closeReason: text(200).nullable().default(null),
  })
  .strict()
  .superRefine((d, ctx) => {
    const answers = (d.chosen !== null ? 1 : 0) + (d.answer !== undefined ? 1 : 0);
    if (answers !== (d.state === 'decided' ? 1 : 0)) ctx.addIssue({ code: 'custom', path: ['answer'], message: 'a decided decision has one answer, any other has none' });
    if (d.answer !== undefined && d.note !== null) ctx.addIssue({ code: 'custom', path: ['note'], message: 'only with an option' });
  });
export type DecisionMeta = z.infer<typeof DecisionMeta>;

/** The meta of a decision just filed: the letters are assigned in order, and nothing is chosen. */
export function newDecisionMeta(input: DecisionInput, by: string): DecisionMeta {
  return {
    v: 1,
    by,
    state: 'open',
    question: input.question,
    context: input.context,
    options: input.options.map((o, i) => ({ id: DECISION_OPTION_IDS[i] as DecisionOptionId, label: o.label, pros: o.pros, cons: o.cons, effect: o.effect })),
    recommend: input.recommend,
    recommendWhy: input.recommendWhy,
    reversible: input.reversible,
    whyNow: input.whyNow,
    waitCost: input.waitCost,
    undo: input.undo,
    evidence: input.evidence,
    noEvidence: input.noEvidence, noImages: input.noImages,
    chosen: null,
    note: null,
    decidedBy: null,
    decidedAt: null,
    closedAt: null,
    closedBy: null,
    closeReason: null,
  };
}

/** What the owner sends to decide: exactly one of an option letter, the recommendation and their own words; a note goes with an option only. */
export interface DecisionReply {
  choice?: string | undefined;
  acceptRecommended?: boolean | undefined;
  answer?: string | undefined;
  note?: string | undefined;
}
/** The answer as the stored meta keeps it. */
export type DecisionAnswer = Pick<DecisionMeta, 'chosen' | 'note' | 'answer'>;

/** The one reading of a reply against a decision (decision-requests.md 3, D2): the fields to store, or the reason it is refused. */
export function readDecisionReply(d: Pick<DecisionMeta, 'options' | 'recommend'>, r: DecisionReply): { ok: true; fields: DecisionAnswer } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if ([r.choice !== undefined, r.acceptRecommended === true, r.answer !== undefined].filter(Boolean).length !== 1) return no('answer-shape');
  if (r.answer !== undefined) {
    if (r.note !== undefined) return no('answer-shape');
    if (r.answer.trim() === '') return no('answer-empty');
    if (r.answer.length > MAX_DECISION_ANSWER) return no('text-too-long');
    return { ok: true, fields: { chosen: null, note: null, answer: r.answer } };
  }
  if (r.acceptRecommended === true && d.recommend === null) return no('no-recommendation');
  const chosen = r.acceptRecommended === true ? d.recommend : (d.options.find((o) => o.id === r.choice)?.id ?? null);
  if (chosen === null) return no('invalid-choice');
  const note = r.note?.trim() ?? '';
  if (note.length > MAX_DECISION_NOTE) return no('text-too-long');
  return { ok: true, fields: { chosen, note: note === '' ? null : note } };
}

/**
 * Who may do what with a decision, as data (decision-requests.md 4). `file` lists the caller kinds of a bound principal; `decide` is the owner: the caller whose name resolves to `user` (never a
 * coordinator, a session, a declared session or a host name); `withdraw` is the requester or the owner. Changing who may decide is changing this constant.
 */
export const DECISION_ACTORS = {
  file: ['user', 'coordinator', 'session', 'declared'],
  decide: 'owner',
  withdraw: 'requester-or-owner',
} as const;

/** The owner of a decision: one rule code can decide. */
export const isDecisionOwner = (caller: string): boolean => caller === 'user';

/**
 * The owner-card fields a filing lacks (owner-card.md O1), by name; empty when the card is complete. Required: why now, the cost of waiting, what each option does, at least one evidence
 * link or a stated reason for none, and the undo steps when the decision is reversible. Filing is refused with `decision-field-missing:<names>`; old rows are never checked.
 */
export function decisionFieldsMissing(d: Pick<DecisionInput, 'whyNow' | 'waitCost' | 'undo' | 'evidence' | 'noEvidence' | 'noImages' | 'reversible'> & { options: { effect: string | null }[] }): string[] {
  const out: string[] = [];
  if (d.whyNow === null) out.push('whyNow');
  if (d.waitCost === null) out.push('waitCost');
  d.options.forEach((o, i) => {
    if (o.effect === null) out.push(`effect:${DECISION_OPTION_IDS[i]}`);
  });
  if (d.evidence.length === 0 && d.noEvidence === null) out.push('evidence');
  // The owner judges from a report and from pictures: a link to an attached report, and pictures to compare in it or the reason why none apply.
  if (!d.evidence.some((e) => /^report:|#\/doc\//.test(e.ref))) out.push('report');
  if (!d.evidence.some((e) => e.images === true) && d.noImages === null) out.push('images');
  if (d.reversible && d.undo === null) out.push('undo');
  return out;
}
