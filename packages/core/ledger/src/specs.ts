// The ledger's side of task specifications (core-schema 5.3b, SP1): pins, the gate of a task, the template check of a light task.
// The pure rules (tier, effective specification, gate) are in `@kimbiseo/contracts` (`spec.ts`); this file reads the rows they need.
import type { Rec, Tx } from '@kimbiseo/contracts';
import { defaultsAt, effectiveSpec, latestTemplateRev, lightGoalOf, specGate, specTierOf, templateFor } from '@kimbiseo/contracts';
import type { GateMissing, Spec, SpecDefaultsRevision, SpecGateMode, SpecPin, SpecState, SpecTemplates, SpecTier } from '@kimbiseo/contracts';

const settingsOf = async (tx: Tx, projectId: string | null): Promise<Rec> => {
  const p = projectId ? await tx.get('projects', projectId) : null;
  return (p?.settings as Rec | undefined) ?? {};
};

/** The revision of the project defaults and of the templates a new owner is pinned to. */
export async function pinFor(tx: Tx, templates: SpecTemplates, projectId: string | null): Promise<SpecPin> {
  const list = (await settingsOf(tx, projectId)).specDefaults as SpecDefaultsRevision[] | undefined;
  return { defaultsRev: defaultsAt(list)?.rev ?? 0, templateRev: latestTemplateRev(templates) };
}

export async function gateModeOf(tx: Tx, projectId: string | null): Promise<SpecGateMode> {
  return ((await settingsOf(tx, projectId)).specGate as SpecGateMode | undefined) ?? 'strict';
}

/** The fields of a task row that the specification functions read. */
export interface SpecSubject {
  id: string | null;
  project: string | null;
  kind: string;
  milestone: string | null;
  spec: Spec | null;
  specState: SpecState;
  pin: SpecPin | null;
}

export interface TaskGate {
  tier: SpecTier;
  /** The reason a promote or a ready creation is refused (`spec-missing:<path>` or `spec-not-approved`), when the gate is `strict`. */
  refuse?: string;
  /** Changes to the task row (the template check of a light task). */
  patch?: Rec;
  /** Ledger event rows to append: the decision events of the gate (`spec.gate_warned`, `spec.template_check`). */
  events: Array<{ type: string; payload: Rec }>;
  missing: GateMissing[];
}

export const sameSpec = (a: unknown, b: unknown): boolean => {
  const canon = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => (x < y ? -1 : 1)).map(([k, x]) => [k, canon(x)])) : v;
  return JSON.stringify(canon(a ?? null)) === JSON.stringify(canon(b ?? null));
};

/** The tier of a task: its stored attributes, plus whether a `change` artifact is registered for it. */
export async function tierOfTask(_tx: Tx, t: Pick<SpecSubject, 'id' | 'milestone' | 'spec'>): Promise<SpecTier> {
  return specTierOf({ milestone: t.milestone, spec: t.spec });
}

/** A light task that has a goal and no check gets the check of its kind's template (core-schema 5.3b); the caller writes the event. */
export function withTemplateCheck(templates: SpecTemplates, kind: string, pin: SpecPin | null, spec: Spec): { spec: Spec; event: { type: string; payload: Rec } } {
  const t = templateFor(templates, kind, pin?.templateRev);
  const check = t.spec.successCriteria?.[0]?.check ?? { kind: 'none' as const };
  return {
    spec: { ...spec, check, basis: { ...(spec.basis ?? {}), check: { source: 'ledger' as const, ref: `template:${kind}@${t.rev}` } } },
    event: { type: 'spec.template_check', payload: { kind, templateRev: t.rev } },
  };
}

/** The roadmap goal text (`goal.goal`) of a milestone row, or null. */
const milestoneGoalTextOf = (ms: Rec | null): string | null => {
  const g = (ms?.goal as Rec | null | undefined)?.goal;
  return typeof g === 'string' ? g : null;
};

/**
 * The specification the light gate judges: the stored one, with the goal a task of a milestone inherits (SV9, `lightGoalOf`) when it has none of its own.
 * Nothing is written: a goal that comes from the milestone is only read.
 */
export async function gateSpecOf(tx: Tx, t: Pick<SpecSubject, 'milestone' | 'spec'>): Promise<Spec | null> {
  if (t.spec?.goal && t.spec.goal.trim().length > 0) return t.spec;
  const ms = t.milestone ? await tx.get('milestones', t.milestone) : null;
  const goal = lightGoalOf({ task: t.spec, milestone: (ms?.spec as Spec | null | undefined) ?? null, milestoneGoalText: milestoneGoalTextOf(ms) });
  return goal ? { ...(t.spec ?? {}), goal } : t.spec;
}

/** What a worker is to follow, for a task row (computed, never stored). */
export async function effectiveOf(tx: Tx, templates: SpecTemplates, t: SpecSubject, tier: SpecTier, requestText?: string): Promise<Spec> {
  const ms = t.milestone ? await tx.get('milestones', t.milestone) : null;
  const list = (await settingsOf(tx, t.project)).specDefaults as SpecDefaultsRevision[] | undefined;
  const defaults = defaultsAt(list, t.pin?.defaultsRev || undefined)?.spec ?? null;
  const template = templateFor(templates, t.kind, t.pin?.templateRev).spec;
  return effectiveSpec({ tier, task: t.spec, milestone: (ms?.spec as Spec | null | undefined) ?? null, milestoneGoalText: milestoneGoalTextOf(ms), defaults, template, requestText });
}

/**
 * SV9 for one task (V2, and V1 with `ready`): `micro` always passes; `light` needs a goal and a check with its arguments (a missing check is
 * the template check, with a decision event); The
 * project's `specGate` decides what a failure does: `strict` refuses, `warn` lets the task through with one decision event, `off` skips it.
 */
export async function evaluateTaskGate(tx: Tx, templates: SpecTemplates, t: SpecSubject): Promise<TaskGate> {
  const tier = await tierOfTask(tx, t);
  const out: TaskGate = { tier, events: [], missing: [] };
  if (tier === 'micro') return out;
  let spec = t.spec;
  if (tier === 'light' && spec?.goal && !spec.check) {
    const w = withTemplateCheck(templates, t.kind, t.pin, spec);
    spec = w.spec;
    out.patch = { spec };
    out.events.push(w.event);
  }
  const mode = await gateModeOf(tx, t.project);
  if (mode === 'off') return out;
  out.missing = specGate(tier === 'light' ? await gateSpecOf(tx, { milestone: t.milestone, spec }) : spec, 'light').missing;
  if (out.missing.length === 0) return out;
  if (mode === 'warn') {
    out.events.push({ type: 'spec.gate_warned', payload: { tier, missing: out.missing } });
    return out;
  }
  const first = out.missing[0] as GateMissing;
  out.refuse = `spec-missing:${first.path}`;
  return out;
}
