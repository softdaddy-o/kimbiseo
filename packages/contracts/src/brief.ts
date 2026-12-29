import { z } from 'zod';
import { asksForCommand } from './spec.js';
import type { SpecGapItem } from './spec.js';

/**
 * The brief of an open question (docs/architecture/question-brief.md): what is to be decided in one sentence, what follows from each option, and which one is
 * recommended, written after the threads that may already hold the answer were read. `briefGaps` is the one judge of whether a question may be put to the owner. Pure: no I/O, no clock.
 */

const line = (max: number) => z.string().trim().min(1).max(max).refine((s) => !/[\r\n]/.test(s), 'one line');

/** One thread that was read for an earlier answer, up to and including the entry `upTo` (0: it has no entry that counts). */
export const SearchedThread = z.object({ taskId: z.string().min(1), upTo: z.number().int().min(0) });
export type SearchedThread = z.infer<typeof SearchedThread>;

export const BRIEF_WHAT_MAX = 120;
/** `effect` says what starts, ends or changes after the option; what stays forbidden or out of it goes into `limits`, on a line of its own. */
export const BriefOption = z.object({ id: z.string().min(1), label: line(40), effect: line(160), limits: line(200).optional() });
/** A page a person can open and read, with its name. A feed or a data file is none. */
const DATA_FILE = /\.(?:xml|json|jsonl|csv|log|txt|gz|zip)(?:[?#].*)?$/i;
export const isReadablePage = (url: string): boolean => (/^https?:\/\//i.test(url) || /^#\/doc\//.test(url)) && !DATA_FILE.test(url);
/** The pages named in a text: its web addresses; a feed or a data file stands for the site it is on. */
export function pagesIn(text: string): Array<{ name: string; url: string }> {
  const out = new Map<string, string>();
  for (const m of text.matchAll(/https?:\/\/[^\s)>\]"'`|]+/g)) {
    let url = m[0].replace(/[.,;:]+$/, '');
    try {
      const u = new URL(url);
      if (!isReadablePage(url)) url = `${u.origin}/`;
      out.set(url, u.hostname + (url === `${u.origin}/` ? '' : u.pathname));
    } catch { /* not an address */ }
  }
  return [...out].map(([url, name]) => ({ name, url }));
}

export const BriefPage = z.object({ name: line(80), url: z.string().max(500).refine(isReadablePage, 'a page a person can open (a web page or an attached report), not a feed or a data file') }).refine((p) => p.name !== p.url, 'name the page, do not repeat its address');
/**
 * One thing a finished result must show, for a result to check. `shown`: `page` shows it. `said`: only the text of the result says so. `open`: not reached.
 * The card draws the state, so "all of them are met" can only be read where every one has its page.
 */
export const BriefCheck = z.object({ text: line(120), state: z.enum(['shown', 'said', 'open']), page: BriefPage.optional() }).refine((c) => (c.state === 'shown') === (c.page !== undefined), 'a page goes with `shown`, and only with it');

const EntryRef = z.object({ taskId: z.string().min(1), seq: z.number().int().positive() });
const stamp = { searched: z.array(SearchedThread), source: z.string().nullable(), by: z.string(), at: z.string() };

/** What is stored on a question (`asks.brief`). The state says what the reading found; a null brief is a question nobody has read for yet. */
export const AskBrief = z.discriminatedUnion('state', [
  /** The owner has something to decide, and this is the sentence. */
  z.object({ state: z.literal('ready'), what: line(BRIEF_WHAT_MAX), options: z.array(BriefOption).min(1).max(8), recommend: z.string().min(1), recommendWhy: line(200), checks: z.array(BriefCheck).max(8).default([]), ...stamp }),
  /** The owner has already answered: the entry and the words. */
  z.object({ state: z.literal('answered'), answer: z.object({ taskId: z.string().min(1), seq: z.number().int().positive(), quote: line(500) }), ...stamp }),
  /** There is nothing for the owner to decide. */
  z.object({ state: z.literal('not-for-owner'), reason: line(300), ...stamp }),
  /** An entry of a coordinator reports words of the owner that would settle it, and does not record them as theirs: the coordinator records them (`ref.ownerWords`) and the question is read for again. */
  z.object({ state: z.literal('unrecorded'), entry: EntryRef, ...stamp }),
]);
export type AskBrief = z.infer<typeof AskBrief>;

/** What a writer gives: a brief without what code fills in (`source`, `by`, `at`). `searched` is required of every writer. */
const given = <T extends z.ZodRawShape>(shape: T) => z.object({ ...shape, searched: z.array(SearchedThread), /** The `source` of the reading; left out, what the question comes from now stands for it. */ source: z.string().nullable().optional() }).strict();
export const AskBriefInput = z.discriminatedUnion('state', [
  given({ state: z.literal('ready'), what: line(BRIEF_WHAT_MAX), options: z.array(BriefOption).min(1).max(8), recommend: z.string().min(1), recommendWhy: line(200), checks: z.array(BriefCheck).max(8).default([]) }),
  given({ state: z.literal('answered'), answer: z.object({ taskId: z.string().min(1), seq: z.number().int().positive(), quote: line(500) }) }),
  given({ state: z.literal('not-for-owner'), reason: line(300) }),
  given({ state: z.literal('unrecorded'), entry: EntryRef }),
]);
export type AskBriefInput = z.infer<typeof AskBriefInput>;

/** The kinds of question the owner decides on, so they need a brief: a question of a run, the end of a wait, a conflict, a result to check, a specification gap. Something the owner does by hand (`user_action`) is not a choice. */
export const BRIEF_KINDS: readonly string[] = ['direction', 'decision', 'result_review', 'spec_gap'];

export interface BriefAsk {
  kind: string;
  subject?: string;
  options: readonly string[];
  recommend: string | null;
  assignee?: string | null;
  /** The items of a question about a plan (`spec_gap`). */
  items?: readonly SpecGapItem[] | null;
  /** The brief that is stored now. */
  brief?: AskBrief | null | undefined;
}

/**
 * The setting of an installation (`owner-questions.json`). `notByOwner`: entries stored under the owner's name that somebody else wrote. The words are data of the installation, in the
 * language of its owner: `limitWords` belong in `limits`, `allMetWords` claim that nothing is left open.
 */
export const OwnerQuestions = z.object({
  briefs: z.enum(['off', 'on']).default('off'),
  notByOwner: z.array(z.number().int().positive()).default([]),
  limitWords: z.array(z.string().min(1)).default(['must not', 'not allowed', 'forbidden']),
  allMetWords: z.array(z.string().min(1)).default(['all criteria are met', 'every criterion is met']),
}).strict();
export type OwnerQuestions = z.infer<typeof OwnerQuestions>;
export type BriefWords = Pick<OwnerQuestions, 'limitWords' | 'allMetWords'>;

const squeeze = (s: string): string => s.replace(/\s+/g, ' ').trim();
/**
 * The owner's own words in an entry of a coordinator, as the entry says it itself (`ref.ownerWords`, set with `kim chat --owner-words`): every passage stands in the text too. Null: the entry records none.
 * Whose words a text holds is never read out of the text. The ledger takes the mark from a coordinator only. Pure.
 */
export function recordedWords(text: string, ref: unknown): { words: string[]; missing: string[] } | null {
  const given = (ref as { ownerWords?: unknown } | null | undefined)?.ownerWords;
  if (given === undefined || given === null) return null;
  const words = (Array.isArray(given) ? given : [given]).map((x) => (typeof x === 'string' ? x : ''));
  const whole = squeeze(text);
  const missing = words.filter((x) => squeeze(x) === '' || !whole.includes(squeeze(x)));
  return { words: words.filter((x) => !missing.includes(x)), missing };
}
const MIN_QUOTE = 6;
/** Whether `quote` is in one of these passages, spaces and line breaks aside. A part of a passage must be long enough to say something: a single word stands in almost every text. */
export const holdsQuote = (passages: readonly string[], quote: string): boolean => {
  const q = squeeze(quote);
  return passages.some((p) => squeeze(p) === q || (q.length >= MIN_QUOTE && squeeze(p).includes(q)));
};

/** What was said or changed near a question since the reading: when the first of each came. */
export interface BriefNews {
  /** A comment of the owner. Only this takes a question off the owner's list. */
  owner: string | null;
  /** Words of the owner that a coordinator recorded, in any thread that is read for the question, or that the owner wrote in a far one: read for it at once, the question stays where it is. */
  record: string | null;
  /** A comment of a coordinator, or a change of what the question was asked from. */
  other: string | null;
}
export const NO_NEWS: BriefNews = { owner: null, record: null, other: null };

/**
 * Words of the machinery that mean nothing to the owner: an id of the ledger, a path of a specification, a wait or run status. A sentence with one of them is not a sentence for the owner.
 */
const MACHINE_WORDS: readonly RegExp[] = [
  /\b[0-9A-HJKMNP-TV-Z]{26}\b/,
  /\b(?:scope\.(?:allow|forbid)|successCriteria|exceptions\.|maxTurns|maxMinutes|artifactKind|accept-recommended|specRev)/,
  /\b(?:not-retryable|retries-exhausted|keep-waiting|wait-expired)\b/,
];
export const hasMachineWord = (s: string): boolean => MACHINE_WORDS.some((r) => r.test(s));

/** The names `briefGaps` can return. `unread`: nobody has read for this question yet. `answered` and `not-for-owner`: the reading found that the owner is not to be asked. `unrecorded`: only an unmarked report of the owner's words settles it. `shown` (on writing only): the owner already has the question, so such a report does not take it back. `owner-commented`: the owner said something since. */
export type BriefGap = 'command-check' | 'unread' | 'answered' | 'not-for-owner' | 'unrecorded' | 'shown' | 'options' | 'recommend' | 'machine-word' | 'limits' | 'checks' | 'all-met' | 'owner-commented';

/** How long a comment of the owner keeps a question off the owner's list while it is read for again; after that it comes back with a line that says so. A judgment run that does not work must not swallow a question. */
export const BRIEF_HIDE_MS = 2 * 60 * 60 * 1000;
/** How long after a reading the comments of coordinators are let pile up before the question is read for again. */
export const BRIEF_REREAD_MS = 60 * 60 * 1000;

/** The required threads a reading leaves out, or did not read to the end. */
export function unsearched(searched: readonly SearchedThread[], required: readonly SearchedThread[]): string[] {
  const read = new Map(searched.map((s) => [s.taskId, s.upTo]));
  return required.filter((r) => (read.get(r.taskId) ?? -1) < r.upTo).map((r) => r.taskId);
}

/** The one option of a sentence for a plan that holds a command and lacks a value nobody proposed: the owner gives the values. It is no button: the question is answered with values or words. */
export const GIVE_VALUES = 'values';
/** The options a sentence explains: those of the question. Such a plan has none, and a coordinator who checked the command must be able to put it to the owner. */
export const briefOptionsOf = (ask: BriefAsk): readonly string[] => (ask.options.length === 0 && ask.kind === 'spec_gap' && asksForCommand(ask.items ?? []) ? [GIVE_VALUES] : ask.options);

/** What is wrong with the sentence of a `ready` brief for this question; empty for the other states. `words`: also the rules that need the words of the installation (on writing). */
export function briefFlaws(ask: BriefAsk, brief: AskBriefInput | AskBrief, words?: BriefWords): BriefGap[] {
  if (brief.state === 'unrecorded' && words && ask.brief?.state === 'ready') return ['shown'];
  if (brief.state !== 'ready') return [];
  const out: BriefGap[] = [];
  // Every option of the question is explained and none is added: the buttons are the options of the question.
  const ids = brief.options.map((o) => o.id);
  const options = briefOptionsOf(ask);
  if (options.length === 0 || new Set(ids).size !== ids.length || ids.length !== options.length || !options.every((o) => ids.includes(o))) out.push('options');
  if (!ids.includes(brief.recommend)) out.push('recommend');
  if ([brief.what, brief.recommendWhy, ...brief.options.flatMap((o) => [o.label, o.effect, o.limits ?? '']), ...brief.checks.flatMap((c) => [c.text, c.page?.name ?? ''])].some(hasMachineWord)) out.push('machine-word');
  if (words) {
    const has = (s: string, list: readonly string[]): boolean => list.some((x) => s.toLowerCase().includes(x.toLowerCase()));
    if (brief.options.some((o) => has(o.effect, words.limitWords))) out.push('limits');
    // A result to check says what it must show, one by one; "all met" is only for a result whose every point has its page.
    if (ask.kind === 'result_review' && brief.checks.length === 0) out.push('checks');
    if ((brief.checks.length === 0 || brief.checks.some((c) => c.state !== 'shown')) && [brief.what, brief.recommendWhy, ...brief.checks.map((c) => c.text)].some((s) => has(s, words.allMetWords))) out.push('all-met');
  }
  return out;
}

/** What to tell a writer about a flaw. */
export function flawText(f: BriefGap, ask: BriefAsk): string {
  switch (f) {
    case 'options': return `options must explain exactly: ${briefOptionsOf(ask).join(', ')}`;
    case 'recommend': return 'recommend must be one of the options';
    case 'machine-word': return 'the sentence holds an internal id or a machine word';
    case 'limits': return 'an effect says what starts, ends or changes; put what is forbidden or left out into `limits`';
    case 'checks': return 'a result to check needs `checks`: what it must show, one by one';
    case 'all-met': return 'do not say that everything is met while a check has no page: say what is confirmed';
    case 'shown': return 'the owner has this question already, so a report without `ownerWords` does not take it back: write `ready` again';
    default: return f;
  }
}

/** Whether a question is one the owner is only asked with a brief. A question that names one actor, a stop of the installation's policy (it has no options to explain), and a filed decision (it has the same fields already) are none. */
export const wantsBrief = (ask: BriefAsk): boolean => !ask.assignee && !ask.subject?.startsWith('policy:') && BRIEF_KINDS.includes(ask.kind);

const byPerson = (brief: AskBrief | null): boolean => brief !== null && /^(?:user$|coordinator:)/.test(brief.by);
/** A plan with a command a model wrote is looked at by a coordinator first: only a sentence that a coordinator (or the owner) filed puts it to the owner. */
const waitsForCoordinator = (ask: BriefAsk, brief: AskBrief | null): boolean => ask.kind === 'spec_gap' && asksForCommand(ask.items ?? []) && !byPerson(brief);

/** Why this question is not put to the owner now; empty means it is. A question without a sentence never goes to the owner, however long it waits: a health signal tells a coordinator. */
export function briefGaps(ask: BriefAsk, brief: AskBrief | null, news: BriefNews, nowMs: number): BriefGap[] {
  if (!wantsBrief(ask)) return [];
  // First, whatever else is missing.
  if (waitsForCoordinator(ask, brief)) return ['command-check'];
  // An item without a proposed value: a session finds the value, so there is nothing to read for and nothing to ask the owner.
  if (briefOptionsOf(ask).length === 0) return ['options'];
  if (brief === null) return ['unread'];
  if (brief.state !== 'ready') return [brief.state];
  const out = briefFlaws(ask, brief);
  if (news.owner !== null && nowMs - Date.parse(news.owner) < BRIEF_HIDE_MS) out.push('owner-commented');
  return out;
}

/** Since when the question waits to be read for, and whether a judgment run should do it now. Null: there is nothing new to read. */
export function briefReread(ask: BriefAsk & { createdAt: string }, brief: AskBrief | null, news: BriefNews, nowMs: number): { since: string; due: boolean } | null {
  if (!wantsBrief(ask) || ask.options.length === 0 || waitsForCoordinator(ask, brief)) return null;
  if (brief === null) return { since: ask.createdAt, due: true };
  const first = (...at: (string | null)[]): string | undefined => at.filter((x): x is string => x !== null).sort()[0];
  const words = first(news.owner, news.record);
  if (words !== undefined) return { since: words, due: true };
  // What a coordinator or the owner filed is their judgment, and an answer of the owner that was found stays one: another comment of a coordinator or a change of the task does not have it read for again, words of the owner do.
  if (news.other === null || byPerson(brief) || brief.state === 'answered') return null;
  return { since: news.other, due: nowMs - Date.parse(brief.at) >= BRIEF_REREAD_MS };
}

/** The sentence the owner reads, when the question is put to them with one; else null (the text of the question itself is shown). */
export const readySentence = (brief: AskBrief | null | undefined): Extract<AskBrief, { state: 'ready' }> | null => (brief?.state === 'ready' ? brief : null);

/** The option that is recommended to the owner: the one of the sentence they read, else the one the question was asked with. Every list, card and `--accept-recommended` takes it from here. */
export const recommendOf = (ask: { recommend: string | null; brief?: AskBrief | null | undefined }): string | null => {
  const r = readySentence(ask.brief)?.recommend;
  return r === undefined || r === GIVE_VALUES ? ask.recommend : r;
};

/** What a sentence of a reading can lack (`briefFlaws`), for a page. */
export const BRIEF_FLAWS: Record<string, string> = {
  unread: 'nobody has read for it yet', answered: 'it was already answered', 'not-for-owner': 'there is nothing for the owner to decide', unrecorded: 'the words of the owner are not recorded', shown: 'the owner has already seen it', recommend: 'it recommends no option',
  'machine-word': 'it uses internal words', limits: 'what an option leaves out stands in the wrong place', checks: 'it does not say what the result must show', 'all-met': 'it says that all is met without a page for every point',
};
/** Why a question is not put to the owner, for a coordinator: the text, and the same as a key with slots for a page (the `OwnerCardSay` of a card). */
export function heldBackSentence(s: BriefStanding): { text: string; words: { key: string; vals: Record<string, string | { is: string }> } } {
  const line = (key: string, vals: Record<string, string> = {}) => ({ text: key.replace(/\{(\w+)\}/g, (_m, n: string) => vals[n] ?? ''), words: { key, vals: Object.fromEntries(Object.entries(vals).map(([k, v]) => [k, { is: v }])) } });
  const b = s.brief;
  if (b?.state === 'answered') return line('the owner has already answered: #{task} entry {n}: "{quote}"', { task: b.answer.taskId, n: String(b.answer.seq), quote: b.answer.quote });
  if (b?.state === 'not-for-owner') return line('nothing for the owner to decide: {why}', { why: b.reason });
  if (b?.state === 'unrecorded') return line('#{task} entry {n} reports words of the owner that may settle it: record them with {command}', { task: b.entry.taskId, n: String(b.entry.seq), command: `kim chat --task ${b.entry.taskId} --owner-words "<words>"` });
  if (s.gaps.includes('owner-commented')) return line('the owner commented since; it is read for again and comes back within two hours');
  if (s.gaps.includes('options')) return line('there is nothing to choose from (no options, or an item without a proposed value): find the value, or file a decision with options');
  if (s.gaps.includes('command-check')) return line('the plan holds a command a model wrote: check the command first; answer it, or file a sentence for the owner with {command}', { command: 'kim todo brief' });
  if (b === null) return line('nobody has read for an earlier answer yet');
  const gap = s.gaps[0];
  return { text: `its sentence has a flaw (${s.gaps.join(', ')})`, words: { key: 'its sentence has a flaw: {flaw}', vals: { flaw: gap !== undefined && BRIEF_FLAWS[gap] ? BRIEF_FLAWS[gap] : { is: gap ?? '' } } } };
}
export const heldBackText = (s: BriefStanding): string => heldBackSentence(s).text;

/** What a list shows about the brief of a question. */
export const BriefStanding = z.object({
  gaps: z.array(z.string()),
  brief: AskBrief.nullable(),
  /** Since when there is something to read that the last reading does not know; null when there is nothing. */
  rereadSince: z.string().nullable().default(null),
});
export type BriefStanding = z.infer<typeof BriefStanding>;
