import { describe, expect, it } from 'vitest';
import { ArtifactKindOfSpec, CheckKind, ExceptionAction, ExceptionKind, Spec, judgmentSiteOps, specGate } from '@kimbiseo/contracts';
import type { JudgmentInput, RecentExchange, RunSpec } from '@kimbiseo/contracts';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';
import { DEFAULT_RECENT_COUNT, MILESTONES_TOTAL, estimateTokens, finalizeRunSpec, recentCountOf, recentFor, resolvePersona, runJudgment, validateSiteActions } from '../src/index.js';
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
    expect(prompt).toContain('Tone: conclusion first, short declarative sentences, plain words.');
    const order = ['You are KimBiseo', 'Rules for every answer', 'Site J1', 'Allowed actions at this site: create, route, drop, assign, clarify.', 'The key of the action name is "op"', 'Input:', 'sync job'].map((s) => prompt.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(prompt).toContain('"alpha"');
  });

  it('the appended instructions come after the common rules and before the site prompt', async () => {
    const p = provider([{ summary: 's', actions: [] }]);
    const input = { ...inboxInput(), persona: resolvePersona('inbox', { appended: ['APPENDED-ONE', 'APPENDED-TWO'] }) };
    await runJudgment(deps(await engine(), p), input, facts);
    const prompt = p.specs[0]!.prompt;
    const at = ['Rules for every answer', 'APPENDED-ONE', 'APPENDED-TWO', 'Site J1', 'Input:'].map((s) => prompt.indexOf(s));
    expect(at.every((i) => i >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(prompt).toContain('fix the login page');
  });

  it('persona layers reach the prompt: the name and tone from settings, and a pack site prompt in place of the built-in one', async () => {
    const p = provider([{ summary: 's', actions: [] }]);
    const persona = resolvePersona('inbox', { name: 'Jeeves', tone: 'formal and brief', sitePrompts: { inbox: 'PACK SITE PROMPT FOR THE INBOX' } });
    await runJudgment(deps(await engine(), p), { ...inboxInput(), persona }, facts);
    const prompt = p.specs[0]!.prompt;
    expect(prompt).toContain('You are Jeeves');
    expect(prompt).not.toContain('You are KimBiseo');
    expect(prompt).toContain('Tone: formal and brief.');
    expect(prompt).not.toContain('conclusion first');
    expect(prompt).toContain('PACK SITE PROMPT FOR THE INBOX');
    expect(prompt).not.toContain('Site J1');
    // The rules and the allowed actions stay the core's.
    expect(prompt).toContain('Rules for every answer');
    expect(prompt).toContain('Allowed actions at this site: create, route, drop, assign, clarify.');
    // A thread prompt from a pack does not touch the inbox site.
    expect(resolvePersona('thread', { sitePrompts: { inbox: 'x' } }).sitePrompt).not.toBe('x');
  });

  it('the start context of a judgment run with the built-in persona stays within the judgment start budget (16K, measured)', async () => {
    for (const site of ['inbox', 'thread'] as const) {
      const persona = resolvePersona(site);
      const fixed = estimateTokens([persona.identity, persona.rules, persona.sitePrompt].join('\n'));
      // core-extensions 4.17.3: identity and rules at most 2K, a site prompt at most 1K.
      expect(estimateTokens(persona.identity + persona.rules), site).toBeLessThanOrEqual(2_000);
      expect(estimateTokens(persona.sitePrompt), site).toBeLessThanOrEqual(1_000);
      expect(fixed, site).toBeLessThan(16_000);
    }
    const p = provider([{ summary: 's', actions: [] }]);
    await runJudgment(deps(await engine(), p), inboxInput(), facts);
    expect(estimateTokens(p.specs[0]!.prompt)).toBeLessThanOrEqual(profile.startBudget as number);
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
    const p = provider(['not json at all', { summary: 'x', actions: [{ ...complete, title: '' }] }]);
    const out = await runJudgment(deps(await engine(), p), inboxInput(), facts);
    expect(out).toMatchObject({ ok: false, reason: 'invalid-reply', tries: 2 });
    expect(p.specs).toHaveLength(2);
  });

  it('a specification the ledger would refuse is an invalid reply with the field named, so the model corrects it in the same run', () => {
    const base = { projects: ['alpha'], openTaskIds: [], entryIds: ['p1'], milestones: ['alpha/M1'] };
    const create = (spec: Record<string, unknown>) => ({ op: 'create', via: 'p1', title: 'x', project: 'alpha', milestone: 'alpha/M1', spec });
    // the case that stopped a real entry: `check` written as a sentence, not as an object with a kind
    const bad = validateSiteActions('inbox', [create({ goal: 'g', check: 'looked at in a browser' })], base);
    expect(bad.join(';')).toContain('spec.check');
    expect(validateSiteActions('inbox', [create({ goal: 'g', check: { kind: 'file', path: 'out.txt' } })], base)).toEqual([]);
    expect(validateSiteActions('inbox', [create({ goal: 'g' })], base)).toEqual([]);
    const draft = validateSiteActions('spec', [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 0, spec: { goal: 'g', check: 'text' } }], { ...base, specOwners: [{ ownerKind: 'milestone', ownerId: 'm1', specRev: 0, splitRequested: false }] });
    expect(draft.join(';')).toContain('spec.check');
  });

  it('an op outside the site, an unknown entry id, and one entry used twice are all invalid replies', () => {
    const base = { projects: ['alpha'], openTaskIds: ['t1'], entryIds: ['p1'] };
    expect(validateSiteActions('inbox', [{ op: 'hold', taskId: 't1', rev: 1, reason: 'x' }], base)[0]).toContain('op not allowed');
    expect(validateSiteActions('inbox', [{ op: 'drop', inboxId: 'zz', reason: 'x' }], base)[0]).toContain('inboxId must be one of the entry ids');
    expect(validateSiteActions('inbox', [{ op: 'drop', inboxId: 'p1', reason: 'x' }, { op: 'route', inboxId: 'p1', taskId: 't1' }], base).join(';')).toContain('already used');
    expect(validateSiteActions('inbox', [{ op: 'clarify', via: 'p1', reply: 'two\nlines' }], base)[0]).toContain('one short line');
    expect(validateSiteActions('inbox', [], base)).toEqual([]);
  });

  it('the optional reply of create, route and drop is one short line; a long or multi-line one is an invalid reply', () => {
    const base = { projects: ['alpha'], openTaskIds: ['t1'], entryIds: ['p1', 'p2', 'p3'] };
    const mk = (reply: unknown) => [
      { ...complete, via: 'p1', reply },
      { op: 'route', inboxId: 'p2', taskId: 't1', reply },
      { op: 'drop', inboxId: 'p3', reason: 'a report', reply },
    ];
    expect(validateSiteActions('inbox', mk('Shall I add a retry?'), base)).toEqual([]);
    expect(validateSiteActions('inbox', mk(''), base)).toEqual([]);
    expect(validateSiteActions('inbox', mk('two\nlines'), base).filter((p) => p.includes('one short line'))).toHaveLength(3);
    expect(validateSiteActions('inbox', mk('x'.repeat(301)), base).filter((p) => p.includes('one short line'))).toHaveLength(3);
    expect(validateSiteActions('inbox', mk(42), base).filter((p) => p.includes('one short line'))).toHaveLength(3);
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
  const tfacts: SiteFacts = { projects: [], openTaskIds: ['t1'], entryIds: ['e9'], openAskIds: ['a1'] };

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

  it('an answer that names a question id the code did not give is an invalid reply; the second try is told, and can answer the real question', async () => {
    const invented = { op: 'answer', taskId: 't1', rev: 4, askId: 'a99', answer: { choice: 'yes' }, via: 'e9' };
    const real = { ...invented, askId: 'a1' };
    const p = provider([{ summary: 'x', actions: [invented] }, { summary: 'answered', actions: [real] }]);
    const out = await runJudgment(deps(await engine(), p), threadInput(), tfacts);
    expect(out).toMatchObject({ ok: true, tries: 2 });
    expect(p.specs[1]!.prompt).toContain('askId must be one of the open question ids');
    if (out.ok) expect(out.result.actions).toEqual([real]);
    const never = provider([{ summary: 'x', actions: [invented] }]);
    expect(await runJudgment(deps(await engine(), never), threadInput(), tfacts)).toMatchObject({ ok: false, reason: 'invalid-reply' });
    expect(validateSiteActions('thread', [real], { ...tfacts, openAskIds: undefined })[0]).toContain('askId must be one of the open question ids');
  });

  it('an answer needs no revision (code keeps the one it handed out); one for another task is invalid', () => {
    expect(validateSiteActions('thread', [{ op: 'answer', taskId: 't1', askId: 'a1', answer: {}, via: 'e9' }], tfacts)).toEqual([]);
    expect(validateSiteActions('thread', [{ op: 'note', taskId: 't2', text: 'x' }], tfacts)[0]).toContain('taskId must be one of the open task ids');
  });
});

describe('the run spec check', () => {
  const draft = { prompt: 'p' };
  const ctx = { profile, runId: 'r1', cwd: '/sandbox', schema: {} };

  it('writes the decided fields over the draft', () => {
    const r = finalizeRunSpec({ prompt: 'p', model: 'small-model' }, ctx);
    // The run gets what its profile allows it to use, also when that is nothing (2168).
    const context = { tools: [], skills: 'none' as const, mcp: 'none' as const };
    expect(finalizeRunSpec({ prompt: 'p', model: 'small-model' }, { ...ctx, profile: { ...ctx.profile, context } })).toMatchObject({ ok: true, spec: { context } });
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

  it('a profile without an effort takes no effort from the draft either', () => {
    const { effort: _unused, ...withoutEffort } = profile;
    const noEffort = { ...ctx, profile: withoutEffort };
    expect(finalizeRunSpec({ ...draft, effort: 'high' }, noEffort)).toMatchObject({ ok: false, field: 'effort' });
    expect(finalizeRunSpec(draft, noEffort)).toMatchObject({ ok: true });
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
    for (const site of ['inbox', 'thread', 'spec'] as const) {
      const persona = resolvePersona(site);
      expect(estimateTokens(persona.identity + persona.rules)).toBeLessThanOrEqual(2000);
      expect(estimateTokens(persona.sitePrompt)).toBeLessThanOrEqual(1000);
    }
  });

  it('the settings change the display name and the tone; the allowed ops are the ones of contracts', () => {
    const persona = resolvePersona('inbox', { name: 'Maru', tone: 'warm and brief', appended: ['Always answer in Korean.'] });
    expect(persona.name).toBe('Maru');
    expect(persona.identity).toContain('You are Maru');
    expect(persona.identity).toContain('warm and brief');
    expect(persona.appended).toEqual(['Always answer in Korean.']);
    expect(persona.allowedOps).toEqual([...judgmentSiteOps('inbox')]);
    expect(judgmentSiteOps('thread')).toEqual(['answer', 'promote', 'demote', 'hold', 'close', 'note']);
    expect(judgmentSiteOps('role:supervisor')).toEqual([]);
  });

  it('a full prompt (30 projects, 60 open tasks, a batch of 5 entries) is within the start budget of the judgment profile', async () => {
    const projects = Array.from({ length: 30 }, (_, i) => `project-${i}`);
    const openTasks = Array.from({ length: 60 }, (_, i) => ({ id: `task-${i}`, title: `open task number ${i} with a title of usual length`, project: projects[i % 30], state: 'ready' }));
    const entries = Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, by: 'user', text: 'a sentence of ordinary length that asks for some work to be done in a project', at: '2030-01-01T00:00:00.000Z', taskId: null }));
    // The largest milestone list the inbox bundle can carry (SP1e, P3-b): MILESTONES_TOTAL entries.
    const milestones = Array.from({ length: MILESTONES_TOTAL }, (_, i) => ({ id: `milestone-${i}`, title: `milestone number ${i} with a title of usual length`, project: projects[i % 30] }));
    const input: JudgmentInput = { site: 'inbox', persona: resolvePersona('inbox'), bundle: { entries, context: { projects, openTasks, milestones } }, resultSchema: {} };
    const p = provider([{ summary: 's', actions: [] }]);
    await runJudgment(deps(await engine(), p), input, { projects, openTaskIds: openTasks.map((t) => t.id), entryIds: entries.map((e) => e.id), milestones: milestones.map((m) => m.id) });
    const tokens = estimateTokens(p.specs[0]!.prompt);
    expect(tokens).toBeLessThanOrEqual(profile.startBudget!);
  });
});

