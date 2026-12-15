import { z } from 'zod';

/**
 * Assignees (docs/architecture/assignee-model.md): who is asked to perform a task is a set of actor references, not a mode. KimBiseo's own
 * worker is one actor among others. The run side stores no actor: it is derived from the columns a run already has (a later unit).
 */

/** One row of the kind table. A new kind is one row, not a code change in every module that compares an enum. */
export interface ActorKind {
  /** A run of this kind starts without a call from the actor (the dispatcher starts it). Only `kimbiseo`. */
  readonly autonomous: boolean;
  /** The run is kept alive by calls of its principal and lapses when they stop. */
  readonly lease: boolean;
  /** The principal class that may act for an actor that has no credential of its own. */
  readonly proxy: boolean;
}

export const ACTOR_KINDS = {
  kimbiseo: { autonomous: true, lease: false, proxy: false },
  session: { autonomous: false, lease: true, proxy: false },
  llm: { autonomous: false, lease: true, proxy: false },
  person: { autonomous: false, lease: false, proxy: true },
} as const satisfies Record<string, ActorKind>;
export type ActorKindName = keyof typeof ACTOR_KINDS;

/** The most entries one assignee set may hold. The set is read every round for every ready task, so more people than this is a class form, not a list. */
export const ASSIGNEES_MAX = 8;

const KIND = /^[a-z][a-z0-9-]{0,15}$/;
const ID = /^\S{1,64}$/;

/** `<kind>:<id>`, or the class form `<kind>:*`. The id is split at the first colon, so it may hold any script and further colons. */
export const ActorRef = z.string().superRefine((s, ctx) => {
  const i = s.indexOf(':');
  if (i < 1) return void ctx.addIssue({ code: 'custom', message: 'an actor reference is <kind>:<id>' });
  if (!KIND.test(s.slice(0, i)) || !ID.test(s.slice(i + 1))) ctx.addIssue({ code: 'custom', message: 'the kind or the id of the actor reference is malformed' });
});
export type ActorRef = string;

export const Assignees = z.array(ActorRef).min(1).max(ASSIGNEES_MAX);

export interface ParsedActor {
  kind: string;
  id: string;
  /** `kind:*` */
  classForm: boolean;
}

export function parseActor(ref: string): ParsedActor {
  const i = ref.indexOf(':');
  const id = ref.slice(i + 1);
  return { kind: ref.slice(0, i), id, classForm: id === '*' };
}

export const kindOf = (ref: string): ActorKind | undefined => (ACTOR_KINDS as Record<string, ActorKind>)[parseActor(ref).kind];

/** Exact string equality; the class form `k:*` matches every `k:<id>`. */
export function actorMatches(entry: string, actor: string): boolean {
  if (entry === actor) return true;
  const e = parseActor(entry);
  return e.classForm && e.kind === parseActor(actor).kind;
}

/** The reasons I14 refuses a set. */
export type AssigneesFlaw = 'empty' | 'too-many' | 'duplicate' | 'bad-reference' | 'unknown-actor-kind' | 'class-on-autonomous' | 'autonomous-exclusive';

/**
 * I14: every entry is well formed and has a known kind; no entry repeats; a class form is refused on an autonomous kind; a set that contains an autonomous
 * actor contains exactly that one entry. Returns the first flaw, or null when the set is valid.
 */
export function assigneesFlaw(set: readonly string[]): AssigneesFlaw | null {
  if (set.length === 0) return 'empty';
  if (set.length > ASSIGNEES_MAX) return 'too-many';
  if (new Set(set).size !== set.length) return 'duplicate';
  let autonomous = 0;
  for (const ref of set) {
    if (!ActorRef.safeParse(ref).success) return 'bad-reference';
    const k = kindOf(ref);
    if (!k) return 'unknown-actor-kind';
    if (k.autonomous) {
      if (parseActor(ref).classForm) return 'class-on-autonomous';
      autonomous++;
    }
  }
  if (autonomous > 0 && set.length > 1) return 'autonomous-exclusive';
  return null;
}

/** What a task with no assignees anywhere is asked of: KimBiseo's own worker, which picks the profile as it always did. */
export const DEFAULT_ASSIGNEES: readonly string[] = ['kimbiseo:auto'];

/** What the old `external` value meant: any session, local model or person may claim. */
export const EXTERNAL_ASSIGNEES: readonly string[] = ['session:*', 'llm:*', 'person:*'];

/** The effective set: the task's own, else its project's, else the default. Never stored. */
export function effectiveAssignees(task: { assignees?: readonly string[] | null }, project: { settings?: { assignees?: readonly string[] | null } } | null | undefined): readonly string[] {
  return task.assignees ?? project?.settings?.assignees ?? DEFAULT_ASSIGNEES;
}

/** The single autonomous actor of the effective set, else null. The only predicate a reader needs to tell KimBiseo's task from someone else's. */
export function autonomousOf(task: { assignees?: readonly string[] | null }, project: { settings?: { assignees?: readonly string[] | null } } | null | undefined): string | null {
  const set = effectiveAssignees(task, project);
  return set.length === 1 && kindOf(set[0]!)?.autonomous === true ? set[0]! : null;
}

/** The autonomous actors a dispatcher serves: `kimbiseo:auto` and one pin per configured profile. */
export function servedActors(profileNames: readonly string[]): string[] {
  return ['kimbiseo:auto', ...profileNames.map((p) => `kimbiseo:${p}`)];
}

/** The old `executor` value that stands for a set (the rollback cache of one release): `kim` when the set is one autonomous actor, else `external`; null for null. */
export function cacheOf(assignees: readonly string[] | null | undefined): 'kim' | 'external' | null {
  if (assignees === null || assignees === undefined) return null;
  return assignees.length === 1 && kindOf(assignees[0]!)?.autonomous === true ? 'kim' : 'external';
}

/** The set an old `executor` value stands for. */
export function assigneesOfExecutor(executor: 'kim' | 'external' | 'session' | null | undefined): string[] | null {
  if (executor === null || executor === undefined) return null;
  return executor === 'kim' ? [...DEFAULT_ASSIGNEES] : [...EXTERNAL_ASSIGNEES];
}
