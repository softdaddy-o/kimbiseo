import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DecisionMeta, MAX_DECISION_ANSWER, MAX_DECISION_NOTE, ownerCardOfDecision, renderOwnerCard } from '@kimbiseo/contracts';

/** `kim decision ...` (decision-requests.md 6): the text forms of a decision and the next step of each refusal. Pure; the commands in main.ts read the ledger and print these. */

export const DECISION_HINTS: Readonly<Record<string, string>> = {
  'identity-required': 'start the session with its credential, or declare KIM_SESSION_ID',
  'caller-not-allowed': 'only the owner, a coordinator or a session may file a decision',
  'evidence-invalid:decision': 'the file does not match a decision: see docs/architecture/decision-requests.md section 3',
  'decision-too-large': 'the decision is at most 16 KB: shorten the context and the options',
  'no-such-task': 'give the task number the decision belongs to (--task)',
  'task-closed': 'file it on a task that is not closed',
  'open-decision-exists': 'one decision is open on this task: decide or withdraw it first (kim decision show <id>)',
  'too-many-open': 'withdraw an open decision of yours first (kim decision list --state open)',
  'not-owner': 'only the owner decides; a decision is withdrawn by its requester or the owner',
  unknown: 'no such decision (kim decision list shows them)',
  unreadable: 'the stored row is not a decision of this version: kim decision show <id>',
  'not-open': 'the decision is already closed: kim decision show <id> says how',
  'answer-shape': 'give exactly one of: an option letter, --accept-recommended, --text; --note goes with an option only',
  'answer-empty': 'the answer has no words: write it after --text, or give an option letter',
  'text-too-long': `an answer in own words has at most ${MAX_DECISION_ANSWER} characters, the note of an option at most ${MAX_DECISION_NOTE}; nothing was cut or stored`,
  'no-recommendation': 'this decision has no recommended option: give an option letter',
  'invalid-choice': 'the option is one of the letters kim decision show lists',
};

const FIELD_HINT = 'add the named fields to the file: whyNow, waitCost, undo (when reversible), a report link in evidence [{label, ref: report:... or a #/doc/ address}] (report), images: true on the evidence with comparison pictures or noImages with the reason (images), noEvidence, and effect on each option (docs/architecture/owner-card.md)';
export const decisionRefusedText = (reason: string): string => {
  const hint = reason.startsWith('decision-field-missing:') ? FIELD_HINT : DECISION_HINTS[reason];
  return `refused: ${reason}${hint ? ` (${hint})` : ''}`;
};

type Row = { id: string; taskId: string | null; meta: unknown; registeredAt: string };

/** The start of the owner's words on one line; `kim decision show` prints them whole. */
const oneLine = (s: string): string => { const t = s.replace(/\s+/g, ' ').trim(); return JSON.stringify(t.length > 80 ? `${t.slice(0, 77)}...` : t); };
const when = (iso: string): string => iso.slice(5, 16).replace('T', ' ');

/** The web address the notifier and the reports put in front of task links: the `webBase` of `notify.json` in the config folder (one setting, read here as text only). Undefined when it is not set or not readable. */
export function webBaseOf(configDir: string): string | undefined {
  const file = join(configDir, 'notify.json');
  if (!existsSync(file)) return undefined;
  try {
    const v = (JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as { webBase?: unknown }).webBase;
    return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** The place of a decision in the web (`#/decision/<id>`), with the address of the web entrance in front when it is known (the `KIM_WEB_URL` base); never guessed. */
export const decisionLink = (id: string, base: string | undefined): string => `${base === undefined || base === '' ? '' : base.replace(/\/+$/, '') + '/'}#/decision/${id}`;

/** One line: id, state, the question, requester, task, time. A row whose meta is not a decision meta is shown as unreadable, never hidden. */
export function decisionLine(r: Row): string {
  const m = DecisionMeta.safeParse(r.meta);
  if (!m.success) return `  ${r.id}  (unreadable decision)`;
  const v = m.data;
  return `  ${r.id}  ${v.state}${v.chosen ? ` ${v.chosen}` : v.answer !== undefined ? ` (own words) ${oneLine(v.answer)}` : ''}  ${v.question}  by ${v.by}  task #${r.taskId}  ${when(r.registeredAt)}`;
}

/** The detail of one decision: the owner card (its rows are the ones the web draws), then how it ended or how to answer it. A closed decision has no answer lines. */
export function renderDecision(r: Row, base?: string): string[] {
  const m = DecisionMeta.safeParse(r.meta);
  if (!m.success) return [`${r.id}  (unreadable decision)`];
  const v = m.data;
  const card = ownerCardOfDecision(r.id, v);
  const out = [`${r.id}  ${v.state}  ${v.question}`, `by: ${v.by}`, `task: #${r.taskId}`, `filed: ${r.registeredAt}`, ...renderOwnerCard(v.state === 'open' ? card : { ...card, answerWith: [] })];
  if (v.answer !== undefined) out.push(`decided in own words by ${v.decidedBy} at ${v.decidedAt}:`, ...v.answer.split('\n').map((l) => `  ${l}`));
  else if (v.state === 'decided') out.push(`decided: ${v.chosen} by ${v.decidedBy} at ${v.decidedAt}${v.note ? `: ${v.note}` : ''}`);
  if (v.state === 'withdrawn') out.push(`${v.closedBy !== null && v.closedBy !== v.by ? 'dismissed' : 'withdrawn'} at ${v.closedAt}${v.closedBy ? ' by ' + v.closedBy : ''}${v.closeReason ? ': ' + v.closeReason : ''}`);
  if (v.state === 'open') out.push(`link: ${decisionLink(r.id, base)}`);
  return out;
}
