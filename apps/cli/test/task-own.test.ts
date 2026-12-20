import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim task own <id> --unit <ref> | --new` and `kim task disown <id> --unit <ref>` (V31 through dispatcher.claimUnit / releaseUnit): a refusal prints its name and exits 2.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

describe('kim task own / disown', () => {
  it('needs exactly one of --unit and --new, and a known unit type', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'own a change');
    const none = await kim(h, ['task', 'own', id]);
    expect(none.code).toBe(2);
    expect(none.stderr).toMatch(/exactly one of --unit/);
    const both = await kim(h, ['task', 'own', id, '--unit', '5', '--new']);
    expect(both.code).toBe(2);
    const bad = await kim(h, ['task', 'own', id, '--unit', '5', '--type', 'pile']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toMatch(/--type must be one of/);
  });

  it('a project with no workspace for this machine refuses, and disown of a unit the task does not own says so', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'own a change');
    const own = await kim(h, ['task', 'own', id, '--unit', '73620']);
    expect(own.code).toBe(2);
    expect(own.stderr).toMatch(/refused: no-workspace/);
    const off = await kim(h, ['task', 'disown', id, '--unit', '73620']);
    expect(off.code).toBe(2);
    expect(off.stderr).toMatch(/refused: not-owned/);
  });
});
