import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { kim, makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim import roadmap` through the command line, on a real database in a throwaway home. The data is made up.

const homes: TestHome[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
  for (const f of folders.splice(0)) await removeDirPatiently(f);
});

const AT = '2030-01-01T00:00:00.000Z';
const row = (legacyId: string, over: Record<string, unknown>) => ({ legacyId, ref: `/results/${legacyId}.md`, status: 'final', createdAt: AT, statusAt: AT, origin: 'index:alpha', kind: 'report', ...over });
const fixture = {
  format: 'song-roadmap-export/1',
  projects: [
    { legacyId: 'alpha', order: 0, title: 'Alpha', status: 'active', legacyStatus: 'active', goal: { text: 'Build alpha' }, settings: { workspace: null, memo: [] } },
    { legacyId: 'beta', order: 1, title: 'Beta', status: 'done', legacyStatus: 'done', goal: { text: 'Done' }, settings: {} },
  ],
  milestones: [
    { legacyId: 'alpha/M1', projectLegacyId: 'alpha', order: 1, status: 'done', goal: { title: 'First', goal: null, deliverable: null, success: 's' }, dependsOn: [] },
    { legacyId: 'alpha/M2', projectLegacyId: 'alpha', order: 2, status: 'pending', goal: { title: 'Second' }, dependsOn: ['alpha/M1'] },
  ],
  reports: [row('1', { projectLegacyId: 'alpha' }), row('2', { projectLegacyId: 'alpha', ref: 'https://tracker.example.test/ALPHA-1' }), row('3', { taskLegacyId: 'T-1' }), row('4', { taskLegacyId: 'T-2', skipped: 'auto-alert' })],
};

describe('kim import roadmap', () => {
  it('dry run writes nothing, a task-level report without a map is refused, and --allow-unresolved imports the rest once', async () => {
    const home = makeHome();
    homes.push(home);
    const dir = mkdtempSync(join(tmpdir(), 'kb-roadmap-'));
    folders.push(dir);
    const file = join(dir, 'roadmap.json');
    writeFileSync(file, JSON.stringify(fixture));

    const dry = await kim(home, ['import', 'roadmap', file, '--dry-run', '--json']);
    expect(dry.code, dry.stderr).toBe(0);
    expect(JSON.parse(dry.stdout)).toMatchObject({ outcome: 'dry-run', wouldRefuse: 'unresolved-task-ids', unresolved: ['T-1'], counts: { projects: { insert: 2 }, milestones: { insert: 2 } } });

    const refused = await kim(home, ['import', 'roadmap', file]);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toMatch(/unresolved task ids \(1\): T-1/);
    expect(refused.stdout).toMatch(/nothing was written/);

    const mapOut = join(dir, 'ids.json');
    const first = await kim(home, ['import', 'roadmap', file, '--allow-unresolved', '--map-out', mapOut, '--json']);
    expect(first.code, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ ok: true, outcome: 'applied', counts: { projects: { insert: 2 }, milestones: { insert: 2 }, reports: { insert: 2, skipped: 2 } } });
    expect(JSON.parse(readFileSync(mapOut, 'utf8'))).toMatchObject({ projects: { alpha: 'alpha', beta: 'beta' }, milestones: { 'alpha/M2': 'alpha/M2' } });

    const released = await kim(home, ['import', 'roadmap', '--release', 'alpha', 'beta', '--json']);
    expect(released.code, released.stderr).toBe(0);
    expect(JSON.parse(released.stdout)).toEqual({ ok: true, released: 2, unknown: [] });
    const unknown = await kim(home, ['import', 'roadmap', '--release', 'alpha', 'nope']);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toMatch(/unknown project\(s\).*: nope/);
    const none = await kim(home, ['import', 'roadmap']);
    expect(none.code).toBe(1);
    expect(none.stderr).toMatch(/a roadmap file is needed/);

    const again = await kim(home, ['import', 'roadmap', file, '--allow-unresolved', '--json']);
    expect(JSON.parse(again.stdout)).toMatchObject({ outcome: 'applied', counts: { projects: { insert: 0, update: 0, unchanged: 2 }, milestones: { insert: 0, unchanged: 2 }, reports: { insert: 0, unchanged: 2 } } });
  });

  it('refuses a file that is not valid before writing anything and names the rows', async () => {
    const home = makeHome();
    homes.push(home);
    const dir = mkdtempSync(join(tmpdir(), 'kb-roadmap-'));
    folders.push(dir);
    const file = join(dir, 'bad.json');
    writeFileSync(file, JSON.stringify({ ...fixture, projects: [{ ...fixture.projects[0], status: 'gone' }] }));
    const r = await kim(home, ['import', 'roadmap', file]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/projects\[0\]\.status/);
    expect(r.stderr).toMatch(/nothing was written/);
  });
});
