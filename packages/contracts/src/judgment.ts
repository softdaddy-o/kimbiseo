import { z } from 'zod';
import type { PluginContext } from './provider.js';
import { JudgmentAction, JudgmentSite } from './modules/ledger.js';
import { FORMAT_VERSIONS } from './version.js';

// ---- The `judgment` slot: the one way the core asks for actions from a judgment run (core-extensions 4.17.3) ----

/** The site a judgment is asked for: a site of the ledger, the audit (its answer is recorded by the dispatcher, never applied to a task), or a pack role (`role:<id>`). */
export const JudgmentSiteName = z.union([JudgmentSite, z.literal('audit'), z.string().regex(/^role:[a-z0-9][a-z0-9-]*$/)]);
export type JudgmentSiteName = z.infer<typeof JudgmentSiteName>;

/**
 * Per site, the ops a judgment run may request (core-extensions 4.17.3). The one place of this list: the ledger checks every action
 * against it, and the dispatcher tells the model the same set. A pack role (`role:<id>`) has the set its manifest declares, not an entry here.
 */
export const JUDGMENT_SITE_OPS = {
  inbox: ['create', 'route', 'drop', 'assign', 'clarify'],
  thread: ['answer', 'promote', 'demote', 'hold', 'close', 'note'],
  /** `hold` and `close` only for a wait that holds the owner's words (V14:words): the words may say so, and this site alone reads them. */
  wait: ['resolve-judgment', 'hold', 'close'],
  /** J4 (core-schema 5.3b): a model drafts a specification or proposes a split; code gates and asks. */
  spec: ['draft', 'propose-split'],
  /** J5 (question-brief.md): reads for an earlier answer before the owner is asked, and writes the sentence. It answers nothing. */
  brief: ['brief'],
  /** The operational audit (audit-persona.md): it reports what it finds and changes nothing. */
  audit: ['finding'],
} as const satisfies Record<z.infer<typeof JudgmentSite> | 'audit', readonly string[]>;

/** The ops of a site; empty for a role (its ops come from its manifest). */
export function judgmentSiteOps(site: JudgmentSiteName): readonly string[] {
  return site in JUDGMENT_SITE_OPS ? JUDGMENT_SITE_OPS[site as keyof typeof JUDGMENT_SITE_OPS] : [];
}

// ---- Persona layers 1 and 3 and pack roles (core-extensions 4.17.3, 4.17.4) -------------------------------------------

/** Layer 1, `<configDir>/persona.json`: the display name, the tone and instruction files appended after the common rules. */
export const PersonaFileSchema = z
  .object({
    schemaVersion: z.literal(FORMAT_VERSIONS.config).optional(),
    name: z.string().trim().min(1).max(60).optional(),
    tone: z.string().trim().min(1).max(300).optional(),
    /** Files appended after the pack instructions, relative to the settings folder (or absolute). They never replace a rule or a site prompt. */
    instructions: z.array(z.string().min(1)).default([]),
    /** How many recent exchanges of the author J1 reads (0 to 50); `judgment.recentCount` of `kimbiseo.json` is the older place. */
    recentCount: z.number().int().min(0).max(50).optional(),
  })
  .strict();
export type PersonaFile = z.output<typeof PersonaFileSchema>;

/** A pack role (an additional persona). Its `ops` must be a subset of its site's set; code checks that at load. */
export const PackRoleSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'a role id uses lowercase letters, digits and dashes'),
    /** The role's prompt file, inside the pack. */
    prompt: z.string().min(1),
    profile: z.string().min(1).default('judgment'),
    /** The site the role handles; a role bound to a channel is `inbox`. */
    site: z.enum(['inbox', 'thread', 'wait']),
    ops: z.array(z.string().min(1)).min(1),
    /** What starts the role: a recurring task of the pack, an event it subscribes to, or a channel the user binds it to. */
    wake: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('schedule'), schedule: z.string().min(1) }).strict(),
      z.object({ kind: z.literal('event'), event: z.string().min(1) }).strict(),
      z.object({ kind: z.literal('channel') }).strict(),
    ]),
  })
  .strict();
export type PackRole = z.output<typeof PackRoleSchema>;

/** Why a role cannot be loaded (null when it can): an op outside its site's set, or a channel role on a site other than `inbox`. */
export function packRoleProblem(role: PackRole): string | null {
  const allowed = judgmentSiteOps(role.site);
  const extra = role.ops.filter((op) => !allowed.includes(op));
  if (extra.length) return `ops ${extra.join(', ')} are not allowed at site ${role.site} (allowed: ${allowed.join(', ')})`;
  if (role.wake.kind === 'channel' && role.site !== 'inbox') return 'a role bound to a channel handles the inbox site';
  return null;
}

