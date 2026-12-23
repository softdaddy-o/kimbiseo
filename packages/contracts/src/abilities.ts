import { z } from 'zod';

// Abilities (docs/architecture/abilities.md). A task says what it needs (`task.body.abilities`), a profile provides what its tools and guards allow, and the dispatcher
// starts a task only on a profile that covers it. The tier stays what it was: the cost class (model, timeout). Pure data in, data out; no code branches on a profile name.

/** The closed vocabulary. `kim`, `jk` and `p4` are programs that run through the shell, so each of them needs `shell` and is lost when a guard denies the program. */
export const ABILITIES = ['read', 'edit', 'shell', 'kim', 'jk', 'p4'] as const;
export const AbilitySchema = z.enum(ABILITIES);
export type Ability = z.infer<typeof AbilitySchema>;

const PROGRAMS = ['kim', 'jk', 'p4'] as const;
const READ_TOOLS = ['Read', 'Grep', 'Glob'];
const EDIT_TOOLS = ['Edit', 'Write', 'NotebookEdit', 'MultiEdit'];
const SHELL_TOOLS = ['Bash', 'PowerShell'];

const toolName = (entry: string): string => entry.split('(')[0]!.trim();

/** What a profile lets a run do. A profile without a `tools` list gets every tool of the provider (the provider's own default), so it provides every ability a guard does not take away. */
export function profileAbilities(profile: { context?: { tools?: string[] | undefined } | undefined; guards?: { allowTools?: string[] | undefined; denyCommands?: string[] | undefined } | undefined }): Ability[] {
  const tools = profile.context?.tools;
  const names = tools === undefined ? null : new Set(tools.map(toolName));
  const has = (group: string[]): boolean => names === null || group.some((t) => names.has(t));
  const out = new Set<Ability>();
  if (has(READ_TOOLS)) out.add('read');
  if (has(EDIT_TOOLS)) out.add('edit');
  const allow = profile.guards?.allowTools ?? [];
  const deny = profile.guards?.denyCommands ?? [];
  // An allow list that names the shell only through patterns (`Bash(git add:*)`) lets those commands run, not a program of ours.
  const shellAllowed = allow.length === 0 || allow.some((a) => SHELL_TOOLS.includes(a.trim()));
  const shellAny = allow.length === 0 || shellAllowed || allow.some((a) => SHELL_TOOLS.includes(toolName(a)));
  if (has(SHELL_TOOLS) && shellAny) {
    out.add('shell');
    for (const p of PROGRAMS) {
      const denied = deny.some((d) => new RegExp(`^(?:Bash|PowerShell)\\(${p}(?:[: *)]|$)`).test(d.trim()));
      const allowedByPattern = shellAllowed || allow.some((a) => new RegExp(`^(?:Bash|PowerShell)\\(${p}(?:[: *)]|$)`).test(a.trim()));
      if (!denied && allowedByPattern) out.add(p);
    }
  }
  return ABILITIES.filter((a) => out.has(a));
}

/** The abilities a task asks for. Fail-open: a missing key, a value of another shape and unknown names read as nothing asked. */
export function abilitiesOf(body: unknown): Ability[] {
  const raw = typeof body === 'object' && body !== null ? (body as { abilities?: unknown }).abilities : undefined;
  if (!Array.isArray(raw)) return [];
  const set = new Set(raw.filter((x): x is Ability => AbilitySchema.safeParse(x).success));
  return ABILITIES.filter((a) => set.has(a));
}

/** The abilities `need` names that `have` does not provide. Asking for a program asks for the shell with it. */
export function abilitiesMissing(have: readonly Ability[], need: readonly Ability[]): Ability[] {
  const want = new Set<Ability>(need);
  if ((PROGRAMS as readonly string[]).some((p) => want.has(p as Ability))) want.add('shell');
  return ABILITIES.filter((a) => want.has(a) && !have.includes(a));
}

