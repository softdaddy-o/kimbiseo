// The built-in default workflow (workflow-config.md section 2): generated from the decision code's own tables, so the
// definition cannot drift from what the engine does. Landing 2 replaces the table input with branch declarations
// that each decider carries; until then TRANSITION_TABLE and EVENT_ACTORS are that inventory.
import { WORKFLOW_CATEGORIES, type DecisionSpec, type Category, type TaskState, type WorkflowActorClass, type WorkflowDefinition, type WorkflowEngineFacts, type WorkflowRoute, type WorkflowStatus } from '@kimbiseo/contracts';
import { EVENT_ACTORS, TRANSITION_TABLE, type EventName } from './model.js';

const RETIRED: readonly string[] = ['hold-expired', 'wake'];
const INITIAL: readonly TaskState[] = ['backlog', 'ready', 'held'];

/** What a running task can ask of the owner: one open question at a time, each of one decision (workflow-config.md 5.3). */
const RUNNING_ASKS: WorkflowStatus['asks'] = ['accept-result', 'escalation', 'vcs-conflict', 'run-question'].map((decision) => ({ id: decision, when: [{ name: 'has-open-ask' as const, args: { decision } }], of: 'owner' as const, need: 'decide' as const, decision }));

/** Each decision's options and the route each one fires; a run's own question takes its options from the ask and fires the plain answer route. */
const DECISIONS: DecisionSpec[] = [
  { id: 'accept-result', options: [{ id: 'approve', route: 'V14:approve', recommend: 'producer' }, { id: 'changes', route: 'V14:changes' }, { id: 'continue', route: 'V14:continue' }] },
  { id: 'escalation', options: ['keep-waiting', 'proceed', 'hold', 'close'].map((id) => ({ id, route: `V14:${id}` })) },
  { id: 'vcs-conflict', options: [...['keep-waiting', 'proceed', 'hold', 'close'].map((id) => ({ id, route: `V14:${id}` })), { id: 'adopt', route: 'V30' }] },
  { id: 'run-question', options: [], optionsFromAsk: 'V14' },
];

const statuses = (): WorkflowStatus[] =>
  WORKFLOW_CATEGORIES.map((c) => ({ id: c, category: c, labelKey: `state.${c}`, ...(INITIAL.includes(c) ? { initial: true } : {}), ...(c === 'ready' ? { autostart: true } : {}), asks: c === 'running' ? RUNNING_ASKS.map((a) => structuredClone(a)) : [] }));

/** Events the engine or the dispatcher send themselves; their routes carry no guards and cover every branch. */
export const ENGINE_SENT: readonly EventName[] = (Object.keys(EVENT_ACTORS) as EventName[]).filter((e) => EVENT_ACTORS[e].length === 1 && EVENT_ACTORS[e][0] === 'dispatcher');

export function defaultWorkflow(): WorkflowDefinition {
  const routes: WorkflowRoute[] = [];
  for (const row of TRANSITION_TABLE) {
    if (row.event === 'create' || row.from === 'none') continue; // a task is created in an initial status
    const to = row.to === 'same' ? { stay: true as const } : row.to.length === 1 ? { status: row.to[0]! } : { categories: [...row.to] as Category[] };
    routes.push({ id: row.id, event: row.event, branch: row.id, from: [...row.from], to, guards: [], actors: [...EVENT_ACTORS[row.event]] as WorkflowActorClass[], effects: [], requires: [] });
  }
  return { formatVersion: 1, id: 'default', statuses: statuses(), routes, decisions: structuredClone(DECISIONS), properties: [] };
}

export function engineFacts(): WorkflowEngineFacts {
  const branches: Record<string, { branch: string; returns: Category[]; from: Category[] }[]> = {};
  for (const row of TRANSITION_TABLE) {
    if (row.from === 'none') continue;
    (branches[row.event] ??= []).push({ branch: row.id, returns: row.to === 'same' ? [] : [...row.to], from: [...row.from] });
  }
  // The ledger's class `user` is every caller that is not a dispatcher, judgment run or tracker; `decide` then applies the owner, coordinator and
  // session checks. A definition may narrow an event to one of those finer classes, so the table lists them under the class the code accepts.
  // Events that `decide` restricts further (isOwnerActor, or the V16 caller rule) accept only the finer classes that pass that check.
  const ownerOnly: readonly EventName[] = ['set-priority', 'set-assignees', 'set-project', 'set-tier', 'release-import-hold', 'set-wait', 'clear-wait', 'set-title', 'set-body'];
  // `assignee` and `reviewer` stay out until landing 4 resolves them in the dispatcher saga: a route narrowed to them could not be enforced.
  const finer = (e: EventName): WorkflowActorClass[] => (ownerOnly.includes(e) ? ['user', 'owner', 'coordinator'] : ['user', 'owner', 'coordinator', 'any-session']);
  const eventActors: Record<string, readonly WorkflowActorClass[]> = {};
  for (const e of Object.keys(EVENT_ACTORS) as EventName[]) eventActors[e] = EVENT_ACTORS[e].flatMap((c): WorkflowActorClass[] => (c === 'user' ? finer(e) : [c]));
  return { eventActors, engineSent: ENGINE_SENT, branches, retired: RETIRED };
}
