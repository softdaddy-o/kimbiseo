import { describe, expect, it } from 'vitest';
import { BUDGET_GROWTH_LIMIT, draftFromLegacy, SHIPPED_SPEC_TEMPLATES, Spec, SpecInherited, canonicalJson, claimBasis, keepsApproval, specValueAt, SpecDefaultsList, SpecTemplates, defaultsAt, effectiveSpec, isCompatibleSpecChange, specGate, specRiskPaths, specTierOf, templateFor } from '../src/spec.js';
import type { Spec as SpecT } from '../src/spec.js';

// Case tables of core-schema 5.3b: the tier function, the effective specification, the gate, the risk test and the compatible-change rule.

const user = { source: 'user' as const };
const complete = (over: Partial<SpecT> = {}): SpecT => ({
  goal: 'retry a failed sync three times',
  detail: 'add a bounded retry to the sync job',
  successCriteria: [{ id: 'c1', text: 'a failed sync is retried', required: true, check: { kind: 'file', path: 'out/result.md', exists: true } }],
  exceptions: [{ id: 'x-other', when: { kind: 'other' }, action: 'hold', reversible: true }],
  output: { artifactKind: 'report' },
  budget: { maxTurns: 20, maxMinutes: 60 },
  ...over,
});

describe('specTierOf', () => {
  it.each([
    ['a milestone and no check', { milestone: 'm1', spec: { goal: 'g' } }, 'light'],
    ['a milestone and a command check a user wrote', { milestone: 'm1', spec: { goal: 'g', check: { kind: 'command' as const, cmd: 'npm test' }, basis: { check: user } } }, 'light'],
    ['a milestone and a command check nobody owns', { milestone: 'm1', spec: { goal: 'g', check: { kind: 'command' as const, cmd: 'npm test' } } }, 'light'],
    ['a milestone and a command check a model wrote', { milestone: 'm1', spec: { goal: 'g', check: { kind: 'command' as const, cmd: 'npm test' }, basis: { check: { source: 'inferred' as const } } } }, 'light'],
    ['a milestone and a file check a model wrote', { milestone: 'm1', spec: { goal: 'g', check: { kind: 'file' as const, path: 'a', exists: true }, basis: { check: { source: 'inferred' as const } } } }, 'light'],
    ['a declared change and no milestone (SP1e: result specifications live on milestones)', { milestone: null, spec: { output: { artifactKind: 'change' as const } } }, 'micro'],
    ['a declared change inside a milestone', { milestone: 'm1', spec: { goal: 'g', output: { artifactKind: 'change' as const } } }, 'light'],
    ['no milestone and a report output', { milestone: null, spec: { output: { artifactKind: 'report' as const } } }, 'micro'],
    ['no milestone and no spec', { milestone: null, spec: null }, 'micro'],
  ])('%s is %s', (_name, input, tier) => {
    expect(specTierOf(input as Parameters<typeof specTierOf>[0])).toBe(tier);
  });
});

