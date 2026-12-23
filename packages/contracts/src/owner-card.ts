import { DecisionMeta, decisionFieldsMissing } from './decision.js';
import { OUTCOME_MARK } from './abilities.js';

// The owner card (docs/architecture/owner-card.md 2): what the owner needs to act in under a minute. A derived read model, never stored: each row has one source field, the CLI prints the
// rows and the web draws the same rows, so the web shows nothing the CLI lacks. Pure: no I/O.

export type OwnerCardRow = { key: string; label: string; text?: string; list?: string[] };
export type OwnerCard = { kind: 'decide' | 'review' | 'submit' | 'act' | 'spec'; rows: OwnerCardRow[]; answerWith: string[]; missing: string[] };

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
    list: meta.options.map((o) => [`${o.id}. ${o.label}`, o.effect === null ? null : `then: ${o.effect}`, o.pros.length > 0 ? `pros: ${o.pros.join('; ')}` : null, o.cons.length > 0 ? `cons: ${o.cons.join('; ')}` : null].filter((x): x is string => x !== null).join(' | ')),
  });
  if (meta.recommend !== null && meta.recommendWhy !== null) rows.push({ key: 'recommend', label: 'Recommended', text: `${meta.recommend}: ${meta.recommendWhy}` });
  if (meta.evidence.length > 0) rows.push({ key: 'evidence', label: 'Evidence', list: meta.evidence.map((e) => `${e.label}: ${e.ref}`) });
  else if (meta.noEvidence !== null) rows.push({ key: 'evidence', label: 'Evidence', text: `none (${meta.noEvidence})` });
  rows.push({ key: 'undo', label: 'Undo', text: meta.reversible ? (meta.undo ?? '(not written)') : 'cannot be undone' });
  return { kind: 'decide', rows, answerWith: meta.options.map((o) => `${o.id}  kim decision decide ${id} ${o.id}   [button: ${o.id}. ${o.label}]`), missing };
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
  /** The conclusion line of the text (see `conclusionLine`), or null for a text with no prose. */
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

/**
 * The first line of running text of the opening: what stands before the first section heading (a `#` title is not a section). Table rows, rules,
 * code blocks, the outcome mark and lines that only introduce something are not prose.
 */
