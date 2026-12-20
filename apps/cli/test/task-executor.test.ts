import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim task executor <id> kim|external|inherit` (ledger V25 through dispatcher.setExecutor): prints the value, a refusal prints its name and exits 2.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

describe('kim task executor', () => {
  it('sets session, then clears it, leaving one note per change on the thread', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'own fix');
    const r = await kim(h, ['task', 'executor', id, 'external', '--reason', 'my own fix']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(`executor of #${id}: external`);
    const shown = JSON.parse((await kim(h, ['show', id, '--json'])).stdout) as { task: { executor: string | null }; thread: Array<{ text: string }> };
    expect(shown.task.executor).toBe('external');
    expect(shown.thread.map((e) => e.text)).toEqual(['assignees inherit -> session:*, llm:*, person:*: my own fix']);
    expect((await kim(h, ['task', 'executor', `#${id}`, 'inherit'])).code).toBe(0);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.executor).toBeNull();
  });

  it('a bad value or a missing task exits 2 and changes nothing', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'own fix');
    const bad = await kim(h, ['task', 'executor', id, 'robot']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toMatch(/kim, external or inherit/);
    const none = await kim(h, ['task', 'executor', 'no-such-task', 'session']);
    expect(none.code).toBe(2);
    expect(none.stderr).toMatch(/refused/);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.executor).toBeNull();
  });
});

describe('kim task assign', () => {
  it('sets a set of actors, shows it and clears it with inherit', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'own fix');
    const r = await kim(h, ['task', 'assign', id, 'person:Tanaka', 'llm:*', '--reason', 'review by hand']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(`assignees of #${id}: person:Tanaka llm:*`);
    const shown = JSON.parse((await kim(h, ['show', id, '--json'])).stdout) as { task: { assignees: string[] | null } };
    expect(shown.task.assignees).toEqual(['person:Tanaka', 'llm:*']);
    expect((await kim(h, ['task', 'assign', `#${id}`, 'inherit'])).code).toBe(0);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.assignees).toBeNull();
  });

  it('an autonomous actor must stand alone; a pin is accepted; a bad set exits 2 and changes nothing', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'own fix');
    expect((await kim(h, ['task', 'assign', id, 'kimbiseo:fast'])).code).toBe(0);
    const mixed = await kim(h, ['task', 'assign', id, 'kimbiseo:auto', 'person:*']);
    expect(mixed.code).toBe(2);
    expect(mixed.stderr).toMatch(/autonomous-exclusive/);
    const unknown = await kim(h, ['task', 'assign', id, 'robot:x']);
    expect(unknown.code).toBe(2);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.assignees).toEqual(['kimbiseo:fast']);
    expect((await kim(h, ['task', 'assign', 'no-such-task', 'person:*'])).stderr).toMatch(/refused/);
  });
});

describe('kim project add and kim task project', () => {
  it('creates a project, moves a task into it and out again; refuses an existing project and an unknown one', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'own fix');
    expect((await kim(h, ['project', 'add', 'P-own', '--title', 'own fixes', '--executor', 'external'])).code).toBe(0);
    expect((await kim(h, ['project', 'add', 'P-own', '--title', 'again'])).code).toBe(2);
    const moved = await kim(h, ['task', 'project', id, 'P-own', '--reason', 'group']);
    expect(moved.code).toBe(0);
    expect(moved.stdout.trim()).toBe(`project of #${id}: P-own`);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.project).toBe('P-own');
    expect((await kim(h, ['task', 'project', id, 'P-none-such'])).stderr).toMatch(/no-such-project/);
    expect((await kim(h, ['task', 'project', id, 'none'])).code).toBe(0);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.project).toBeNull();
  });
});

describe('kim task tier', () => {
  it('sets large, prints it, leaves one note; a bad value exits 2', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'long job');
    const r = await kim(h, ['task', 'tier', id, 'large', '--reason', 'needs more time']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(`tier of #${id}: large`);
    const shown = JSON.parse((await kim(h, ['show', id, '--json'])).stdout) as { task: { tier: string } };
    expect(shown.task.tier).toBe('large');
    const bad = await kim(h, ['task', 'tier', id, 'huge']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toMatch(/small or large/);
  });
});

describe('kim change register', () => {
  it('registers a shelved change list of a task; a prototype cannot be ready to hand in; a bad number exits 2', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'with a change list');
    const ok = await kim(h, ['change', 'register', '4242', '--task', id, '--state', 'shelved', '--description', 'a change']);
    expect(ok.code).toBe(0);
    expect(ok.stdout.trim()).toBe(`change list 4242 registered for #${id}: shelved`);
    const refused = await kim(h, ['change', 'register', '4242', '--task', id, '--state', 'submit_ready', '--shelved', '--built', '--tested', '--reviewed-by', 'session:someone']);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toMatch(/refused: change-prototype-not-ready/);
    expect((await kim(h, ['change', 'register', 'abc', '--task', id, '--state', 'shelved'])).code).toBe(2);
    // a reviewer is an actor reference: a plain name is refused before anything is sent
    const plain = await kim(h, ['change', 'register', '4242', '--task', id, '--state', 'submit_ready', '--shelved', '--built', '--tested', '--reviewed-by', 'someone']);
    expect(plain.code).toBe(2);
    expect(plain.stderr).toMatch(/actor reference/);
    // the rollout state is readable: mode warn (the default), the registration seen, nothing would be refused (the caller here is the owner)
    const rollout = JSON.parse((await kim(h, ['change', 'authorship', '--json'])).stdout) as { mode: string; registrations: number; wouldRefuse: number; readyToSwitch: boolean };
    expect(rollout).toMatchObject({ mode: 'warn', registrations: 1, wouldRefuse: 0, readyToSwitch: true });
    expect((await kim(h, ['change', 'authorship', '--since-hours', '0'])).code).toBe(2);
  });
});

describe('kim task release-imported', () => {
  it('a dry run counts and changes nothing; a task nobody held is not a target', async () => {
    const h = makeHome();
    homes.push(h);
    await seedTask(h, 'plain');
    const r = JSON.parse((await kim(h, ['task', 'release-imported', '--dry-run', '--json'])).stdout) as { dryRun: boolean; heldBefore: number; target: number; released: number };
    expect(r).toMatchObject({ dryRun: true, heldBefore: 0, target: 0, released: 0 });
  });
});
