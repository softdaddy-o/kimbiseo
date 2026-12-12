import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, runToEnd } from './helpers.js';
import type { TestHome } from './helpers.js';

// The read-only views that the web pages repeat (#1969): each has a command with the same content.

const homes: TestHome[] = [];
const fresh = () => {
  const h = makeHome();
  homes.push(h);
  return h;
};
afterEach(() => {
  for (const h of homes.splice(0)) h.cleanup();
});

describe('kim status', () => {
  it('prints the dispatcher numbers in text and in json', async () => {
    const home = fresh();
    const text = await kim(home, ['status']);
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toMatch(/dispatcher: 0 active run\(s\), 0 ready, 0 running/);
    const json = await kim(home, ['status', '--json']);
    expect(JSON.parse(json.stdout)).toMatchObject({ dispatcher: { activeRuns: 0, ready: 0, running: 0 } });
  });
});

describe('kim sessions', () => {
  it('says so when no run is active, also after a run has ended, and gives a json list', async () => {
    const home = fresh();
    const none = await kim(home, ['sessions']);
    expect(none.code, none.stderr).toBe(0);
    expect(none.stdout).toContain('no run is active');
    const done = await runToEnd(home, 'say hello in one word');
    expect(done.code, done.stderr + done.stdout).toBe(0);
    const after = await kim(home, ['sessions', '--json']);
    expect(JSON.parse(after.stdout)).toEqual([]);
  });
});

