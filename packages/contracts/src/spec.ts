// Task specifications (core-schema 5.3b, unit SP1): the specification object, the tier function, the inherited view and the gate.
// Everything here is a pure function over stored attributes. The ledger stores the fields and applies the transitions; it asks these
// functions what a specification is worth, so one place decides.
import { z } from 'zod';

// ---------------------------------------------------------------------------------------------
// The specification object

export const SpecBasisSource = z.enum(['ledger', 'repo', 'import', 'user', 'inferred']);
export type SpecBasisSource = z.infer<typeof SpecBasisSource>;
/** Where a path of the specification came from. A path that is not in `basis` counts as `inferred` (the safe reading). */
export const SpecBasis = z.object({ source: SpecBasisSource, ref: z.string().optional(), risk: z.boolean().optional() }).strict();
export type SpecBasis = z.infer<typeof SpecBasis>;

/** The review profile a `review` check names when it names none: the one review profile there is (core-extensions.md 4.15.5). The check needs no argument, so a task that says only `review` has a complete check. */
export const DEFAULT_REVIEW_PROFILE = 'review';

export const CheckKind = z.enum(['command', 'file', 'artifact-field', 'review', 'user-ack', 'none']);
export type CheckKind = z.infer<typeof CheckKind>;
/**
 * One check. The arguments depend on the kind (`command`: `cmd`, `expectExit`; `file`: `path` and `exists` or `hash`; `artifact-field`:
 * `artifactKind`, `jsonPath`, `op`, `value`; `review`: `profile`, default `DEFAULT_REVIEW_PROFILE`). They are optional here so that a check with a missing argument can be read,
 * and the gate names the path; a check is not run by code before SP4a.
 */
export const SpecCheck = z
  .object({
    kind: CheckKind,
    cmd: z.string().optional(),
    expectExit: z.number().int().optional(),
    path: z.string().optional(),
    exists: z.boolean().optional(),
    hash: z.string().optional(),
    artifactKind: z.string().optional(),
    jsonPath: z.string().optional(),
    op: z.enum(['eq', 'ne', 'gt', 'lt', 'contains', 'exists']).optional(),
    value: z.unknown().optional(),
    profile: z.string().optional(),
  })
  .strict();
export type SpecCheck = z.infer<typeof SpecCheck>;

/** A row id is part of a path (`exceptions.<id>`, split at dots), so it has no dot or other separator (review of SP1, P3-4). */
export const SpecRowId = z.string().regex(/^[A-Za-z0-9_-]+$/, 'letters, digits, _ and - only');

export const SpecCriterion = z.object({ id: SpecRowId, text: z.string(), required: z.boolean(), check: SpecCheck }).strict();
export type SpecCriterion = z.infer<typeof SpecCriterion>;

export const ExceptionKind = z.enum(['tool-fail', 'timeout', 'missing-input', 'out-of-scope', 'budget', 'conflict', 'other']);
export const ExceptionAction = z.enum(['retry', 'fallback', 'skip-record', 'hold', 'fail', 'ask']);
export const SpecException = z
  .object({
    id: SpecRowId,
    when: z.object({ kind: ExceptionKind, match: z.string().optional() }).strict(),
    action: ExceptionAction,
    params: z.record(z.string(), z.unknown()).optional(),
    reversible: z.boolean(),
    /** For an `ask` row that is reversible: why no default can decide it. */
    note: z.string().optional(),
  })
  .strict();
export type SpecException = z.infer<typeof SpecException>;

export const SpecScope = z.object({ allow: z.array(z.string()), forbid: z.array(z.string()) }).strict();
export const SpecDefault = z.object({ key: z.string().min(1), value: z.unknown(), reason: z.string() }).strict();
export const ArtifactKindOfSpec = z.enum(['result', 'report', 'change']);
/** `target` (paths a `change` writes) is what the risk test compares with `scope.allow`. */
export const SpecOutput = z.object({ artifactKind: ArtifactKindOfSpec, format: z.string().optional(), target: z.array(z.string()).optional() }).strict();
export const SpecBudget = z.object({ maxTurns: z.number().int().min(1), maxMinutes: z.number().min(1), maxTokens: z.number().int().min(1).optional() }).strict();

/** A row is found by its id (a path is `exceptions.<id>`), so a second row with the same id could hide behind the first: ids and keys are unique. */
function uniqueRows(sp: { successCriteria?: Array<{ id: string }>; exceptions?: Array<{ id: string }>; defaults?: Array<{ key: string }> }, ctx: z.RefinementCtx): void {
  const dup = (path: string, ids: string[]): void => {
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) ctx.addIssue({ code: 'custom', path: [path], message: `duplicate ${path} id "${id}"` });
      seen.add(id);
    }
  };
  dup('successCriteria', (sp.successCriteria ?? []).map((c) => c.id));
  dup('exceptions', (sp.exceptions ?? []).map((r) => r.id));
  dup('defaults', (sp.defaults ?? []).map((d) => d.key));
}

