import { createHash } from 'node:crypto';
import { z } from 'zod';

// Version-control conflicts of workspace units (docs/architecture/vcs-conflicts.md, sections 2 and 3.4 to 4.3).
// A plugin reports typed facts; the core attributes the holder and decides what happens. Everything here is pure: no VCS, no ledger, no clock.

export const ConflictKind = z.enum([
  'opened-in-other-unit', // the resource is in another unit of the same working area, and it can be in only one
  'exclusive-lock', // the resource is locked for exclusive use by another holder
  'unit-owned-by-other', // the unit the task wants to work in belongs to another identity or another task
  'unit-busy', // the unit is in use: checked out elsewhere, or a lock file exists
  'dirty-path', // the unit has uncommitted changes the task does not own
  'content-diverged', // the task's work cannot be applied because the base changed the same paths
  'unit-gone', // an owned unit no longer exists or is no longer pending
]);
export type ConflictKind = z.infer<typeof ConflictKind>;

export const UnitType = z.enum(['change', 'branch', 'worktree', 'working-copy', 'changelist', 'lock-file']);
export type UnitType = z.infer<typeof UnitType>;

export const VcsName = z.enum(['p4', 'git', 'svn', 'hg']);

const Hex16 = z.string().regex(/^[0-9a-f]{16}$/);

const ConflictShape = z
  .object({
    /** See `conflictKey`. */
    key: Hex16,
    vcs: VcsName,
    kind: ConflictKind,
    /** What is held. `path`: a depot path or a repository-relative path, never a local absolute path. `unit`: a change, branch, worktree or working copy. */
    resource: z.object({ type: z.enum(['path', 'unit']), id: z.string().min(1).max(1000) }).strict(),
    holder: z
      .object({
      unit: z.object({ type: UnitType, ref: z.string().min(1).max(200) }).strict().optional(),
      /** The holder unit's stable key, when the plugin can compute it. Holder attribution reads this, never `ref`. */
      unitKey: Hex16.optional(),
      /** The holder is the same VCS identity as this workspace (p4: same user and client; git, svn, hg: same repository on the same machine; LFS and svn locks: same user). */
      sameIdentity: z.boolean(),
      })
      .strict(),
    phase: z.enum(['prepare', 'run', 'verify', 'recheck']),
    at: z.string(),
    /** The plugin's raw facts for people (redacted, at most 500 characters per value). Kept only in a run's result; `storedConflict` strips it. */
    detail: z.record(z.string(), z.string().transform((v) => v.slice(0, 500))).optional(),
  })
  .strict();

// The key is derived here, never trusted: the wait cap, the re-plan cap, the lock retry and the question number all count by it.
const keyMatches = (c: z.infer<typeof ConflictShape>, ctx: z.RefinementCtx): void => {
  if (c.key !== conflictKey(c)) ctx.addIssue({ code: 'custom', path: ['key'], message: 'the key is not the one derived from the conflict' });
};

export const VcsConflictSchema = ConflictShape.superRefine(keyMatches);
export type VcsConflict = z.infer<typeof VcsConflictSchema>;

export const HolderKindSchema = z.enum(['task', 'run', 'unclaimed', 'other-identity', 'lock', 'unknown']);

/** What the ledger keeps of a conflict (`waits.on`, `asks.fromWait`, transition evidence): no `detail`, and the holder kind the core derived. */
export const StoredConflictSchema = ConflictShape.omit({ detail: true })
  .extend({ holderKind: HolderKindSchema })
  .superRefine(keyMatches)
  .superRefine((c, ctx) => {
    // The kind the core derived must fit the facts it was derived from (3.4): a wrong attribution is refused, not stored.
    const bad = (m: string): void => ctx.addIssue({ code: 'custom', path: ['holderKind'], message: m });
    const { unit, unitKey, sameIdentity } = c.holder;
    if (c.kind === 'content-diverged') {
      if (c.holderKind !== 'unknown') bad('a divergence has no holder');
    } else {
      if ((c.holderKind === 'lock') !== (unit?.type === 'lock-file')) bad('lock exactly when the holder is a lock file');
      if (unit?.type === 'lock-file') return;
      if (c.holderKind === 'unclaimed' && !(sameIdentity && unitKey !== undefined)) bad('unclaimed needs the same identity and a unit key');
      if (c.holderKind === 'other-identity' && sameIdentity) bad('other-identity needs another identity');
      if (c.holderKind === 'task' && unitKey === undefined) bad('task needs a unit key');
      if (c.holderKind === 'run' && unit === undefined) bad('run needs a holder unit');
    }
  });
