import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PlacementEditError, editMachinesFile, mapWorkspace, parseOptions, placementLines, placementSummary, setMachineMax, setMachineQuiet, setProviderMax, unmapWorkspace } from '../src/placement.js';

const dir = () => mkdtempSync(join(tmpdir(), 'kb-placement-'));
const read = (d: string) => JSON.parse(readFileSync(join(d, 'machines.json'), 'utf8'));

describe('editMachinesFile', () => {
  it('creates the file when absent, sets and clears a provider limit, and keeps a copy of the old file', () => {
    const d = dir();
    editMachinesFile(d, (doc) => setProviderMax(doc, 'claude', 3));
    expect(read(d)).toEqual({ schemaVersion: 3, machines: {}, providerLimits: { claude: { maxRuns: 3 } } });
    expect(readdirSync(d).filter((f) => f.includes('.bak-'))).toEqual([]);
    const r = editMachinesFile(d, (doc) => setProviderMax(doc, 'claude', null), () => new Date('2030-01-02T03:04:05Z'));
    expect(read(d)).toEqual({ schemaVersion: 3, machines: {} });
    expect(r.backup).toMatch(/machines\.json\.bak-20300102T030405\d*Z$/);
    expect(JSON.parse(readFileSync(r.backup as string, 'utf8')).providerLimits).toEqual({ claude: { maxRuns: 3 } });
  });

  it('sets and clears the quiet hours of a machine, and refuses a wrong span without writing', () => {
    const d = dir();
    writeFileSync(join(d, 'machines.json'), JSON.stringify({ schemaVersion: 3, machines: { pc: { maxRuns: 3 } } }));
    editMachinesFile(d, (doc) => setMachineQuiet(doc, 'pc', '23:00-04:30', '2030-01-31'));
    expect(read(d).machines.pc).toEqual({ maxRuns: 3, quietHours: { from: '23:00', to: '04:30', until: '2030-01-31' }, workspaces: {} });
    for (const bad of ['23:00', '23-04', '23:00-04:30-05:00', '25:00-04:30', '23:00-23:00']) expect(() => editMachinesFile(d, (doc) => setMachineQuiet(doc, 'pc', bad, '2030-01-31'))).toThrow(PlacementEditError);
    for (const until of [undefined, '2030-02-31', 'tomorrow']) expect(() => editMachinesFile(d, (doc) => setMachineQuiet(doc, 'pc', '23:00-04:30', until))).toThrow(PlacementEditError);
    expect(() => editMachinesFile(d, (doc) => setMachineQuiet(doc, 'nope', 'none'))).toThrow(/not in machines\.json/);
    expect(read(d).machines.pc.quietHours).toEqual({ from: '23:00', to: '04:30', until: '2030-01-31' });
    editMachinesFile(d, (doc) => setMachineQuiet(doc, 'pc', 'none'));
    expect(read(d).machines.pc).toEqual({ maxRuns: 3, workspaces: {} });
  });

  it('upgrades a version 2 file in the same write and keeps what it held', () => {
    const d = dir();
    writeFileSync(join(d, 'machines.json'), JSON.stringify({ schemaVersion: 2, machines: { pc: { maxRuns: 2, workspaces: { a: { plugin: 'workspace-none' } } } } }));
    editMachinesFile(d, (doc) => setMachineMax(doc, 'pc', 4));
    expect(read(d)).toEqual({ schemaVersion: 3, machines: { pc: { maxRuns: 4, workspaces: { a: { plugin: 'workspace-none', options: {} } } } } });
  });

  it('maps and unmaps a pattern key with a profile, and refuses a bad key, an unknown machine and an unreadable file without writing', () => {
    const d = dir();
    editMachinesFile(d, (doc) => mapWorkspace(doc, 'pc', 'P-acme-*', 'workspace-p4', parseOptions(['allowOpenedInOwnChange=false']), 'p4-read'));
    expect(read(d).machines.pc.workspaces['P-acme-*']).toEqual({ plugin: 'workspace-p4', options: { allowOpenedInOwnChange: false }, profile: 'p4-read' });
    const before = readFileSync(join(d, 'machines.json'), 'utf8');
    expect(() => editMachinesFile(d, (doc) => mapWorkspace(doc, 'pc', 'a*b', 'x', {}))).toThrow(PlacementEditError);
    expect(() => editMachinesFile(d, (doc) => setMachineMax(doc, 'nope', 2))).toThrow(/not in machines\.json/);
    expect(() => editMachinesFile(d, (doc) => setProviderMax(doc, 'claude', 0))).toThrow(/nothing was written/);
    expect(() => editMachinesFile(d, (doc) => unmapWorkspace(doc, 'pc', 'zzz'))).toThrow(/no workspace key/);
    expect(readFileSync(join(d, 'machines.json'), 'utf8')).toBe(before);
    editMachinesFile(d, (doc) => unmapWorkspace(doc, 'pc', 'P-acme-*'));
    expect(read(d).machines.pc.workspaces).toEqual({});
    writeFileSync(join(d, 'machines.json'), '{ not json');
    expect(() => editMachinesFile(d, (doc) => setProviderMax(doc, 'claude', 1))).toThrow(/cannot be read/);
  });

  it('refuses a plain secret in an option, before anything is written', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kbpl-'));
    try {
      expect(() => editMachinesFile(dir, (doc) => mapWorkspace(doc, 'pc', 'P-x', 'workspace-p4', { p4Password: 'abc' }))).toThrow(/secret/);
      expect(existsSync(join(dir, 'machines.json'))).toBe(false);
      expect(() => editMachinesFile(dir, (doc) => mapWorkspace(doc, 'pc', 'P-x', 'workspace-p4', { p4Password: { env: 'P4PASS' } }))).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a file written by a newer version', () => {
    const d = dir();
    writeFileSync(join(d, 'machines.json'), JSON.stringify({ schemaVersion: 99, machines: {} }));
    expect(() => editMachinesFile(d, (doc) => setProviderMax(doc, 'claude', 1))).toThrow(/newer version/);
  });
});

