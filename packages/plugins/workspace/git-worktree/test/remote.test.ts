import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LINK_RESULT_BEGIN, LINK_RESULT_END, nullLogger, systemClock } from '@kimbiseo/contracts';
import { createFakeLink, createLocalLink } from '@kimbiseo/sdk/testing';
import { create, manifest } from '@kimbiseo/workspace-git-worktree';

// Integration level: link-local is the "machine", so the script really runs under a separate node and real git, in folders standing in for the target's.

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();

describe('workspace-git-worktree on a linked machine', () => {
  let base: string;
  let repo: string;
  let work: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'kb-wsgw-'));
    repo = join(base, 'repo');
    work = join(base, 'work');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'master');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'one');
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const remote = async (options: Record<string, unknown> = {}) =>
    create({ id: 'ws', options: { repo, base: 'master', root: join(base, 'wt'), ...options }, clock: systemClock, logger: nullLogger, link: await createLocalLink(work) });
  const local = () => create({ id: 'ws', options: { repo, base: 'master', root: join(base, 'wt-local') }, clock: systemClock, logger: nullLogger });

  it('declares that it can work through a link', () => {
    expect(manifest.capabilities.remote).toBe(true);
  });

  it('prepares a detached worktree of the base on the machine, pins git to it, and answers in the shape of the local plugin', async () => {
    const ws = await remote();
    const p = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    expect(p.cwd).toBe(join(base, 'wt', 'r1'));
    expect(git(p.cwd, 'rev-parse', 'HEAD')).toBe(git(repo, 'rev-parse', 'master'));
    expect(p.env).toEqual({ GIT_CEILING_DIRECTORIES: join(base, 'wt') });
    expect(p.ref).toEqual({ dir: p.cwd, name: 'r1' });
    const l = await (await local()).prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    expect({ ...l, cwd: '', ref: null, env: null }).toEqual({ ...p, cwd: '', ref: null, env: null });
    expect(l.ref).toEqual({ dir: join(base, 'wt-local', 'r1'), name: 'r1' });
  });

  it('verify is clean for a run that only commits in its worktree, and flags a commit that reached a branch, exactly as the local plugin does', async () => {
    const ws = await remote();
    const a = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    git(a.cwd, 'commit', '-q', '--allow-empty', '-m', 'work');
    git(repo, 'commit', '-q', '--allow-empty', '-m', 'someone else');
    expect(await ws.verify!(a.ref)).toEqual([]);

    const b = await ws.prepare({ id: 't2', project: 'p' }, { id: 'r2' });
    git(b.cwd, 'commit', '-q', '--allow-empty', '-m', 'work2');
    git(repo, 'merge', '-q', '--ff-only', git(b.cwd, 'rev-parse', 'HEAD'));
    expect((await ws.verify!(b.ref)).join(' ')).toMatch(/is on a branch/);

    const c = await ws.prepare({ id: 't3', project: 'p' }, { id: 'r3' });
    writeFileSync(join(repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n');
    expect((await ws.verify!(c.ref)).join(' ')).toMatch(/hooks changed/);
  });

  it('finalize keeps the folder and classify reports the worktrees of the machine, a stranger folder as an orphan', async () => {
    const ws = await remote();
    const a = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    expect((await ws.classify()).map((c) => c.state)).toEqual(['active']);
    expect(await ws.finalize(a.ref, 'next')).toEqual({ kept: true, detail: { dir: a.cwd } });
    mkdirSync(join(base, 'wt', 'stranger'));
    const states = Object.fromEntries((await ws.classify()).map((c) => [(c.ref as { dir: string }).dir.split(/[\\/]/).pop(), c.state]));
    expect(states).toEqual({ r1: 'idle', stranger: 'orphan' });
    expect(existsSync(a.cwd)).toBe(true);
  });

  it('refuses a repository that is not an absolute path on the machine, and reports a repository that is not one, with the script message', async () => {
    await expect((await remote({ repo: 'relative/repo' })).prepare({ id: 't1', project: 'p' }, { id: 'r1' })).rejects.toThrow(/must be an absolute path on the machine/);
    await expect((await remote({ repo: join(base, 'missing') })).prepare({ id: 't1', project: 'p' }, { id: 'r1' })).rejects.toThrow(/failed on the machine/);
    expect(existsSync(join(base, 'wt', 'r1'))).toBe(false);
  });

  it('a link that does not answer is the link error', async () => {
    const link = await createFakeLink();
    link.world.reachable = false;
    const ws = create({ id: 'ws', options: { repo }, clock: systemClock, logger: nullLogger, link });
    await expect(ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' })).rejects.toMatchObject({ kind: 'unreachable' });
  });

  it('the script prints the same sentinel lines the contracts name', () => {
    const text = readFileSync(new URL('../dist/bundle/remote-main.cjs', import.meta.url), 'utf8');
    expect(text).toContain(LINK_RESULT_BEGIN);
    expect(text).toContain(LINK_RESULT_END);
  });

  it('a local plugin still refuses a missing repo at create, before anything runs', async () => {
    expect(() => create({ id: 'ws', options: {}, clock: systemClock, logger: nullLogger })).toThrow(/needs the "repo" option/);
    expect(() => create({ id: 'ws', options: {}, clock: systemClock, logger: nullLogger, link: undefined })).toThrow(/needs the "repo" option/);
  });
});
