import { describe, expect, it } from 'vitest';
import {
  FORMAT_VERSIONS,
  MachinesFileSchema,
  isProjectKey,
  matchProjectKey,
  workspaceEntryFor,
  ProfileBodySchema,
  extractJson,
  modelAllowed,
  providerFits,
  requiredContextItems,
  reachesQuietHours,
  requiredGuards,
  resolveWorkspace,
  upgradeMachinesDoc,
  validateAgainstSchema,
} from '@kimbiseo/contracts';
import type { ProviderCapabilities } from '@kimbiseo/contracts';

const caps = (over: Partial<ProviderCapabilities> = {}): ProviderCapabilities => ({
  structuredOutput: 'none',
  sessionId: true,
  resume: true,
  reportsCostUsd: false,
  hooks: 'none',
  enforces: { hooks: false, denyCommands: false, allowTools: false, allowModels: false },
  windows: [],
  context: [],
  ...over,
});
const profile = (over: Record<string, unknown> = {}) => ProfileBodySchema.parse({ model: 'm', timeoutSec: 5, prefer: [], ...over });

describe('profile data', () => {
  it('reads what a profile asks for from its keys: context items, instructions other than inherit, filled guard lists', () => {
    const p = profile({ context: { tools: [], mcp: 'none', mandatoryReads: ['a.md'] }, instructions: 'none', guards: { hooks: ['h'], denyCommands: [] } });
    expect(requiredContextItems(p)).toEqual(['instructions', 'mcp', 'tools']);
    expect(requiredGuards(p)).toEqual(['hooks']);
    expect(requiredContextItems(profile({ instructions: 'inherit' }))).toEqual([]);
    expect(requiredGuards(profile())).toEqual([]);
  });

  it('refuses unknown keys, so a misspelled guard or context item is an error and not a silent drop', () => {
    expect(ProfileBodySchema.safeParse({ model: 'm', timeoutSec: 5, prefer: [], guard: {} }).success).toBe(false);
    expect(ProfileBodySchema.safeParse({ model: 'm', timeoutSec: 5, prefer: [], context: { tool: [] } }).success).toBe(false);
    expect(ProfileBodySchema.safeParse({ model: 'm', timeoutSec: 5, prefer: [], instructions: 'some' }).success).toBe(false);
  });

  it('fits a provider only when it covers structured output, every guard and every context item', () => {
    const p = profile({ requires: { structuredOutput: ['validated'] }, guards: { allowTools: ['Read'] }, context: { skills: 'none' } });
    expect(providerFits(caps(), p)).toEqual({ ok: false, reasons: ['structured-output', 'guard:allowTools', 'context:skills'] });
    const full = caps({ structuredOutput: 'validated', enforces: { hooks: false, denyCommands: false, allowTools: true, allowModels: false }, context: ['skills'] });
    expect(providerFits(full, p)).toEqual({ ok: true, reasons: [] });
  });

  it('matches a model against the allowed list by name or alias, and allows any model when the list is empty', () => {
    expect(modelAllowed('claude-haiku-5-5', ['haiku'])).toBe(true);
    expect(modelAllowed('claude-sonnet-5-5', ['haiku'])).toBe(false);
    expect(modelAllowed('anything', [])).toBe(true);
  });
});

describe('structured result check', () => {
  const schema = { type: 'object', required: ['ok', 'items'], properties: { ok: { type: 'boolean' }, items: { type: 'array', items: { type: 'string' } }, kind: { enum: ['a', 'b'] } } };

  it('accepts a matching value and names each problem of a wrong one', () => {
    expect(validateAgainstSchema({ ok: true, items: ['x'], kind: 'a' }, schema)).toEqual([]);
    expect(validateAgainstSchema({ ok: 'yes', items: [1], kind: 'c' }, schema)).toEqual(['$.ok: expected boolean, got string', '$.items[0]: expected string, got integer', '$.kind: not one of the allowed values']);
    expect(validateAgainstSchema({}, schema)).toEqual(['$.ok: required', '$.items: required']);
    expect(validateAgainstSchema([], schema)).toEqual(['$: expected object, got array']);
  });

  it('finds the JSON object in prose, in a fenced block, and ignores braces inside strings', () => {
    expect(extractJson('Here: {"a": 1} done')).toEqual({ a: 1 });
    expect(extractJson('text\n```json\n{"a": {"b": "}"}}\n```')).toEqual({ a: { b: '}' } });
    expect(extractJson('no object here')).toBeUndefined();
    expect(extractJson('{broken')).toBeUndefined();
  });
});