function firstProse(lines: readonly string[]): string | null {
  let fenced = false;
  for (const l of lines) {
    const t = l.trim();
    if (/^(```|~~~)/.test(t)) fenced = !fenced;
    else if (!fenced && /^#{2,6}\s/.test(t)) return null;
    else if (!fenced && headingOf(l) === null && !/^(\||---|\*\*\*|___)/.test(t) && !t.startsWith(OUTCOME_MARK)) {
      const c = clean(l);
      if (c !== '' && !/[:\uFF1A]$/.test(c)) return c;
    }
  }
  return null;
}

/**
 * The conclusion of a result text, in this order: the first line under a conclusion heading; the rest of a line labelled `Conclusion:`; the first
 * prose line of the opening. A run is not told to use a heading and is asked to put the conclusion first, so the opening line is the conclusion it wrote.
 */
function conclusionLine(lines: readonly string[], underHeading: string[] | null): string | null {
  if (underHeading?.[0] !== undefined) return underHeading[0];
  for (const l of lines) {
    const m = /^([^:\uFF1A]+)[:\uFF1A]\s*(\S.*)$/.exec(clean(l.replace(/^\s{0,3}#{1,6}\s+/, '')));
    if (m && CONCLUSION_HEADINGS.includes(m[1]!.trim().toLowerCase())) return m[2]!;
  }
  return firstProse(lines);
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
  items?: readonly { path: string; reason: string; recommend?: unknown }[] | null;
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
  optionTexts?: readonly { id: string; label: string; consequence: string }[];
}

/** The facts of a pending landing a card or a listing names. */
export interface CardLanding {
  state: 'fetched' | 'rejected';
  sha: string | null;
  ref: string | null;
  reasons: readonly string[];
}

/** One line for a run's work that is not on the base branch; the card, `kim show` and the task page say it the same way. */
export const landingLine = (l: CardLanding): string =>
  l.state === 'fetched'
    ? `code not on the base branch yet: ${l.ref ?? '?'} ${(l.sha ?? '').slice(0, 8)}`
    : `code not on the base branch, the landing was rejected${l.sha ? ` (${l.sha.slice(0, 8)})` : ''}: ${l.reasons.join('; ')}`;

const when = (iso: string): string => iso.slice(0, 16).replace('T', ' ');
/** One option line: `id. label  then: consequence`; the label is left out when it is the id (a producer's own option). */
const optionLine = (id: string, t?: { label: string; consequence: string }): string => (t ? `${id}${t.label !== id ? `. ${t.label}` : ''}${t.consequence ? `  then: ${t.consequence}` : ''}` : id);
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
  rows.push({ key: 'options', label: 'Options', list: ask.options.map((id) => optionLine(id, optionTexts?.find((o) => o.id === id))) });
  if (ask.recommend !== null) rows.push({ key: 'recommend', label: 'Recommended', text: `${ask.recommend}: the worker submitted the result as ${ask.recommend === 'approve' ? 'finished' : 'its answer'}` });
  rows.push({ key: 'undo', label: 'Undo', text: 'reopen the task with a new instruction' });
  const a = item.id;
  return {
    kind: 'review',
    rows,
    answerWith: ask.options.map((id) => {
      const label = optionTexts?.find((o) => o.id === id)?.label ?? id;
      return `${id}  kim todo answer ${a} ${id}${id === 'approve' ? '' : ' --text "..."'}   [button: ${label}]`;
    }),
    missing,
  };
}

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
      list: [i.reason === 'approve' ? 'the approval of the milestone' : `${i.reason}`, proposed, i.recommend === undefined ? `give: --value ${i.path}=<value>` : `accept it, or give your own: --value ${i.path}=<value>`],
    });
  }
  const all = items.length > 0 && items.every((i) => i.recommend !== undefined);
  return {
    kind: 'spec',
    rows,
    answerWith: [
      ...(all ? [`accept-recommended  kim todo answer ${item.id} --accept-recommended   [button: Accept every proposed value]`] : []),
      `values  kim todo answer ${item.id} ${items.map((i) => `--value ${i.path}=<value>`).join(' ')}   [button: Give values]`,
    ],
    missing,
  };
}

/** The card of any other question: the question, its options, the recommendation and one command per option. */
export function ownerCardOfAsk(item: { id: string; title: string; since: string }, ask: CardAsk, kind: OwnerCard['kind'] = 'act', optionTexts?: CardSource['optionTexts']): OwnerCard {
  const text = (id: string) => optionTexts?.find((o) => o.id === id);
  const rows: OwnerCardRow[] = [{ key: 'what', label: kind === 'decide' ? 'To decide' : 'To do', text: ask.question }, { key: 'whyNow', label: 'Why now', text: `${item.title}: waiting since ${when(item.since)}` }];
  if (ask.options.length > 0) rows.push({ key: 'options', label: 'Options', list: ask.options.map((o) => optionLine(o, text(o))) });
  if (ask.recommend !== null) rows.push({ key: 'recommend', label: 'Recommended', text: ask.recommend });
  return { kind, rows, answerWith: ask.options.map((o) => `${o}  kim todo answer ${item.id} ${o}   [button: ${text(o)?.label ?? o}]`), missing: [] };
}

/** The card of a change list to submit. */
export function ownerCardOfChange(item: { title: string; since: string }, o: { ref: string; description: string }): OwnerCard {
  return { kind: 'submit', rows: [{ key: 'what', label: 'To submit', text: `${o.ref}: ${o.description}` }, { key: 'whyNow', label: 'Why now', text: `${item.title}: ready since ${when(item.since)}` }], answerWith: [], missing: [] };
}

/** The ordered rows of any owner item. Fail-open: what the source lacks shows as `missing`, never invented. */
export function ownerCardOfItem(item: { id: string; taskId: string | null; title: string; since: string; origin: { source: string } & Record<string, unknown> }, src: CardSource = {}): OwnerCard | null {
  const o = item.origin;
  if (o.source === 'decision') {
    const id = String(o.decisionId);
    if (src.decision) return ownerCardOfDecision(id, src.decision);
    const options = (o.options as { id: string; label: string }[]) ?? [];
    return { kind: 'decide', rows: [{ key: 'missing', label: 'Missing', text: 'decision-details' }, { key: 'what', label: 'To decide', text: String(o.question) }, { key: 'options', label: 'Options', list: options.map((x) => `${x.id}. ${x.label}`) }], answerWith: options.map((x) => `${x.id}  kim decision decide ${id} ${x.id}   [button: ${x.id}. ${x.label}]`), missing: ['decision-details'] };
  }
  if (o.source === 'change') return ownerCardOfChange(item, { ref: String(o.ref), description: String(o.description) });
  if (o.source !== 'ask') return null;
  const ask: CardAsk = src.ask ?? { id: String(o.askId), kind: String(o.askKind), question: String(o.question), options: (o.options as string[]) ?? [], recommend: null, createdAt: item.since };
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