/** The fields that a milestone, the project defaults and a template can supply to a task that does not have its own. */
export const SpecInherited = z
  .object({ exceptions: z.array(SpecException), scope: SpecScope, defaults: z.array(SpecDefault), budget: SpecBudget })
  .partial()
  .strict()
  .superRefine(uniqueRows);
export type SpecInherited = z.infer<typeof SpecInherited>;

export const Spec = z
  .object({
    goal: z.string(),
    detail: z.string(),
    successCriteria: z.array(SpecCriterion),
    /** `light` task: the single check of the task (the implicit criterion id `task`). */
    check: SpecCheck,
    exceptions: z.array(SpecException),
    scope: SpecScope,
    defaults: z.array(SpecDefault),
    output: SpecOutput,
    budget: SpecBudget,
    /** Dotted path to where it came from, for example `goal`, `check`, `scope.forbid`, `successCriteria.<id>.check`, `exceptions.<id>`. */
    basis: z.record(z.string(), SpecBasis),
  })
  .partial()
  .strict()
  .superRefine(uniqueRows);
export type Spec = z.infer<typeof Spec>;

export const SpecTier = z.enum(['micro', 'light']);
export type SpecTier = z.infer<typeof SpecTier>;
export const SpecState = z.enum(['draft', 'proposed', 'approved']);
export type SpecState = z.infer<typeof SpecState>;
export const SpecGateMode = z.enum(['off', 'warn', 'strict']);
export type SpecGateMode = z.infer<typeof SpecGateMode>;

/** The revision of the project `specDefaults` and of the template that an owner was created or last re-pinned against (0: none yet). */
export const SpecPin = z.object({ defaultsRev: z.number().int().min(0), templateRev: z.number().int().min(0) }).strict();
export type SpecPin = z.infer<typeof SpecPin>;

/** One revision of the project `specDefaults` (an append-only list in the project settings). */
export const SpecDefaultsRevision = z.object({ rev: z.number().int().min(1), spec: SpecInherited }).strict();
export type SpecDefaultsRevision = z.infer<typeof SpecDefaultsRevision>;
/** Revisions are numbered 1, 2, 3 ... in order, so that a list can only grow at its end. */
export const SpecDefaultsList = z.array(SpecDefaultsRevision).max(200).superRefine((l, ctx) => {
  l.forEach((r, i) => {
    if (r.rev !== i + 1) ctx.addIssue({ code: 'custom', message: `revision ${r.rev} at position ${i + 1}: revisions are numbered 1, 2, 3 in order` });
  });
});

// ---------------------------------------------------------------------------------------------
// Templates (spec-templates.json): an append-only list of revisions, a skeleton specification per kind

export const SpecTemplateRevision = z.object({ rev: z.number().int().min(1), kinds: z.record(z.string().min(1), Spec) }).strict();
export const SpecTemplates = z
  .object({ revisions: z.array(SpecTemplateRevision).min(1) })
  .strict()
  .superRefine((t, ctx) => {
    t.revisions.forEach((r, i) => {
      if (r.rev !== i + 1) ctx.addIssue({ code: 'custom', message: `revision ${r.rev} at position ${i + 1}: revisions are numbered 1, 2, 3 in order` });
    });
    const last = t.revisions[t.revisions.length - 1];
    for (const k of ['quick', 'work', 'default']) if (last && !(k in last.kinds)) ctx.addIssue({ code: 'custom', message: `the newest revision has no template for the kind "${k}"` });
  });
export type SpecTemplates = z.infer<typeof SpecTemplates>;

const skeleton = (artifactKind: 'result' | 'report'): Spec => ({
  goal: '',
  successCriteria: [{ id: 'task', text: '', required: true, check: { kind: 'none' } }],
  output: { artifactKind },
});

/** The templates shipped with the code; a settings file (`spec-templates.json`) replaces them when present. */
export const SHIPPED_SPEC_TEMPLATES: SpecTemplates = {
  revisions: [{ rev: 1, kinds: { quick: skeleton('result'), work: skeleton('report'), default: skeleton('result') } }],
};

