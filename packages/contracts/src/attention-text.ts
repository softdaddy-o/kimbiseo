// The one wording of "what the owner must do" (workflow-config.md 5.5). It is rendered from the properties of an AttentionItem
// (decision id, conclusion kind, options, consequences, recommendation); no surface keeps a sentence of its own and no producer stores
// one. As in state-label.ts, each piece is an English text with `{name}` slots that a locale translates; `tr` maps a key to its translation.
import type { AttentionItem } from './workflow.js';

export type AttentionTr = (key: string, vals?: Record<string, string>) => string;

const fill = (key: string, vals: Record<string, string> = {}): string => key.replace(/\{(\w+)\}/g, (_m, n: string) => vals[n] ?? '');
const identity: AttentionTr = fill;

const HEADLINE: Record<string, string> = {
  'accept-result': 'Do you accept this result?',
  escalation: 'A wait ran out. What should happen with the task?',
  'vcs-conflict': 'A version-control conflict needs your decision.',
  'run-question': 'A run has a question for you.',
  'spec-gap': 'A specification needs your answers.',
};
const CONCLUSION: Record<string, string> = {
  done: 'The run says its work is finished.',
  progress: 'The run reports progress.',
  blocked: 'The run reports it is blocked.',
};
const OPTION: Record<string, string> = {
  approve: 'Accept the result',
  changes: 'Ask for changes',
  'keep-waiting': 'Keep waiting',
  proceed: 'Go on without the wait',
  hold: 'Put the task on hold',
  close: 'Close the task',
  adopt: "Take over the holder's changes",
};
const STATUS: Record<string, string> = { backlog: 'in the backlog', ready: 'ready to run', running: 'running', waiting: 'waiting', held: 'on hold', done: 'done' };

/**
 * The detail sentence stored beside a question for readers that show only `question` (the producer's facts in words). It is written by this one
 * function from the decision and its facts, never by the code that opens the question, so no ledger source holds a sentence (question-writers test).
 */
export function questionText(decision: 'accept-result' | 'escalation' | 'spec-gap', facts: { label?: string; title?: string; items?: number } = {}): string {
  switch (decision) {
    case 'accept-result':
      return 'A run finished with a result. Do you accept it?';
    case 'escalation':
      return `The wait "${facts.label ?? ''}" did not resolve in time. What should happen with this task?`;
    case 'spec-gap':
      return `Specification of "${facts.title ?? ''}": ${facts.items ?? 0} item(s) need your answer. Answer accept-recommended to take every recommended value and approve, or give a value for each path.`;
  }
}

export interface AttentionOptionText {
  id: string;
  label: string;
  consequence: string;
  /** The consequence as a key with `{status}` and the status phrase as a key too, so a surface with a locale translates both and fills the slot itself. */
  consequenceKey: string;
  consequenceVals: Record<string, string>;
  recommended: boolean;
}
export interface AttentionText {
  headline: string;
  conclusion: string | null;
  options: AttentionOptionText[];
  /** The same as flat lines, for the terminal: headline, conclusion, then one line per option. */
  lines: string[];
}

export function attentionText(item: AttentionItem, tr: AttentionTr = identity): AttentionText {
  const decisionId = item.decision?.id ?? '';
  const headline = item.question ?? tr(HEADLINE[decisionId] ?? 'This needs your attention.');
  const conclusion = item.conclusion ? tr(CONCLUSION[item.conclusion.resultKind] ?? '') || null : null;
  const options = (item.decision?.options ?? []).map((o): AttentionOptionText => {
    const label = tr(OPTION[o.id] ?? o.id);
    const consequence = o.consequence.stay ? tr('The task stays as it is.') : o.consequence.toStatus ? tr('The task becomes {status}.', { status: tr(STATUS[o.consequence.toStatus] ?? o.consequence.toStatus) }) : '';
    const consequenceKey = o.consequence.stay ? 'The task stays as it is.' : o.consequence.toStatus ? 'The task becomes {status}.' : '';
    const consequenceVals: Record<string, string> = o.consequence.toStatus && !o.consequence.stay ? { status: STATUS[o.consequence.toStatus] ?? o.consequence.toStatus } : {};
    return { id: o.id, label, consequence, consequenceKey, consequenceVals, recommended: o.recommended };
  });
  const lines = [headline, ...(conclusion ? [conclusion] : []), ...options.map((o) => `${o.id}: ${o.label}${o.consequence ? `. ${o.consequence}` : ''}${o.recommended ? ` (${tr('recommended')})` : ''}`)];
  return { headline, conclusion, options, lines };
}
