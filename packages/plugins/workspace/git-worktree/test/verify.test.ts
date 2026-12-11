import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { create } from '../src/index.js';

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();

describe('workspace-git-worktree verify', () => {
  let base: string;
  let repo: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'kbv-'));
    repo = join(base, 'repo');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'master');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'one');
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));
  const open = () => create({ id: 'ws', options: { repo, base: 'master', root: join(base, 'wt') }, clock: systemClock, logger: nullLogger } as never);

  it('is clean when the run only commits in its detached worktree, even if the base moves forward meanwhile', async () => {
    const ws = await open();
    const { cwd, ref } = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    git(cwd, 'commit', '-q', '--allow-empty', '-m', 'work');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'someone else');
    expect(await ws.verify!(ref)).toEqual([]);
  });

  it('flags a run commit that reached a branch (integration or push), a rewritten base, and edited hooks or config', async () => {
    const ws = await open();
    const a = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    git(a.cwd, 'commit', '-q', '--allow-empty', '-m', 'work');
    git(repo, 'merge', '-q', '--ff-only', git(a.cwd, 'rev-parse', 'HEAD'));
    expect((await ws.verify!(a.ref)).join(' ')).toMatch(/is on a branch/);

    const b = await ws.prepare({ id: 't2', project: 'p' }, { id: 'r2' });
    writeFileSync(join(repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n');
    expect((await ws.verify!(b.ref)).join(' ')).toMatch(/hooks changed/);

    const c = await ws.prepare({ id: 't3', project: 'p' }, { id: 'r3' });
    git(repo, 'config', 'core.hooksPath', 'x');
    expect((await ws.verify!(c.ref)).join(' ')).toMatch(/config changed/);

    const d = await ws.prepare({ id: 't4', project: 'p' }, { id: 'r4' });
    git(repo, 'reset', '-q', '--hard', 'HEAD~1');
    expect((await ws.verify!(d.ref)).join(' ')).toMatch(/no longer contains/);
  });

  it('pins git to the run folder: with the returned env a folder under the worktree root never resolves to the primary checkout', async () => {
    // The worktree root inside the repository, as a project may configure it (`<repo>/.worktrees`).
    const ws = create({ id: 'ws', options: { repo, base: 'master', root: join(repo, '.worktrees') }, clock: systemClock, logger: nullLogger } as never);
    const { cwd, env } = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    expect(env).toEqual({ GIT_CEILING_DIRECTORIES: join(repo, '.worktrees') });
    // A folder beside the run's worktree with no `.git` of its own: what a removed or broken worktree looks like.
    const ghost = join(repo, '.worktrees', 'ghost');
    mkdirSync(ghost);
    const top = (dir: string, e: Record<string, string> = {}) => {
      try {
        return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...e }, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      } catch {
        return null;
      }
    };
    expect(top(ghost)).not.toBeNull();
    expect(top(ghost, env)).toBeNull();
    // The run's own worktree still works with the same environment.
    expect(top(cwd, env)?.toLowerCase().replace(/\\/g, '/')).toBe(cwd.toLowerCase().replace(/\\/g, '/'));
  });

  it('counts a missing snapshot as a violation (fail-closed)', async () => {
    const ws = await open();
    expect((await ws.verify!({ dir: join(base, 'nowhere'), name: 'nowhere' })).join(' ')).toMatch(/no snapshot/);
  });
});