/** The template of `kind` at `rev` (the newest when `rev` is absent). An unknown kind uses `default`; an unknown revision uses the newest. */
export function templateFor(templates: SpecTemplates, kind: string, rev?: number): { rev: number; spec: Spec } {
  const found = rev === undefined ? undefined : templates.revisions.find((r) => r.rev === rev);
  const r = found ?? (templates.revisions[templates.revisions.length - 1] as (typeof templates.revisions)[number]);
  return { rev: r.rev, spec: r.kinds[kind] ?? (r.kinds.default as Spec) };
}

export const latestTemplateRev = (templates: SpecTemplates): number => (templates.revisions[templates.revisions.length - 1] as { rev: number }).rev;

/** The newest `specDefaults` revision of a project (or the one named by `rev`), or null when it has none. */
export function defaultsAt(list: readonly SpecDefaultsRevision[] | undefined, rev?: number): SpecDefaultsRevision | null {
  if (!list || list.length === 0) return null;
  if (rev === undefined) return list[list.length - 1] as SpecDefaultsRevision;
  return list.find((r) => r.rev === rev) ?? null;
}

// ---------------------------------------------------------------------------------------------
// The tier function (core-schema 5.3b)

export interface TierInput {
  milestone: string | null;
  spec: Spec | null;
}

const basisOf = (spec: Spec | null | undefined, path: string): SpecBasisSource => spec?.basis?.[path]?.source ?? 'inferred';

/**
 * `micro` or `light`, computed from stored attributes only; never stored. A task that belongs to a milestone is `light`; every other task is
 * `micro`. The result specification (goal, success criteria, scope, budget, approval) is written on the roadmap and the milestones, not on tasks (SP1e).
 */
export function specTierOf(t: TierInput): SpecTier {
  return t.milestone !== null ? 'light' : 'micro';
}

// ---------------------------------------------------------------------------------------------
// The effective specification (computed, never stored)

export interface EffectiveInput {
  tier: SpecTier;
  task: Spec | null;
  milestone: Spec | null;
  /** The project's `specDefaults` at the owner's pinned revision. */
  defaults: SpecInherited | null;
  /** The template of the task's kind at the pinned revision. */
  template: Spec | null;
  /** The text of the request, used as the goal of a `micro` task. */
  requestText?: string;
  /** The roadmap `goal.goal` text of the task's milestone: the last source of the goal of a `light` task (`lightGoalOf`). */
  milestoneGoalText?: string | null;
}

const nonEmptyText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/**
 * The goal of a `light` task (core-schema SV9): its own `spec.goal`, else the `spec.goal` of its milestone, else the roadmap goal text of its milestone.
 * The result specification is written on the roadmap and the milestones (SP1e), so a task of a milestone need not repeat it. Undefined when none is non-empty.
 */
export function lightGoalOf(i: { task: Spec | null; milestone: Spec | null; milestoneGoalText?: string | null }): string | undefined {
  for (const g of [i.task?.goal, i.milestone?.goal, i.milestoneGoalText]) if (nonEmptyText(g)) return g;
  return undefined;
}

const pick = (from: SpecInherited | Spec | null | undefined, into: Spec, keys: readonly (keyof SpecInherited)[]): void => {
  if (!from) return;
  for (const k of keys) if (into[k] === undefined && from[k] !== undefined) (into as Record<string, unknown>)[k] = from[k];
};

const INHERITED: readonly (keyof SpecInherited)[] = ['exceptions', 'scope', 'defaults', 'budget'];

/**
 * What a worker is to follow. `light`: the task's goal and its one check; the rest from the milestone, then the project defaults.
 * `micro`: the template, then the defaults.
 */
export function effectiveSpec(i: EffectiveInput): Spec {
  const out: Spec = {};
  if (i.tier === 'micro') {
    const t = i.template ?? {};
    Object.assign(out, structuredClone(t));
    if (!out.goal && i.requestText) out.goal = i.requestText;
    if (out.successCriteria && i.requestText) out.successCriteria = out.successCriteria.map((c) => (c.text ? c : { ...c, text: i.requestText as string }));
    pick(i.defaults, out, INHERITED);
    return out;
  }
  // light
  const own = i.task ?? {};
  const goal = lightGoalOf({ task: i.task, milestone: i.milestone, milestoneGoalText: i.milestoneGoalText });
  if (goal) out.goal = goal;
  const check = own.check ?? i.template?.successCriteria?.[0]?.check ?? { kind: 'none' as const };
  out.successCriteria = [{ id: 'task', text: goal ?? '', required: true, check }];
  if (own.output) out.output = own.output;
  pick(i.milestone, out, INHERITED);
  if (!out.output && i.milestone?.output) out.output = i.milestone.output;
  pick(i.defaults, out, INHERITED);
  if (!out.output && i.template?.output) out.output = i.template.output;
  if (own.basis) out.basis = { ...own.basis };
  return out;
}

