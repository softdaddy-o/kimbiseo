import { z } from 'zod';

/**
 * The brief of an open question (docs/architecture/question-brief.md): what is to be decided in one sentence, what follows from each option, and which one is
 * recommended, written after the threads that may already hold the answer were read. `briefGaps` is the one judge of whether a question may be put to the owner. Pure: no I/O, no clock.
 */

const line = (max: number) => z.string().trim().min(1).max(max).refine((s) => !/[\r\n]/.test(s), 'one line');

/** One thread that was read for an earlier answer, up to and including the entry `upTo` (0: it has no entry that counts). */
export const SearchedThread = z.object({ taskId: z.string().min(1), upTo: z.number().int().min(0) });
export type SearchedThread = z.infer<typeof SearchedThread>;

export const BRIEF_WHAT_MAX = 120;
export const BriefOption = z.object({ id: z.string().min(1), label: line(40), effect: line(160) });

const stamp = { searched: z.array(SearchedThread), source: z.string().nullable(), by: z.string(), at: z.string() };

/** What is stored on a question (`asks.brief`). The state says what the reading found; a null brief is a question nobody has read for yet. */
export const AskBrief = z.discriminatedUnion('state', [
  /** The owner has something to decide, and this is the sentence. */
  z.object({ state: z.literal('ready'), what: line(BRIEF_WHAT_MAX), options: z.array(BriefOption).min(1).max(8), recommend: z.string().min(1), recommendWhy: line(200), ...stamp }),
  /** The owner has already answered: the entry and the words. */
  z.object({ state: z.literal('answered'), answer: z.object({ taskId: z.string().min(1), seq: z.number().int().positive(), quote: line(500) }), ...stamp }),
  /** There is nothing for the owner to decide. */
  z.object({ state: z.literal('not-for-owner'), reason: line(300), ...stamp }),
]);
export type AskBrief = z.infer<typeof AskBrief>;

/** What a writer gives: a brief without what code fills in (`source`, `by`, `at`). `searched` is required of every writer. */
const given = <T extends z.ZodRawShape>(shape: T) => z.object({ ...shape, searched: z.array(SearchedThread) }).strict();
export const AskBriefInput = z.discriminatedUnion('state', [
  given({ state: z.literal('ready'), what: line(BRIEF_WHAT_MAX), options: z.array(BriefOption).min(1).max(8), recommend: z.string().min(1), recommendWhy: line(200) }),
  given({ state: z.literal('answered'), answer: z.object({ taskId: z.string().min(1), seq: z.number().int().positive(), quote: line(500) }) }),
  given({ state: z.literal('not-for-owner'), reason: line(300) }),
]);
export type AskBriefInput = z.infer<typeof AskBriefInput>;

/** The kinds of question the owner decides on, so they need a brief: a question of a run, the end of a wait, a conflict, a result to check, a specification gap. Something the owner does by hand (`user_action`) is not a choice. */
export const BRIEF_KINDS: readonly string[] = ['direction', 'decision', 'result_review', 'spec_gap'];

export interface BriefAsk {
  kind: string;
  options: readonly string[];
  recommend: string | null;
  assignee?: string | null;
}

/** What the ledger knows now about the threads and the source of a question. */
export interface BriefFacts {
  /** The threads that must have been read, each with the last comment of the owner or a coordinator in it (0: none). */
  required: readonly SearchedThread[];
  /** The state the question was asked from (the revision of the specification, or of the task). */
  source: string | null;
  /** For a result to check: whether the result has a conclusion line for the page to show. */
  concluded?: boolean;
}

/**
 * Words of the machinery that mean nothing to the owner: an id of the ledger, a path of a specification, a wait or run status. A sentence with one of them is not a sentence for the owner.
 */
const MACHINE_WORDS: readonly RegExp[] = [
  /\b[0-9A-HJKMNP-TV-Z]{26}\b/,
  /\b(?:scope\.(?:allow|forbid)|successCriteria|exceptions\.|maxTurns|maxMinutes|artifactKind|accept-recommended|specRev)/,
  /\b(?:not-retryable|retries-exhausted|keep-waiting|wait-expired)\b/,
];
export const hasMachineWord = (s: string): boolean => MACHINE_WORDS.some((r) => r.test(s));