describe('parseOptions', () => {
  it('reads JSON values as JSON and the rest as text', () => {
    expect(parseOptions(['a=true', 'b=5', 'c=hello', 'd=some folder', 'e=a=b'])).toEqual({ a: true, b: 5, c: 'hello', d: 'some folder', e: 'a=b' });
    expect(() => parseOptions(['novalue'])).toThrow(PlacementEditError);
  });
});

describe('placement text', () => {
  const view = {
    providers: [{ id: 'claude', maxRuns: 3, live: 2 }, { id: 'codex', maxRuns: null, live: 0 }],
    machines: [
      { id: 'pc', local: true, via: null, maxRuns: null, effectiveMax: null, live: 2, workspaces: [{ key: 'P-acme-*', plugin: 'workspace-p4' }, { key: '*', plugin: 'workspace-none' }] },
      { id: 'mac', local: false, via: 'link-ssh', maxRuns: null, effectiveMax: 1, live: 0, workspaces: [] },
    ],
  };
  it('prints limits with live counts, the machines and their keys', () => {
    expect(placementLines(view)).toEqual([
      'Providers (live runs / limit, all machines)',
      '  claude: 2/3 (set in machines.json)',
      '  codex: 0/no limit',
      'Machines (live runs / limit)',
      '  pc (this machine): 2/no limit',
      '    P-acme-* -> workspace-p4',
      '    * (no project) -> workspace-none',
      '  mac via link-ssh: 0/1 (default)',
      '    no workspace mapped',
    ]);
    expect(placementSummary(view)).toBe('placement: providers claude 2/3; machines pc 2/no limit, mac 0/1 (kim placement shows it)');
  });
});