describe('specGate', () => {
  it('a complete specification passes for a milestone', () => {
    expect(specGate(complete(), 'milestone')).toEqual({ pass: true, missing: [] });
  });

  it('a micro task always passes, even with nothing', () => {
    expect(specGate(null, 'micro').pass).toBe(true);
  });

  it.each([
    ['no goal', { goal: ' ' }, 'goal', 'empty'],
    ['no detail', { detail: '' }, 'detail', 'empty'],
    ['no output', { output: undefined }, 'output', 'empty'],
    ['no budget', { budget: undefined }, 'budget', 'empty'],
    ['no required criterion', { successCriteria: [{ id: 'c1', text: 't', required: false, check: { kind: 'file' as const, path: 'a', exists: true } }] }, 'successCriteria', 'no-required-criterion'],
    ['a none check', { successCriteria: [{ id: 'c1', text: 't', required: true, check: { kind: 'none' as const } }] }, 'successCriteria.c1.check', 'check-none'],
    ['a command check without a command', { successCriteria: [{ id: 'c1', text: 't', required: true, check: { kind: 'command' as const } }] }, 'successCriteria.c1.check', 'check-argument:cmd'],
    ['a file check without a path', { successCriteria: [{ id: 'c1', text: 't', required: true, check: { kind: 'file' as const } }] }, 'successCriteria.c1.check', 'check-argument:path-or-exists'],
    ['a review check with an empty profile', { successCriteria: [{ id: 'c1', text: 't', required: true, check: { kind: 'review' as const, profile: ' ' } }] }, 'successCriteria.c1.check', 'check-argument:profile'],
    ['no other row', { exceptions: [] }, 'exceptions.other', 'no-other-row'],
    ['an other row that continues', { exceptions: [{ id: 'x-other', when: { kind: 'other' as const }, action: 'skip-record' as const, reversible: true }] }, 'exceptions.x-other', 'other-row-continues'],
    ['a reversible ask row without a note', { exceptions: [{ id: 'x-other', when: { kind: 'other' as const }, action: 'hold' as const, reversible: true }, { id: 'x-ask', when: { kind: 'conflict' as const }, action: 'ask' as const, reversible: true }] }, 'exceptions.x-ask', 'ask-reversible-without-note'],
    ['a TBD placeholder', { detail: 'the retry count is TBD' }, 'detail', 'tbd'],
  ])('refuses %s and names the path', (_name, over, path, reason) => {
    const r = specGate(complete(over as Partial<SpecT>), 'milestone');
    expect(r.pass).toBe(false);
    expect(r.missing).toContainEqual({ path, reason });
  });

  it('a review check with no profile is complete: its profile is the default review profile', () => {
    expect(specGate(complete({ successCriteria: [{ id: 'c1', text: 't', required: true, check: { kind: 'review' as const } }] } as Partial<SpecT>), 'milestone').pass).toBe(true);
    expect(specGate({ goal: 'g', check: { kind: 'review' } }, 'light').pass).toBe(true);
  });

  it('accepts an ask row that is irreversible, or has a note', () => {
    const rows = (extra: object) => [{ id: 'x-other', when: { kind: 'other' as const }, action: 'fail' as const, reversible: true }, { id: 'x-ask', when: { kind: 'conflict' as const }, action: 'ask' as const, ...extra }];
    expect(specGate(complete({ exceptions: rows({ reversible: false }) as SpecT['exceptions'] }), 'milestone').pass).toBe(true);
    expect(specGate(complete({ exceptions: rows({ reversible: true, note: 'only the owner knows' }) as SpecT['exceptions'] }), 'milestone').pass).toBe(true);
  });

  it('a light task needs a goal; a missing check is not a gap (the template check is used), a none check is allowed, a broken check is named', () => {
    expect(specGate({ goal: 'g' }, 'light').pass).toBe(true);
    expect(specGate({ goal: 'g', check: { kind: 'none' } }, 'light').pass).toBe(true);
    expect(specGate({ goal: '' }, 'light').missing).toEqual([{ path: 'goal', reason: 'empty' }]);
    expect(specGate({ goal: 'g', check: { kind: 'command' } }, 'light').missing).toEqual([{ path: 'check', reason: 'check-argument:cmd' }]);
  });
});