describe('quiet hours of a machine', () => {
  const at = (day: number, h: number, m = 0) => new Date(2030, 0, day, h, m);
  const night = { from: '23:00', to: '04:30', until: '2030-01-03' };

  it('holds inside the span, on both sides of midnight, and ends at its end', () => {
    for (const t of [at(1, 23), at(1, 23, 59), at(2, 0), at(2, 4, 29)]) expect(reachesQuietHours(night, t, 60)).toBe(true);
    for (const t of [at(2, 4, 30), at(2, 12)]) expect(reachesQuietHours(night, t, 5400)).toBe(false);
  });

  it('holds before the span when the time limit of the run reaches into it', () => {
    expect(reachesQuietHours(night, at(1, 21, 20), 5400)).toBe(false);
    expect(reachesQuietHours(night, at(1, 21, 40), 5400)).toBe(true);
    expect(reachesQuietHours(night, at(1, 21, 40), 900)).toBe(false);
    expect(reachesQuietHours(night, at(1, 5), 3 * 86400)).toBe(true);
  });

  it('works for a span inside one day, and an absent span never holds', () => {
    const noon = { from: '12:00', to: '13:00', until: '2030-01-03' };
    expect(reachesQuietHours(noon, at(1, 12, 30), 60)).toBe(true);
    expect(reachesQuietHours(noon, at(1, 13), 60)).toBe(false);
    expect(reachesQuietHours(undefined, at(1, 23, 30), 5400)).toBe(false);
  });

  it('ends by itself: the span that begins on the last date holds to its end, the next one does not', () => {
    for (const t of [at(3, 22, 59), at(3, 23), at(4, 0), at(4, 4, 29)]) expect(reachesQuietHours(night, t, 60)).toBe(true);
    for (const t of [at(4, 4, 30), at(4, 23), at(5, 1)]) expect(reachesQuietHours(night, t, 5400)).toBe(false);
    expect(reachesQuietHours(night, at(4, 5), 3 * 86400)).toBe(false);
  });

  it('a value that cannot be read is none: the file is still read, and the rest of the machine stays', () => {
    const file = (quietHours: unknown) => MachinesFileSchema.parse({ schemaVersion: 3, machines: { m: { maxRuns: 3, quietHours } } }).machines.m;
    expect(file(night)?.quietHours).toEqual(night);
    for (const bad of [{ from: '24:00', to: '04:30' }, { from: '9:00', to: '10:00' }, { from: '23:00', to: '23:00' }, { from: '23:00' }, { from: '23:00', to: '04:30' }, { ...night, until: '2030-02-31' }, { ...night, zone: 'x' }, 'x', null]) {
      expect(file(bad)?.quietHours).toBeUndefined();
      expect(file(bad)?.maxRuns).toBe(3);
    }
  });
});

describe('machines.json resolution', () => {
  const file = MachinesFileSchema.parse({
    schemaVersion: 3,
    machines: {
      m1: { workspaces: { p1: { plugin: 'workspace-git-worktree', options: { repo: '/a' } }, '*': { plugin: 'workspace-none', options: { dir: '/d' } } } },
      m2: { workspaces: { p1: { plugin: 'workspace-git-worktree', options: { repo: '/b' } } } },
    },
  });

  it('gives the same project a different folder on each machine', () => {
    expect(resolveWorkspace(file, 'm1', 'p1')).toMatchObject({ kind: 'mapped', entry: { options: { repo: '/a' } } });
    expect(resolveWorkspace(file, 'm2', 'p1')).toMatchObject({ kind: 'mapped', entry: { options: { repo: '/b' } } });
  });

  it('uses the * entry for a task with no project, and the run folder when there is none', () => {
    expect(resolveWorkspace(file, 'm1', null)).toMatchObject({ kind: 'mapped', entry: { options: { dir: '/d' } } });
    expect(resolveWorkspace(file, 'm2', null)).toEqual({ kind: 'default' });
    expect(resolveWorkspace(file, 'unknown-machine', null)).toEqual({ kind: 'default' });
  });

  it('never guesses: a project with no entry on this machine is unmapped, even when the machine has a * entry', () => {
    expect(resolveWorkspace(file, 'm1', 'p9')).toEqual({ kind: 'unmapped', machineId: 'm1', project: 'p9' });
    expect(resolveWorkspace(file, 'unknown-machine', 'p1')).toEqual({ kind: 'unmapped', machineId: 'unknown-machine', project: 'p1' });
  });

  it('is a versioned file that refuses extra keys', () => {
    expect(MachinesFileSchema.safeParse({ machines: {} }).success).toBe(false);
    expect(MachinesFileSchema.safeParse({ schemaVersion: 3, machines: { m: { workspaces: { p: { plugin: 'x', folder: '/no' } } } } }).success).toBe(false);
    expect(MachinesFileSchema.safeParse({ schemaVersion: 3, machines: { m: { folder: '/no' } } }).success).toBe(false);
    // The old shape is not read as version 2: it must go through the upgrade.
    expect(MachinesFileSchema.safeParse({ schemaVersion: 1, machines: {} }).success).toBe(false);
  });

  it('takes a link, a cap and per-machine provider executables; keeps the machine order of the file', () => {
    const f = MachinesFileSchema.parse({
      schemaVersion: 3,
      machines: {
        zed: { link: { plugin: 'link-ssh', options: { host: 'h' } }, maxRuns: 2, workspaces: {}, providers: { claude: { executable: '/opt/claude' } } },
        alpha: { link: { plugin: 'link-ssh' } },
      },
    });
    expect(Object.keys(f.machines)).toEqual(['zed', 'alpha']);
    expect(f.machines.zed).toMatchObject({ maxRuns: 2, providers: { claude: { executable: '/opt/claude' } } });
    expect(f.machines.alpha).toEqual({ link: { plugin: 'link-ssh', options: {} }, workspaces: {} });
    expect(MachinesFileSchema.safeParse({ schemaVersion: 3, machines: { m: { maxRuns: 0 } } }).success).toBe(false);
    expect(MachinesFileSchema.safeParse({ schemaVersion: 3, machines: { m: { providers: { claude: { executable: '/x', args: [] } } } } }).success).toBe(false);
  });
});

