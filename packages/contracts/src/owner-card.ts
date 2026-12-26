import { DecisionMeta, decisionFieldsMissing } from './decision.js';
import { heldBackText, isReadablePage, readySentence } from './brief.js';
import type { AskBrief, BriefStanding } from './brief.js';
import type { PlanAskReason } from './spec.js';

// The owner card (docs/architecture/owner-card.md 2): what the owner needs to act in under a minute. A derived read model, never stored: each row has one source field, the CLI prints the
// rows and the web draws the same rows, so the web shows nothing the CLI lacks. Pure: no I/O.

/** A fixed sentence as its key, for a page that translates: `vals` fill the slots of the key and are keys too, `before` (an option id) is kept as it is. A text the asker wrote has none. */
export type OwnerCardSay = { key: string; vals?: Record<string, string>; before?: string };
/** One line of a list in its parts: what it is about (with `link`, the name of a page to open), then each part with the word before it, which a page translates. */
export type OwnerCardLine = { head: string; link?: string; say?: OwnerCardSay; notes: { word: string; text: string; say?: OwnerCardSay; link?: string }[] };
/** `parts` are the lines of `list` before they are joined (`listOf`, the one place that joins them). `fixed`: the text is a sentence of this file, not data, so a page may translate it. */
export type OwnerCardRow = { key: string; label: string; text?: string; fixed?: true; list?: string[]; parts?: OwnerCardLine[] };
const listOf = (parts: OwnerCardLine[]): Pick<OwnerCardRow, 'list' | 'parts'> => ({ parts, list: parts.map((p) => [p.link ? `${p.head}: ${p.link}` : p.head, ...p.notes.map((n) => n.text === '' ? n.word : `${n.word}: ${n.text}${n.link ? ` (${n.link})` : ''}`)].join(' | ')) });
export type OwnerCard = { kind: 'decide' | 'review' | 'submit' | 'act' | 'spec'; rows: OwnerCardRow[]; answerWith: string[]; missing: string[] };

/** The word that starts the answer line of the owner's own words; a page translates it. */
export const OWN_WORDS = 'own words';
const ownWordsLine = (command: string): string => `${OWN_WORDS}  ${command} --text "..."   [button: Send my own answer]`;
/** The answer lines of a decision: one per option, then the owner's own words. */
const decisionAnswerLines = (id: string, options: readonly { id: string; label: string }[]): string[] => [...options.map((o) => `${o.id}  kim decision decide ${id} ${o.id}   [button: ${o.id}. ${o.label}]`), ownWordsLine(`kim decision decide ${id}`)];

/** The card of a decision. `missing` names the required fields a row filed before them lacks; it is also the first row, so a weak card is visible at a glance. */
export function ownerCardOfDecision(id: string, meta: DecisionMeta): OwnerCard {
  const missing = decisionFieldsMissing(meta);
  const rows: OwnerCardRow[] = [];
  if (missing.length > 0) rows.push({ key: 'missing', label: 'Missing', text: missing.join(', ') });
  rows.push({ key: 'what', label: 'To decide', text: meta.question });
  if (meta.whyNow !== null) rows.push({ key: 'whyNow', label: 'Why now', text: meta.whyNow });
  if (meta.waitCost !== null) rows.push({ key: 'waitCost', label: 'If you wait', text: meta.waitCost });
  rows.push({ key: 'context', label: 'Background', text: meta.context });
  rows.push({
    key: 'options',
    label: 'Options',
    ...listOf(
      meta.options.map((o) => ({ head: `${o.id}. ${o.label}`, notes: [{ word: 'then', text: o.effect ?? '' }, { word: 'pros', text: o.pros.join('; ') }, { word: 'cons', text: o.cons.join('; ') }].filter((n) => n.text !== '') })),
    ),
  });
  if (meta.recommend !== null && meta.recommendWhy !== null) rows.push({ key: 'recommend', label: 'Recommended', text: `${meta.recommend}: ${meta.recommendWhy}` });
  if (meta.evidence.length > 0) rows.push({ key: 'evidence', label: 'Evidence', ...listOf(meta.evidence.map((e) => (isReadablePage(e.ref) ? { head: e.label, link: e.ref, notes: [] } : { head: `${e.label}: ${e.ref}`, notes: [] }))) });
  else if (meta.noEvidence !== null) rows.push({ key: 'evidence', label: 'Evidence', text: `none (${meta.noEvidence})` });
  rows.push({ key: 'undo', label: 'Undo', ...(meta.reversible ? { text: meta.undo ?? '(not written)' } : { text: 'cannot be undone', fixed: true as const }) });
  return { kind: 'decide', rows, answerWith: decisionAnswerLines(id, meta.options), missing };
}

