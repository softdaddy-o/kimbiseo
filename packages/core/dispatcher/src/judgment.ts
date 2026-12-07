import { JudgmentRunResult, consultJudgment, judgmentSiteOps } from '@kimbiseo/contracts';
import type { ledgerContract } from '@kimbiseo/contracts';
import type { ContractClient, Guards, JudgmentEngine, JudgmentInput, JudgmentRunDraft, JudgmentSiteName, RecentExchange, RunSpec } from '@kimbiseo/contracts';
import { estimateTokens } from './persona.js';

// ---- Asking a judgment engine at a site and checking what comes back (core-extensions 4.17.3) -----------------------

/** The `judgment` profile, as far as this code needs it. */
export interface JudgmentProfile {
  model: string;
  effort?: string;
  timeoutSec: number;
  guards: Guards;
  startBudget?: number;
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
}

const text = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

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
    const rev = (): void => {
      if (!Number.isInteger(a.rev)) bad('rev must be an integer');
    };
    switch (a.op) {
      case 'create':
        entry('via');
        need('title');
        if (typeof a.body !== 'object' || a.body === null || Array.isArray(a.body)) bad('body must be an object with purpose, successDefinition and detail');
        else for (const k of ['purpose', 'successDefinition', 'detail']) if (!text((a.body as Record<string, unknown>)[k])) bad(`body.${k} is required`);
        if (!text(a.project) || !facts.projects.includes(a.project)) bad('project must be one of the project names');
        sentence();
        if (a.tier !== undefined && a.tier !== 'small' && a.tier !== 'large') bad('tier must be small or large');
        break;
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
        rev();
        if (!text(a.askId) || !(facts.openAskIds ?? []).includes(a.askId)) bad('askId must be one of the open question ids');
        if (typeof a.answer !== 'object' || a.answer === null || Array.isArray(a.answer)) bad('answer must be an object');
        entry('via');
        break;
      case 'note':
        task('taskId');
        need('text');
        break;
      case 'promote':
      case 'demote':
      case 'hold':
        task('taskId');
        rev();
        need('reason');
        break;
      case 'close':
        task('taskId');
        rev();
        need('evidence');
        break;
      default:
        bad('site not supported here');
    }
  });
  return problems;
}

export interface RecentBounds {
  /** The most exchanges to keep (the newest). Default 12. */
  maxItems?: number;
  /** The most tokens (estimated) the window may take. Default 2000. */
  maxTokens?: number;
  /** A long text is cut to this many characters. Default 400. */
  maxChars?: number;
}

/**
 * The recent conversation window of an author, bounded by count and by tokens, oldest first. The newest exchanges are kept; a long
 * text is cut with an ellipsis. Pure: the exchanges are read from the ledger records by the caller and nothing is stored here.
 */
export function boundRecent(exchanges: RecentExchange[], bounds: RecentBounds = {}): RecentExchange[] {
  const maxItems = bounds.maxItems ?? 12;
  const maxTokens = bounds.maxTokens ?? 2000;
  const maxChars = bounds.maxChars ?? 400;
  const cut = (t: string | null): string | null => (t !== null && t.length > maxChars ? `${t.slice(0, maxChars - 1)}…` : t);
  const kept: RecentExchange[] = [];
  let tokens = 0;
  const ordered = [...exchanges].sort((x, y) => x.at.localeCompare(y.at));
  for (const e of ordered.slice(-maxItems).reverse()) {
    const trimmed: RecentExchange = { ...e, text: cut(e.text) as string, assistant: cut(e.assistant) };
    const cost = estimateTokens(JSON.stringify(trimmed));
    if (kept.length > 0 && tokens + cost > maxTokens) break;
    tokens += cost;
    kept.push(trimmed);
  }
  return kept.reverse();
}

/**
 * The recent conversation window of an author for J1: the answered entries of the author on the channel, read from the ledger
 * (`recentExchanges`, nothing is copied) and bounded by `boundRecent`. Fail-open: when the ledger cannot answer the window is empty and
 * the judgment goes on without it.
 */
export async function recentFor(ledger: Pick<ContractClient<typeof ledgerContract>, 'recentExchanges'>, by: string, channel: string, bounds: RecentBounds = {}): Promise<RecentExchange[]> {
  try {
    return boundRecent(await ledger.recentExchanges({ by, channel, limit: Math.min(50, bounds.maxItems ?? 12) }), bounds);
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
    const c = await consultJudgment(deps.engine, asked, { timeoutMs: deps.prepareTimeoutMs ?? 30_000 });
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