describe('machines.json upgrade', () => {
  const v1 = { schemaVersion: 1, machines: { m1: { p1: { plugin: 'workspace-none', options: { dir: '/x' } }, '*': { plugin: 'workspace-none', options: {} } }, m2: {} } };

  it('wraps each machine project map under workspaces, for version 1 and for a file with no version', () => {
    for (const raw of [v1, { machines: v1.machines }]) {
      const r = upgradeMachinesDoc('f', raw);
      expect(r.migrated).toBe(true);
      const parsed = MachinesFileSchema.parse(r.doc);
      expect(parsed.schemaVersion).toBe(FORMAT_VERSIONS.machines);
      expect(parsed.machines.m1?.workspaces.p1).toEqual({ plugin: 'workspace-none', options: { dir: '/x' } });
      expect(parsed.machines.m2).toEqual({ workspaces: {} });
      expect(resolveWorkspace(parsed, 'm1', 'p1')).toMatchObject({ kind: 'mapped' });
    }
  });

  it('leaves a current file alone, refuses a newer one by name, and leaves a non-object for the schema', () => {
    const cur = { schemaVersion: 3, machines: {} };
    expect(upgradeMachinesDoc('f', cur)).toEqual({ doc: cur, migrated: false });
    expect(() => upgradeMachinesDoc('machines.json', { schemaVersion: 4, machines: {} })).toThrow(/machines\.json.*newer version/s);
    expect(() => upgradeMachinesDoc('f', { schemaVersion: 'x' })).toThrow(/whole number/);
    expect(upgradeMachinesDoc('f', [1])).toEqual({ doc: [1], migrated: false });
  });

  it('does not touch the input and keeps an entry that is not an object for the schema to name', () => {
    const raw = JSON.parse(JSON.stringify(v1));
    upgradeMachinesDoc('f', raw);
    expect(raw).toEqual(v1);
    const bad = upgradeMachinesDoc('f', { schemaVersion: 1, machines: { m: 5 } });
    expect(MachinesFileSchema.safeParse(bad.doc).success).toBe(false);
  });
});

describe('profile placement', () => {
  const base = { model: 'm', timeoutSec: 10, prefer: ['p'] };
  it('is local or any, and absent means the profile keeps its runs local', () => {
    expect(ProfileBodySchema.parse(base).placement).toBeUndefined();
    expect(ProfileBodySchema.parse({ ...base, placement: 'any' }).placement).toBe('any');
    expect(ProfileBodySchema.safeParse({ ...base, placement: 'remote' }).success).toBe(false);
  });
});