// ---------------------------------------------------------------------------------------------
// The gate

export type GateOwner = 'milestone' | 'light' | 'micro';
export interface GateMissing {
  path: string;
  reason: string;
}
export type GateResult = { pass: true; missing: [] } | { pass: false; missing: GateMissing[] };

const nonEmpty = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;

/** A check with its arguments (the kind decides which). `none` has none and is refused by the gate of a full specification. */
function checkArgsMissing(c: SpecCheck | undefined): string | null {
  if (!c) return 'missing';
  switch (c.kind) {
    case 'command':
      return nonEmpty(c.cmd) ? null : 'cmd';
    case 'file':
      return nonEmpty(c.path) && (c.exists !== undefined || nonEmpty(c.hash)) ? null : 'path-or-exists';
    case 'artifact-field':
      return nonEmpty(c.artifactKind) && nonEmpty(c.jsonPath) && c.op !== undefined ? null : 'artifactKind-jsonPath-op';
    case 'review':
      // The profile is optional: left out, it is the default review profile. A profile that is given must name something.
      return c.profile === undefined || nonEmpty(c.profile) ? null : 'profile';
    case 'user-ack':
    case 'none':
      return null;
  }
}

const TBD = /\bTBD\b/i;
function tbdPaths(v: unknown, path: string, out: string[]): void {
  if (typeof v === 'string') {
    if (TBD.test(v)) out.push(path);
  } else if (Array.isArray(v)) v.forEach((x, i) => tbdPaths(x, `${path}.${(x as { id?: string } | null)?.id ?? i}`, out));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) if (k !== 'basis') tbdPaths(x, path ? `${path}.${k}` : k, out);
}

/**
 * Whether a specification is complete enough to be approved. `milestone`: goal, detail, output and budget non-empty, a required
 * criterion, every required check a real check with its arguments, a mandatory `other` exception row that does not continue silently, every
 * `ask` row irreversible or with a note, no TBD. `light`: a goal, and a check with its arguments when it has one (the caller substitutes the template check
 * when it has none). `micro` always passes.
 */
export function specGate(spec: Spec | null | undefined, owner: GateOwner): GateResult {
  if (owner === 'micro') return { pass: true, missing: [] };
  const s = spec ?? {};
  const missing: GateMissing[] = [];
  if (owner === 'light') {
    if (!nonEmpty(s.goal)) missing.push({ path: 'goal', reason: 'empty' });
    // No check at all is not a gap: the template check of the task's kind is used. `none` is allowed in a light task (V5 or V6 decides as before).
    const m = s.check ? checkArgsMissing(s.check) : null;
    if (m) missing.push({ path: 'check', reason: `check-argument:${m}` });
    return missing.length ? { pass: false, missing } : { pass: true, missing: [] };
  }
  if (!nonEmpty(s.goal)) missing.push({ path: 'goal', reason: 'empty' });
  if (!nonEmpty(s.detail)) missing.push({ path: 'detail', reason: 'empty' });
  if (!s.output) missing.push({ path: 'output', reason: 'empty' });
  if (!s.budget) missing.push({ path: 'budget', reason: 'empty' });
  const crit = s.successCriteria ?? [];
  if (!crit.some((c) => c.required)) missing.push({ path: 'successCriteria', reason: 'no-required-criterion' });
  for (const c of crit) {
    if (!c.required) continue;
    const p = `successCriteria.${c.id}.check`;
    if (c.check.kind === 'none') missing.push({ path: p, reason: 'check-none' });
    else {
      const m = checkArgsMissing(c.check);
      if (m) missing.push({ path: p, reason: `check-argument:${m}` });
    }
  }
  const rows = s.exceptions ?? [];
  const other = rows.find((r) => r.when.kind === 'other');
  if (!other) missing.push({ path: 'exceptions.other', reason: 'no-other-row' });
  else if (!['fail', 'hold', 'ask'].includes(other.action)) missing.push({ path: `exceptions.${other.id}`, reason: 'other-row-continues' });
  for (const r of rows) if (r.action === 'ask' && r.reversible && !nonEmpty(r.note)) missing.push({ path: `exceptions.${r.id}`, reason: 'ask-reversible-without-note' });
  const tbd: string[] = [];
  tbdPaths(s, '', tbd);
  for (const p of tbd) missing.push({ path: p, reason: 'tbd' });
  return missing.length ? { pass: false, missing } : { pass: true, missing: [] };
}

// ---------------------------------------------------------------------------------------------
// Risk (SV3): the paths a person must approve even when nothing is missing