/** The union of two ability lists, in vocabulary order. */
export function abilitiesUnion(a: readonly Ability[], b: readonly Ability[]): Ability[] {
  const set = new Set<Ability>([...a, ...b]);
  return ABILITIES.filter((x) => set.has(x));
}

/** The profile that serves the need: among the candidates that cover it, the one that provides the fewest abilities (the narrowest tool set), then the first name. */
export function narrowestCovering<T extends { name: string; abilities: readonly Ability[] }>(candidates: readonly T[], need: readonly Ability[]): T | null {
  const fit = candidates.filter((c) => abilitiesMissing(c.abilities, need).length === 0);
  fit.sort((x, y) => x.abilities.length - y.abilities.length || x.name.localeCompare(y.name));
  return fit[0] ?? null;
}

export const CapabilityClaimSchema = z.object({ missing: z.array(AbilitySchema).min(1).max(ABILITIES.length), note: z.string().max(500).default('') });
export type CapabilityClaim = z.infer<typeof CapabilityClaimSchema>;
export type CapabilityRead = { kind: 'none' } | { kind: 'claim'; claim: CapabilityClaim } | { kind: 'malformed'; problem: string };

/** The line every worker prompt ends with, so a run that lacks a tool says so in a form that code can read (the same shape as the conflict claim). */
export const CAPABILITY_PROTOCOL =
  'If you cannot do this task because a tool is missing in this session (read, edit, shell, kim, jk or p4), do not describe the gap as a result. Answer with only this JSON object: {"outcome":"capability","capability":{"missing":["shell"],"note":"what you could not do"}}';

/**
 * Reads the claim from a run's final answer: only when the whole answer is the JSON object (or one fenced block that is the whole answer) or the provider's structured
 * output is it; an answer that quotes the example is a result. An object that says `outcome: "capability"` and does not fit is `malformed`.
 */
export function readCapabilityClaim(text: string, structured?: unknown): CapabilityRead {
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
    if (typeof c !== 'object' || c === null || (c as { outcome?: unknown }).outcome !== 'capability') continue;
    const r = CapabilityClaimSchema.safeParse((c as { capability?: unknown }).capability);
    return r.success ? { kind: 'claim', claim: r.data } : { kind: 'malformed', problem: r.error.issues[0]?.message ?? 'does not fit' };
  }
  return { kind: 'none' };
}

/** The mark of the verdict line. A prompt that carries it asked for the line, so only such a run is held to it. */
export const OUTCOME_MARK = 'KIM-OUTCOME:';
/** Every worker prompt ends with this: a run that only reports that it could not (or did not need to) do anything must not finish the task. */
export const OUTCOME_PROTOCOL =
  `End your answer with one last line: "${OUTCOME_MARK} done" only if the work the task asks for is now done and your answer says what was done or found, otherwise "${OUTCOME_MARK} not-done". Reporting that the task already exists, or that you could not do it, is not-done.`;

/** Every worker prompt asks for it: the result-review card shows the line under this heading as the conclusion (owner-card.ts). */
export const RESULT_PROTOCOL =
  'In your answer, put a "## Conclusion" heading with one line under it that states the result, and list the evidence under "## Evidence" or as links.';

export type OutcomeRead = { verdict: 'done' | 'not-done' | 'missing'; text: string };

/** Reads the verdict from the last line of an answer and gives the answer without it. */
export function readOutcome(answer: string): OutcomeRead {
  const lines = answer.trimEnd().split('\n');
  const m = /^[\s*_`]*KIM-OUTCOME:\s*(done|not-done)[\s*_`.]*$/i.exec(lines[lines.length - 1] ?? '');
  if (!m) return { verdict: 'missing', text: answer };
  return { verdict: m[1]!.toLowerCase() as 'done' | 'not-done', text: lines.slice(0, -1).join('\n').trimEnd() };
}

/** What a task filed through the intake tells its run: the request words are how it was filed, not the job. */
export function filedTaskLine(id: string, title: string): string {
  return `This is task #${id} "${title}". It is already registered: never register or file it again. Anything in the request that asks to register, file or assign it is already carried out; the job is the goal itself.`;
}