describe('machines.json version 3 (resident runner)', () => {
  it('accepts a runner entry, refuses a machine with both link and runner, and an unknown runner option', () => {
    expect(MachinesFileSchema.safeParse({ schemaVersion: 3, machines: { mac: { runner: {}, workspaces: {} } } }).success).toBe(true);
    expect(MachinesFileSchema.safeParse({ schemaVersion: 3, machines: { mac: { runner: {}, link: { plugin: 'link-ssh' }, workspaces: {} } } }).success).toBe(false);
    expect(MachinesFileSchema.safeParse({ schemaVersion: 3, machines: { mac: { runner: { host: 'x' }, workspaces: {} } } }).success).toBe(false);
  });

  it('refuses a runner entry under a machine id that a runner credential cannot be issued for', () => {
    const r = MachinesFileSchema.safeParse({ schemaVersion: 3, machines: { build_pc: { runner: {}, workspaces: {} } } });
    expect(r.success).toBe(false);
    expect(MachinesFileSchema.safeParse({ schemaVersion: 3, machines: { build_pc: { workspaces: {} } } }).success).toBe(true);
  });

  it('upgrades a version 2 file by the number only, and a version 1 file through the workspace step', () => {
    const v2 = { schemaVersion: 2, machines: { b2: { link: { plugin: 'link-ssh' }, workspaces: {} } } };
    expect(upgradeMachinesDoc('f', v2)).toEqual({ doc: { schemaVersion: 3, machines: v2.machines }, migrated: true });
    const v1 = { schemaVersion: 1, machines: { m: { p: { plugin: 'x' } } } };
    expect(upgradeMachinesDoc('f', v1)).toEqual({ doc: { schemaVersion: 3, machines: { m: { workspaces: { p: { plugin: 'x' } } } } }, migrated: true });
  });
});

describe('project keys and provider limits of machines.json (placement.md 1)', () => {
  it('a key is an id, one trailing * after a prefix, or * alone', () => {
    for (const k of ['p', 'P-acme-*', '*']) expect(isProjectKey(k)).toBe(true);
    for (const k of ['*x', 'a*b', 'a**', 'P-*-x']) expect(isProjectKey(k)).toBe(false);
  });

  it('the exact key wins, then the longest prefix; the bare * never serves a project', () => {
    expect(matchProjectKey(['P-acme-*', 'P-acme-a', '*'], 'P-acme-a')).toBe('P-acme-a');
    expect(matchProjectKey(['P-*', 'P-acme-*'], 'P-acme-b')).toBe('P-acme-*');
    expect(matchProjectKey(['P-*'], 'Q-1')).toBeUndefined();
    expect(matchProjectKey(['*'], 'p')).toBeUndefined();
    expect(matchProjectKey(['P-acme-*'], 'P-acme-')).toBe('P-acme-*');
  });

  it('workspaceEntryFor: a task without a project uses *, a project never falls back to it', () => {
    const ws = { '*': { plugin: 'n', options: {} }, 'P-*': { plugin: 'g', options: {} } };
    expect(workspaceEntryFor(ws, null)?.plugin).toBe('n');
    expect(workspaceEntryFor(ws, 'P-1')?.plugin).toBe('g');
    expect(workspaceEntryFor(ws, 'Q-1')).toBeUndefined();
  });

  it('workspaceEntryFor: a repository is chosen by name, a catch-all entry that names one serves nobody', () => {
    const docs = { plugin: 'workspace-git-clone', options: { repo: 'docs' } };
    const code = { plugin: 'workspace-git-clone', options: { repo: 'code' } };
    const ws = { '*': docs, 'P-*': docs, 'P-acme-*': code, 'P-tool': docs };
    expect(workspaceEntryFor(ws, 'P-new')).toBeUndefined();
    expect(workspaceEntryFor(ws, null)).toBeUndefined();
    expect(workspaceEntryFor(ws, 'P-acme-b')).toBe(code);
    expect(workspaceEntryFor(ws, 'P-tool')).toBe(docs);
  });

  it('the file accepts providerLimits and pattern keys, and refuses a bad key, a zero limit and an unknown limit field', () => {
    const base = { schemaVersion: FORMAT_VERSIONS.machines, machines: { m: { workspaces: { 'P-acme-*': { plugin: 'workspace-p4' } } } }, providerLimits: { claude: { maxRuns: 3 } } };
    expect(MachinesFileSchema.safeParse(base).success).toBe(true);
    expect(MachinesFileSchema.safeParse({ ...base, machines: { m: { workspaces: { 'a*b': { plugin: 'x' } } } } }).success).toBe(false);
    expect(MachinesFileSchema.safeParse({ ...base, providerLimits: { claude: { maxRuns: 0 } } }).success).toBe(false);
    expect(MachinesFileSchema.safeParse({ ...base, providerLimits: { claude: { maxRuns: 1, extra: 1 } } }).success).toBe(false);
    const { providerLimits: _drop, ...without } = base;
    expect(MachinesFileSchema.safeParse(without).success).toBe(true);
  });
});