describe('effectiveSpec', () => {
  const ms: SpecT = complete({ scope: { allow: ['src/'], forbid: [] }, defaults: [{ key: 'branch', value: 'main', reason: 'agreed' }] });
  const defaults = { budget: { maxTurns: 5, maxMinutes: 10 }, exceptions: [{ id: 'd1', when: { kind: 'timeout' as const }, action: 'retry' as const, reversible: true }] };
  const template = SHIPPED_SPEC_TEMPLATES.revisions[0]!.kinds.default as SpecT;

  it('a light task carries its goal and its check, and inherits the rest from the milestone, then the defaults', () => {
    const e = effectiveSpec({ tier: 'light', task: { goal: 'do part one', check: { kind: 'file', path: 'a', exists: true } }, milestone: ms, defaults, template });
    expect(e.goal).toBe('do part one');
    expect(e.successCriteria).toEqual([{ id: 'task', text: 'do part one', required: true, check: { kind: 'file', path: 'a', exists: true } }]);
    expect(e.scope).toEqual({ allow: ['src/'], forbid: [] });
    expect(e.exceptions).toEqual(ms.exceptions);
    expect(e.budget).toEqual(ms.budget);
    expect(e.output).toEqual(ms.output);
  });

  it('a light task without a check takes the check of the template', () => {
    expect(effectiveSpec({ tier: 'light', task: { goal: 'g' }, milestone: ms, defaults: null, template }).successCriteria?.[0]?.check).toEqual({ kind: 'none' });
  });

  it('a light task keeps its own output and takes what is absent from the milestone, then the defaults', () => {
    const own: SpecT = { goal: 'g', detail: 'd', output: { artifactKind: 'change' } };
    const e = effectiveSpec({ tier: 'light', task: own, milestone: ms, defaults, template });
    expect(e.output).toEqual({ artifactKind: 'change' });
    expect(e.exceptions).toEqual(ms.exceptions);
    expect(e.scope).toEqual(ms.scope);
    expect(e.budget).toEqual(ms.budget);
    expect(effectiveSpec({ tier: 'light', task: own, milestone: null, defaults, template }).budget).toEqual(defaults.budget);
  });

  it('a micro task is the template with the request text as its goal, and the defaults', () => {
    const e = effectiveSpec({ tier: 'micro', task: null, milestone: null, defaults, template, requestText: 'read the sync job' });
    expect(e.goal).toBe('read the sync job');
    expect(e.successCriteria?.[0]?.text).toBe('read the sync job');
    expect(e.budget).toEqual(defaults.budget);
  });

  it('never changes its inputs', () => {
    const task: SpecT = { goal: 'g' };
    const copy = JSON.stringify([task, ms, defaults, template]);
    effectiveSpec({ tier: 'light', task, milestone: ms, defaults, template });
    effectiveSpec({ tier: 'micro', task: null, milestone: null, defaults, template, requestText: 'x' });
    expect(JSON.stringify([task, ms, defaults, template])).toBe(copy);
  });
});

describe('specRiskPaths', () => {
  it('lists the paths a person did not write and that are risky', () => {
    const s = complete({
      scope: { allow: ['src/'], forbid: ['secrets/'] },
      exceptions: [{ id: 'x-other', when: { kind: 'other' }, action: 'hold', reversible: false }],
      successCriteria: [{ id: 'c1', text: 't', required: true, check: { kind: 'command', cmd: 'rm -rf build' } }],
      output: { artifactKind: 'change', target: ['docs/a.md'] },
    });
    expect(specRiskPaths(s).sort()).toEqual(['exceptions.x-other', 'output', 'scope.forbid', 'successCriteria.c1.check']);
  });

  it('does not list what a user wrote, an allow-listed command, or a change inside the allowed scope', () => {
    const s = complete({
      scope: { allow: ['src/'], forbid: ['secrets/'] },
      successCriteria: [{ id: 'c1', text: 't', required: true, check: { kind: 'command', cmd: 'npm test' } }],
      output: { artifactKind: 'change', target: ['src/a.ts'] },
      basis: { 'scope.forbid': user, budget: user },
    });
    expect(specRiskPaths(s, { allowCommands: ['npm test'] })).toEqual([]);
  });

  it('a change with no declared target or no allowed scope counts as a write outside the scope', () => {
    expect(specRiskPaths(complete({ output: { artifactKind: 'change' }, scope: { allow: ['src/'], forbid: [] }, basis: { budget: user } }))).toEqual(['output']);
    expect(specRiskPaths(complete({ output: { artifactKind: 'change', target: ['src/a.ts'] }, basis: { budget: user } }))).toEqual(['output']);
  });
});

describe('isCompatibleSpecChange', () => {
  const base = complete();
  it('keeps the approval when rows or defaults are added, or the budget grows', () => {
    expect(isCompatibleSpecChange(base, { ...base, exceptions: [...(base.exceptions ?? []), { id: 'x2', when: { kind: 'timeout' }, action: 'retry', reversible: true }] })).toBe(true);
    expect(isCompatibleSpecChange(base, { ...base, defaults: [{ key: 'k', value: 1, reason: 'r' }] })).toBe(true);
    expect(isCompatibleSpecChange(base, { ...base, budget: { maxTurns: 30, maxMinutes: 90 } })).toBe(true);
    expect(isCompatibleSpecChange(base, { ...base })).toBe(true);
  });

  it('is breaking when the goal, the criteria, the scope or the output change, a row goes away, or the budget shrinks', () => {
    expect(isCompatibleSpecChange(base, { ...base, goal: 'another' })).toBe(false);
    expect(isCompatibleSpecChange(base, { ...base, successCriteria: [] })).toBe(false);
    expect(isCompatibleSpecChange(base, { ...base, scope: { allow: [], forbid: [] } })).toBe(false);
    expect(isCompatibleSpecChange(base, { ...base, output: { artifactKind: 'change' } })).toBe(false);
    expect(isCompatibleSpecChange(base, { ...base, exceptions: [] })).toBe(false);
    expect(isCompatibleSpecChange(base, { ...base, budget: { maxTurns: 5, maxMinutes: 60 } })).toBe(false);
    expect(isCompatibleSpecChange(null, base)).toBe(false);
  });
});