describe('J1 reads the recent conversation of the author', () => {
  const ex = (n: number, over: Partial<RecentExchange> = {}): RecentExchange => ({
    at: `2030-01-01T00:${String(n).padStart(2, '0')}:00.000Z`,
    entryId: `old${n}`,
    text: `earlier sentence ${n}`,
    outcome: { status: 'dropped', taskId: null, reason: 'small talk' },
    assistant: null,
    ...over,
  });
  const withRecent = (text: string, recent: RecentExchange[], openTasks: unknown[] = []): JudgmentInput => ({
    site: 'inbox',
    persona: resolvePersona('inbox'),
    bundle: {
      entries: [{ id: 'p1', by: 'user', text, at: '2030-01-01T01:00:00.000Z', taskId: null }],
      context: { projects: ['alpha', 'beta'], openTasks, recent },
    },
    resultSchema: {},
  });
  const ofFacts = (openTaskIds: string[] = []): SiteFacts => ({ projects: ['alpha', 'beta'], openTaskIds, entryIds: ['p1'] });

  it('"do that" after a suggestion of the assistant: the suggestion is in the prompt, and the reply that creates that work is accepted', async () => {
    const recent = [ex(5, { text: 'the sync job keeps failing at night', outcome: { status: 'dropped', taskId: null, reason: 'a question, not work' }, assistant: 'Shall I add a bounded retry to the sync job in alpha?' })];
    const p = provider([{ summary: 'creates the suggested work', actions: [{ ...complete, title: 'Add a bounded retry to the sync job' }] }]);
    const out = await runJudgment(deps(await engine(), p), withRecent('do that', recent), ofFacts());
    expect(out).toMatchObject({ ok: true, tries: 1 });
    const prompt = p.specs[0]!.prompt;
    expect(prompt).toContain('Shall I add a bounded retry to the sync job in alpha?');
    expect(prompt).toContain('"recent"');
    expect(prompt.indexOf('Shall I add a bounded retry')).toBeLessThan(prompt.indexOf('"text": "do that"'));
  });

  it('"that one" about a task that was just created is a route to it', async () => {
    const recent = [ex(7, { text: 'fix the login page', outcome: { status: 'created', taskId: 't9', reason: null }, assistant: 'Created the task "Fix the login page" in beta.' })];
    const p = provider([{ summary: 'same task', actions: [{ op: 'route', inboxId: 'p1', taskId: 't9' }] }]);
    const out = await runJudgment(deps(await engine(), p), withRecent('make that one urgent', recent, [{ id: 't9', title: 'Fix the login page', project: 'beta', state: 'backlog' }]), ofFacts(['t9']));
    expect(out).toMatchObject({ ok: true });
    expect(p.specs[0]!.prompt).toContain('"taskId": "t9"');
  });

  it('two candidates: the reply is a clarify that names them, and the entry is clarifying instead of a guess', async () => {
    const recent = [
      ex(6, { text: 'sync is slow', assistant: 'I can add a cache or add a retry.' }),
      ex(8, { text: 'login is broken', outcome: { status: 'created', taskId: 't9', reason: null }, assistant: 'Created "Fix the login page".' }),
    ];
    const p = provider([{ summary: 'asks', actions: [{ op: 'clarify', via: 'p1', reply: 'Which one: the cache, the retry, or the login fix?' }] }]);
    const out = await runJudgment(deps(await engine(), p), withRecent('do that', recent), ofFacts(['t9']));
    expect(out).toMatchObject({ ok: true });
    if (out.ok) expect(out.result.actions.map((a) => a.op)).toEqual(['clarify']);
  });

  it('the window is the newest `count` exchanges from the ledger, oldest first; the count comes from the settings, 0 reads nothing, and a ledger that fails gives an empty window', async () => {
    const many = Array.from({ length: 40 }, (_, i) => ex(i));
    const asked: unknown[] = [];
    const ledger = { recentExchanges: async (r: { limit: number }) => (asked.push(r), many.slice(-r.limit)) } as never;
    expect(recentCountOf()).toBe(DEFAULT_RECENT_COUNT);
    expect(recentCountOf({ recentCount: 5 })).toBe(5);
    expect(recentCountOf({ recentCount: 500 })).toBe(50);
    expect(recentCountOf({ recentCount: -3 })).toBe(0);
    expect(recentCountOf({ recentCount: 2.5 })).toBe(DEFAULT_RECENT_COUNT);
    expect((await recentFor(ledger, 'user', 'cli')).map((e) => e.entryId)).toEqual(many.slice(-12).map((e) => e.entryId));
    expect((await recentFor(ledger, 'user', 'cli', 3)).map((e) => e.entryId)).toEqual(['old37', 'old38', 'old39']);
    expect(asked.at(-1)).toMatchObject({ by: 'user', channel: 'cli', limit: 3 });
    const before = asked.length;
    expect(await recentFor(ledger, 'user', 'cli', 0)).toEqual([]);
    expect(asked).toHaveLength(before);
  });

  it('over the start budget, the oldest exchanges leave first until the prompt fits; nothing else is cut, and a prompt that cannot fit still goes', async () => {
    const recent = Array.from({ length: 12 }, (_, i) => ex(i, { text: `sentence ${i} ${'w'.repeat(400)}` }));
    const run = async (startBudget: number) => {
      const p = provider([{ summary: 's', actions: [] }]);
      await runJudgment({ ...deps(await engine(), p), profile: { ...profile, startBudget } }, withRecent('do that', recent), ofFacts());
      return p.specs[0]!.prompt;
    };
    const full = await run(100_000);
    expect(full).toContain('sentence 0 ');
    const tokens = estimateTokens(full);
    const tight = await run(tokens - 300);
    expect(estimateTokens(tight)).toBeLessThanOrEqual(tokens - 300);
    expect(tight).not.toContain('sentence 0 ');
    expect(tight).toContain('sentence 11 ');
    const none = await run(10);
    expect(none).not.toContain('sentence 11 ');
    expect(none).toContain('do that');
  });

  it('a conversation in a script with one token per character (Hangul syllables, written by code point) with 30 projects, 60 open tasks, 5 entries and a full window is within the 16K start budget', async () => {
    // Text of the length of ordinary Korean sentences, made of Hangul syllables from their code points, so the source holds no such text.
    const ko = (n: number, seed: number): string => Array.from({ length: n }, (_, i) => (i % 6 === 5 ? ' ' : String.fromCodePoint(0xac00 + ((i * 37 + seed * 101) % 11000)))).join('');
    const projects = Array.from({ length: 30 }, (_, i) => `${ko(6, i)}-${i}`);
    const openTasks = Array.from({ length: 60 }, (_, i) => ({ id: `task-${i}`, title: ko(32, i), project: projects[i % 30], state: 'ready' }));
    const entries = Array.from({ length: 5 }, (_, i) => ({ id: `p${i}`, by: 'user', text: ko(45, i), at: '2030-01-01T01:00:00.000Z', taskId: null }));
    const recent = Array.from({ length: 30 }, (_, i) => ex(i, { text: ko(60, i), assistant: ko(70, i + 1) }));
    const input: JudgmentInput = { site: 'inbox', persona: resolvePersona('inbox'), bundle: { entries, context: { projects, openTasks, recent: recent.slice(-DEFAULT_RECENT_COUNT) } }, resultSchema: {} };
    const p = provider([{ summary: 's', actions: [] }]);
    await runJudgment(deps(await engine(), p), input, { projects, openTaskIds: openTasks.map((t) => t.id), entryIds: entries.map((e) => e.id) });
    const tokens = estimateTokens(p.specs[0]!.prompt);
    expect([...p.specs[0]!.prompt].some((c) => (c.codePointAt(0) as number) > 127)).toBe(true);
    expect(tokens).toBeLessThanOrEqual(profile.startBudget!);
  });
});

