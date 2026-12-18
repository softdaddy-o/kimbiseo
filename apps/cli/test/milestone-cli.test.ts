import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim task milestone` and `kim roadmap status`: the roadmap is written where the work happens, with kim commands.

const homes: TestHome[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
  for (const f of folders.splice(0)) await removeDirPatiently(f);
});

const fixture = {
  format: 'song-roadmap-export/1',
  projects: [
    { legacyId: 'alpha', order: 0, title: 'Alpha', status: 'active', legacyStatus: 'active', goal: { text: 'Build alpha' }, settings: {} },
    { legacyId: 'beta', order: 1, title: 'Beta', status: 'active', legacyStatus: 'active', goal: { text: 'Build beta' }, settings: {} },
  ],
  milestones: [
    { legacyId: 'alpha/M1', projectLegacyId: 'alpha', order: 1, status: 'pending', goal: { title: 'First', goal: 'g', deliverable: 'd', success: 's' }, dependsOn: [] },
    { legacyId: 'alpha/M2', projectLegacyId: 'alpha', order: 2, status: 'pending', goal: { title: 'Second' }, dependsOn: ['alpha/M1'] },
    { legacyId: 'beta/M1', projectLegacyId: 'beta', order: 1, status: 'pending', goal: { title: 'Other' }, dependsOn: [] },
  ],
  reports: [],
};

describe('kim task milestone and kim roadmap status', () => {
  it('links a task to a milestone and unlinks it; sets a milestone status; refuses a bad value, an unknown milestone and a project mismatch', async () => {
    const home = makeHome();
    homes.push(home);
    const dir = mkdtempSync(join(tmpdir(), 'kb-ms-'));
    folders.push(dir);
    const file = join(dir, 'roadmap.json');
    writeFileSync(file, JSON.stringify(fixture));
    expect((await kim(home, ['import', 'roadmap', file])).code).toBe(0);
    const id = await seedTask(home, 'work');
    expect((await kim(home, ['task', 'project', id, 'alpha'])).code).toBe(0);

    const linked = await kim(home, ['task', 'milestone', id, 'alpha/M1']);
    expect(linked.code, linked.stderr).toBe(0);
    expect(linked.stdout.trim()).toBe(`milestone of #${id}: alpha/M1`);
    expect(JSON.parse((await kim(home, ['show', id, '--json'])).stdout).task.milestone).toBe('alpha/M1');
    const shown = JSON.parse((await kim(home, ['roadmap', 'show', 'alpha', '--json'])).stdout) as { milestones: Array<{ id: string; tasks?: unknown }> };
    expect(JSON.stringify(shown)).toContain('alpha/M1');
    const unknown = await kim(home, ['task', 'milestone', id, 'alpha/none-such']);
    expect(unknown.code).toBe(2);
    expect(unknown.stderr).toMatch(/milestone-unknown/);
    const other = await kim(home, ['task', 'milestone', id, 'beta/M1']);
    expect(other.code).toBe(2);
    expect(other.stderr).toMatch(/milestone-project-mismatch/);
    expect((await kim(home, ['task', 'milestone', id, 'M2'])).stdout.trim()).toBe(`milestone of #${id}: alpha/M2`);
    expect((await kim(home, ['task', 'milestone', id, 'none'])).code).toBe(0);
    expect(JSON.parse((await kim(home, ['show', id, '--json'])).stdout).task.milestone).toBeNull();

    const set = await kim(home, ['roadmap', 'status', 'alpha', 'alpha/M1', 'done']);
    expect(set.code, set.stderr).toBe(0);
    expect(set.stdout.trim()).toBe('milestone alpha/M1: pending -> done');
    expect((await kim(home, ['roadmap', 'status', 'alpha', 'M2', 'active'])).stdout.trim()).toBe('milestone alpha/M2: pending -> active');
    expect((await kim(home, ['roadmap', 'status', 'alpha', 'alpha/M1', 'done'])).stdout.trim()).toBe('milestone alpha/M1: already done');
    const view = JSON.parse((await kim(home, ['roadmap', 'show', 'alpha', '--json'])).stdout) as { milestones: Array<{ id: string; status?: string; state?: string }> };
    const stateOf = (mid: string) => view.milestones.find((x) => x.id === mid);
    expect(JSON.stringify(stateOf('alpha/M1'))).toContain('done');
    expect(JSON.stringify(stateOf('alpha/M2'))).toContain('active');
    expect((await kim(home, ['roadmap', 'status', 'alpha', 'alpha/M1', 'finished'])).code).toBe(2);
    expect((await kim(home, ['roadmap', 'status', 'alpha', 'alpha/M9', 'done'])).code).toBe(2);
  });
});

describe('kim roadmap add-milestone', () => {
  it('adds a milestone after another (later ones move down), repeats without change, and refuses a changed repeat, a bad id, an unknown dependency and an unknown anchor', async () => {
    const home = makeHome();
    homes.push(home);
    const dir = mkdtempSync(join(tmpdir(), 'kb-ms-'));
    folders.push(dir);
    const file = join(dir, 'roadmap.json');
    writeFileSync(file, JSON.stringify(fixture));
    expect((await kim(home, ['import', 'roadmap', file])).code).toBe(0);
    const add = ['roadmap', 'add-milestone', 'alpha', 'alpha/M3', '--title', 'Third', '--goal', 'g1\ng2', '--deliverable', 'd', '--success', 's1\ns2', '--after', 'alpha/M1', '--json'];
    const r = await kim(home, add);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, id: 'alpha/M3', order: 2, moved: 1 });
    const shown = JSON.parse((await kim(home, ['roadmap', 'show', 'alpha', '--json'])).stdout);
    expect(shown.milestones.map((m: { id: string; order: number }) => [m.id, m.order])).toEqual([['alpha/M1', 1], ['alpha/M3', 2], ['alpha/M2', 3]]);
    expect(shown.milestones[1]).toMatchObject({ title: 'Third', goal: 'g1\ng2', success: 's1\ns2' });
    const again = await kim(home, add);
    expect(JSON.parse(again.stdout)).toMatchObject({ ok: true, unchanged: true });
    const changed = await kim(home, ['roadmap', 'add-milestone', 'alpha', 'alpha/M3', '--title', 'Other', '--goal', 'x', '--deliverable', 'x', '--success', 'x', '--json']);
    expect(changed.code).toBe(2);
    expect(JSON.parse(changed.stdout).reason).toBe('exists-other-content');
    const bad = await kim(home, ['roadmap', 'add-milestone', 'alpha', 'beta/M9', '--title', 't', '--goal', 'g', '--deliverable', 'd', '--success', 's', '--json']);
    expect(bad.code).toBe(2);
    const dep = await kim(home, ['roadmap', 'add-milestone', 'alpha', 'alpha/M4', '--title', 't', '--goal', 'g', '--deliverable', 'd', '--success', 's', '--depends-on', 'M9', '--json']);
    expect(dep.code).toBe(2);
    const anchor = await kim(home, ['roadmap', 'add-milestone', 'alpha', 'alpha/M5', '--title', 't', '--goal', 'g', '--deliverable', 'd', '--success', 's', '--after', 'nope', '--json']);
    expect(anchor.code).toBe(2);
    const end = await kim(home, ['roadmap', 'add-milestone', 'alpha', 'alpha/M6', '--title', 'Last', '--goal', 'g', '--deliverable', 'd', '--success', 's', '--depends-on', 'M1', '--json']);
    expect(JSON.parse(end.stdout)).toMatchObject({ ok: true, moved: 0 });
  });
});
