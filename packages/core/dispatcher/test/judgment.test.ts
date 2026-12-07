import { describe, expect, it } from 'vitest';
import type { JudgmentInput, RunSpec } from '@kimbiseo/contracts';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';
import { estimateTokens, finalizeRunSpec, resolvePersona, runJudgment, siteOps, validateSiteActions } from '../src/index.js';
import type { JudgmentProfile, RunJudgmentDeps, SiteFacts } from '../src/index.js';

// The judgment engine `judgment-llm` loaded through the registry, a scripted execute in place of a provider, and the checks of the core.

const profile: JudgmentProfile = {
  model: 'small-model',
  effort: 'low',
  timeoutSec: 120,
  startBudget: 16_000,
  guards: { hooks: [], allowTools: ['Read'], denyCommands: ['*'], allowModels: ['small-model'] },
};

async function engine(options: Record<string, unknown> = {}) {
  const registry = await createTestRegistry({ plugins: [{ id: 'llm', package: '@kimbiseo/judgment-llm', options }] });
  expect(registry.failures).toEqual([]);
  return registry.judgment.get('llm')!;
}

/** Replies of the scripted provider, one per run; the specs it was given are kept. */
function provider(replies: unknown[]) {
  const specs: RunSpec[] = [];
  let n = 0;
  const execute: RunJudgmentDeps['execute'] = async (spec) => {
    specs.push(spec);
    const r = replies[Math.min(n, replies.length - 1)];
    n += 1;
    if (r instanceof Error) return { ok: false, reason: r.message };
    return { ok: true, output: r };
  };
  return { execute, specs };
}

const facts: SiteFacts = { projects: ['alpha', 'beta'], openTaskIds: ['t1'], entryIds: ['p1'] };

function inboxInput(over: Partial<JudgmentInput['bundle']['entries'][number]> = {}, ctx: Record<string, unknown> = {}): JudgmentInput {
  return {
    site: 'inbox',
    persona: resolvePersona('inbox'),
    bundle: {
      entries: [{ id: 'p1', by: 'user', text: 'please add a retry to the sync job in alpha', at: '2030-01-01T00:00:00.000Z', taskId: null, ...over }],
      context: { projects: ['alpha', 'beta'], openTasks: [{ id: 't1', title: 'fix the login page', project: 'beta', state: 'ready' }], ...ctx },
    },
    resultSchema: { type: 'object' },
  };
}

function deps(e: Awaited<ReturnType<typeof engine>>, p: ReturnType<typeof provider>, over: Partial<RunJudgmentDeps> = {}): RunJudgmentDeps {
  let id = 0;
  return { engine: e, execute: p.execute, profile, newRunId: () => `j${++id}`, sandboxDir: '/sandbox', ...over };
}

const complete = { op: 'create', via: 'p1', title: 'Retry the sync job', project: 'alpha', body: { purpose: 'a failed sync is lost today', successDefinition: 'a failed sync is retried three times', detail: 'add a bounded retry' } };

