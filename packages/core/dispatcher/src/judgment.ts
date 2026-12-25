import { AskBriefInput, JudgmentRunResult, Spec, briefFlaws, flawText, consultJudgment, unsearched, judgmentSiteOps } from '@kimbiseo/contracts';
import type { ledgerContract } from '@kimbiseo/contracts';
import type { BriefAsk, BriefWords, ContractClient, Guards, SearchedThread, JudgmentCharge, JudgmentEngine, JudgmentInput, JudgmentRead, JudgmentRunDraft, JudgmentSiteName, ProfileContext, RecentExchange, RunSpec } from '@kimbiseo/contracts';
import { findingProblems } from './audit.js';
import type { AuditScope } from './audit.js';
import { estimateTokens } from './persona.js';

// ---- Asking a judgment engine at a site and checking what comes back (core-extensions 4.17.3) -----------------------

/** The `judgment` profile, as far as this code needs it. */
export interface JudgmentProfile {
  model: string;
  effort?: string;
  timeoutSec: number;
  guards: Guards;
  startBudget?: number;
  /** What the run may use (tools, skills, mcp): a judgment reads words written by others, so it must get no more than its profile says. */
  context?: ProfileContext;
}

export interface FinalizeContext {
  profile: JudgmentProfile;
  runId: string;
  /** A read-only sandbox folder. */
  cwd: string;
  /** The result schema of the site. */
  schema: Record<string, unknown>;
}

export type FinalizeOutcome = { ok: true; spec: RunSpec } | { ok: false; field: 'model' | 'tools' | 'effort'; detail: string };

/**
 * The runSpec check (4.17.3): what the core decides is written over the engine's draft, and what the engine may choose
 * (model, tools) must be inside the profile's guards, so an engine can never gain more authority than the built-in persona.
 * An empty allow list allows only the profile's own model and no tool.
 */
export function finalizeRunSpec(draft: JudgmentRunDraft, ctx: FinalizeContext): FinalizeOutcome {
  const { profile } = ctx;
  const model = draft.model ?? profile.model;
  const models = profile.guards.allowModels.length > 0 ? profile.guards.allowModels : [profile.model];
  if (!models.includes(model)) return { ok: false, field: 'model', detail: `model ${model} is not allowed for the judgment profile` };
  for (const t of draft.tools ?? []) {
    if (!profile.guards.allowTools.includes(t)) return { ok: false, field: 'tools', detail: `tool ${t} is not allowed for the judgment profile` };
  }
  if (draft.effort !== undefined && draft.effort !== profile.effort) return { ok: false, field: 'effort', detail: `effort ${draft.effort} differs from the judgment profile` };
  return {
    ok: true,
    spec: {
      prompt: draft.prompt,
      cwd: ctx.cwd,
      model,
      profile: 'judgment',
      guards: profile.guards,
      timeoutSec: profile.timeoutSec,
      runId: ctx.runId,
      ...(profile.effort !== undefined ? { effort: profile.effort } : {}),
      role: 'judgment',
      instructions: 'none',
      schema: ctx.schema,
      ...(profile.startBudget !== undefined ? { startBudget: profile.startBudget } : {}),
      ...(profile.context ? { context: profile.context } : {}),
    },
  };
}

/** What the code knows about the world the actions refer to. */
export interface SiteFacts {
  /** The names of the projects that exist. */
  projects: string[];
  /** The ids of the open tasks (at the thread site: the one task of the thread). */
  openTaskIds: string[];
  /** The ids of the entries of the batch. */
  entryIds: string[];
  /** The ids of the open questions the code gave (thread site). An `answer` may name only one of them. */
  openAskIds?: string[];
  /** The ids of the open judgment waits the code gave (wait site J3). A `resolve-judgment` may name only one of them, once. */
  openWaitIds?: string[];
  /** The wait holds the owner's answer in own words (wait site J3): only then may the run hold or close the task. */
  ownerWords?: boolean;
  /** The question a `brief` run reads for (J5), with the threads the code gave it: an answer without them is refused. */
  briefFor?: { askId: string; ask: BriefAsk; searched: SearchedThread[]; source: string | null; pages: string[]; words: BriefWords };
  /** The checks and the subjects an audit run may name. */
  audit?: AuditScope;
  /** The ids of the milestones of the projects (J1 `create` may name one). */
  milestones?: string[];
  /** The owners a `spec` site run may draft or split, with the `specRev` the code gave and whether the owner used its questions (J4). */
  specOwners?: Array<{ ownerKind: 'task' | 'milestone'; ownerId: string; specRev: number; splitRequested: boolean; ownerWords?: boolean }>;
}

