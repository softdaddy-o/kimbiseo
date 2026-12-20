import { RequestMeta } from '@kimbiseo/contracts';

/** `kim request ...` (write-requests.md 5): the text forms of a request and the next step of each refusal. Pure; the commands in main.ts read the ledger and print these. */

/** What a caller can do after each refusal: a reason alone is not enough (the CLI rule of #2131). */
export const REQUEST_HINTS: Readonly<Record<string, string>> = {
  'identity-required': 'start the session with its credential, or declare KIM_SESSION_ID',
  'caller-not-allowed': 'only the owner, a coordinator or a session may file a request',
  'expect-required': 'name the value you saw for every field you set, under "expect" in the arguments file',
  stale: 'the stored value changed: read it again (kim roadmap show) and file with it under "expect"',
  'request-limit': 'withdraw an open request of yours first (kim request list --state open)',
  'no-such-task': 'give the task number the work belongs to (--task)',
  'task-done': 'file it on a task that is not done',
  'args-too-large': 'the arguments are at most 8 KB',
  'evidence-invalid:args': 'the arguments do not match the operation: see docs/architecture/write-requests.md section 2',
  'milestone-exists': 'pick another milestone id (kim roadmap show <project> lists them)',
  'unknown-project': 'the project does not exist (kim project list)',
  unknown: 'no such milestone, project or request (kim request list shows the requests)',
  'not-owner': 'only the owner or a coordinator rejects a request; the requester withdraws it with kim request withdraw',
  'not-open': 'the request is already closed: kim request show <id> says how',
  'milestone-order': 'another milestone took that place meanwhile: apply again, the order is recomputed',
  unreadable: 'the stored row is not a request of this version: kim request show <id>',
  'dependsOn-unknown': 'every dependency must be a milestone of the same project',
  'dependsOn-cycle': 'a milestone cannot depend on itself, directly or through others',
};

export const requestRefusedText = (reason: string): string => `refused: ${reason}${REQUEST_HINTS[reason] ? ` (${REQUEST_HINTS[reason]})` : ''}`;

type Row = { id: string; taskId: string | null; meta: unknown; registeredAt: string };

const when = (iso: string): string => iso.slice(5, 16).replace('T', ' ');

/** One line: id, state, operation and target, requester, task, time. A row whose meta is not a request meta is shown as unreadable, never hidden. */
export function requestLine(r: Row): string {
  const m = RequestMeta.safeParse(r.meta);
  if (!m.success) return `  ${r.id}  (unreadable request)`;
  const v = m.data;
  return `  ${r.id}  ${v.state}  ${v.op} ${String((v.args as { id: string }).id)}  by ${v.by}  task #${r.taskId}  ${when(r.registeredAt)}`;
}

/** The detail of one request: the arguments, what the write would change when it was filed, and how it ended. */
export function renderRequest(r: Row): string[] {
  const m = RequestMeta.safeParse(r.meta);
  if (!m.success) return [`${r.id}  (unreadable request)`];
  const v = m.data;
  const out = [`${r.id}  ${v.state}  ${v.op}`, `by: ${v.by}`, `task: #${r.taskId}`, `filed: ${r.registeredAt}`, `args: ${JSON.stringify(v.args)}`];
  for (const [k, d] of Object.entries(v.dryRun.diff)) out.push(`  would change ${k}: ${JSON.stringify(d.from)} -> ${JSON.stringify(d.to)}`);
  if (v.resolution) out.push(`${v.state} by ${v.resolution.by} at ${v.resolution.at}${v.resolution.reason ? `: ${v.resolution.reason}` : ''}`);
  return out;
}
