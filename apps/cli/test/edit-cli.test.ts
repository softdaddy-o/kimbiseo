import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim task body`, `kim roadmap edit` and `kim project set --title/--text` (web-edit.md): the commands the web page also reaches.

const homes: TestHome[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
  for (const f of folders.splice(0)) await removeDirPatiently(f);
});

const fixture = {
  format: 'song-roadmap-export/1',
  projects: [{ legacyId: 'alpha', order: 0, title: 'Alpha', status: 'active', legacyStatus: 'active', goal: { text: 'Build alpha' }, settings: {} }],
  milestones: [{ legacyId: 'alpha/M1', projectLegacyId: 'alpha', order: 1, status: 'pending', goal: { title: 'First', goal: 'g', deliverable: 'd', success: 's' }, dependsOn: [] }],
  reports: [],
};

describe('edit commands', () => {
  it('sets a task description, a milestone text and a project name and text; a repeat changes nothing; bad input exits 2', async () => {
    const home = makeHome();
    homes.push(home);
    const dir = mkdtempSync(join(tmpdir(), 'kb-edit-'));
    folders.push(dir);
    const file = join(dir, 'roadmap.json');
    writeFileSync(file, JSON.stringify(fixture));
    expect((await kim(home, ['import', 'roadmap', file])).code).toBe(0);

    const id = await seedTask(home, 'work');
    const body = await kim(home, ['task', 'body', id, 'A', 'fuller', 'description']);
    expect(body.code, body.stderr).toBe(0);
    expect(body.stdout.trim()).toBe(`description of #${id} set (20 characters)`);
    expect(JSON.parse((await kim(home, ['show', id, '--json'])).stdout).task.body).toMatchObject({ description: 'A fuller description' });
    const same = await kim(home, ['task', 'body', id, 'A', 'fuller', 'description']);
    expect(same.stdout.trim()).toBe(`description of #${id} unchanged (20 characters)`);

    const m = await kim(home, ['roadmap', 'edit', 'alpha', 'M1', '--title', 'First, renamed', '--success', 'It works']);
    expect(m.code, m.stderr).toBe(0);
    expect(m.stdout.trim()).toBe('milestone alpha/M1: changed title, success');
    const shown = JSON.parse((await kim(home, ['roadmap', 'show', 'alpha', '--json'])).stdout) as { milestones: Array<{ id: string; title: string; success: string; goal: string }> };
    expect(shown.milestones[0]).toMatchObject({ id: 'alpha/M1', title: 'First, renamed', success: 'It works', goal: 'g' });
    expect((await kim(home, ['roadmap', 'edit', 'alpha', 'M1', '--title', 'First, renamed'])).stdout.trim()).toBe('milestone alpha/M1: unchanged');
    expect((await kim(home, ['roadmap', 'edit', 'alpha', 'M1'])).code).toBe(2);
    expect((await kim(home, ['roadmap', 'edit', 'alpha', 'nope', '--title', 'x'])).code).toBe(2);
    expect((await kim(home, ['roadmap', 'edit', 'alpha', 'M1', '--title', '  '])).code).toBe(2);

    const p = await kim(home, ['project', 'set', 'alpha', '--title', 'Alpha 2', '--text', 'New goal text']);
    expect(p.code, p.stderr).toBe(0);
    expect(p.stdout.trim()).toBe('project alpha: changed title, text');
    const list = JSON.parse((await kim(home, ['roadmap', '--json'])).stdout) as { groups: Array<{ rows: Array<{ id: string; title: string }> }> };
    expect(list.groups.flatMap((g) => g.rows).find((r) => r.id === 'alpha')?.title).toBe('Alpha 2');
    expect((await kim(home, ['project', 'set', 'alpha', '--title', ''])).code).toBe(2);
  });
});

describe('options that kim roadmap and its subcommands share', () => {
  it('go to the subcommand they are written after (--group, --json)', async () => {
    const home = makeHome();
    homes.push(home);
    const dir = mkdtempSync(join(tmpdir(), 'kb-grp-'));
    folders.push(dir);
    const file = join(dir, 'roadmap.json');
    writeFileSync(file, JSON.stringify(fixture));
    expect((await kim(home, ['import', 'roadmap', file])).code).toBe(0);
    const id = await seedTask(home, 'group it');
    const set = await kim(home, ['roadmap', 'goal', 'set', 'alpha', '--task', id, '--group', 'Infra', '--json']);
    expect(set.code, set.stderr).toBe(0);
    expect(() => JSON.parse(set.stdout)).not.toThrow();
    const list = JSON.parse((await kim(home, ['roadmap', '--group', 'Infra', '--json'])).stdout) as { groups: Array<{ rows: Array<{ id: string }> }> };
    expect(list.groups.flatMap((g) => g.rows).map((r) => r.id)).toEqual(['alpha']);
  });
});

describe('kim task promote and demote', () => {
  it('moves a task between backlog and ready, needs a reason, and prints a refusal', async () => {
    const home = makeHome();
    homes.push(home);
    const id = await seedTask(home, 'work', { state: 'backlog' });
    expect((await kim(home, ['task', 'promote', id])).code).not.toBe(0);
    const up = await kim(home, ['task', 'promote', id, '--reason', 'go']);
    expect(up.code, up.stderr).toBe(0);
    expect(up.stdout.trim()).toBe(`promote: task #${id} is now ready`);
    const again = await kim(home, ['task', 'promote', id, '--reason', 'go']);
    expect(again.code).toBe(2);
    expect(again.stderr).toContain('promote refused: not-backlog');
    const down = await kim(home, ['task', 'demote', id, '--reason', 'wait']);
    expect(down.code, down.stderr).toBe(0);
    expect(down.stdout.trim()).toBe(`demote: task #${id} is now backlog`);
  });
});
