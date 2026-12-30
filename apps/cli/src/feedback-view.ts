import { FeedbackMeta, MAX_FEEDBACK_ITEM_TEXTS, MAX_FEEDBACK_TEXT, feedbackCounts, feedbackTurn, hasUnsent, sentTexts } from '@kimbiseo/contracts';

/** `kim feedback ...` (feedback-requests.md 5): the text forms of a feedback request and the next step of each refusal. Pure; the commands in main.ts read the ledger and print these. */

const HINTS: Readonly<Record<string, string>> = {
  'identity-required': 'start the session with its credential, or declare KIM_SESSION_ID',
  'caller-not-allowed': 'only the owner, a coordinator or a session may ask for feedback',
  'evidence-invalid:feedback': 'the file does not match a feedback request: see docs/architecture/feedback-requests.md section 2',
  'no-such-task': 'give the task number the request belongs to (--task)',
  'task-closed': 'file it on a task that is not closed',
  'open-feedback-exists': 'one request is open on this task: close or withdraw it first (kim feedback show <id>)',
  'too-many-open': 'close or withdraw an open request of yours first (kim feedback list --state open)',
  'not-owner': 'only the owner writes; a request is ended by its requester or the owner',
  'owner-turn': 'the owner has not written about every document: wait, or take the request back with kim feedback withdraw',
  'draft-not-sent': 'words were typed and not sent: the owner sends or deletes them first',
  unknown: 'no such feedback request (kim feedback list shows them)',
  unreadable: 'the stored row is not a feedback request of this version',
  'not-open': 'the request is already closed: kim feedback show <id> says how',
  'text-too-long': `one text has at most ${MAX_FEEDBACK_TEXT} characters`,
  'item-full': `the texts of one document have at most ${MAX_FEEDBACK_ITEM_TEXTS} characters together`,
};
export const feedbackRefusedText = (r: { reason: string; existing?: unknown; detail?: unknown }): string =>
  `refused: ${r.reason}${HINTS[r.reason] ? ` (${HINTS[r.reason]})` : ''}${typeof r.existing === 'string' ? ` existing: ${r.existing}` : ''}${Array.isArray(r.detail) ? r.detail.map((l) => `\n  ${String(l)}`).join('') : ''}`;

/** The page of a request (`#/feedback/<id>`), with the address of the web entrance in front when it is known; never guessed. */
export const feedbackLink = (id: string, base: string | undefined): string => `${base === undefined || base === '' ? '' : base.replace(/\/+$/, '') + '/'}#/feedback/${id}`;

type Row = { id: string; taskId: string | null; registeredAt: string; meta: unknown };
const when = (iso: string): string => iso.slice(5, 16).replace('T', ' ');
const turnWords = { owner: "the owner's turn", requester: "the requester's turn" } as const;
type Turn = 'owner' | 'requester' | null;
/** `turn` is the one the ledger gave with the request: a copy without the drafts cannot tell it. */
const stateWords = (m: FeedbackMeta, turn: Turn = feedbackTurn(m)): string => {
  return turn ? `open, ${turnWords[turn]}` : m.state;
};

export function feedbackLine(r: Row): string {
  const m = FeedbackMeta.safeParse(r.meta);
  if (!m.success) return `  ${r.id}  (unreadable feedback request)`;
  const n = feedbackCounts(m.data);
  return `  ${r.id}  ${stateWords(m.data)}  ${n.written} of ${n.items} written  ${m.data.title}  by ${m.data.by}  task #${r.taskId}  ${when(r.registeredAt)}`;
}

const indent = (s: string, by: string): string[] => s.split('\n').map((l) => `${by}${l}`);

/** The whole request: each document with what it asks and what was sent about it. */
export function renderFeedback(r: { id: string; taskId: string; at: string; turn: Turn; request: FeedbackMeta }, base?: string): string[] {
  const m = r.request;
  const n = feedbackCounts(m);
  const out = [`${r.id}  ${stateWords(m, r.turn)}  ${m.title}`, `by: ${m.by}`, `task: #${r.taskId}`, `filed: ${r.at}`, `written: ${n.written} of ${n.items}`];
  if (m.intro !== null) out.push('', ...indent(m.intro, ''));
  for (const i of m.items) {
    out.push('', `${i.id}. ${i.title}${sentTexts(i).length === 0 ? '  (not yet)' : ''}`);
    if (i.summary !== null) out.push(...indent(i.summary, '   '));
    if (i.link !== null) out.push(`   ${i.link}`);
    for (const q of i.questions) out.push(`   ? ${q}`);
    for (const t of sentTexts(i)) out.push(`   sent ${t.at}:`, ...indent(t.text, '     '));
    if (i.draft === null && hasUnsent(i)) out.push('   typed before on another page, not sent:', ...indent(i.typedBefore!, '     '));
    if (i.draft !== null) out.push('   typed and not sent:', ...indent(i.draft, '     '));
  }
  if (m.state !== 'open') out.push('', `${m.state} at ${m.closedAt} by ${m.closedBy}${m.closeReason ? `: ${m.closeReason}` : ''}`);
  else out.push('', `link: ${feedbackLink(r.id, base)}`);
  return out;
}

export interface FeedbackAnswers {
  id: string; taskId: string; title: string; state: FeedbackMeta['state']; turn: Turn; written: number; items: number;
  answers: Array<{ id: string; title: string; link: string | null; questions: string[]; texts: Array<{ text: string; at: string }> }>;
}
/** What the requester works with: the sent texts of each document, and whose turn it is. A document without a text is in the list with none. */
export function feedbackAnswers(r: { id: string; taskId: string; turn: Turn; request: FeedbackMeta }): FeedbackAnswers {
  const m = r.request;
  const n = feedbackCounts(m);
  return { id: r.id, taskId: r.taskId, title: m.title, state: m.state, turn: r.turn, written: n.written, items: n.items, answers: m.items.map((i) => ({ id: i.id, title: i.title, link: i.link, questions: i.questions, texts: sentTexts(i) })) };
}
export function renderAnswers(a: FeedbackAnswers): string[] {
  const out = [`${a.title}: ${a.written} of ${a.items} written, ${a.turn ? turnWords[a.turn] : a.state}`];
  for (const i of a.answers) for (const t of i.texts) out.push('', `${i.id}. ${i.title}  (${t.at})`, ...indent(t.text, '  '));
  return out;
}
