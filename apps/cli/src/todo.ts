import { ACTION_KINDS, ACTION_KIND_NAMES, heldBackText, renderOwnerCard } from '@kimbiseo/contracts';
import type { ActionItem, ActionKind, OwnerCard } from '@kimbiseo/contracts';

/** `kim todo` (action-items.md 5.1): the text forms of the items. Pure; the command in main.ts reads the ledger and prints these. */

const when = (iso: string): string => iso.slice(5, 16).replace('T', ' ');
const optionText = (i: ActionItem): string => (i.input.type === 'choice' ? i.input.options.map((o) => (o.recommended ? `[${o.id}*]` : `[${o.id}]`)).join(' ') : i.input.type === 'value' ? '(values)' : '');

/** The overdue items of a list: `dueAt` is past. */
export const isOverdue = (i: ActionItem, nowMs: number): boolean => i.dueAt !== null && Date.parse(i.dueAt) <= nowMs;

/** One line per item, as the doc's example: the task tag, what it is, the options, since and due. */
export function itemLine(i: ActionItem, nowMs: number): string {
  const tag = i.taskId !== null ? `#${i.taskId} ` : '';
  const what = i.origin.source === 'ask' ? `${i.title}: ${i.origin.question}` : i.origin.source === 'task' ? `${i.title} (${i.origin.state})` : i.origin.source === 'request' ? `${i.title} (asked by ${i.origin.by})` : i.origin.source === 'decision' ? `${i.title}: ${i.origin.question}` : i.origin.source === 'feedback' ? `${i.title} (${i.origin.written} of ${i.origin.items} written${i.origin.drafts > 0 ? `, ${i.origin.drafts} not sent` : ''})` : `change ${i.origin.ref}  ${i.origin.description}`;
  const opts = optionText(i);
  const due = i.dueAt === null ? '' : `   due ${when(i.dueAt)}${i.onDue === 'default' && i.defaultOption ? `, then default: ${i.defaultOption}` : i.onDue ? `, then ${i.onDue}` : ''}${isOverdue(i, nowMs) ? ' (overdue)' : ''}`;
  return `  ${i.id}  ${tag}${what}${opts ? `  ${opts}` : ''}   since ${when(i.since)}${due}`;
}

/** The list grouped by kind in the order of the `ACTION_KINDS` table, overdue first inside a kind (the order of `todoOf` otherwise). */
export function renderTodo(items: readonly ActionItem[], actor: string, nowMs: number, cards?: ReadonlyMap<string, OwnerCard>): string[] {
  const overdue = items.filter((i) => isOverdue(i, nowMs)).length;
  const out = [`${actor} - ${items.length} open${overdue > 0 ? `, ${overdue} overdue` : ''}`];
  if (items.length === 0) return out;
  for (const kind of ACTION_KIND_NAMES as readonly ActionKind[]) {
    const rows = items.filter((i) => i.kind === kind);
    if (rows.length === 0) continue;
    rows.sort((a, b) => Number(isOverdue(b, nowMs)) - Number(isOverdue(a, nowMs)));
    out.push('', `${kind} (${rows.length})  ${ACTION_KINDS[kind].label}`, ...rows.flatMap((i) => [itemLine(i, nowMs), ...(i.brief && i.brief.gaps.length > 0 && !cards?.has(i.id) ? [`      not put to the owner: ${heldBackText(i.brief)}`] : []), ...(cards?.has(i.id) ? renderOwnerCard(cards.get(i.id) as OwnerCard, '      ') : [])]));
  }
  return out;
}

/** The detail of one item. With its owner card the card rows replace the lines of the origin and the options (the card holds them), so `kim todo show` and the web show the same rows. */
export function renderItem(i: ActionItem, nowMs: number, card?: OwnerCard | null): string[] {
  const out = [`${i.id}  ${i.kind}  ${i.title}`, `for: ${i.actors.join(', ')}`, `since: ${i.since}`];
  if (card) out.push(...renderOwnerCard(card));
  else if (i.origin.source === 'ask') out.push(`question: ${i.origin.question}`);
  else if (i.origin.source === 'task') out.push(`task: ${i.origin.state}, waits for work by ${i.actors.join(', ')}`);
  else if (i.origin.source === 'request') out.push(`request: ${i.origin.op} ${i.origin.target}, asked by ${i.origin.by} (kim request show ${i.origin.requestId})`);
  else if (i.origin.source === 'decision') out.push(`decision: ${i.origin.question} (asked by ${i.origin.by}; kim decision show ${i.origin.decisionId})`);
  else if (i.origin.source === 'feedback') out.push(`feedback: ${i.origin.written} of ${i.origin.items} written, ${i.origin.drafts} not sent (asked by ${i.origin.by}; kim feedback show ${i.origin.feedbackId})`);
  else out.push(`change: ${i.origin.ref}  ${i.origin.description}`);
  if (!card && i.input.type === 'choice') out.push(`options: ${optionText(i)}`);
  if (!card && i.input.type === 'value') out.push('input: values (answer with --value <path>=<value> or --accept-recommended)');
  if (i.targets.length > 0) out.push(`targets: ${i.targets.map((t) => `${t.type}:${t.ref}`).join(' ')}`);
  if (i.dueAt !== null) out.push(`due: ${i.dueAt}${isOverdue(i, nowMs) ? ' (overdue)' : ''}  then: ${i.onDue ?? 'nothing'}${i.defaultOption ? ` ${i.defaultOption}` : ''}`);
  return out;
}

/** `--value a.b=1 --value c=x`: the values of a specification question; a value that parses as JSON is that JSON, else a string. */
export function parseValues(pairs: readonly string[]): { ok: true; values: Record<string, unknown> } | { ok: false; reason: string } {
  const values: Record<string, unknown> = {};
  for (const p of pairs) {
    const at = p.indexOf('=');
    if (at < 1) return { ok: false, reason: `--value needs <path>=<value>, got "${p}"` };
    const raw = p.slice(at + 1);
    let v: unknown = raw;
    try {
      v = JSON.parse(raw);
    } catch {
      // a plain word stays a string
    }
    values[p.slice(0, at)] = v;
  }
  return { ok: true, values };
}