const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/**
 * The first problems of a specification the model wrote, in the words of the schema (`spec.check: expected object`), or none. The ledger refuses the same spec with the reason `spec-invalid` only, which the
 * model never sees; checking here makes it a retry with the field named, so an answer that cannot be applied is corrected in the same run and does not use up the attempts of the entry.
 */
function specProblems(spec: unknown): string[] {
  const parsed = Spec.safeParse(spec);
  return parsed.success ? [] : parsed.error.issues.slice(0, 3).map((i) => `spec${i.path.length > 0 ? `.${i.path.join('.')}` : ''}: ${i.message}`);
}

/**
 * Checks the actions of a J1 or J2 answer before they go to the ledger: the op is in the site's set, the fields are complete,
 * and every id and project is one the code gave. The ledger checks again; this makes a bad answer a retry instead of a refusal.
 * Returns the problems, empty when the answer is good.
 */
export function validateSiteActions(site: JudgmentSiteName, actions: Array<Record<string, unknown> & { op: string }>, facts: SiteFacts): string[] {
  const problems: string[] = [];
  const allowed = judgmentSiteOps(site);
  const used = new Set<string>();
  actions.forEach((a, i) => {
    const at = `action ${i} (${a.op})`;
    const bad = (why: string): void => void problems.push(`${at}: ${why}`);
    if (!allowed.includes(a.op)) return bad(`op not allowed at site ${site}`);
    const sentence = (): void => {
      if (a.reply === undefined || a.reply === '') return;
      if (!text(a.reply) || /[\r\n]/.test(a.reply) || a.reply.length > 300) bad('reply must be one short line');
    };
    const entry = (key: string): void => {
      const v = a[key];
      if (!text(v) || !facts.entryIds.includes(v)) return bad(`${key} must be one of the entry ids`);
      if (['create', 'clarify', 'route', 'drop'].includes(a.op)) {
        if (used.has(v)) return bad(`entry ${v} is already used by another action`);
        used.add(v);
      }
    };
    const task = (key: string): void => {
      const v = a[key];
      if (!text(v) || !facts.openTaskIds.includes(v)) bad(`${key} must be one of the open task ids`);
    };
    const need = (...keys: string[]): void => {
      for (const k of keys) if (!text(a[k])) bad(`${k} is required`);
    };
    switch (a.op) {
      case 'create':
        entry('via');
        need('title');
        if (a.body !== undefined && (typeof a.body !== 'object' || a.body === null || Array.isArray(a.body))) bad('body must be an object');
        if (!text(a.project) || !facts.projects.includes(a.project)) bad('project must be one of the project names');
        sentence();
        if (a.tier !== undefined && a.tier !== 'small' && a.tier !== 'large') bad('tier must be small or large');
        // Specification (core-schema 5.3b). A request that only reads or asks needs the title and the project (micro). One that belongs to a
        // milestone gives a goal (a task is micro or light, SP1e: the result specification lives on the milestone).
        {
          const spec = a.spec;
          const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
          if (spec !== undefined && spec !== null && !isObj(spec)) bad('spec must be an object');
          else if (isObj(spec)) for (const p of specProblems(spec)) bad(p);
          const milestone = a.milestone ?? null;
          if (milestone !== null && (!text(milestone) || (facts.milestones !== undefined && !facts.milestones.includes(milestone)))) bad('milestone must be one of the milestone ids');
          if (milestone !== null && !(isObj(spec) && text(spec.goal))) bad('spec.goal is required for a task of a milestone');
          if (a.kind !== undefined && !text(a.kind)) bad('kind must be a non-empty string');
          if (a.recommend !== undefined && !isObj(a.recommend)) bad('recommend must be an object of path to value');
        }
        break;
      case 'draft': {
        const o = (facts.specOwners ?? []).find((x) => x.ownerKind === a.ownerKind && x.ownerId === a.ownerId);
        if (!o) return bad('owner must be one of the specification drafts the code gave');
        if (a.expectSpecRev !== o.specRev) bad(`expectSpecRev must be ${o.specRev}`);
        if (typeof a.spec !== 'object' || a.spec === null || Array.isArray(a.spec)) bad('spec must be an object');
        else for (const p of specProblems(a.spec)) bad(p);
        if (a.recommend !== undefined && (typeof a.recommend !== 'object' || a.recommend === null || Array.isArray(a.recommend))) bad('recommend must be an object of path to value');
        const key = `${String(a.ownerKind)}:${String(a.ownerId)}`;
        if (used.has(key)) return bad(`owner ${key} is already used by another action`);
        used.add(key);
        break;
      }
      case 'propose-split': {
        const o = (facts.specOwners ?? []).find((x) => x.ownerKind === a.ownerKind && x.ownerId === a.ownerId);
        if (!o || !o.splitRequested) return bad('owner must be one that used its questions and is to be split');
        need('reason');
        if (!Array.isArray(a.parts) || a.parts.length < 2 || a.parts.length > 8) bad('parts must be 2 to 8 items');
        else for (const p of a.parts as unknown[]) if (typeof p !== 'object' || p === null || !text((p as Record<string, unknown>).title) || !text((p as Record<string, unknown>).goal)) bad('each part needs a title and a goal');
        break;
      }
      case 'clarify':
        entry('via');
        if (!text(a.reply) || /[\r\n]/.test(a.reply) || a.reply.length > 300) bad('reply must be one short line');
        break;
      case 'route':
        entry('inboxId');
        task('taskId');
        sentence();
        break;
      case 'drop':
        entry('inboxId');
        need('reason');
        sentence();
        break;
      case 'assign':
        entry('via');
        need('tracker', 'externalId');
        break;
      case 'answer':
        task('taskId');
        if (!text(a.askId) || !(facts.openAskIds ?? []).includes(a.askId)) bad('askId must be one of the open question ids');
        if (typeof a.answer !== 'object' || a.answer === null || Array.isArray(a.answer)) bad('answer must be an object');
        entry('via');
        break;
      case 'note':
        task('taskId');
        need('text');
        break;
      case 'resolve-judgment': {
        if (!text(a.waitId) || !(facts.openWaitIds ?? []).includes(a.waitId)) return bad('waitId must be one of the open wait ids');
        if (used.has(`wait:${a.waitId}`)) return bad('the wait is already decided by another action');
        used.add(`wait:${a.waitId}`);
        if (a.verdict !== 'met' && a.verdict !== 'extend' && a.verdict !== 'escalate') bad('verdict must be met, extend or escalate');
        if (a.until !== undefined && a.until !== null && (!text(a.until) || !Number.isFinite(Date.parse(a.until)))) bad('until must be a time (ISO 8601) or left out');
        if (a.verdict !== 'extend' && a.until !== undefined && a.until !== null) bad('until is only for extend');
        break;
      }
      case 'brief': {
        const q = facts.briefFor;
        if (!q || a.askId !== q.askId) return bad('askId must be the question the code gave');
        if (used.has(q.askId)) return bad('the question already has a brief from another action');
        used.add(q.askId);
        const parsed = AskBriefInput.safeParse(a.brief);
        if (!parsed.success) return void parsed.error.issues.slice(0, 5).forEach((i) => bad(`brief.${i.path.join('.')}: ${i.message}`));
        const missed = unsearched(parsed.data.searched, q.searched);
        if (missed.length > 0) bad(`brief.searched must hold every entry of \`searched\` as given; missing: ${missed.slice(0, 5).join(', ')}`);
        if ((parsed.data.source ?? null) !== q.source) bad('brief.source must be `source` as given');
        for (const f of briefFlaws(q.ask, parsed.data, q.words)) bad(`brief: ${flawText(f, q.ask)}`);
        if (parsed.data.state === 'ready') for (const c of parsed.data.checks) if (c.page && !q.pages.includes(c.page.url)) bad(`brief.checks: ${c.page.url} is not one of \`pages\``);
        break;
      }
      case 'finding': {
        if (!facts.audit) return bad('no facts were given for the audit');
        for (const p of findingProblems(a, facts.audit)) bad(p);
        const key = JSON.stringify([a.check, a.subject]);
        if (used.has(key)) return bad('this check already names this subject');
        used.add(key);
        break;
      }
      case 'promote':
      case 'demote':
      case 'hold':
        task('taskId');
        need('reason');
        break;
      case 'close':
        task('taskId');
        need('evidence');
        break;
      default:
        bad('site not supported here');
    }
  });
  if (site === 'wait') {
    const stops = actions.filter((a) => a.op === 'hold' || a.op === 'close').length;
    if (stops > 0 && facts.ownerWords !== true) problems.push('hold and close are only for a wait that holds the words of the owner');
    else if (stops > 0 && actions.length > 1) problems.push('give exactly one action');
  }
  if (site === 'brief' && actions.length !== 1) problems.push('give exactly one `brief` action');
  // The owner answered in own words: an empty reply would leave the answer unread.
  if (site === 'spec' && (facts.specOwners ?? []).some((o) => o.ownerWords) && actions.length === 0) problems.push('the owner answered in own words: a draft is required');
  return problems;
}