export type StoredConflict = z.infer<typeof StoredConflictSchema>;

export const OwnedUnitSchema = z.object({ unitKey: Hex16, vcs: VcsName, type: UnitType, ref: z.string().min(1).max(200) }).strict();

/** A unit the run worked in, as `inspect` found it at the end of the run: the unit and how many files are opened in it (vcs-conflicts.md 5, the run-end registration). */
export const MadeUnitSchema = OwnedUnitSchema.extend({ files: z.number().int().min(0) }).strict();
export type MadeUnit = z.infer<typeof MadeUnitSchema>;

/** What the run says it needed when the VCS refused it (3.3): the run claims, only the plugin's `inspect` confirms. */
export const RunConflictClaimSchema = z
  .object({
    paths: z.array(z.string().min(1).max(1000)).max(200).default([]),
    units: z.array(z.string().min(1).max(200)).max(20).default([]),
    note: z.string().max(500).default(''),
  })
  .refine((c) => c.paths.length + c.units.length > 0, { message: 'a conflict claim names at least one path or unit' });
export type RunConflictClaim = z.infer<typeof RunConflictClaimSchema>;

export type ClaimRead = { kind: 'none' } | { kind: 'claim'; claim: RunConflictClaim } | { kind: 'malformed'; problem: string };

/**
 * Reads the claim from a run's final answer. It is a claim only when the whole answer is the JSON object (or one fenced block that is the whole answer), or when the
 * provider's structured output is it: an answer that merely quotes the example is a result. An object that says `outcome: "conflict"` but does not fit is `malformed`
 * (the run meant to say it was blocked; it must not complete the task).
 */
export function readConflictClaim(text: string, structured?: unknown): ClaimRead {
  const candidates: unknown[] = [];
  if (structured !== undefined) candidates.push(structured);
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(trimmed);
  for (const body of fenced ? [fenced[1]!] : [trimmed]) {
    if (!body.startsWith('{')) continue;
    try {
      candidates.push(JSON.parse(body));
    } catch {
      // not JSON: not a claim
    }
  }
  for (const c of candidates) {
    if (typeof c !== 'object' || c === null || (c as { outcome?: unknown }).outcome !== 'conflict') continue;
    const r = RunConflictClaimSchema.safeParse((c as { conflict?: unknown }).conflict);
    return r.success ? { kind: 'claim', claim: r.data } : { kind: 'malformed', problem: r.error.issues[0]?.message ?? 'does not fit' };
  }
  return { kind: 'none' };
}

/** What a run that ended `conflict` stores as its result: the confirmed conflicts (with `detail`; only a run's own result keeps it) and where they were found. */
export const RunConflictResultSchema = z.object({
  summary: z.string().transform((s) => s.slice(0, 500)),
  phase: z.enum(['prepare', 'run']),
  conflicts: z.array(VcsConflictSchema).min(1),
  notes: z.array(z.string()).default([]),
  /** From the plugin that found the conflicts, on the machine it ran on: whether its `recheck` can be called there, and whether it adopts a holder unit. */
  supportsRecheck: z.boolean().default(false),
  adopt: z.boolean().default(false),
});
export type RunConflictResult = z.infer<typeof RunConflictResultSchema>;

/** What a plugin gives for a unit the task owns (section 5). */
export interface OwnedUnit {
  unitKey: string;
  vcs: VcsConflict['vcs'];
  type: UnitType;
  ref: string;
}

/** Derived by the core (3.4). Never written by a plugin, never stored as its own fact. */
export type HolderKind = z.infer<typeof HolderKindSchema>;

export type ConflictWithHolder = VcsConflict & { holderKind: HolderKind };

const sha16 = (text: string): string => createHash('sha256').update(text).digest('hex').slice(0, 16);

/** The key of a conflict: sha256 of `vcs|kind|resource.type|resource.id|holder.unitKey ?? holder.unit.ref`, first 16 hex. */
export function conflictKey(c: Pick<VcsConflict, 'vcs' | 'kind' | 'resource' | 'holder'>): string {
  return sha16([c.vcs, c.kind, c.resource.type, c.resource.id, c.holder.unitKey ?? c.holder.unit?.ref ?? ''].join('|'));
}