export interface RiskOptions {
  /** Commands the run profile allows without approval (SP4a); a model-written `command` check that is not on it is a risk. */
  allowCommands?: readonly string[];
}

const inside = (target: string, allow: readonly string[]): boolean =>
  allow.some((a) => target === a || target.startsWith(a.endsWith('/') ? a : `${a}/`));

/**
 * The paths whose value did not come from a user and that are risky: `scope.forbid`, an irreversible exception row, a `command`
 * check that is not on the allow-list, and a `change` output whose target is not inside `scope.allow` (a write outside the scope; no declared
 * target or no allowed scope counts as outside). A path a user wrote is not listed. The budget is not one: turns and minutes can be raised later, so code takes the
 * recommended value and records it (`spec.budget_set`), and the owner is not asked.
 */
export function specRiskPaths(spec: Spec | null | undefined, opts: RiskOptions = {}): string[] {
  const s = spec ?? {};
  const out: string[] = [];
  const mine = (p: string): boolean => basisOf(s, p) !== 'user';
  if (s.scope && s.scope.forbid.length > 0 && mine('scope.forbid')) out.push('scope.forbid');
  for (const r of s.exceptions ?? []) if (!r.reversible && mine(`exceptions.${r.id}`)) out.push(`exceptions.${r.id}`);
  const allow = opts.allowCommands ?? [];
  for (const c of s.successCriteria ?? []) {
    const p = `successCriteria.${c.id}.check`;
    if (c.check.kind === 'command' && mine(p) && !allow.includes(c.check.cmd ?? '')) out.push(p);
  }
  if (s.check?.kind === 'command' && mine('check') && !allow.includes(s.check.cmd ?? '')) out.push('check');
  if (s.output?.artifactKind === 'change' && mine('output')) {
    const targets = s.output.target ?? [];
    const allowed = s.scope?.allow ?? [];
    if (targets.length === 0 || allowed.length === 0 || targets.some((t) => !inside(t, allowed))) out.push('output');
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Compatible change (the superset rule of SV10)

/** JSON with the keys of every object in sorted order, so that two values with the same content compare equal whatever order a store gave the keys. */
export function canonicalJson(v: unknown): string {
  const canon = (x: unknown): unknown =>
    Array.isArray(x) ? x.map(canon) : x && typeof x === 'object' ? Object.fromEntries(Object.entries(x).sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0)).map(([k, y]) => [k, canon(y)])) : x;
  return JSON.stringify(canon(v ?? null));
}
const sameJson = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

/** A compatible change may raise a budget limit to at most this many times its old value; beyond it a person looks again (SV1, SV10). */
export const BUDGET_GROWTH_LIMIT = 2;

/**
 * A change that keeps the approval: the new specification has the old one's exception rows and defaults (more may be added), the same
 * everything else, and a budget that is the same or larger. Anything else is breaking and puts the owner back to `draft`.
 */
export function isCompatibleSpecChange(before: Spec | null, after: Spec | null): boolean {
  if (before === null) return after === null;
  if (after === null) return false;
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of keys) {
    if (k === 'basis') continue;
    const b = (before as Record<string, unknown>)[k];
    const a = (after as Record<string, unknown>)[k];
    if (sameJson(a, b)) continue;
    if (k === 'exceptions' || k === 'defaults') {
      const ids = (x: unknown): string[] => ((x as unknown[] | undefined) ?? []).map((r) => canonicalJson(r));
      const have = new Set(ids(a));
      if (ids(b).every((r) => have.has(r))) continue;
      return false;
    }
    if (k === 'budget') {
      const bb = before.budget;
      const ab = after.budget;
      const grows = (o: number, n: number): boolean => n >= o && n <= o * BUDGET_GROWTH_LIMIT;
      if (bb && ab && grows(bb.maxTurns, ab.maxTurns) && grows(bb.maxMinutes, ab.maxMinutes) && (bb.maxTokens === undefined || grows(bb.maxTokens, ab.maxTokens ?? Infinity))) continue;
      return false;
    }
    return false;
  }
  return true;
}

/**
 * Whether an approval survives a change (SV1, SV10): the change is compatible, and it adds no risky path (`specRiskPaths`: a command check,
 * an irreversible exception row, a write outside the scope, a forbid list), and it does not replace the budget a person wrote. The gate is checked by the caller
 * on the effective specification, because the inherited fields are read from rows this function does not see.
 */
export function keepsApproval(before: Spec | null, after: Spec | null, opts: RiskOptions = {}): boolean {
  if (!isCompatibleSpecChange(before, after)) return false;
  if (before?.budget && basisOf(before, 'budget') === 'user' && basisOf(after, 'budget') !== 'user') return false;
  const old = new Set(specRiskPaths(before, opts));
  return specRiskPaths(after, opts).every((p) => old.has(p));
}