describe('judgment-llm', () => {
  it('passes the judgment contract suite', async () => {
    const registry = await createTestRegistry({ plugins: [{ id: 'llm', package: '@kimbiseo/judgment-llm' }] });
    const results = await runConformance(registry, 'llm');
    expect(results.filter((r) => r.status !== 'pass')).toEqual([]);
    expect(registry.judgment.list()).toEqual([{ id: 'llm', llm: true }]);
  });

  it('builds the prompt in the fixed order: identity, rules, site prompt, allowed actions, then the input', async () => {
    const p = provider([{ summary: 's', actions: [] }]);
    await runJudgment(deps(await engine(), p), inboxInput(), facts);
    const prompt = p.specs[0]!.prompt;
    const order = ['You are KimBiseo', 'Rules for every answer', 'Site J1', 'Allowed actions at this site: create, route, drop, assign, clarify.', 'Input:', 'sync job'].map((s) => prompt.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(prompt).toContain('"alpha"');
    expect(prompt).toContain('fix the login page');
  });
});

describe('J1: the inbox site', () => {
  it('a reply that asks for work becomes a complete create action with a project from the list', async () => {
    const p = provider([{ summary: 'one task', actions: [complete] }]);
    const out = await runJudgment(deps(await engine(), p), inboxInput(), facts);
    expect(out).toMatchObject({ ok: true, tries: 1 });
    if (!out.ok) return;
    expect(out.result.actions).toEqual([complete]);
    expect(facts.projects).toContain(out.result.actions[0]!.project);
  });

  it('a reply as text in a code fence is read; the run is read-only and carries what the core decided', async () => {
    const p = provider(['```json\n' + JSON.stringify({ summary: 's', actions: [complete] }) + '\n```']);
    const out = await runJudgment(deps(await engine(), p), inboxInput(), facts);
    expect(out.ok).toBe(true);
    expect(p.specs[0]).toMatchObject({ profile: 'judgment', role: 'judgment', instructions: 'none', cwd: '/sandbox', model: 'small-model', timeoutSec: 120, runId: 'j1', startBudget: 16_000, schema: { type: 'object' } });
    expect(p.specs[0]!.resumeSessionId).toBeUndefined();
  });

  it('a sentence with no matching project gets one clarify and no create; the next entry is read together with it', async () => {
    const p = provider([{ summary: 'asks', actions: [{ op: 'clarify', via: 'p1', reply: 'Which project is this for: alpha or beta?' }] }]);
    const first = await runJudgment(deps(await engine(), p), inboxInput({ text: 'add a retry' }), facts);
    expect(first).toMatchObject({ ok: true });
    if (!first.ok) return;
    expect(first.result.actions.map((a) => a.op)).toEqual(['clarify']);

    // The follow-up: the earlier entry (clarifying) travels with the new one, and the model may now create from both.
    const second = provider([{ summary: 'one task', actions: [{ ...complete, via: 'p2' }] }]);
    const out = await runJudgment(
      deps(await engine(), second),
      { ...inboxInput(), bundle: { entries: [{ id: 'p1', by: 'user', text: 'add a retry', at: '2030-01-01T00:00:00.000Z', taskId: null, status: 'clarifying' }, { id: 'p2', by: 'user', text: 'in alpha, to the sync job', at: '2030-01-01T00:01:00.000Z', taskId: null }], context: { projects: ['alpha', 'beta'], openTasks: [] } } },
      { ...facts, entryIds: ['p1', 'p2'] },
    );
    expect(out).toMatchObject({ ok: true });
    expect(second.specs[0]!.prompt).toContain('add a retry');
    expect(second.specs[0]!.prompt).toContain('in alpha, to the sync job');
  });

  it('a sentence that restates an open task becomes a route to that task', async () => {
    const p = provider([{ summary: 'same goal', actions: [{ op: 'route', inboxId: 'p1', taskId: 't1' }] }]);
    const out = await runJudgment(deps(await engine(), p), inboxInput({ text: 'the login page is broken, fix it' }), facts);
    expect(out).toMatchObject({ ok: true });
  });

  it('a create with a project that is not in the list is an invalid reply; the second try is told why and can clarify', async () => {
    const p = provider([{ summary: 'x', actions: [{ ...complete, project: 'gamma' }] }, { summary: 'asks', actions: [{ op: 'clarify', via: 'p1', reply: 'Which project?' }] }]);
    const out = await runJudgment(deps(await engine(), p), inboxInput(), facts);
    expect(out).toMatchObject({ ok: true, tries: 2 });
    expect(p.specs[1]!.prompt).toContain('previousReplyProblems');
    expect(p.specs[1]!.prompt).toContain('project must be one of the project names');
  });

  it('an invalid reply twice falls back to the code default (a failure, the entry stays as it is)', async () => {
    const p = provider(['not json at all', { summary: 'x', actions: [{ ...complete, body: { ...complete.body, purpose: '' } }] }]);
    const out = await runJudgment(deps(await engine(), p), inboxInput(), facts);
    expect(out).toMatchObject({ ok: false, reason: 'invalid-reply', tries: 2 });
    expect(p.specs).toHaveLength(2);
  });

  it('an op outside the site, an unknown entry id, and one entry used twice are all invalid replies', () => {
    const base = { projects: ['alpha'], openTaskIds: ['t1'], entryIds: ['p1'] };
    expect(validateSiteActions('inbox', [{ op: 'hold', taskId: 't1', rev: 1, reason: 'x' }], base)[0]).toContain('op not allowed');
    expect(validateSiteActions('inbox', [{ op: 'drop', inboxId: 'zz', reason: 'x' }], base)[0]).toContain('inboxId must be one of the entry ids');
    expect(validateSiteActions('inbox', [{ op: 'drop', inboxId: 'p1', reason: 'x' }, { op: 'route', inboxId: 'p1', taskId: 't1' }], base).join(';')).toContain('already used');
    expect(validateSiteActions('inbox', [{ op: 'clarify', via: 'p1', reply: 'two\nlines' }], base)[0]).toContain('one short line');
    expect(validateSiteActions('inbox', [], base)).toEqual([]);
  });
});

describe('J2: the thread site', () => {
  const threadInput = (): JudgmentInput => ({
    site: 'thread',
    persona: resolvePersona('thread'),
    bundle: {
      entries: [{ id: 'e9', by: 'user', text: 'yes, go ahead', at: '2030-01-01T00:00:00.000Z', taskId: 't1' }],
      context: { task: { id: 't1', rev: 4, state: 'asking', nextStep: 'waiting for the user' }, questions: [{ askId: 'a1', question: 'Proceed with plan A?', options: ['yes', 'no'] }] },
    },
    resultSchema: {},
  });
  const tfacts: SiteFacts = { projects: [], openTaskIds: ['t1'], entryIds: ['e9'] };

  it('a reply that answers the question becomes an answer action with the entry in via', async () => {
    const act = { op: 'answer', taskId: 't1', rev: 4, askId: 'a1', answer: { choice: 'yes' }, via: 'e9' };
    const out = await runJudgment(deps(await engine(), provider([{ summary: 'answered', actions: [act] }])), threadInput(), tfacts);
    expect(out).toMatchObject({ ok: true });
    if (out.ok) expect(out.result.actions).toEqual([act]);
  });

  it('a reply that only adds information becomes a note', async () => {
    const out = await runJudgment(deps(await engine(), provider([{ summary: 'noted', actions: [{ op: 'note', taskId: 't1', text: 'the user prefers plan A' }] }])), threadInput(), tfacts);
    expect(out).toMatchObject({ ok: true });
  });

  it('an answer without a rev, or for another task, is invalid', () => {
    expect(validateSiteActions('thread', [{ op: 'answer', taskId: 't1', askId: 'a1', answer: {}, via: 'e9' }], tfacts)[0]).toContain('rev must be an integer');
    expect(validateSiteActions('thread', [{ op: 'note', taskId: 't2', text: 'x' }], tfacts)[0]).toContain('taskId must be one of the open task ids');
  });
});

describe('the run spec check', () => {
  const draft = { prompt: 'p' };
  const ctx = { profile, runId: 'r1', cwd: '/sandbox', schema: {} };

  it('writes the decided fields over the draft', () => {
    const r = finalizeRunSpec({ prompt: 'p', model: 'small-model' }, ctx);
    expect(r).toMatchObject({ ok: true, spec: { profile: 'judgment', role: 'judgment', instructions: 'none', cwd: '/sandbox', runId: 'r1', timeoutSec: 120 } });
  });

  it('refuses a model, a tool or an effort outside the profile, and the run is never started', async () => {
    expect(finalizeRunSpec({ ...draft, model: 'big-model' }, ctx)).toMatchObject({ ok: false, field: 'model' });
    expect(finalizeRunSpec({ ...draft, tools: ['Bash'] }, ctx)).toMatchObject({ ok: false, field: 'tools' });
    expect(finalizeRunSpec({ ...draft, effort: 'max' }, ctx)).toMatchObject({ ok: false, field: 'effort' });
    expect(finalizeRunSpec({ ...draft, tools: ['Read'] }, ctx)).toMatchObject({ ok: true });
    const p = provider([{ summary: 'x', actions: [] }]);
    const out = await runJudgment(deps(await engine({ model: 'big-model' }), p), inboxInput(), facts);
    expect(out).toMatchObject({ ok: false, reason: 'runspec-rejected', field: 'model', tries: 1 });
    expect(p.specs).toEqual([]);
  });

  it('an empty allow list allows only the profile model and no tool', () => {
    const open = { ...ctx, profile: { ...profile, guards: { ...profile.guards, allowModels: [], allowTools: [] } } };
    expect(finalizeRunSpec({ ...draft, model: 'small-model' }, open)).toMatchObject({ ok: true });
    expect(finalizeRunSpec({ ...draft, model: 'other' }, open)).toMatchObject({ ok: false });
    expect(finalizeRunSpec({ ...draft, tools: ['Read'] }, open)).toMatchObject({ ok: false });
  });
});

describe('failures leave the entry as it is', () => {
  it('a failing provider is not retried, and an engine that fails or is silent is a failure', async () => {
    const p = provider([new Error('provider unreachable')]);
    expect(await runJudgment(deps(await engine(), p), inboxInput(), facts)).toMatchObject({ ok: false, reason: 'run-failed', tries: 1 });
    expect(p.specs).toHaveLength(1);
    const failing = { capabilities: { llm: false }, prepare: async () => Promise.reject(new Error('boom')) };
    expect(await runJudgment(deps(failing, p), inboxInput(), facts)).toMatchObject({ ok: false, reason: 'engine-failed', tries: 1 });
    const silent = { capabilities: { llm: false }, prepare: () => new Promise<never>(() => undefined) };
    expect(await runJudgment(deps(silent, p, { prepareTimeoutMs: 30 }), inboxInput(), facts)).toMatchObject({ ok: false, reason: 'timeout' });
  });
});

describe('the persona and the start context budget', () => {
  it('identity and rules stay within 2K tokens and each site prompt within 1K', () => {
    for (const site of ['inbox', 'thread'] as const) {
      const persona = resolvePersona(site);
      expect(estimateTokens(persona.identity + persona.rules)).toBeLessThanOrEqual(2000);
      expect(estimateTokens(persona.sitePrompt)).toBeLessThanOrEqual(1000);
    }
  });

  it('the settings change the display name and the tone; the allowed ops are the ones of sites.json', () => {
    const persona = resolvePersona('inbox', { name: 'Maru', tone: 'warm and brief', appended: ['Always answer in Korean.'] });
    expect(persona.name).toBe('Maru');
    expect(persona.identity).toContain('You are Maru');
    expect(persona.identity).toContain('warm and brief');
    expect(persona.appended).toEqual(['Always answer in Korean.']);
    expect(persona.allowedOps).toEqual(siteOps('inbox'));
    expect(siteOps('thread')).toEqual(['answer', 'promote', 'demote', 'hold', 'close', 'note']);
  });

  it('a full prompt (30 projects, 60 open tasks, a batch of 5 entries) is within the start budget of the judgment profile', async () => {
    const projects = Array.from({ length: 30 }, (_, i) => `project-${i}`);
    const openTasks = Array.from({ length: 60 }, (_, i) => ({ id: `task-${i}`, title: `open task number ${i} with a title of usual length`, project: projects[i % 30], state: 'ready' }));
    const entries = Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, by: 'user', text: 'a sentence of ordinary length that asks for some work to be done in a project', at: '2030-01-01T00:00:00.000Z', taskId: null }));
    const input: JudgmentInput = { site: 'inbox', persona: resolvePersona('inbox'), bundle: { entries, context: { projects, openTasks } }, resultSchema: {} };
    const p = provider([{ summary: 's', actions: [] }]);
    await runJudgment(deps(await engine(), p), input, { projects, openTaskIds: openTasks.map((t) => t.id), entryIds: entries.map((e) => e.id) });
    const tokens = estimateTokens(p.specs[0]!.prompt);
    expect(tokens).toBeLessThanOrEqual(profile.startBudget!);
  });
});