/** The persona after the layers are applied. The engine decides whether to use it. */
export const ResolvedPersona = z.object({
  name: z.string().min(1),
  tone: z.string(),
  identity: z.string(),
  rules: z.string(),
  /** Appended instructions (settings and packs), in order. */
  appended: z.array(z.string()),
  /** The prompt of the site that is asked. */
  sitePrompt: z.string(),
  /** The ops a run may request at this site (`JUDGMENT_SITE_OPS`, decided by code). The engine tells the model; the core checks again. */
  allowedOps: z.array(z.string()),
});
export type ResolvedPersona = z.infer<typeof ResolvedPersona>;

/** One entry the judgment is about (an inbox post, a thread entry, a wait). */
export const JudgmentEntry = z.object({
  id: z.string().min(1),
  by: z.string(),
  text: z.string(),
  at: z.string(),
  taskId: z.string().nullable().default(null),
  /** For an inbox entry: `new`, or `clarifying` when the entry waits for more words. */
  status: z.string().optional(),
});
export type JudgmentEntry = z.output<typeof JudgmentEntry>;

/** What the core hands the engine: the entries and the context around them (built by code from the ledger). */
export const JudgmentBundle = z.object({
  entries: z.array(JudgmentEntry),
  context: z.record(z.string(), z.unknown()),
});
export type JudgmentBundle = z.output<typeof JudgmentBundle>;

export interface JudgmentInput {
  site: JudgmentSiteName;
  persona: ResolvedPersona;
  bundle: JudgmentBundle;
  /** The result schema of the site (a JSON Schema subset). */
  resultSchema: Record<string, unknown>;
}

/** The result of a judgment run: a one-line summary and the actions of core 4.3. The ledger decides which of them apply. */
export const JudgmentRunResult = z.object({
  summary: z.string(),
  actions: z.array(JudgmentAction),
});
export type JudgmentRunResult = z.output<typeof JudgmentRunResult>;

/**
 * What an engine may choose about a run: the prompt, and optionally the model, the effort and the tools. Everything else
 * (profile, guards, schema, instructions, folder, ids, time limit) is decided by the core when it checks the draft.
 */
export const JudgmentRunDraft = z.object({
  prompt: z.string().min(1),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  tools: z.array(z.string()).optional(),
});
export type JudgmentRunDraft = z.infer<typeof JudgmentRunDraft>;

/** A run the core must launch (`sessions` executes it), or a result the engine already has (rule based and so on). */
export type JudgmentPrepared = { kind: 'run'; runSpec: JudgmentRunDraft } | { kind: 'result'; result: JudgmentRunResult };

export const JudgmentPreparedSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('run'), runSpec: JudgmentRunDraft }),
  z.object({ kind: z.literal('result'), result: JudgmentRunResult }),
]);

export interface JudgmentEngine {
  capabilities: { llm: boolean };
  prepare(input: JudgmentInput): Promise<JudgmentPrepared>;
}

export const JudgmentManifestSchema = z.object({
  slot: z.literal('judgment'),
  apiVersion: z.string(),
  capabilities: z.object({
    /** The engine returns runs (a model does the judging). Without it every answer is a `result`. */
    llm: z.boolean(),
  }),
});

export interface JudgmentPlugin {
  manifest: z.infer<typeof JudgmentManifestSchema>;
  create(ctx: PluginContext): Promise<JudgmentEngine> | JudgmentEngine;
}

export interface JudgmentCatalogEntry {
  id: string;
  llm: boolean;
}

/** Looks up a loaded judgment engine by its plugin id. */
export interface JudgmentLookup {
  get(id: string): JudgmentEngine | undefined;
  list(): JudgmentCatalogEntry[];
}

export type ConsultOutcome = { ok: true; prepared: JudgmentPrepared } | { ok: false; reason: 'engine-failed' | 'timeout' | 'invalid-output'; detail: string };

/**
 * Asks the engine and checks what it answers. It never throws and never writes: a failing, hanging or malformed engine
 * gives a failure for the caller to turn into the code default of the site, and no state changes here.
 * The actions of a `result` are not checked against the site here; the dispatcher's `validateSiteActions` and `settleSite` do that; the ledger checks only the data.
 */
export async function consultJudgment(engine: JudgmentEngine, input: JudgmentInput, opts: { timeoutMs: number }): Promise<ConsultOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), opts.timeoutMs);
  });
  try {
    const answer = await Promise.race([Promise.resolve().then(() => engine.prepare(input)), timeout]);
    if (answer === 'timeout') return { ok: false, reason: 'timeout', detail: `no answer within ${opts.timeoutMs} ms` };
    const parsed = JudgmentPreparedSchema.safeParse(answer);
    if (!parsed.success) return { ok: false, reason: 'invalid-output', detail: parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ') };
    if (parsed.data.kind === 'run' && !engine.capabilities.llm) return { ok: false, reason: 'invalid-output', detail: 'a run from an engine that declares llm: false' };
    return { ok: true, prepared: answer as JudgmentPrepared };
  } catch (e) {
    return { ok: false, reason: 'engine-failed', detail: (e as Error).message };
  } finally {
    clearTimeout(timer);
  }
}