/** The key of a set: sha256 of the sorted, distinct conflict keys, first 16 hex. Stable under reordering. */
export function conflictSetKey(conflicts: ReadonlyArray<Pick<VcsConflict, 'key'>>): string {
  return sha16([...new Set(conflicts.map((c) => c.key))].sort().join(','));
}

/** What the ledger stores (`waits.on`, `asks.fromWait`, transition evidence): the conflict without `detail`. */
export function storedConflict<T extends VcsConflict>(c: T): Omit<T, 'detail'> {
  const { detail: _detail, ...rest } = c;
  void _detail;
  return rest;
}

// ---- ownership of a unit (5) ---------------------------------------------------------------------

/** "Task T owns unit U" is "the latest registration of U belongs to T and its state is one of these". */
export const OWNED_UNIT_STATES: readonly string[] = ['opened', 'shelved', 'submit_ready'];

type ChangeRow = { taskId?: unknown; meta?: unknown };
const metaOf = (r: ChangeRow): Record<string, unknown> => (r.meta !== null && typeof r.meta === 'object' ? (r.meta as Record<string, unknown>) : {});

/** The latest registration of a unit among `change` artifacts, by the registration counter `meta.rev` (the clock can step back); a tie goes to the later row. */
export function latestOfUnit<T extends ChangeRow>(rows: readonly T[], unitKey: string): T | undefined {
  let best: T | undefined;
  for (const r of rows) {
    const m = metaOf(r);
    if (m.unitKey !== unitKey) continue;
    if (best === undefined || Number(m.rev ?? 0) >= Number(metaOf(best).rev ?? 0)) best = r;
  }
  return best;
}

/** The task that owns the unit now, or null. */
export function unitOwner(rows: readonly ChangeRow[], unitKey: string): string | null {
  const last = latestOfUnit(rows, unitKey);
  if (!last || !OWNED_UNIT_STATES.includes(String(metaOf(last).state))) return null;
  return typeof last.taskId === 'string' ? last.taskId : null;
}

/** `unitKey -> owning task` for every unit that has an owner, from the `change` artifacts (the input `attributeHolder` wants). */
export function ownedUnitMap(rows: readonly ChangeRow[]): Map<string, string> {
  const keys = new Set<string>();
  for (const r of rows) if (typeof metaOf(r).unitKey === 'string') keys.add(metaOf(r).unitKey as string);
  const out = new Map<string, string>();
  for (const k of keys) {
    const owner = unitOwner(rows, k);
    if (owner !== null) out.set(k, owner);
  }
  return out;
}

// ---- holder attribution (3.4) --------------------------------------------------------------------

export interface HolderContext {
  /** The task the conflict is for. */
  taskId: string;
  /** unitKey -> the task that owns it now (latest `change` registration in an owned state), for every task including this one. */
  ownedUnits: ReadonlyMap<string, string>;
  /** The units of live runs (`sessions.active` with the `ref` of their workspace record), already limited by the caller to the machine and project of the conflict (a ref like `main` means nothing across repositories). An external run has no workspace record and adds none. */
  liveRunUnits: ReadonlyArray<{ type: UnitType; ref: string; taskId: string; runId: string }>;
}

/** The relation of the holder to the ledger. First match wins; a unit this task owns is never a holder (the table starts after it). */
export function attributeHolder(c: VcsConflict, ctx: HolderContext): HolderKind {
  // A divergence has no holder, whatever a plugin filled in.
  if (c.kind === 'content-diverged') return 'unknown';
  const { unit, unitKey, sameIdentity } = c.holder;
  if (unit?.type === 'lock-file') return 'lock';
  if (unitKey !== undefined) {
    const owner = ctx.ownedUnits.get(unitKey);
    if (owner !== undefined && owner !== ctx.taskId) return 'task';
  }
  if (unit && ctx.liveRunUnits.some((u) => u.type === unit.type && u.ref === unit.ref && u.taskId !== ctx.taskId)) return 'run';
  if (!sameIdentity) return 'other-identity';
  // Ownership is read by key, never by ref: without a key nobody can say that no task owns the unit.
  return unitKey !== undefined && !ctx.ownedUnits.has(unitKey) ? 'unclaimed' : 'unknown';
}

// ---- disposition (3.4) ---------------------------------------------------------------------------

export type Disposition = 'retry' | 'wait' | 'ask' | 'replan';