describe('templates and defaults', () => {
  it('the shipped templates parse and carry quick, work and default', () => {
    expect(SpecTemplates.safeParse(SHIPPED_SPEC_TEMPLATES).success).toBe(true);
    for (const k of ['quick', 'work', 'default']) expect(templateFor(SHIPPED_SPEC_TEMPLATES, k).spec.successCriteria?.[0]?.id).toBe('task');
  });

  it('an unknown kind uses the default template, and an unknown revision the newest', () => {
    expect(templateFor(SHIPPED_SPEC_TEMPLATES, 'no-such-kind', 99)).toEqual(templateFor(SHIPPED_SPEC_TEMPLATES, 'default'));
  });

  it('a template file without a required kind, or with revisions out of order, is refused', () => {
    expect(SpecTemplates.safeParse({ revisions: [{ rev: 1, kinds: { quick: {}, work: {} } }] }).success).toBe(false);
    const k = { quick: {}, work: {}, default: {} };
    expect(SpecTemplates.safeParse({ revisions: [{ rev: 1, kinds: k }, { rev: 3, kinds: k }] }).success).toBe(false);
    expect(SpecTemplates.safeParse({ revisions: [{ rev: 1, kinds: k }, { rev: 2, kinds: k }] }).success).toBe(true);
  });

  it('the revisions of the project defaults are numbered in order, and defaultsAt picks one', () => {
    const list = [{ rev: 1, spec: { budget: { maxTurns: 1, maxMinutes: 1 } } }, { rev: 2, spec: { budget: { maxTurns: 2, maxMinutes: 2 } } }];
    expect(SpecDefaultsList.safeParse(list).success).toBe(true);
    expect(SpecDefaultsList.safeParse([list[1]]).success).toBe(false);
    expect(defaultsAt(list)?.rev).toBe(2);
    expect(defaultsAt(list, 1)?.rev).toBe(1);
    expect(defaultsAt(list, 7)).toBeNull();
    expect(defaultsAt(undefined)).toBeNull();
  });

  it('the specification schema refuses an unknown field', () => {
    expect(Spec.safeParse({ goal: 'g', surprise: 1 }).success).toBe(false);
  });
});

describe('key order does not matter (review P2-1)', () => {
  it('a store that gives the keys in another order still reads as the same specification', () => {
    const base = complete();
    const reordered = JSON.parse(JSON.stringify(base, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).reverse()) : v))) as SpecT;
    expect(JSON.stringify(reordered)).not.toBe(JSON.stringify(base));
    expect(canonicalJson(reordered)).toBe(canonicalJson(base));
    expect(isCompatibleSpecChange(reordered, { ...base, exceptions: [...(base.exceptions ?? []), { id: 'x2', when: { kind: 'timeout' }, action: 'retry', reversible: true }] })).toBe(true);
  });
});

describe('the budget may grow at most BUDGET_GROWTH_LIMIT times', () => {
  it('is breaking above the limit', () => {
    const base = complete();
    expect(isCompatibleSpecChange(base, { ...base, budget: { maxTurns: 20 * BUDGET_GROWTH_LIMIT, maxMinutes: 60 } })).toBe(true);
    expect(isCompatibleSpecChange(base, { ...base, budget: { maxTurns: 20 * BUDGET_GROWTH_LIMIT + 1, maxMinutes: 60 } })).toBe(false);
  });
});

