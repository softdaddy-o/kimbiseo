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

const stamp = { searched: z.array(SearchedThread), source: z.string().nullable(), by: z.string(), at: z.string() };

/** What is stored on a question (`asks.brief`). The state says what the reading found; a null brief is a question nobody has read for yet. */
export const AskBrief = z.discriminatedUnion('state', [
  /** The owner has something to decide, and this is the sentence. */
  z.object({ state: z.literal('ready'), what: line(BRIEF_WHAT_MAX), options: z.array(BriefOption).min(1).max(8), recommend: z.string().min(1), recommendWhy: line(200), checks: z.array(BriefCheck).max(8).default([]), ...stamp }),
  /** The owner has already answered: the entry and the words. */
  z.object({ state: z.literal('answered'), answer: z.object({ taskId: z.string().min(1), seq: z.number().int().positive(), quote: line(500) }), ...stamp }),
  /** There is nothing for the owner to decide. */
  z.object({ state: z.literal('not-for-owner'), reason: line(300), ...stamp }),
]);
export type AskBrief = z.infer<typeof AskBrief>;

/** What a writer gives: a brief without what code fills in (`source`, `by`, `at`). `searched` is required of every writer. */
const given = <T extends z.ZodRawShape>(shape: T) => z.object({ ...shape, searched: z.array(SearchedThread), /** The `source` of the reading; left out, what the question comes from now stands for it. */ source: z.string().nullable().optional() }).strict();
export const AskBriefInput = z.discriminatedUnion('state', [
  given({ state: z.literal('ready'), what: line(BRIEF_WHAT_MAX), options: z.array(BriefOption).min(1).max(8), recommend: z.string().min(1), recommendWhy: line(200), checks: z.array(BriefCheck).max(8).default([]) }),
  given({ state: z.literal('answered'), answer: z.object({ taskId: z.string().min(1), seq: z.number().int().positive(), quote: line(500) }) }),
  given({ state: z.literal('not-for-owner'), reason: line(300) }),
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
}

/**
 * The setting of an installation (`owner-questions.json`). `notByOwner`: entries stored under the owner's name that somebody else wrote. The words are data of the installation, in the
 * language of its owner: `ownerNames` and `verbatimWords` say how a coordinator marks a word-for-word record of the owner, `linkWords` may stand in such a label, `paraphraseWords` say that it is none, `limitWords` belong in `limits`, `allMetWords` claim that nothing is left open.
 */
export const OwnerQuestions = z.object({
  briefs: z.enum(['off', 'on']).default('off'),
  notByOwner: z.array(z.number().int().positive()).default([]),
  ownerNames: z.array(z.string().min(1)).default(['the owner']),
  verbatimWords: z.array(z.string().min(1)).default(['verbatim', 'word for word']),
  paraphraseWords: z.array(z.string().min(1)).default(['not ', 'summary', 'gist', 'paraphrase', 'verdict']),
  linkWords: z.array(z.string().min(1)).default(['from', 'of', 'then', 'words']),
  limitWords: z.array(z.string().min(1)).default(['must not', 'not allowed', 'forbidden']),
  allMetWords: z.array(z.string().min(1)).default(['all criteria are met', 'every criterion is met']),
}).strict();
export type OwnerQuestions = z.infer<typeof OwnerQuestions>;
export type BriefWords = Pick<OwnerQuestions, 'limitWords' | 'allMetWords'>;
type RecordWords = Pick<OwnerQuestions, 'ownerNames' | 'verbatimWords' | 'paraphraseWords' | 'linkWords'>;

const squeeze = (s: string): string => s.replace(/\s+/g, ' ').trim();
const CLOSES: Record<string, string> = { '"': '"', '\u201C': '\u201D', '\u300C': '\u300D' };
const QUOTE_MARK = /["\u201C\u201D\u300C\u300D]/;
/** The quoted passages and the blocks of `>` lines of a text, in order. A mark inside a word (5", a missing space) opens nothing. */
function passagesOf(text: string): Array<{ start: number; end: number; words: string }> {
  const out: Array<{ start: number; end: number; words: string }> = [];
  const blocks = [...text.matchAll(/(^|\n)((?:[ \t]*>[^\n]*(?:\n|$))+)/g)].map((m) => ({ start: m.index + m[1]!.length, end: m.index + m[0].length, words: m[2]!.replace(/^[ \t]*>[ \t]?/gm, '') }));
  for (let i = 0; i < text.length; i++) {
    const block = blocks.find((x) => x.start === i);
    const close = CLOSES[text[i]!];
    const until = block || close === undefined || (i > 0 && !/[\s([:,.*_`-]/.test(text[i - 1]!)) ? -1 : text.indexOf(close, i + 1);
    if (block) out.push(block);
    else if (until > i + 1) out.push({ start: i, end: until + 1, words: text.slice(i + 1, until) });
    else continue;
    i = out.at(-1)!.end - 1;
  }
  return out;
}
/** A label is a record of the owner only when nothing is left of it but what the installation knows: a name of the owner and a verbatim word, both needed, and link words, times, numbers and marks. */
function isRecordLabel(label: string, w: RecordWords): boolean {
  const low = (list: readonly string[]): string[] => [...list].sort((a, b) => b.length - a.length).map((x) => x.toLowerCase());
  const [names, words, links] = [low(w.ownerNames), low(w.verbatimWords), low(w.linkWords)];
  const has = (s: string, list: readonly string[]): boolean => list.some((x) => s.includes(x));
  if (has(label, low(w.paraphraseWords))) return false;
  // Of a parenthesis (a time, a channel) only the part that names the owner or holds a verbatim word belongs to the label.
  const flat = label.replace(/\(([^()]*)\)?/g, (_, inside: string) => ` ${inside.split(',').filter((x) => has(x, names) || has(x, words)).join(' ')} `);
  const said = flat.slice(Math.max(...['. ', '; ', '? ', '! '].map((x) => flat.lastIndexOf(x))) + 1);
  if (!has(said, names) || !has(said, words)) return false;
  return [...names, ...words, ...links].reduce((t, x) => t.replaceAll(x, ' '), said).replace(/[\d\s:,/#~+-]/g, '') === '';
}
/**
 * The words of the owner that a coordinator recorded word for word in an entry: a quoted passage or a block of `>` lines right after a label like `Verbatim (the owner, 10:00):`. The label is the text
 * between the passage and the quotation before it: what is on the passage's own line, else the line above when that ends with a colon. So one label counts for one passage, and everything else in the entry
 * is the coordinator's own text, a question quoted for the owner too. In doubt it is no record: the question then stays with the owner. Pure.
 */
export function recordedWords(text: string, w: RecordWords): string[] {
  const bare = (s: string): string => s.replace(/[*_`[\]]/g, '').replace(/^\s*(?:-|\d+[.)])(?=\s|$)/, '').trim().toLowerCase();
  let from = 0;
  return passagesOf(text).flatMap(({ start, end, words }) => {
    const between = text.slice(from, start).split(QUOTE_MARK).at(-1)!.split(/\r?\n/);
    from = end;
    const own = bare(between.pop()!);
    const above = bare(between.reverse().find((l) => l.trim() !== '') ?? '');
    return isRecordLabel(own !== '' ? own : above.endsWith(':') ? above : '', w) ? [words] : [];
  });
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
  /** A coordinator's word-for-word record of the owner: read for it at once, the question stays where it is. */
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

/** The names `briefGaps` can return. `unread`: nobody has read for this question yet. `answered` and `not-for-owner`: the reading found that the owner is not to be asked. `owner-commented`: the owner said something since. */
export type BriefGap = 'unread' | 'answered' | 'not-for-owner' | 'options' | 'recommend' | 'machine-word' | 'limits' | 'checks' | 'all-met' | 'owner-commented';

/** How long a comment of the owner keeps a question off the owner's list while it is read for again; after that it comes back with a line that says so. A judgment run that does not work must not swallow a question. */
export const BRIEF_HIDE_MS = 2 * 60 * 60 * 1000;
/** How long after a reading the comments of coordinators are let pile up before the question is read for again. */
export const BRIEF_REREAD_MS = 60 * 60 * 1000;

/** The required threads a reading leaves out, or did not read to the end. */
export function unsearched(searched: readonly SearchedThread[], required: readonly SearchedThread[]): string[] {
  const read = new Map(searched.map((s) => [s.taskId, s.upTo]));
  return required.filter((r) => (read.get(r.taskId) ?? -1) < r.upTo).map((r) => r.taskId);
}

/** What is wrong with the sentence of a `ready` brief for this question; empty for the other states. `words`: also the rules that need the words of the installation (on writing). */
export function briefFlaws(ask: BriefAsk, brief: AskBriefInput | AskBrief, words?: BriefWords): BriefGap[] {
  if (brief.state !== 'ready') return [];
  const out: BriefGap[] = [];
  // Every option of the question is explained and none is added: the buttons are the options of the question.
  const ids = brief.options.map((o) => o.id);
  if (ask.options.length === 0 || new Set(ids).size !== ids.length || ids.length !== ask.options.length || !ask.options.every((o) => ids.includes(o))) out.push('options');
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
    case 'options': return `options must explain exactly: ${ask.options.join(', ')}`;
    case 'recommend': return 'recommend must be one of the options';
    case 'machine-word': return 'the sentence holds an internal id or a machine word';
    case 'limits': return 'an effect says what starts, ends or changes; put what is forbidden or left out into `limits`';
    case 'checks': return 'a result to check needs `checks`: what it must show, one by one';
    case 'all-met': return 'do not say that everything is met while a check has no page: say what is confirmed';
    default: return f;
  }
}

/** Whether a question is one the owner is only asked with a brief. A question that names one actor, a stop of the installation's policy (it has no options to explain), and a filed decision (it has the same fields already) are none. */
export const wantsBrief = (ask: BriefAsk): boolean => !ask.assignee && !ask.subject?.startsWith('policy:') && BRIEF_KINDS.includes(ask.kind);

/** Why this question is not put to the owner now; empty means it is. A question without a sentence never goes to the owner, however long it waits: a health signal tells a coordinator. */
export function briefGaps(ask: BriefAsk, brief: AskBrief | null, news: BriefNews, nowMs: number): BriefGap[] {
  if (!wantsBrief(ask)) return [];
  // An item without a proposed value: a session finds the value, so there is nothing to read for and nothing to ask the owner.
  if (ask.options.length === 0) return ['options'];
  if (brief === null) return ['unread'];
  if (brief.state !== 'ready') return [brief.state];
  const out = briefFlaws(ask, brief);
  if (news.owner !== null && nowMs - Date.parse(news.owner) < BRIEF_HIDE_MS) out.push('owner-commented');
  return out;
}

/** Since when the question waits to be read for, and whether a judgment run should do it now. Null: there is nothing new to read. */
export function briefReread(ask: BriefAsk & { createdAt: string }, brief: AskBrief | null, news: BriefNews, nowMs: number): { since: string; due: boolean } | null {
  if (!wantsBrief(ask) || ask.options.length === 0) return null;
  if (brief === null) return { since: ask.createdAt, due: true };
  const first = (...at: (string | null)[]): string | undefined => at.filter((x): x is string => x !== null).sort()[0];
  const words = first(news.owner, news.record);
  if (words !== undefined) return { since: words, due: true };
  // What a coordinator or the owner filed is their judgment: another comment of a coordinator does not have it read for again, words of the owner do.
  if (news.other === null || /^(?:user$|coordinator:)/.test(brief.by)) return null;
  return { since: news.other, due: nowMs - Date.parse(brief.at) >= BRIEF_REREAD_MS };
}

/** The sentence the owner reads, when the question is put to them with one; else null (the text of the question itself is shown). */
export const readySentence = (brief: AskBrief | null | undefined): Extract<AskBrief, { state: 'ready' }> | null => (brief?.state === 'ready' ? brief : null);

/** The option that is recommended to the owner: the one of the sentence they read, else the one the question was asked with. Every list, card and `--accept-recommended` takes it from here. */
export const recommendOf = (ask: { recommend: string | null; brief?: AskBrief | null | undefined }): string | null => readySentence(ask.brief)?.recommend ?? ask.recommend;

/** Why a question is not put to the owner, for a coordinator. */
export function heldBackText(s: BriefStanding): string {
  const b = s.brief;
  if (b?.state === 'answered') return `the owner has already answered: #${b.answer.taskId} entry ${b.answer.seq}: "${b.answer.quote}"`;
  if (b?.state === 'not-for-owner') return `nothing for the owner to decide: ${b.reason}`;
  if (s.gaps.includes('owner-commented')) return 'the owner commented since; it is read for again and comes back within two hours';
  if (s.gaps.includes('options')) return 'there is nothing to choose from (no options, or an item without a proposed value): find the value, or file a decision with options';
  if (b === null) return 'nobody has read for an earlier answer yet';
  return `its sentence has a flaw (${s.gaps.join(', ')})`;
}

/** What a list shows about the brief of a question. */
export const BriefStanding = z.object({
  gaps: z.array(z.string()),
  brief: AskBrief.nullable(),
  /** Since when there is something to read that the last reading does not know; null when there is nothing. */
  rereadSince: z.string().nullable().default(null),
});
export type BriefStanding = z.infer<typeof BriefStanding>;