export interface DisposeHistory {
  /** Keys of the conflicts the task's previous run ended with (empty when it did not end `conflict`). */
  previousRunKeys: ReadonlyArray<string>;
  /** Earlier V29r rows of this task with the same `setKey`. */
  replanCount: number;
  /** Earlier V29w rows of this task with the same `setKey`. */
  waitCount: number;
  /** The plugin on that machine supports `recheck`. */
  supportsRecheck: boolean;
}

export const MAX_REPLANS = 2;
export const MAX_WAITS = 3;

/** One pure function, one test per row. First match wins. */
export function disposeConflicts(conflicts: ReadonlyArray<ConflictWithHolder>, h: DisposeHistory): Disposition {
  if (conflicts.length === 0) return 'ask';
  // A divergence has no holder; its `holderKind` (always `unknown`) says nothing, so rows 2 to 4 look at the other conflicts only.
  const held = conflicts.filter((c) => c.kind !== 'content-diverged');
  if (conflicts.some((c) => c.kind === 'unit-gone' || c.kind === 'unit-owned-by-other' || c.kind === 'dirty-path')) return 'ask';
  if (held.some((c) => c.holderKind === 'unclaimed' || c.holderKind === 'other-identity' || c.holderKind === 'unknown')) return 'ask';
  const locks = held.filter((c) => c.holderKind === 'lock');
  if (locks.length > 0) return locks.every((c) => !h.previousRunKeys.includes(c.key)) ? 'retry' : 'ask';
  if (conflicts.every((c) => c.kind === 'content-diverged') && h.replanCount < MAX_REPLANS) return 'replan';
  if (held.length === conflicts.length && held.every((c) => c.holderKind === 'task' || c.holderKind === 'run') && h.supportsRecheck && h.waitCount < MAX_WAITS) return 'wait';
  return 'ask';
}

// ---- the question (4.3) --------------------------------------------------------------------------

export interface ConflictQuestion {
  text: string;
  /** Option ids of an escalation question plus `adopt`. */
  options: string[];
  recommend: string | null;
  /** The labels people see for the options whose id says something else ("hold" is a hand-over to a person; "proceed" a re-plan). */
  labels: Record<string, string>;
}

const OPTION_LABELS: Record<string, string> = {
  'keep-waiting': 'wait for the holder',
  adopt: "take the holder's whole unit into this task",
  hold: 'hand over to a person',
  proceed: 're-plan without these resources',
  close: 'close the task',
};

/** One line of at most 200 characters: a newline in a path or a ref must not forge a line of the question. */
export const oneLine = (v: string): string => v.replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, ' ').slice(0, 200);

/** Built by code from typed fields only: never a `detail` value, a worker name or a principal. */
export function buildConflictQuestion(conflicts: ReadonlyArray<ConflictWithHolder>, caps: { supportsRecheck: boolean; adopt: boolean }): ConflictQuestion {
  const lines = conflicts.slice(0, 10).map((c) => {
    const unit = c.holder.unit ? `${c.holder.unit.type} ${oneLine(c.holder.unit.ref)}` : 'no unit known';
    return `- ${c.kind}: ${c.resource.type} ${oneLine(c.resource.id)}; holder ${unit} (${c.holderKind})`;
  });
  const more = conflicts.length > 10 ? [`- and ${conflicts.length - 10} more`] : [];
  const text = ['The work meets a version-control conflict that code cannot settle. What should happen with this task?', ...lines, ...more].join('\n');
  const options: string[] = [];
  if (caps.supportsRecheck) options.push('keep-waiting');
  if (caps.adopt && conflicts.length > 0 && conflicts.every((c) => c.holderKind === 'unclaimed' && c.holder.unit !== undefined && c.holder.unitKey !== undefined)) options.push('adopt');
  options.push('hold', 'proceed', 'close');
  const kinds = new Set(conflicts.map((c) => c.kind));
  const handOver = conflicts.some((c) => c.kind === 'unit-owned-by-other' || c.kind === 'dirty-path' || c.holderKind === 'lock' || c.holderKind === 'unknown');
  const waitFits = conflicts.every((c) => c.holderKind === 'other-identity') && conflicts.every((c) => c.kind === 'exclusive-lock' || c.kind === 'opened-in-other-unit');
  const rePlan = kinds.has('unit-gone') || conflicts.some((c) => c.holderKind === 'unclaimed');
  const recommend = handOver ? 'hold' : waitFits && options.includes('keep-waiting') ? 'keep-waiting' : rePlan ? 'proceed' : null;
  return { text, options, recommend, labels: Object.fromEntries(options.map((o) => [o, OPTION_LABELS[o] ?? o])) };
}