// ---- the result report (a review card reads it, `kim submit` checks it) --------------------------------------------------------

/** The longest conclusion line a card shows whole; a longer one is cut and `kim submit` warns. */
export const RESULT_CONCLUSION_LIMIT = 300;
/** At most this many evidence entries are shown. */
export const RESULT_EVIDENCE_LIMIT = 6;
// The heading words of the result report. The second of each pair is the Korean word of the same meaning, written as escapes because this repository holds English only.
const CONCLUSION_HEADINGS = ['conclusion', '\uACB0\uB860'];
const EVIDENCE_HEADINGS = ['evidence', '\uADFC\uAC70'];

export interface ResultReport {
  /** The conclusion line of the text (see `conclusionLine`), or null. */
  conclusion: string | null;
  /** Lines under the evidence heading; else the links found in the text; at most `RESULT_EVIDENCE_LIMIT`. */
  evidence: string[];
  /** The conclusion line was longer than the limit (it is cut here). */
  conclusionTooLong: boolean;
}

const clean = (line: string): string => line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)?/, '').replace(/\*\*/g, '').trim();
const headingOf = (line: string): string | null => {
  const m = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
  return m ? m[1]!.replace(/[:\uFF1A]\s*$/, '').trim().toLowerCase() : null;
};

/** The conclusion of a result text: the first line under a conclusion heading, else the rest of a line labelled `Conclusion:`; else none. */
function conclusionLine(lines: readonly string[], underHeading: string[] | null): string | null {
  if (underHeading?.[0] !== undefined) return underHeading[0];
  for (const l of lines) {
    const m = /^([^:\uFF1A]+)[:\uFF1A]\s*(\S.*)$/.exec(clean(l.replace(/^\s{0,3}#{1,6}\s+/, '')));
    if (m && CONCLUSION_HEADINGS.includes(m[1]!.trim().toLowerCase())) return m[2]!;
  }
  return null;
}

/** What a result text says as a report: its conclusion line and its evidence. Pure. */
export function readResultReport(text: string): ResultReport {
  const lines = text.split(/\r?\n/);
  const under = (words: readonly string[]): string[] | null => {
    const at = lines.findIndex((l) => {
      const h = headingOf(l);
      return h !== null && words.includes(h);
    });
    if (at < 0) return null;
    const out: string[] = [];
    for (const l of lines.slice(at + 1)) {
      if (headingOf(l) !== null) break;
      if (l.trim() !== '') out.push(clean(l));
    }
    return out;
  };
  const first = conclusionLine(lines, under(CONCLUSION_HEADINGS));
  const e = under(EVIDENCE_HEADINGS);
  const links = [...text.matchAll(/https?:\/\/[^\s)>\]]+/g)].map((m) => m[0]);
  const evidence = (e !== null && e.length > 0 ? e : [...new Set(links)]).slice(0, RESULT_EVIDENCE_LIMIT).map((x) => (x.length > 160 ? `${x.slice(0, 157)}...` : x));
  const tooLong = first !== null && first.length > RESULT_CONCLUSION_LIMIT;
  return { conclusion: first === null ? null : tooLong ? `${first.slice(0, RESULT_CONCLUSION_LIMIT - 3)}...` : first, evidence, conclusionTooLong: tooLong };
}

/** What a result report lacks for a review card: `conclusion`, `evidence`, `conclusion-too-long`. Empty when it is complete. */
export function resultReportFlaws(text: string): string[] {
  const r = readResultReport(text);
  return [...(r.conclusion === null ? ['conclusion'] : []), ...(r.conclusionTooLong ? ['conclusion-too-long'] : []), ...(r.evidence.length === 0 ? ['evidence'] : [])];
}

// ---- cards of the other items --------------------------------------------------------------------------------------------------

/** The facts of a question that a card needs; `AskView` has them all, the origin of an action item has some. */
export interface CardAsk {
  id: string;
  kind: string;
  question: string;
  options: readonly string[];
  recommend: string | null;
  createdAt: string;
  items?: readonly { path: string; reason: string; recommend?: unknown; why?: readonly PlanAskReason[] | undefined }[] | null;
}
export interface CardSource {
  /** The decision meta of a decision item. */
  decision?: DecisionMeta | null;
  /** The full question of an ask item. */
  ask?: CardAsk | null;
  /** The task's work that is not on the base branch (`sessions.pendingLandings`); a review card names it. */
  landings?: readonly CardLanding[];
  /** The text of the result a review waits on; null when it could not be read. */
  resultText?: string | null;
  /** Numbers of the tasks that wait for this item; omitted when not known. */
  blocks?: readonly string[];
  /** The options of the question as the workflow gives them (`ledger.attention`): the label and what each does, the one source of both. */
  optionTexts?: readonly { id: string; label: string; consequence: string; consequenceKey?: string; consequenceVals?: Record<string, string> }[];
}

/** The facts of a pending landing a card or a listing names. */
export interface CardLanding {
  state: 'fetched' | 'rejected' | 'unknown';
  sha: string | null;
  ref: string | null;
  reasons: readonly string[];
}

/** One line for a run's work that was not found on the base branch; the card, `kim show` and the task page say it the same way. */
export const landingLine = (l: CardLanding): string => {
  const at = [l.ref, l.sha?.slice(0, 8)].filter(Boolean).join(' ');
  if (l.state === 'fetched') return `code not found on the base branch: ${at}`;
  if (l.state === 'unknown') return `could not check whether code is on the base branch: ${at ? `${at} ` : ''}(${l.reasons.join('; ')})`;
  return `code not found on the base branch, the landing was rejected${l.sha ? ` (${l.sha.slice(0, 8)})` : ''}: ${l.reasons.join('; ')}`;
};

const when = (iso: string): string => iso.slice(0, 16).replace('T', ' ');
/** One option line: `id. label | then: consequence`; the label is left out when it is the id (a producer's own option). */
const optionLine = (id: string, t?: NonNullable<CardSource['optionTexts']>[number]): OwnerCardLine => ({
  ...(t && t.label !== id ? { head: `${id}. ${t.label}`, say: { key: t.label, before: `${id}. ` } } : { head: id }),
  notes: t?.consequence ? [{ word: 'then', text: t.consequence, ...(t.consequenceKey ? { say: { key: t.consequenceKey, vals: t.consequenceVals ?? {} } } : {}) }] : [],
});
const show = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

/** The card of a result review: the conclusion, the evidence, and what each answer does. */
export function ownerCardOfReview(item: { id: string; taskId: string | null; title: string; since: string }, ask: CardAsk, resultText: string | null, blocks?: readonly string[], optionTexts?: CardSource['optionTexts'], landings: readonly CardLanding[] = []): OwnerCard {
  const rep = resultText === null ? null : readResultReport(resultText);
  const missing = [...(rep === null ? ['result'] : []), ...(rep !== null && rep.conclusion === null ? ['conclusion'] : []), ...(rep !== null && rep.evidence.length === 0 ? ['evidence'] : [])];
  const rows: OwnerCardRow[] = [];
  if (missing.length > 0) rows.push({ key: 'missing', label: 'Missing', text: missing.join(', ') });
  rows.push({ key: 'what', label: 'To check', text: item.title });
  rows.push({ key: 'whyNow', label: 'Why now', text: `task #${item.taskId ?? '?'} is ready for your OK since ${when(item.since)}` });
  if (rep !== null && rep.conclusion !== null) rows.push({ key: 'conclusion', label: 'Result', text: rep.conclusion });
  if (landings.length > 0) rows.push({ key: 'landing', label: 'Code', list: landings.map(landingLine) });
  if (rep !== null && rep.evidence.length > 0) rows.push({ key: 'evidence', label: 'Evidence', list: rep.evidence });
  if (blocks !== undefined) rows.push({ key: 'waitCost', label: 'If you wait', text: blocks.length > 0 ? `${blocks.map((b) => `#${b}`).join(', ')} wait for this task` : 'nothing else waits for it' });
  rows.push({ key: 'options', label: 'Options', ...listOf(ask.options.map((id) => optionLine(id, optionTexts?.find((o) => o.id === id)))) });
  if (ask.recommend !== null) rows.push({ key: 'recommend', label: 'Recommended', text: `${ask.recommend}: the worker submitted the result as ${ask.recommend === 'approve' ? 'finished' : 'its answer'}` });
  rows.push({ key: 'undo', label: 'Undo', text: 'reopen the task with a new instruction', fixed: true });
  const a = item.id;
  return {
    kind: 'review',
    rows,
    answerWith: [
      ...ask.options.map((id) => {
        const label = optionTexts?.find((o) => o.id === id)?.label ?? id;
        return `${id}  kim todo answer ${a} ${id}${id === 'approve' ? '' : ' --text "..."'}   [button: ${label}]`;
      }),
      ownWordsLine(`kim todo answer ${a}`),
    ],
    missing,
  };
}

/** Why a plan is asked for, for the reader of the card. */
const PLAN_WHY: Record<PlanAskReason, string> = {
  irreversible: 'it holds a step that cannot be undone',
  'command-check': 'it holds a command a model wrote',
  missing: 'a value is missing and nothing is proposed for it',
  'changed-after-approval': 'it was changed after it had been approved',
  'taken-back': 'it was taken back once',
  'project-not-active': 'its project is not active',
};

/** The card of a specification gap: every open item with its reason and the proposed value, and one command per way to answer. */
export function ownerCardOfSpecGap(item: { id: string; title: string; since: string }, ask: CardAsk): OwnerCard {
  const items = ask.items ?? [];
  const missing = items.length === 0 ? ['items'] : [];
  const rows: OwnerCardRow[] = [];
  if (missing.length > 0) rows.push({ key: 'missing', label: 'Missing', text: missing.join(', ') });
  rows.push({ key: 'what', label: 'To answer', text: item.title });
  rows.push({ key: 'whyNow', label: 'Why now', text: `${items.length} item(s) of the specification are open since ${when(item.since)}` });
  for (const i of items) {
    const proposed = i.recommend === undefined ? 'no proposed value: give one' : `proposed: ${show(i.recommend)}`;
    rows.push({
      key: `item:${i.path}`,
      label: `Item ${i.path}`,
      list: [i.reason === 'approve' ? 'the approval of the milestone' : `${i.reason}`, ...(i.why ?? []).map((w) => `asked because ${PLAN_WHY[w]}`), ...(i.reason === 'approve' ? ['yes: the values above count as yours and the plan is approved', 'no (--value approve=false): the plan stays a draft and is written again'] : []), proposed, i.recommend === undefined ? `give: --value ${i.path}=<value>` : `accept it, or give your own: --value ${i.path}=<value>`],
    });
  }
  const all = items.length > 0 && items.every((i) => i.recommend !== undefined);
  return {
    kind: 'spec',
    rows,
    answerWith: [
      ...(all ? [`accept-recommended  kim todo answer ${item.id} --accept-recommended   [button: Accept every proposed value]`] : []),
      `values  kim todo answer ${item.id} ${items.map((i) => `--value ${i.path}=<value>`).join(' ')}   [button: Give values]`,
      ownWordsLine(`kim todo answer ${item.id}`),
    ],
    missing,
  };
}

/** The card of any other question: the question, its options, the recommendation and one command per option. */
export function ownerCardOfAsk(item: { id: string; title: string; since: string }, ask: CardAsk, kind: OwnerCard['kind'] = 'act', optionTexts?: CardSource['optionTexts']): OwnerCard {
  const text = (id: string) => optionTexts?.find((o) => o.id === id);
  const rows: OwnerCardRow[] = [{ key: 'what', label: kind === 'decide' ? 'To decide' : 'To do', text: ask.question }, { key: 'whyNow', label: 'Why now', text: `${item.title}: waiting since ${when(item.since)}` }];
  if (ask.options.length > 0) rows.push({ key: 'options', label: 'Options', ...listOf(ask.options.map((o) => optionLine(o, text(o)))) });
  if (ask.recommend !== null) rows.push({ key: 'recommend', label: 'Recommended', text: ask.recommend });
  return { kind, rows, answerWith: [...ask.options.map((o) => `${o}  kim todo answer ${item.id} ${o}   [button: ${text(o)?.label ?? o}]`), ...(ask.kind === 'notice' ? [] : [ownWordsLine(`kim todo answer ${item.id}`)])], missing: [] };
}

/** The card of a question that was read for (question-brief.md): the sentence, what follows from each option, and the recommendation; a result to check keeps its conclusion, code and evidence rows. */
export function ownerCardOfBrief(card: OwnerCard, itemId: string, ask: CardAsk, b: Extract<AskBrief, { state: 'ready' }>, newer = false): OwnerCard {
  const label = (id: string): string => b.options.find((o) => o.id === id)?.label ?? id;
  // The addresses a result text lists are for a session, and its conclusion may say more than anybody can open: with the points it must show, each with its page, neither is repeated.
  const kept = card.rows.filter((r) => r.key === 'landing' || (r.key === 'conclusion' && b.checks.length === 0));
  const seen = { shown: { word: 'open it here' }, said: { word: 'only the result says so' }, open: { word: 'not reached' } };
  const undo = card.rows.filter((r) => r.key === 'undo');
  // A plan that lacks a value nobody proposed has no option to press: which values, and the command that gives them, stay on the card.
  const values = ask.options.length === 0 && (ask.items ?? []).length > 0;
  return {
    kind: card.kind,
    rows: [
      { key: 'what', label: 'To decide', text: b.what },
      ...(newer ? [{ key: 'newer', label: 'Newer comments', text: 'Something was said after this was written; it is being read for.', fixed: true as const }] : []),
      ...kept,
      ...(b.checks.length > 0 ? [{ key: 'evidence', label: 'What it must show', ...listOf(b.checks.map((c) => ({ head: c.text, notes: [{ ...seen[c.state], text: c.page?.name ?? '', ...(c.page ? { link: c.page.url } : {}) }] }))) }] : []),
      { key: 'options', label: 'Options', ...listOf(b.options.map((o) => ({ head: o.label, notes: [{ word: 'then', text: o.effect }, ...(o.limits ? [{ word: 'limits', text: o.limits }] : [])] }))) },
      { key: 'recommend', label: 'Recommended', text: `${label(b.recommend)}: ${b.recommendWhy}` },
      ...(values ? card.rows.filter((r) => r.key.startsWith('item:')) : []),
      ...undo,
    ],
    answerWith: values ? card.answerWith : [...ask.options.map((id) => `${id}  kim todo answer ${itemId} ${id === 'accept-recommended' ? '--accept-recommended' : id}   [button: ${label(id)}]`), ownWordsLine(`kim todo answer ${itemId}`)],
    missing: [],
  };
}

/** The card of a change list to submit. */
export function ownerCardOfChange(item: { title: string; since: string }, o: { ref: string; description: string }): OwnerCard {
  return { kind: 'submit', rows: [{ key: 'what', label: 'To submit', text: `${o.ref}: ${o.description}` }, { key: 'whyNow', label: 'Why now', text: `${item.title}: ready since ${when(item.since)}` }], answerWith: [], missing: [] };
}

/** The ordered rows of any owner item. Fail-open: what the source lacks shows as `missing`, never invented. */
export function ownerCardOfItem(item: { id: string; taskId: string | null; title: string; since: string; origin: { source: string } & Record<string, unknown>; brief?: BriefStanding | null }, src: CardSource = {}): OwnerCard | null {
  const o = item.origin;
  if (o.source === 'decision') {
    const id = String(o.decisionId);
    if (src.decision) return ownerCardOfDecision(id, src.decision);
    const options = (o.options as { id: string; label: string }[]) ?? [];
    return { kind: 'decide', rows: [{ key: 'missing', label: 'Missing', text: 'decision-details' }, { key: 'what', label: 'To decide', text: String(o.question) }, { key: 'options', label: 'Options', list: options.map((x) => `${x.id}. ${x.label}`) }], answerWith: decisionAnswerLines(id, options), missing: ['decision-details'] };
  }
  if (o.source === 'change') return ownerCardOfChange(item, { ref: String(o.ref), description: String(o.description) });
  if (o.source !== 'ask') return null;
  const ask: CardAsk = src.ask ?? { id: String(o.askId), kind: String(o.askKind), question: String(o.question), options: (o.options as string[]) ?? [], recommend: null, createdAt: item.since };
  const plain = cardOfQuestion(item, ask, src);
  const standing = item.brief ?? null;
  if (standing !== null && standing.gaps.length > 0) return { ...plain, rows: [{ key: 'heldBack', label: 'Not put to the owner', text: heldBackText(standing) }, ...plain.rows] };
  const ready = readySentence(standing?.brief);
  return ready ? ownerCardOfBrief(plain, item.id, ask, ready, (standing?.rereadSince ?? null) !== null) : plain;
}

function cardOfQuestion(item: { id: string; taskId: string | null; title: string; since: string }, ask: CardAsk, src: CardSource): OwnerCard {
  if (ask.kind === 'result_review') return ownerCardOfReview(item, ask, src.resultText ?? null, src.blocks, src.optionTexts, src.landings);
  if (ask.kind === 'spec_gap') return ownerCardOfSpecGap(item, ask);
  return ownerCardOfAsk(item, ask, ask.kind === 'decision' || ask.kind === 'direction' ? 'decide' : 'act', src.optionTexts);
}

/** The text of a card, one printer for every surface that prints it (`kim todo show`, `kim decision show`, `kim report away`). */
export function renderOwnerCard(card: OwnerCard, indent = ''): string[] {
  const out: string[] = [];
  for (const r of card.rows) {
    if (r.list !== undefined) {
      out.push(`${indent}${r.label}:`);
      for (const l of r.list) out.push(`${indent}  - ${l}`);
    } else out.push(`${indent}${r.label}: ${r.text ?? ''}`);
  }
  if (card.answerWith.length > 0) {
    out.push(`${indent}Answer with:`);
    for (const l of card.answerWith) out.push(`${indent}  ${l}`);
  }
  return out;
}
