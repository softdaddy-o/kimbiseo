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
  unstated: 'The run does not say whether its work is finished.',
};
export const OPTION_LABELS: Record<string, string> = {
  approve: 'Finish as is',
  changes: 'Give feedback',
  continue: 'Accept and continue',
  'keep-waiting': 'Keep waiting',
  proceed: 'Go on without the wait',
  hold: 'Put the task on hold',
  close: 'Close the task',
  adopt: "Take over the holder's changes",
};
export const STATUS_PHRASES: Record<string, string> = { backlog: 'in the backlog', ready: 'ready to run', running: 'running', waiting: 'waiting', held: 'on hold', done: 'done' };

/**
 * The detail sentence stored beside a question for readers that show only `question` (the producer's facts in words). It is written by this one
 * function from the decision and its facts, never by the code that opens the question, so no ledger source holds a sentence (question-writers test).
 */
export function questionText(decision: 'accept-result' | 'escalation' | 'spec-gap' | 'policy', facts: { label?: string; title?: string; items?: number; action?: string } = {}): string {
  switch (decision) {
    case 'accept-result':
      return 'A run finished with a result. Do you accept it?';
    case 'escalation':
      return `The wait "${facts.label ?? ''}" did not resolve in time. What should happen with this task?`;
    case 'policy':
      return `The policy needs a decision on ${facts.action ?? ''}.`;
    case 'spec-gap':
      if (facts.items === 0) return `Specification of "${facts.title ?? ''}": nothing is open but the approval. Answer accept-recommended to approve it.`;
      return `Specification of "${facts.title ?? ''}": ${facts.items ?? 0} item(s) need your answer. Answer accept-recommended to take every recommended value and approve, or give a value for each path.`;
  }
}

/**
 * The sentences the engine itself writes into a task: the next step it hands a run and the system lines of the thread. As with `questionText`, they are
 * written here from a key and facts, never by the code that decides, so no ledger source holds a sentence (the sentence test); a locale translates the
 * text of the key. A text the person or a run supplied is not one of these and is stored as given.
 */
