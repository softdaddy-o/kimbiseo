import { describe, expect, it } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { loadRegistry, runConformance } from '@kimbiseo/registry';

// Loads every shipped plugin, including the database engine, and runs git for the workspace suite: integration level.
describe('registry: the shipped list', () => {
  it('loads every shipped plugin and each passes its slot conformance suite', async () => {
    const r = await loadRegistry({ clock: systemClock, logger: nullLogger });
    const ids = r.list().map((p) => p.id);
    expect(ids).toEqual(expect.arrayContaining(['claude', 'usage-claude', 'codex', 'gemini', 'workspace-none', 'workspace-git-worktree', 'workspace-git-clone', 'main-db', 'memory-db', 'remote-db', 'inproc', 'stdio']));
    expect(r.list().every((p) => p.status === 'loaded' && p.origin === 'builtin')).toBe(true);
    for (const id of ['claude', 'usage-claude', 'codex', 'gemini', 'workspace-none', 'workspace-git-worktree', 'workspace-git-clone', 'memory-db', 'main-db', 'remote-db', 'inproc', 'stdio']) {
      const results = await runConformance(r, id);
      expect(results.length).toBeGreaterThan(0);
      expect(results.filter((x) => x.status === 'fail'), id).toEqual([]);
    }
  });
});