/** How many recent exchanges J1 reads when the settings say nothing. */
export const DEFAULT_RECENT_COUNT = 12;

/** The number of recent exchanges from the settings (`persona.json`, `recentCount`): a whole number from 0 (none) to 50, the default when it is not set. */
export function recentCountOf(settings: { recentCount?: number } = {}): number {
  const n = settings.recentCount;
  return typeof n === 'number' && Number.isInteger(n) ? Math.min(50, Math.max(0, n)) : DEFAULT_RECENT_COUNT;
}

/**
 * The recent conversation window of an author for J1: the newest `count` answered entries of the author on the channel, oldest first,
 * read from the ledger (`recentExchanges`, nothing is copied) and passed on as they are. The only size guard is the start budget of the
 * whole prompt. Fail-open: when the ledger cannot answer the window is empty and the judgment goes on without it.
 */
export async function recentFor(ledger: Pick<ContractClient<typeof ledgerContract>, 'recentExchanges'>, by: string, channel: string, count: number = DEFAULT_RECENT_COUNT): Promise<RecentExchange[]> {
  if (count <= 0) return [];
  try {
    return await ledger.recentExchanges({ by, channel, limit: Math.min(50, count) });
  } catch {
    return [];
  }
}

export interface RunJudgmentDeps {
  engine: JudgmentEngine;
  /** Runs the checked spec through a provider and returns what the run answered (an object, or the text of one). */
  execute(spec: RunSpec): Promise<{ ok: true; output: unknown } | { ok: false; reason: string }>;
  profile: JudgmentProfile;
  newRunId(): string;
  sandboxDir: string;
  /** How long the engine may take to prepare. Default 30 s. */
  prepareTimeoutMs?: number;
  /** Tries for an invalid reply (a bad shape, a bad id, an op outside the site). Default 2. */
  maxTries?: number;
}