export type StepKey = 'answered-in-words' | 'reading-words' | 'words-unsettled' | 'result-report-weak' | 'abilities-changed' | 'task-no-capable-profile' | 'capability-handed-back' | 'task-unplaced' | 'result-accepted-continue' | 'body-changed' | 'woken-on-schedule' | 'review-changes' | 'result-progress' | 'answer-on-file' | 'result-not-accepted' | 'policy-answered' | 'policy-stopped' | 'conflict-cleared' | 'keep-waiting-failed' | 'woken' | 'vcs-holder-wait' | 'wake-cleared' | 'precedence-cleared' | 'wait-cleared' | 'priority-changed' | 'title-changed' | 'assignees-changed' | 'import-released' | 'tier-changed' | 'project-changed' | 'unit-claimed' | 'unit-released' | 'unit-not-registered' | 'start-failed' | 'run-ended' | 'wake-set' | 'wait-set' | 'vcs-lock-retry' | 'vcs-waiting' | 'vcs-replan-next' | 'vcs-replan-note' | 'vcs-needs-decision' | 'adopted' | 'handed-back' | 'wait-refused' | 'handed-back-to-kim' | 'workspace-conflict' | 'judgment-no-provider' | 'judgment-budget-denied' | 'judgment-start-failed' | 'judgment-timeout' | 'judgment-gone' | 'judgment-not-ended' | 'handed-back-to-wait' | 'policy-violation' | 'invalid-result' | 'handed-over' | 'no-parsed-output' | 'released-by' | 'undo-concurrent-run' | 'progress-question-withdrawn' | 'result-question-withdrawn' | 'withdrawn-continue' | 'withdrawn-superseded' | 'repair-held-for-owner' | 'audit-finding' | 'wait-still-open';
export function stepText(key: StepKey, facts: { subject?: string; answer?: string; reason?: string; note?: string; from?: string | number | null; to?: string | number | null; ref?: string } = {}): string {
  const why = facts.reason ? `: ${facts.reason}` : '';
  switch (key) {
    case 'wait-still-open':
      return `Still waiting (${facts.subject ?? ''}) past its limit, nothing asked of the owner. For the coordinator: ${facts.reason ?? ''}`;
    case 'task-unplaced':
      return `No workspace is mapped for project ${facts.subject ?? ''} on machine ${facts.ref ?? ''}: map the project in machines.json (a key such as the project id, or a prefix pattern), or claim the task as a session.`;
    case 'result-accepted-continue':
      return 'The owner accepted the result and asked to continue with the next step in the owner words.';
    case 'woken-on-schedule':
      return 'Woken on schedule';
    case 'review-changes':
      return 'The review asked for changes.';
    case 'result-progress':
      return 'The run reported progress; continue the work.';
    case 'result-question-withdrawn':
      return 'The coordinator withdrew the question to accept this result: the run did not finish the work. Nobody needs to answer.';
    case 'withdrawn-continue':
      return 'The work is not finished; continue it.';
    case 'repair-held-for-owner':
      return 'A repair put this task back in the queue, but KimBiseo would start it at once; held until the owner decides who works it.';
    case 'withdrawn-superseded':
      return 'Replaced by a newer brief; held until the owner decides.';
    case 'progress-question-withdrawn':
      return 'A question to accept a progress result was withdrawn: the task is not finished, so it goes on with the summary as its next step. Nobody needs to answer.';
    case 'answer-on-file':
      return `Answer on file for "${facts.subject ?? ''}": ${facts.answer ?? ''}`;
    case 'words-unsettled':
      return 'The answer in own words did not settle the question, so it is asked again.';
    case 'reading-words':
      return `Reading the owner's words: "${(facts.answer ?? '').replace(/\s+/g, ' ').slice(0, 120)}"`;
    case 'answered-in-words':
      return `The owner answered this question in own words, not with an option. Question: ${facts.subject ?? ''}\nThe owner's words: ${facts.answer ?? ''}`;
    case 'result-not-accepted':
      return 'The result was not accepted. Do it again.';
    case 'policy-answered':
      return `A policy question was already answered (${facts.subject ?? ''}).`;
    case 'policy-stopped':
      return `The run was stopped by a policy question (${facts.subject ?? ''}).`;
    case 'conflict-cleared':
      return 'The version-control conflict cleared before an answer.';
    case 'keep-waiting-failed':
      return `keep-waiting could not rebuild the wait (${facts.reason ?? ''}); the task proceeds.`;
    case 'woken':
      return `woken: ${facts.note ?? ''}`;
    case 'vcs-holder-wait':
      return 'waiting for the version-control holder';
    case 'wake-cleared':
      return 'wake cleared';
    case 'precedence-cleared':
      return `precedence cleared: ${facts.reason ?? ''}`;
    case 'wait-cleared':
      return `wait cleared: ${facts.reason ?? ''}`;
    case 'priority-changed':
      return `priority ${facts.from} -> ${facts.to}: ${facts.reason ?? ''}`;
    case 'title-changed':
      return `title "${facts.from}" -> "${facts.to}"${why}`;
    case 'result-report-weak':
      return `The result lacks: ${facts.subject ?? ''}. The owner card shows it as missing. Write a "## Conclusion" heading with one line, and list the evidence under "## Evidence" or as links.`;
    case 'abilities-changed':
      return `abilities ${facts.from ?? 'none'} -> ${facts.to ?? 'none'}${why}`;
    case 'task-no-capable-profile':
      return `No profile of the tier ${facts.ref ?? ''} gives the abilities this task needs (${facts.subject ?? ''}): add a profile that does (a file in config/profiles with the tools, and the guards you want), or change what the task needs.`;
    case 'capability-handed-back':
      return `The run had no tool for this task (${facts.subject ?? ''}). The task goes back to ready for the profile ${facts.ref ?? ''}${facts.note ? `: ${facts.note}` : ''}.`;
    case 'body-changed':
      return `description changed (${String(facts.from ?? '').length} -> ${String(facts.to ?? '').length} characters)${why}`;
    case 'assignees-changed':
      return `assignees ${facts.from ?? 'inherit'} -> ${facts.to ?? 'inherit'}${why}`;
    case 'import-released':
      return `held by the import -> backlog${why}`;
    case 'tier-changed':
      return `tier ${facts.from} -> ${facts.to}${why}`;
    case 'project-changed':
      return `project ${facts.from ?? 'none'} -> ${facts.to ?? 'none'}${why}`;
    case 'unit-claimed':
      return `unit ${facts.ref ?? ''} claimed`;
    case 'unit-released':
      return `unit ${facts.ref ?? ''} released`;
    case 'unit-not-registered':
      return `unit ${facts.ref ?? ''} was not registered for this task: another task owns it now`;
    case 'start-failed':
      return `start failed ${facts.subject ?? ''} times${why}`;
    case 'run-ended':
      return `run ${facts.subject ?? ''} ended: ${facts.reason ?? ''}`;
    case 'wake-set':
      return `wake ${facts.subject ?? ''}${facts.note ? `: ${facts.note}` : ''}`;
    case 'wait-set':
      return `waits ${facts.subject ?? ''}: ${facts.reason ?? ''}`;
    case 'vcs-lock-retry':
      return `A busy version-control lock stopped the run; it is retried: ${facts.subject ?? ''}`;
    case 'vcs-waiting':
      return `Waiting for the version-control holder: ${facts.subject ?? ''}`;
    case 'vcs-replan-next':
      return `re-plan: the base changed the same paths: ${facts.subject ?? ''}`;
    case 'vcs-replan-note':
      return `The base changed the same paths; the next step is a re-plan: ${facts.subject ?? ''}`;
    case 'vcs-needs-decision':
      return `A version-control conflict needs a decision: ${facts.subject ?? ''}`;
    case 'adopted':
      return `adopted ${facts.subject ?? ''}`;
    case 'released-by':
      return `released by ${facts.subject ?? ''}`;
    case 'audit-finding':
      return `[audit:${facts.note ?? ''}] ${facts.reason ?? ''} (${facts.subject ?? ''})`;
    case 'undo-concurrent-run':
      return 'undo: a run started at the same time';
    case 'handed-back':
      return 'handed back';
    case 'handed-back-to-wait':
      return 'handed back to wait';
    case 'policy-violation':
      return 'policy violation';
    case 'invalid-result':
      return 'invalid result';
    case 'no-parsed-output':
      return 'no parsed output';
    case 'handed-over':
      return `handed over to ${facts.subject ?? ''}${facts.note ? `: ${facts.note}` : ''}${facts.reason ?? ''}`;
    case 'wait-refused':
      return `wait refused (${facts.reason ?? ''}): ${facts.note ?? ''}`;
    case 'handed-back-to-kim':
      return `handed back to kim${facts.note ? `: ${facts.note}` : ''}`;
    case 'workspace-conflict':
      return `workspace conflict: ${facts.subject ?? ''}`;
    case 'judgment-no-provider':
      return 'no provider fits the judgment profile';
    case 'judgment-budget-denied':
      return `budget-denied: ${facts.reason ?? ''}`;
    case 'judgment-start-failed':
      return `start failed: ${facts.reason ?? 'unknown'}`;
    case 'judgment-timeout':
      return 'the judgment run did not end in time';
    case 'judgment-gone':
      return 'the judgment run is gone';
    case 'judgment-not-ended':
      return `the judgment run ${facts.subject ?? ''}${why}`;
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

/** The owner message of a question owned by a milestone, which no task workflow covers: same text pieces, same shape. */
export function milestoneAttention(a: { options: readonly string[]; recommend: string | null; items: ReadonlyArray<{ path: string; reason: string }> | null; since: string }, tr: AttentionTr = identity): AttentionText {
  const item: AttentionItem = { askId: '', audience: 'owner', need: 'decide', specGap: true, since: a.since, decision: { id: 'spec-gap', options: a.options.map((id) => ({ id, route: '', own: true, consequence: { toStatus: null, stay: false }, recommended: a.recommend === id })) } };
  const t = attentionText(item, tr);
  const gaps = (a.items ?? []).filter((i) => i.path !== 'approve').map((i) => `${i.path}: ${i.reason}`);
  return { ...t, lines: [...t.lines, ...gaps] };
}

export function attentionText(item: AttentionItem, tr: AttentionTr = identity): AttentionText {
  const decisionId = item.decision?.id ?? '';
  const headline = item.question ?? tr(HEADLINE[decisionId] ?? 'This needs your attention.');
  const conclusion = item.conclusion ? tr(CONCLUSION[item.conclusion.resultKind] ?? '') || null : null;
  const options = (item.decision?.options ?? []).map((o): AttentionOptionText => {
    const label = o.own ? o.id : tr(OPTION_LABELS[o.id] ?? o.id);
    const consequence = o.consequence.stay ? tr('The task stays as it is.') : o.consequence.toStatus ? tr('The task becomes {status}.', { status: tr(STATUS_PHRASES[o.consequence.toStatus] ?? o.consequence.toStatus) }) : '';
    const consequenceKey = o.consequence.stay ? 'The task stays as it is.' : o.consequence.toStatus ? 'The task becomes {status}.' : '';
    const consequenceVals: Record<string, string> = o.consequence.toStatus && !o.consequence.stay ? { status: STATUS_PHRASES[o.consequence.toStatus] ?? o.consequence.toStatus } : {};
    return { id: o.id, label, consequence, consequenceKey, consequenceVals, recommended: o.recommended };
  });
  const lines = [headline, ...(conclusion ? [conclusion] : []), ...options.map((o) => `${o.id}: ${o.label}${o.consequence ? `. ${o.consequence}` : ''}${o.recommended ? ` (${tr('recommended')})` : ''}`)];
  return { headline, conclusion, options, lines };
}

/**
 * The description of a new local task that came without one: purpose and origin, so that no task reaches the owner as a bare title
 * (the web page translates the line labels). The purpose is what the creator gave; it is never invented.
 */
export function originDescription(facts: { title: string; body: Record<string, unknown>; goal?: string | undefined; by: string; via: string; at: string }): string {
  const field = (k: string): string => (typeof facts.body[k] === 'string' ? (facts.body[k] as string).trim() : '');
  const words = field('userWords');
  const said = /(?:^|[\s.])(?:\uBAA9\uC801|Purpose)\s*:\s*([^\n]+?)(?=\s+(?:\uD604\uC0C1|\uC6D0\uC778|\uC131\uACF5\uC758 \uC815\uC758|\uC791\uC5C5 \uC0C1\uC138|Success)\s*:|\n|$)/.exec(words)?.[1]?.trim() ?? '';
  const purpose = field('purpose') || facts.goal?.trim() || said;
  const related = [...new Set([...`${facts.title}\n${words}`.matchAll(/#(\d{1,7})\b/g)].map((m) => `#${m[1]}`))];
  const lines = [`Purpose: ${purpose || 'not stated by the requester'}`];
  if (field('successDefinition')) lines.push(`Success: ${field('successDefinition')}`);
  lines.push(`Origin: ${facts.by} · ${facts.at.slice(0, 10)} · ${facts.via}${related.length > 0 ? ` · related ${related.join(', ')}` : ''}`);
  if (words) lines.push(`Request: ${words}`);
  return lines.join('\n');
}