/** The names `briefGaps` can return. `unread`: nobody has read for this question yet. `answered` and `not-for-owner`: the reading found that the owner is not to be asked. */
export type BriefGap = 'unread' | 'answered' | 'not-for-owner' | 'options' | 'recommend' | 'machine-word' | 'unsearched' | 'stale' | 'overtaken';

/** The required threads a reading leaves out, or did not read to the end. */
export function unsearched(searched: readonly SearchedThread[], required: readonly SearchedThread[]): string[] {
  const read = new Map(searched.map((s) => [s.taskId, s.upTo]));
  return required.filter((r) => (read.get(r.taskId) ?? -1) < r.upTo).map((r) => r.taskId);
}

/** What is wrong with the sentence of a `ready` brief for this question; empty for the other states. The same test on writing and on reading. */
export function briefFlaws(ask: BriefAsk, brief: AskBriefInput | AskBrief): BriefGap[] {
  if (brief.state !== 'ready') return [];
  const out: BriefGap[] = [];
  // Every option of the question is explained and none is added: the buttons are the options of the question.
  const ids = brief.options.map((o) => o.id);
  if (ask.options.length === 0 || new Set(ids).size !== ids.length || ids.length !== ask.options.length || !ask.options.every((o) => ids.includes(o))) out.push('options');
  if (!ids.includes(brief.recommend)) out.push('recommend');
  if ([brief.what, brief.recommendWhy, ...brief.options.flatMap((o) => [o.label, o.effect])].some(hasMachineWord)) out.push('machine-word');
  return out;
}

/**
 * Why this question is not put to the owner now; empty means it is. A question that names one actor has no gap, and a filed decision is not a question of this kind: it has the same fields already.
 * A result to check that has a conclusion is complete when it is opened: the page shows that conclusion with what each answer does, and no older comment can be the answer. It has a gap when
 * its result has no conclusion, or when the owner or a coordinator commented since (`facts.required` counts the comments after the question was opened when it has no brief).
 */
export function briefGaps(ask: BriefAsk, brief: AskBrief | null, facts: BriefFacts): BriefGap[] {
  if (ask.assignee || !BRIEF_KINDS.includes(ask.kind)) return [];
  // An item without a proposed value: a session finds the value, so there is nothing to read for and nothing to ask the owner.
  if (ask.options.length === 0) return ['options'];
  if (brief === null) {
    if (ask.kind !== 'result_review' || !facts.concluded) return ['unread'];
    return facts.required.some((r) => r.upTo > 0) ? ['overtaken'] : [];
  }
  const out: BriefGap[] = brief.state === 'ready' ? briefFlaws(ask, brief) : [brief.state];
  if (brief.source !== facts.source) out.push('stale');
  if (unsearched(brief.searched, facts.required).length > 0) out.push('unsearched');
  return out;
}

/** Whether the question waits for a reading (the other gaps wait for a coordinator). */
export const needsReading = (gaps: readonly string[]): boolean => gaps.some((g) => g === 'unread' || g === 'overtaken' || g === 'stale' || g === 'unsearched');

/** Whether a judgment run should read for this question now: nobody has, or something changed since the last reading and that was at least `minGapMs` ago. */
export function briefDue(gaps: readonly BriefGap[], brief: AskBrief | null, nowMs: number, minGapMs: number): boolean {
  return needsReading(gaps) && (brief === null || nowMs - Date.parse(brief.at) >= minGapMs);
}

/** The sentence the owner reads, when the question is put to them with one; else null (the text of the question itself is shown). */
export const readySentence = (brief: AskBrief | null | undefined): Extract<AskBrief, { state: 'ready' }> | null => (brief?.state === 'ready' ? brief : null);

/** Why a question is not put to the owner, for a coordinator. */
export function heldBackText(s: BriefStanding): string {
  const b = s.brief;
  if (b?.state === 'answered') return `the owner has already answered: #${b.answer.taskId} entry ${b.answer.seq}: "${b.answer.quote}"`;
  if (b?.state === 'not-for-owner') return `nothing for the owner to decide: ${b.reason}`;
  if (s.gaps.includes('options')) return 'there is nothing to choose from (no options, or an item without a proposed value): find the value, or file a decision with options';
  if (b === null) return 'nobody has read for an earlier answer yet';
  return `it must be read for again (${s.gaps.join(', ')})`;
}

/** What a list shows about the brief of a question. */
export const BriefStanding = z.object({ gaps: z.array(z.string()), brief: AskBrief.nullable() });
export type BriefStanding = z.infer<typeof BriefStanding>;
