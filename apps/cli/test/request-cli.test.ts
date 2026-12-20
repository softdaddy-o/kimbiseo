import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim request file|show|list|reject|withdraw` (write-requests.md 5) and the request item of `kim todo`.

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

describe('kim request', () => {
  it('files, lists, shows, withdraws and rejects; a refusal names its next step; the open request is a todo item', async () => {
    const home = makeHome();
    homes.push(home);
    const dir = mkdtempSync(join(tmpdir(), 'kb-req-'));
    folders.push(dir);
    const roadmap = join(dir, 'roadmap.json');
    writeFileSync(roadmap, JSON.stringify(fixture));
    expect((await kim(home, ['import', 'roadmap', roadmap])).code).toBe(0);
    const task = await seedTask(home, 'work');
    const args = join(dir, 'args.json');
    writeFileSync(args, JSON.stringify({ id: 'alpha/M1', set: { goal: 'new goal' }, expect: { goal: 'g' } }));

    const filed = await kim(home, ['request', 'file', 'milestone.set', '--task', task, '--args', args, '--json']);
    expect(filed.code, filed.stderr).toBe(0);
    const id = (JSON.parse(filed.stdout) as { id: string }).id;
    const text = await kim(home, ['request', 'list', '--state', 'open']);
    expect(text.stdout).toContain(id);
    expect(text.stdout).toMatch(/open\s+milestone\.set alpha\/M1/);
    expect((await kim(home, ['request', 'show', id])).stdout).toContain('would change goal: "g" -> "new goal"');
    expect((await kim(home, ['todo'])).stdout).toContain(`request:${id}`);

    const rejected = await kim(home, ['request', 'reject', id, '--reason', 'not now']);
    expect(rejected.stdout.trim()).toBe(`rejected request ${id}`);
    const again = await kim(home, ['request', 'withdraw', id]);
    expect(again.code).toBe(2);
    expect(again.stderr).toContain('refused: not-open (the request is already closed');
    expect((await kim(home, ['todo'])).stdout).not.toContain(`request:${id}`);
    expect((await kim(home, ['request', 'list', '--state', 'rejected'])).stdout).toContain(id);

    // a refusal: expect is missing
    writeFileSync(args, JSON.stringify({ id: 'alpha/M1', set: { goal: 'x' }, expect: {} }));
    const bad = await kim(home, ['request', 'file', 'milestone.set', '--task', task, '--args', args]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('refused: expect-required (name the value you saw');
    expect((await kim(home, ['request', 'file', 'milestone.drop', '--task', task, '--args', args])).code).toBe(2);
    const unreadable = await kim(home, ['request', 'file', 'milestone.set', '--task', task, '--args', join(dir, 'missing.json')]);
    expect(unreadable.code).toBe(2);
  });

  it('applies an open request, refuses a stale one with the current value, and the direct commands write at once on a task', async () => {
    const home = makeHome();
    homes.push(home);
    const dir = mkdtempSync(join(tmpdir(), 'kb-req-'));
    folders.push(dir);
    const roadmap = join(dir, 'roadmap.json');
    writeFileSync(roadmap, JSON.stringify(fixture));
    expect((await kim(home, ['import', 'roadmap', roadmap])).code).toBe(0);
    const task = await seedTask(home, 'work');
    const args = join(dir, 'args.json');
    writeFileSync(args, JSON.stringify({ id: 'alpha/M1', set: { goal: 'asked' }, expect: { goal: 'g' } }));
    const id = (JSON.parse((await kim(home, ['request', 'file', 'milestone.set', '--task', task, '--args', args, '--json'])).stdout) as { id: string }).id;
    // the target changes after the requester looked
    expect((await kim(home, ['roadmap', 'edit', 'alpha', 'M1', '--goal', 'someone else'])).code).toBe(0);
    const stale = await kim(home, ['request', 'apply', id]);
    expect(stale.code).toBe(2);
    expect(stale.stderr).toContain('refused: stale (the stored value changed');
    expect(JSON.parse((await kim(home, ['request', 'show', id, '--json'])).stdout).meta.state).toBe('open');
    // a request that is current applies
    writeFileSync(args, JSON.stringify({ id: 'alpha/M1', set: { goal: 'asked again' }, expect: { goal: 'someone else' } }));
    const id2 = (JSON.parse((await kim(home, ['request', 'file', 'milestone.set', '--task', task, '--args', args, '--json'])).stdout) as { id: string }).id;
    const applied = await kim(home, ['request', 'apply', id2]);
    expect(applied.stdout.trim()).toBe(`applied request ${id2}: changed goal`);
    expect((await kim(home, ['request', 'apply', id2])).stderr).toContain('refused: not-open');

    // direct commands: they need --task and write at once
    const add = await kim(home, ['roadmap', 'milestone', 'add', 'alpha', 'alpha/M2', '--task', task, '--title', 'Second', '--goal', 'g2', '--deliverable', 'd2', '--success', 's2', '--depends-on', 'alpha/M1']);
    expect(add.code, add.stderr).toBe(0);
    expect(add.stdout).toMatch(/^changed .*order.* \(request \S+ on #\d+\)/);
    expect((await kim(home, ['roadmap', 'milestone', 'add', 'alpha', 'alpha/M2', '--title', 'x', '--goal', 'x', '--deliverable', 'x', '--success', 'x'])).code).toBe(1);
    expect((await kim(home, ['roadmap', 'milestone', 'add', 'alpha', 'alpha/M2', '--task', task, '--title', 'x', '--goal', 'x', '--deliverable', 'x', '--success', 'x'])).stderr).toContain('refused: milestone-exists');
    // the expect of every text key is that key's own stored value (not the title's)
    const texts = await kim(home, ['roadmap', 'milestone', 'set', 'alpha', 'M2', '--task', task, '--goal', 'g3', '--deliverable', 'd3', '--success', 's3']);
    expect(texts.stdout, texts.stderr).toMatch(/^changed goal, deliverable, success /);
    const set = await kim(home, ['roadmap', 'milestone', 'set', 'alpha', 'M2', '--task', task, '--title', 'Second, renamed']);
    expect(set.stdout).toMatch(/^changed title /);
    const goal = await kim(home, ['roadmap', 'goal', 'set', 'alpha', '--task', task, '--text', 'New goal', '--add-tag', 'x']);
    expect(goal.stdout, goal.stderr).toMatch(/^changed text, tags /);
    const shown = JSON.parse((await kim(home, ['roadmap', 'show', 'alpha', '--json'])).stdout) as { milestones: Array<{ id: string; title: string }> };
    expect(shown.milestones.map((m) => [m.id, m.title])).toEqual([['alpha/M1', 'First'], ['alpha/M2', 'Second, renamed']]);
    expect((await kim(home, ['roadmap', 'milestone', 'set', 'alpha', 'nope', '--task', task, '--title', 'x'])).stderr).toContain('refused: unknown');
  });

});