export type JudgmentOutcome =
  | { ok: true; result: JudgmentRunResult; tries: number }
  | { ok: false; reason: 'engine-failed' | 'timeout' | 'invalid-output' | 'runspec-rejected' | 'run-failed' | 'invalid-reply'; detail: string; field?: string; tries: number };

function parseOutput(output: unknown): unknown {
  if (typeof output !== 'string') return output;
  const body = output.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  return JSON.parse(body);
}

/**
 * One judgment at a site: ask the engine, check its run, run it, check the reply, and try once more when the reply is invalid
 * (the second try is told what was wrong). It writes nothing. A failure (engine, run, rejected spec, still invalid after the
 * last try) is returned for the caller to turn into the code default of the site: the entry stays as it is.
 */
export async function runJudgment(deps: RunJudgmentDeps, input: JudgmentInput, facts: SiteFacts): Promise<JudgmentOutcome> {
  const maxTries = deps.maxTries ?? 2;
  let lastProblem = '';
  for (let tries = 1; tries <= maxTries; tries++) {
    const asked: JudgmentInput = tries === 1 ? input : { ...input, bundle: { ...input.bundle, context: { ...input.bundle.context, previousReplyProblems: lastProblem } } };
    let c = await consultJudgment(deps.engine, asked, { timeoutMs: deps.prepareTimeoutMs ?? 30_000 });
    // The one size rule: when the prompt is over the start budget, the oldest exchanges of `recent` go first until it fits.
    // Nothing else is cut; with no exchange left the prompt goes as it is.
    const budget = deps.profile.startBudget;
    let recent = Array.isArray(asked.bundle.context.recent) ? (asked.bundle.context.recent as unknown[]) : [];
    while (budget !== undefined && c.ok && c.prepared.kind === 'run' && estimateTokens(c.prepared.runSpec.prompt) > budget && recent.length > 0) {
      recent = recent.slice(1);
      c = await consultJudgment(deps.engine, { ...asked, bundle: { ...asked.bundle, context: { ...asked.bundle.context, recent } } }, { timeoutMs: deps.prepareTimeoutMs ?? 30_000 });
    }
    if (!c.ok) return { ok: false, reason: c.reason, detail: c.detail, tries };
    let candidate: unknown;
    if (c.prepared.kind === 'run') {
      const fin = finalizeRunSpec(c.prepared.runSpec, { profile: deps.profile, runId: deps.newRunId(), cwd: deps.sandboxDir, schema: input.resultSchema });
      if (!fin.ok) return { ok: false, reason: 'runspec-rejected', detail: fin.detail, field: fin.field, tries };
      const ran = await deps.execute(fin.spec);
      if (!ran.ok) return { ok: false, reason: 'run-failed', detail: ran.reason, tries };
      try {
        candidate = parseOutput(ran.output);
      } catch {
        lastProblem = 'the reply is not JSON';
        continue;
      }
    } else {
      candidate = c.prepared.result;
    }
    const parsed = JudgmentRunResult.safeParse(candidate);
    if (!parsed.success) {
      lastProblem = parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ');
      continue;
    }
    const problems = validateSiteActions(input.site, parsed.data.actions as Array<Record<string, unknown> & { op: string }>, facts);
    if (problems.length > 0) {
      lastProblem = problems.join('; ');
      continue;
    }
    return { ok: true, result: parsed.data, tries };
  }
  return { ok: false, reason: 'invalid-reply', detail: lastProblem, tries: maxTries };
}

export interface SettleSiteRequest {
  commandId: string;
  /** The key of the entry (`inbox:<id>`, `thread:<seq>`, `wait:<waitId>:<queueSeq>`, `spec:...`). */
  key: string;
  site: 'inbox' | 'thread' | 'wait' | 'spec' | 'brief';
  read?: JudgmentRead | null;
  tries?: number;
  limits: { attempts: number; runFailures: number };
  end: { kind: 'reply'; summary?: string; actions: Array<Record<string, unknown> & { op: string }> } | { kind: 'failed'; reason: string; detail?: string; charge: JudgmentCharge | null };
}

/**
 * The one place where the end of a judgment run reaches the ledger. The site policy is given here and only here: the ledger refuses an op outside `allowed` as `op-not-allowed`.
 * Everything else (did the task change, what applies, what the entry is charged, is it handled, the trace) is decided and written by `ledger.settleJudgment` in one transaction.
 */
export function settleSite(ledger: Pick<ContractClient<typeof ledgerContract>, 'settleJudgment'>, { end, ...req }: SettleSiteRequest) {
  return ledger.settleJudgment({ ...req, end: end.kind === 'reply' ? { ...end, allowed: [...judgmentSiteOps(req.site)] } : end } as never);
}
