// The built-in default workflow (workflow-config.md section 2): generated from the decision code's own tables, so the
// definition cannot drift from what the engine does. Landing 2 replaces the table input with branch declarations
// that each decider carries; until then TRANSITION_TABLE and EVENT_ACTORS are that inventory.
import { WORKFLOW_CATEGORIES, type Category, type TaskState, type WorkflowActorClass, type WorkflowDefinition, type WorkflowEngineFacts, type WorkflowRoute, type WorkflowStatus } from '@kimbiseo/contracts';
import { EVENT_ACTORS, TRANSITION_TABLE, type EventName } from './model.js';

const RETIRED: readonly string[] = ['hold-expired', 'wake'];
const INITIAL: readonly TaskState[] = ['backlog', 'ready', 'held'];

const statuses = (): WorkflowStatus[] =>
  WORKFLOW_CATEGORIES.map((c) => ({ id: c, category: c, labelKey: `state.${c}`, ...(INITIAL.includes(c) ? { initial: true } : {}), ...(c === 'ready' ? { autostart: true } : {}), asks: [] }));

/** Events the engine or the dispatcher send themselves; their routes carry no guards and cover every branch. */
export const ENGINE_SENT: readonly EventName[] = (Object.keys(EVENT_ACTORS) as EventName[]).filter((e) => EVENT_ACTORS[e].length === 1 && EVENT_ACTORS[e][0] === 'dispatcher');

export function defaultWorkflow(): WorkflowDefinition {
  const routes: WorkflowRoute[] = [];
  for (const row of TRANSITION_TABLE) {
    if (row.event === 'create' || row.from === 'none') continue; // a task is created in an initial status
    const to = row.to === 'same' ? { stay: true as const } : row.to.length === 1 ? { status: row.to[0]! } : { categories: [...row.to] as Category[] };
    routes.push({ id: row.id, event: row.event, branch: row.id, from: [...row.from], to, guards: [], actors: [...EVENT_ACTORS[row.event]] as WorkflowActorClass[], effects: [], requires: [] });
  }
  return { formatVersion: 1, id: 'default', statuses: statuses(), routes, decisions: [], properties: [] };
}

export function engineFacts(): WorkflowEngineFacts {
  const branches: Record<string, { branch: string; returns: Category[]; from: Category[] }[]> = {};
  for (const row of TRANSITION_TABLE) {
    if (row.from === 'none') continue;
    (branches[row.event] ??= []).push({ branch: row.id, returns: row.to === 'same' ? [] : [...row.to], from: [...row.from] });
  }
  return { eventActors: EVENT_ACTORS, engineSent: ENGINE_SENT, branches, retired: RETIRED };
}