describe('keepsApproval', () => {
  it('is lost when a budget a person wrote is replaced by another writer, however little it grows (2198)', () => {
    const own = complete({ basis: { budget: { source: 'user' } } });
    const more = { maxTurns: 21, maxMinutes: 60 };
    expect(keepsApproval(own, { ...own, budget: more, basis: { budget: { source: 'inferred' } } })).toBe(false);
    expect(keepsApproval(own, { ...own, budget: more })).toBe(true);
  });

  const base = complete();
  it('a safe superset keeps it; an added risky row, an added command check or a risky output does not', () => {
    const row = (over: object) => ({ id: 'x2', when: { kind: 'timeout' as const }, action: 'retry' as const, reversible: true, ...over });
    expect(keepsApproval(base, { ...base, exceptions: [...(base.exceptions ?? []), row({})] })).toBe(true);
    expect(keepsApproval(base, { ...base, exceptions: [...(base.exceptions ?? []), row({ reversible: false })] })).toBe(false);
  });
});

describe('claimBasis and specValueAt', () => {
  it('reads dotted paths, with array elements found by id', () => {
    const s = complete();
    expect(specValueAt(s, 'successCriteria.c1.check')).toEqual({ kind: 'file', path: 'out/result.md', exists: true });
    expect(specValueAt(s, 'exceptions.x-other.action')).toBe('hold');
    expect(specValueAt(s, 'nope.deeper')).toBeUndefined();
  });

  it('turns a non-user\'s user mark into inferred unless the stored one had it for the same value', () => {
    const next: SpecT = { goal: 'g', check: { kind: 'command', cmd: 'a' }, basis: { check: { source: 'user' }, goal: { source: 'repo' } } };
    expect(claimBasis(next, null, true)).toBe(next);
    expect(claimBasis(next, null, false).basis).toEqual({ check: { source: 'inferred' }, goal: { source: 'repo' } });
    const stored: SpecT = { goal: 'g', check: { kind: 'command', cmd: 'a' }, basis: { check: { source: 'user' } } };
    expect(claimBasis(next, stored, false).basis?.check?.source).toBe('user');
    expect(claimBasis({ ...next, check: { kind: 'command', cmd: 'b' } }, stored, false).basis?.check?.source).toBe('inferred');
  });
});

describe('unique row ids and keys', () => {
  it('a specification, and the inherited part of one, with a repeated id or key is refused', () => {
    const row = { id: 'x1', when: { kind: 'timeout' as const }, action: 'retry' as const, reversible: true };
    expect(Spec.safeParse({ exceptions: [row, row] }).success).toBe(false);
    expect(Spec.safeParse({ successCriteria: [{ id: 'c', text: '', required: true, check: { kind: 'none' } }, { id: 'c', text: '', required: false, check: { kind: 'none' } }] }).success).toBe(false);
    expect(Spec.safeParse({ defaults: [{ key: 'k', value: 1, reason: '' }, { key: 'k', value: 2, reason: '' }] }).success).toBe(false);
    expect(SpecInherited.safeParse({ exceptions: [row, row] }).success).toBe(false);
    expect(Spec.safeParse({ exceptions: [row, { ...row, id: 'x2' }] }).success).toBe(true);
  });
});

describe('draftFromLegacy (SP1c, SV8)', () => {
  it('maps purpose, detail and successDefinition, marks every path import, and is a valid specification', () => {
    const d = draftFromLegacy({ title: 'T', body: { purpose: 'p', detail: 'd', successDefinition: 's' } });
    expect(d).toEqual({
      goal: 'p',
      detail: 'd',
      successCriteria: [{ id: 'legacy', text: 's', required: false, check: { kind: 'none' } }],
      basis: { goal: { source: 'import' }, detail: { source: 'import' }, 'successCriteria.legacy': { source: 'import' } },
    });
    expect(Spec.safeParse(d).success).toBe(true);
  });
  it('uses the title as the goal when there is no purpose, and gives null when none of the three fields is a non-empty string', () => {
    expect(draftFromLegacy({ title: ' T ', body: { detail: 'd' } })).toMatchObject({ goal: 'T', detail: 'd' });
    expect(draftFromLegacy({ title: 'T', body: { prompt: 'x', purpose: '  ', detail: 3 } })).toBeNull();
    expect(draftFromLegacy({ title: 'T', body: null })).toBeNull();
  });
  it('is pure: the same input gives an equal result and the input is not changed', () => {
    const body = { purpose: 'p' };
    expect(draftFromLegacy({ title: 'T', body })).toEqual(draftFromLegacy({ title: 'T', body }));
    expect(body).toEqual({ purpose: 'p' });
  });
});