describe('kim grant directives', () => {
  it('lists none on a new home, refuses an unknown state, and gives json', async () => {
    const home = fresh();
    const r = await kim(home, ['grant', 'directives']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('no directive');
    expect(JSON.parse((await kim(home, ['grant', 'directives', '--json', '--resource', 'x'])).stdout)).toEqual([]);
    const bad = await kim(home, ['grant', 'directives', '--state', 'weird']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('--state is one of');
  });
});

describe('kim machines', () => {
  it('prints the machines of the report and gives the same as json', async () => {
    const home = fresh();
    const text = await kim(home, ['machines']);
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toContain('Machines');
    const json = await kim(home, ['machines', '--json']);
    expect(Array.isArray(JSON.parse(json.stdout))).toBe(true);
  });
});

describe('kim roadmap and kim roadmap show', () => {
  it('lists in two levels: the list with groups and ranks, the detail of one project, and project set changes the grouping', async () => {
    const home = fresh();
    expect((await kim(home, ['roadmap'])).stdout).toContain('no project');
    const none = await kim(home, ['roadmap', 'show', 'nope']);
    expect(none.code).toBe(1);
    expect(none.stderr).toContain('no project nope');

    const dir = mkdtempSync(join(tmpdir(), 'kb-roadmap-show-'));
    try {
      const file = join(dir, 'roadmap.json');
      writeFileSync(
        file,
        JSON.stringify({
          format: 'song-roadmap-export/1',
          projects: [
            { legacyId: 'alpha', order: 5, title: 'Alpha', status: 'active', legacyStatus: 'active', goal: { text: 'Build alpha', track: 'personal' }, settings: {} },
            { legacyId: 'beta', order: 2, title: 'Beta', status: 'planned', legacyStatus: 'planned', goal: { text: 'Beta', track: 'team' }, settings: {} },
            { legacyId: 'gone', order: 1, title: 'Gone', status: 'retired', legacyStatus: 'retired', goal: { text: 'Gone' }, settings: {} },
          ],
          milestones: [
            { legacyId: 'alpha/M2', projectLegacyId: 'alpha', order: 2, status: 'pending', goal: { title: 'Second' }, dependsOn: ['alpha/M1'] },
            { legacyId: 'alpha/M1', projectLegacyId: 'alpha', order: 1, status: 'done', goal: { title: 'First', goal: 'g', deliverable: 'd', success: 's' }, dependsOn: [] },
          ],
          reports: [],
        }),
      );
      const imp = await kim(home, ['import', 'roadmap', file]);
      expect(imp.code, imp.stderr + imp.stdout).toBe(0);
    } finally {
      await removeDirPatiently(dir);
    }
    const text = await kim(home, ['roadmap', 'show', 'alpha']);
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toContain('alpha [active] Alpha (2 milestone(s); no tasks)');
    expect(text.stdout.indexOf('1. [done] First')).toBeLessThan(text.stdout.indexOf('2. [pending] Second'));
    expect(text.stdout).toContain('success: s');
    const json = JSON.parse((await kim(home, ['roadmap', 'show', 'alpha', '--json'])).stdout);
    expect(json.milestones.map((m: { id: string }) => m.id)).toEqual(['alpha/M1', 'alpha/M2']);
    expect(json.milestones[0]).toMatchObject({ title: 'First', goal: 'g', deliverable: 'd', success: 's', tasks: { total: 0 } });
    expect((await kim(home, ['roadmap', 'show'])).code).not.toBe(0);

    // the list: groups by the imported track, ordered by rank; the ended project is hidden until --all
    const list = await kim(home, ['roadmap']);
    expect(list.code, list.stderr).toBe(0);
    expect(list.stdout).toContain('team (1)');
    expect(list.stdout).toContain('personal (1)');
    expect(list.stdout.indexOf('team (1)')).toBeLessThan(list.stdout.indexOf('personal (1)'));
    expect(list.stdout).toMatch(/alpha {2}\[active\] {2}Alpha {2}1\/2 {2}now: Second/);
    expect(list.stdout).toContain('1 ended hidden');
    expect((await kim(home, ['roadmap', '--all'])).stdout).toContain('gone');

    const set = await kim(home, ['project', 'set', 'alpha', '--group', 'Products', '--tag', 'web', '--tag', 'ai', '--rank', '1']);
    expect(set.code, set.stderr).toBe(0);
    const grouped = JSON.parse((await kim(home, ['roadmap', '--json'])).stdout);
    expect(grouped.groups.map((g: { name: string }) => g.name)).toEqual(['Products', 'team']);
    expect(grouped.groups[0].rows[0]).toMatchObject({ id: 'alpha', group: 'Products', tags: ['web', 'ai'], rank: 1 });
    expect((await kim(home, ['roadmap', '--group-by', 'tag'])).stdout).toContain('ai (1)');
    expect((await kim(home, ['roadmap', '--tag', 'web', '--group-by', 'none'])).stdout).toMatch(/^ ?1 {2}alpha/);
    const shown = await kim(home, ['roadmap', 'show', 'alpha']);
    expect(shown.stdout).toContain('Build alpha');
    const bad = await kim(home, ['project', 'set', 'alpha', '--rank', 'x']);
    expect(bad.code).toBe(2);
    expect((await kim(home, ['project', 'set', 'nope', '--group', 'g'])).code).toBe(2);
    expect((await kim(home, ['project', 'set', 'alpha'])).code).toBe(2);
    await kim(home, ['project', 'set', 'alpha', '--group', 'none', '--untag', 'web', '--untag', 'ai', '--rank', 'none']);
    const cleared = JSON.parse((await kim(home, ['roadmap', '--json'])).stdout);
    expect(cleared.groups.flatMap((g: { rows: unknown[] }) => g.rows).find((r: { id: string }) => r.id === 'alpha')).toMatchObject({ group: 'personal', tags: [], rank: null });
  });
});

describe('kim placement', () => {
  it('shows providers and machines, kim status carries the summary, and the edits write machines.json and are refused when invalid', async () => {
    const home = fresh();
    const show = await kim(home, ['placement']);
    expect(show.code, show.stderr).toBe(0);
    expect(show.stdout).toContain('Providers (live runs / limit, all machines)');
    expect(show.stdout).toContain('Machines (live runs / limit)');
    expect((await kim(home, ['status'])).stdout).toMatch(/placement: providers .*machines /);
    expect(JSON.parse((await kim(home, ['placement', '--json'])).stdout)).toMatchObject({ providers: expect.any(Array), machines: expect.any(Array) });

    const set = await kim(home, ['placement', 'provider-max', 'claude', '2']);
    expect(set.code, set.stderr).toBe(0);
    expect(set.stdout).toContain('takes effect at the next server start');
    const map = await kim(home, ['placement', 'map', 'pc', 'P-acme-*', '--plugin', 'workspace-p4', '--option', 'allowOpenedInOwnChange=false', '--profile', 'p4-read']);
    expect(map.code, map.stderr).toBe(0);
    const file = JSON.parse(readFileSync(join(home.home, 'config', 'machines.json'), 'utf8'));
    expect(file.providerLimits).toEqual({ claude: { maxRuns: 2 } });
    expect(file.machines.pc.workspaces['P-acme-*']).toEqual({ plugin: 'workspace-p4', options: { allowOpenedInOwnChange: false }, profile: 'p4-read' });

    const bad = await kim(home, ['placement', 'provider-max', 'claude', '0']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('whole number');
    const badKey = await kim(home, ['placement', 'map', 'pc', 'a*b', '--plugin', 'workspace-none']);
    expect(badKey.code).toBe(2);
    expect(JSON.parse(readFileSync(join(home.home, 'config', 'machines.json'), 'utf8'))).toEqual(file);
    const cleared = await kim(home, ['placement', 'provider-max', 'claude', 'none']);
    expect(cleared.code, cleared.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(home.home, 'config', 'machines.json'), 'utf8')).providerLimits).toBeUndefined();
  });
});