// ---------------------------------------------------------------------------------------------
// Who wrote a path (`basis`)

/** The value of a dotted path of a specification (`check`, `scope.forbid`, `successCriteria.<id>.check`, `exceptions.<id>`); undefined when absent. */
export function specValueAt(spec: Spec | null | undefined, path: string): unknown {
  let cur: unknown = spec ?? undefined;
  for (const seg of path.split('.')) {
    if (cur === undefined || cur === null) return undefined;
    if (Array.isArray(cur)) cur = cur.find((x) => (x as { id?: string } | null)?.id === seg);
    else cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/**
 * Only a user writes `basis.<path>.source='user'`. For anyone else the mark is kept only where the path already held it with the same value
 * in the stored specification; any other `user` mark becomes `inferred`, so a model cannot make its own text count as a person's (tier row 1b,
 * the risk test and the gate read this mark).
 */
export function claimBasis(next: Spec, stored: Spec | null | undefined, isUser: boolean): Spec {
  if (isUser || !next.basis) return next;
  const basis: Record<string, SpecBasis> = {};
  for (const [path, b] of Object.entries(next.basis)) {
    const keeps = b.source !== 'user' || (stored?.basis?.[path]?.source === 'user' && sameJson(specValueAt(stored, path), specValueAt(next, path)));
    basis[path] = keeps ? b : { ...b, source: 'inferred' };
  }
  return { ...next, basis };
}

// ---------------------------------------------------------------------------------------------
// Elicitation (SV2 to SV7): the questions about a milestone (a task is not asked, SP1e), and how an answer is written into the specification

/** An owner is asked at most this many `spec_gap` questions (SV6); after that it is split instead of asked again. */
export const SPEC_GAP_QUESTION_LIMIT = 2;

/** What code recommends for a path that a model did not fill, when a safe value exists (the rest has no recommendation and must be answered). */
export const SPEC_RECOMMENDED = {
  /** The mandatory `other` exception row: stop and wait for a person, the safest of the three allowed actions. */
  exceptionOther: { id: 'other-fallback', when: { kind: 'other' as const }, action: 'hold' as const, reversible: true },
  budget: { maxTurns: 30, maxMinutes: 120 },
  output: { artifactKind: 'result' as const },
} as const;

/**
 * Why a plan is put to a person although it can be taken back (SV3). `irreversible`: a model wrote an exception row that cannot be undone. `command-check`: a model wrote a command that
 * is to be run as a check. `missing`: a value is missing and nothing is proposed for it. `changed-after-approval`: a person approved the plan before, and it was changed in something the
 * approval covered. `taken-back`: a person took the plan back after code had taken its proposed values. `project-not-active`: the project is not the one being worked on.
 */
export const PLAN_ASK_REASONS = ['irreversible', 'command-check', 'missing', 'changed-after-approval', 'taken-back', 'project-not-active'] as const;
export type PlanAskReason = (typeof PLAN_ASK_REASONS)[number];

export const SpecGapItem = z
  .object({
    path: z.string().min(1),
    /** `missing`, `risk` (written by a model and risky), `approve` (the person's approval itself). */
    reason: z.string().min(1),
    /** The value the question proposes; the answer `accept-recommended` writes it. Absent: it must be answered. */
    recommend: z.unknown().optional(),
    /** On the `approve` item: why the plan is asked for at all. A question opened before the rule has none. */
    why: z.array(z.enum(PLAN_ASK_REASONS)).optional(),
  })
  .strict();
export type SpecGapItem = z.infer<typeof SpecGapItem>;

/** The answer to a `spec_gap` question (SV5): accept every recommendation, or give a value for every item; `approve` approves a milestone; a no needs nothing beside it. Or the owner's words alone (`text`, SV5w): they fill nothing and approve nothing, the next draft reads them. */
export const SpecGapAnswer = z
  .object({
    choice: z.literal('accept-recommended').optional(),
    values: z.record(z.string(), z.unknown()).optional(),
    approve: z.boolean().optional(),
    text: z.string().refine((t) => t.trim() !== '', 'empty').optional(),
  })
  .strict()
  .refine((a) => (a.text !== undefined ? a.choice === undefined && a.values === undefined && a.approve === undefined : a.choice !== undefined || a.values !== undefined || a.approve === false), { message: 'give choice or values, a no (approve: false), or text alone' });
export type SpecGapAnswer = z.infer<typeof SpecGapAnswer>;

/** Maps a gate refusal to the item a person is asked about. `recommend` is the model's value for that path when it gave one. */
export function specGapItems(missing: readonly GateMissing[], risk: readonly string[], spec: Spec | null | undefined, recommend: Record<string, unknown> = {}): SpecGapItem[] {
  const items: SpecGapItem[] = [];
  const seen = new Set<string>();
  const add = (path: string, reason: string, value: unknown): void => {
    if (seen.has(path)) return;
    seen.add(path);
    items.push(value === undefined ? { path, reason } : { path, reason, recommend: value });
  };
  for (const m of missing) {
    let value: unknown = recommend[m.path];
    if (value === undefined) {
      if (m.path === 'exceptions.other') value = SPEC_RECOMMENDED.exceptionOther;
      else if (m.path === 'budget') value = SPEC_RECOMMENDED.budget;
      else if (m.path === 'output') value = SPEC_RECOMMENDED.output;
    }
    add(m.path, m.reason === 'tbd' ? 'tbd' : 'missing', value);
  }
  // A risky path that a model wrote: the recommendation is the value as it stands, so accepting it is the person's approval of it.
  for (const p of risk) add(p, 'risk', recommend[p] ?? specValueAt(spec, p));
  return items;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Writes `value` at a dotted path of a specification and returns the new specification and the path the value now has (a row added to
 * `exceptions.other` has the path `exceptions.<its id>`); null when the path is not one a question can ask about. Rows of `successCriteria`,
 * `exceptions` and `defaults` are addressed by their id (or key); an unknown id adds a row when the value is a whole row. Never changes `spec`.
 */
export function setSpecValueAt(spec: Spec | null | undefined, path: string, value: unknown): { spec: Spec; path: string } | null {
  const out = structuredClone(spec ?? {}) as Obj;
  const segs = path.split('.');
  const top = segs[0] as string;
  const LISTS: Record<string, string> = { successCriteria: 'id', exceptions: 'id', defaults: 'key' };
  if (!['goal', 'detail', 'check', 'scope', 'output', 'budget', 'successCriteria', 'exceptions', 'defaults'].includes(top)) return null;
  if (segs.length === 1) {
    if (top in LISTS && !Array.isArray(value)) {
      if (!isObj(value)) return null;
      const list = (Array.isArray(out[top]) ? (out[top] as Obj[]) : []).filter((r) => r[LISTS[top] as string] !== value[LISTS[top] as string]);
      out[top] = [...list, value];
      return { spec: out as Spec, path: `${top}.${String(value[LISTS[top] as string])}` };
    }
    out[top] = value;
    return { spec: out as Spec, path };
  }
  if (top in LISTS) {
    const key = LISTS[top] as string;
    const list = Array.isArray(out[top]) ? (out[top] as Obj[]) : [];
    let id = segs[1] as string;
    if (top === 'exceptions' && id === 'other') {
      const row = list.find((r) => isObj(r.when) && r.when.kind === 'other');
      if (!row) {
        if (segs.length !== 2 || !isObj(value)) return null;
        out[top] = [...list, value];
        return { spec: out as Spec, path: `exceptions.${String(value.id)}` };
      }
      id = String(row.id);
    }
    const at = list.findIndex((r) => r[key] === id);
    if (segs.length === 2) {
      if (!isObj(value)) return null;
      const next = [...list];
      if (at >= 0) next[at] = value;
      else next.push(value);
      out[top] = next;
      return { spec: out as Spec, path: `${top}.${id}` };
    }
    if (at < 0) return null;
    const row = structuredClone(list[at]) as Obj;
    let cur: Obj = row;
    for (const seg of segs.slice(2, -1)) {
      if (!isObj(cur[seg])) cur[seg] = {};
      cur = cur[seg] as Obj;
    }
    cur[segs[segs.length - 1] as string] = value;
    const next = [...list];
    next[at] = row;
    out[top] = next;
    return { spec: out as Spec, path: [top, id, ...segs.slice(2)].join('.') };
  }
  let cur: Obj = out;
  for (const seg of segs.slice(0, -1)) {
    if (!isObj(cur[seg])) cur[seg] = {};
    cur = cur[seg] as Obj;
  }
  cur[segs[segs.length - 1] as string] = value;
  return { spec: out as Spec, path };
}

/** Marks paths as written by a user (the person answered or approved them). A value with rows was accepted with every row in it, so what the risk rule reads below the path is marked too. */
export function markUser(spec: Spec, paths: readonly string[]): Spec {
  const basis = { ...(spec.basis ?? {}) };
  const below = specRiskPaths(spec).filter((r) => paths.some((p) => r.startsWith(`${p}.`)));
  for (const p of [...paths, ...below]) basis[p] = { ...(basis[p] ?? {}), source: 'user' };
  return { ...spec, basis };
}

/** Whether a question asks for the approval of a command a model wrote: the rule said so when it was asked (`why`), or, for a question from before `why`, an item is the risk of a check (only a command is one) or a proposed value holds a command. */
export function asksForCommand(items: readonly SpecGapItem[]): boolean {
  const holds = (v: unknown): boolean => (Array.isArray(v) ? v.some(holds) : isObj(v) ? v.kind === 'command' || Object.values(v).some(holds) : false);
  return items.some((i) => i.why?.includes('command-check') || (i.reason === 'risk' && /^(?:successCriteria\..+\.)?check$/.test(i.path)) || holds(i.recommend));
}

export interface PlanTaken {
  path: string;
  /** The reason of the item (`missing`, `tbd`, `risk`). */
  reason: string;
  value: unknown;
}

/**
 * SV4: the plan with every proposed value in it, what was taken, and what of it only a person may decide (empty: code may take the plan). A taken value is never a person's: its basis is
 * `inferred`. `unusable` are the paths whose proposal does not fit. A forbid list and an output outside the scope are taken: both are words of the plan that can be changed later. Pure.
 */
export function takeProposed(spec: Spec | null | undefined, recommend: Record<string, unknown> = {}): { spec: Spec; taken: PlanTaken[]; unusable: string[]; why: PlanAskReason[] } {
  let next: Spec = spec ?? {};
  const taken: PlanTaken[] = [];
  const unusable: string[] = [];
  for (const i of specGapItems(specGate(next, 'milestone').missing, specRiskPaths(next), next, recommend)) {
    if (i.recommend === undefined) continue;
    if (i.reason === 'risk' && sameJson(specValueAt(next, i.path), i.recommend)) {
      // The plan holds the value already: nothing to write.
      taken.push({ path: i.path, reason: i.reason, value: i.recommend });
      continue;
    }
    const w = setSpecValueAt(next, i.path, i.recommend);
    // A proposal that is no value for its path, or leaves it missing, proposes nothing: the path is asked for without it.
    if (!w || !Spec.safeParse(w.spec).success || specGate(w.spec, 'milestone').missing.some((m) => m.path === i.path)) {
      unusable.push(i.path);
      continue;
    }
    // A proposal may replace something a person wrote below or above its path: that mark stays only where the value stayed.
    next = claimBasis({ ...w.spec, basis: { ...(w.spec.basis ?? {}), [w.path]: { source: 'inferred' } } }, next, false);
    taken.push({ path: w.path, reason: i.reason, value: i.recommend });
  }
  const why = new Set<PlanAskReason>();
  if (!Spec.safeParse(next).success || specGate(next, 'milestone').missing.length > 0) why.add('missing');
  // Judged on the plan as it would be taken: a proposed value may itself hold a command or a row that cannot be undone.
  for (const p of specRiskPaths(next)) {
    if (p.startsWith('exceptions.')) why.add('irreversible');
    else if (p === 'check' || p.startsWith('successCriteria.')) why.add('command-check');
  }
  return { spec: next, taken, unusable, why: [...why] };
}

/**
 * SP1c (SV8): the draft specification of an imported task, written from the old body fields (`purpose`, `detail`, `successDefinition`).
 * Pure: it reads only its arguments. `purpose` becomes `goal` (the title when there is only a detail), `detail` stays `detail`, and the
 * `successDefinition` text becomes one criterion that is not required and has no check (it keeps the words without claiming that anything
 * checks them). Every path is marked `import`. It returns `null` when the body has none of the three fields: a title alone gives the micro
 * template nothing to add. The light task `check` is left out on purpose, so the template check of the task's kind is used when the task is
 * given a milestone (SV9).
 */
export function draftFromLegacy(task: { title: string; body: Record<string, unknown> | null | undefined }): Spec | null {
  const text = (k: string): string => {
    const v = task.body?.[k];
    return typeof v === 'string' ? v.trim() : '';
  };
  const purpose = text('purpose');
  const detail = text('detail');
  const success = text('successDefinition');
  if (!purpose && !detail && !success) return null;
  const spec: Spec = { goal: purpose || task.title.trim(), basis: { goal: { source: 'import' } } };
  if (detail) {
    spec.detail = detail;
    spec.basis = { ...spec.basis, detail: { source: 'import' } };
  }
  if (success) {
    spec.successCriteria = [{ id: 'legacy', text: success, required: false, check: { kind: 'none' } }];
    spec.basis = { ...spec.basis, 'successCriteria.legacy': { source: 'import' } };
  }
  return spec;
}