describe('SP1b: J1 create by kind of work, and the J4 spec site', () => {
  const base: SiteFacts = { projects: ['alpha'], openTaskIds: [], entryIds: ['p1', 'p2'], milestones: ['m1'] };
  const change = { goal: 'fix the retry', detail: 'bounded retry', output: { artifactKind: 'change', target: ['src/sync.ts'] }, scope: { allow: ['src'], forbid: [] } };

  it('a request that only reads needs the title and the project and nothing else (kim chat "read X")', () => {
    expect(validateSiteActions('inbox', [{ op: 'create', via: 'p1', title: 'Read X', project: 'alpha' }], base)).toEqual([]);
  });

  it('a task of a milestone needs a goal, a milestone must exist, a declared change alone needs nothing (SP1e)', () => {
    expect(validateSiteActions('inbox', [{ op: 'create', via: 'p1', title: 'T', project: 'alpha', milestone: 'm1' }], base).join(';')).toContain('spec.goal is required');
    expect(validateSiteActions('inbox', [{ op: 'create', via: 'p1', title: 'T', project: 'alpha', milestone: 'nope', spec: { goal: 'g' } }], base).join(';')).toContain('milestone must be one of the milestone ids');
    expect(validateSiteActions('inbox', [{ op: 'create', via: 'p1', title: 'T', project: 'alpha', spec: { output: { artifactKind: 'change' } } }], base)).toEqual([]);
    expect(validateSiteActions('inbox', [{ op: 'create', via: 'p1', title: 'T', project: 'alpha', spec: change, recommend: { budget: { maxTurns: 20, maxMinutes: 60 } } }], base)).toEqual([]);
    expect(validateSiteActions('inbox', [{ op: 'create', via: 'p1', title: 'T', project: 'alpha', recommend: [] }], base).join(';')).toContain('recommend must be an object');
  });

  it('the wait site may hold or close only for a wait that holds the words of the owner, as its one action; words on a specification need a draft', () => {
    const hold = { op: 'hold', taskId: 't1', rev: 1, reason: 'the owner said stop' };
    const wait: SiteFacts = { ...base, openTaskIds: ['t1'], openWaitIds: ['w1'] };
    expect(validateSiteActions('wait', [hold], wait).join()).toContain('only for a wait that holds the words');
    expect(validateSiteActions('wait', [hold], { ...wait, ownerWords: true })).toEqual([]);
    expect(validateSiteActions('wait', [hold, { op: 'resolve-judgment', waitId: 'w1', verdict: 'met' }], { ...wait, ownerWords: true }).join()).toContain('exactly one');
    const own = { ownerKind: 'milestone' as const, ownerId: 'm1', specRev: 1, splitRequested: false };
    expect(validateSiteActions('spec', [], { ...base, specOwners: [own] })).toEqual([]);
    expect(validateSiteActions('spec', [], { ...base, specOwners: [{ ...own, ownerWords: true }] }).join()).toContain('a draft is required');
  });

  const owners: SiteFacts = { ...base, specOwners: [{ ownerKind: 'milestone', ownerId: 'm1', specRev: 3, splitRequested: false }, { ownerKind: 'task', ownerId: 't9', specRev: 1, splitRequested: true }] };

  it('draft names an owner the code gave and the revision the code gave; propose-split only an owner that used its questions', () => {
    const draft = { op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 3, spec: { goal: 'g' } };
    expect(validateSiteActions('spec', [draft], owners)).toEqual([]);
    expect(validateSiteActions('spec', [{ ...draft, expectSpecRev: 2 }], owners).join(';')).toContain('expectSpecRev must be 3');
    expect(validateSiteActions('spec', [{ ...draft, ownerId: 'zz' }], owners).join(';')).toContain('owner must be one of the specification drafts');
    expect(validateSiteActions('spec', [draft, draft], owners).join(';')).toContain('already used');
    const parts = [{ title: 'a', goal: 'g' }, { title: 'b', goal: 'h' }];
    expect(validateSiteActions('spec', [{ op: 'propose-split', ownerKind: 'milestone', ownerId: 'm1', reason: 'r', parts }], owners).join(';')).toContain('used its questions');
    expect(validateSiteActions('spec', [{ op: 'propose-split', ownerKind: 'task', ownerId: 't9', reason: 'r', parts }], owners)).toEqual([]);
    expect(validateSiteActions('spec', [{ op: 'propose-split', ownerKind: 'task', ownerId: 't9', reason: 'r', parts: [parts[0]] }], owners).join(';')).toContain('parts must be 2 to 8');
    expect(validateSiteActions('spec', [{ op: 'create', via: 'p1', title: 'T', project: 'alpha' }], owners)[0]).toContain('op not allowed at site spec');
    expect(validateSiteActions('inbox', [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 3, spec: {} }], owners)[0]).toContain('op not allowed at site inbox');
  });

  it('the J4 prompt carries the owner, the paths the code found and its own site prompt, and a full prompt of the site fits the start budget', async () => {
    const owner = { ownerKind: 'milestone', ownerId: 'm1', title: 'Sync retry', specRev: 3, spec: { goal: 'g' }, missing: [{ path: 'budget', reason: 'empty' }], risk: ['scope.forbid'], questionsUsed: 0, splitRequested: false };
    const input: JudgmentInput = { site: 'spec' as never, persona: resolvePersona('spec'), bundle: { entries: [{ id: 'milestone:m1', by: 'code', text: 'Sync retry', at: '2030-01-01T00:00:00.000Z', taskId: null }], context: { specOwners: [owner] } }, resultSchema: {} };
    const p = provider([{ summary: 'drafts it', actions: [{ op: 'draft', ownerKind: 'milestone', ownerId: 'm1', expectSpecRev: 3, spec: { goal: 'g', detail: 'd' } }] }]);
    const out = await runJudgment(deps(await engine(), p), input, { projects: [], openTaskIds: [], entryIds: [], specOwners: [{ ownerKind: 'milestone', ownerId: 'm1', specRev: 3, splitRequested: false }] });
    expect(out).toMatchObject({ ok: true, tries: 1 });
    const prompt = p.specs[0]!.prompt;
    expect(prompt).toContain('Site J4');
    expect(prompt).toContain('scope.forbid');
    expect(estimateTokens(prompt)).toBeLessThanOrEqual(profile.startBudget!);
    expect(resolvePersona('spec').allowedOps).toEqual(['draft', 'propose-split']);
    // The prompt shows the whole form of a draft, so the run has nothing to look up; the form is the one the ledger reads.
    const sitePrompt = resolvePersona('spec').sitePrompt;
    const form = JSON.parse(/\{"goal"[\s\S]*?<number>\}\}/.exec(sitePrompt)![0].replaceAll('<number>', '5').replace('result|report|change', 'result').replaceAll('"<id>"', '"a"')) as unknown;
    expect(Spec.safeParse(form).error?.issues ?? []).toEqual([]);
    expect(sitePrompt).toContain('replaces the present one as a whole. So copy everything');
    expect(specGate(form as Spec, 'milestone').missing).toEqual([]);
    const words = (from: string, to: string): string[] => [...sitePrompt.slice(sitePrompt.indexOf(from) + from.length, sitePrompt.indexOf(to, sitePrompt.indexOf(from))).matchAll(/`([a-z-]+)`/g)].map((m) => m[1]!);
    expect(words('- `when.kind`:', '`action`:').sort()).toEqual([...ExceptionKind.options].sort());
    expect(words('`action`:', '\n').sort()).toEqual([...ExceptionAction.options].sort());
    // Every kind there is, and no other word but the arguments.
    const args = ['cmd', 'expectExit', 'path', 'exists', 'artifactKind', 'jsonPath', 'op', 'value', 'required'];
    expect(words('- `check.kind`:', 'Use `command`').filter((w) => !args.includes(w)).sort()).toEqual([...CheckKind.options].sort());
    expect(sitePrompt).toContain('"artifactKind": "' + ArtifactKindOfSpec.options.join('|') + '"');
  });

  it('the larger J1 prompt still fits the start budget with the biggest batch', () => {
    const persona = resolvePersona('inbox');
    expect(estimateTokens(persona.identity + persona.rules + persona.sitePrompt)).toBeLessThanOrEqual(3000);
  });
});
