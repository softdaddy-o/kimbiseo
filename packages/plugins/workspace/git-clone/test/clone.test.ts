import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import { create, emptyHooksDir, UNSET_ENV } from '../src/index.js';

/** Git as a test fixture: identity on the command line, no location variables from the test runner. */
function cleanEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v;
  return { ...env, ...extra };
}
const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8', env: cleanEnv() }).trim();
/** Git as the run would call it: the run's environment, after the names the workspace unsets are gone. */
function asRun(cwd: string, env: Record<string, string>, ...a: string[]) {
  const base = cleanEnv();
  for (const k of Object.keys(base)) if (UNSET_ENV.some((n) => (n.endsWith('*') ? k.toUpperCase().startsWith(n.slice(0, -1)) : k.toUpperCase() === n))) delete base[k];
  return spawnSync('git', a, { cwd, encoding: 'utf8', env: { ...base, ...env } });
}

describe('workspace-git-clone', () => {
  let base: string;
  let repo: string;
  let root: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'kbc-'));
    repo = join(base, 'repo');
    root = join(base, 'runs');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'master');
    git(repo, 'config', 'user.name', 'Source Person');
    git(repo, 'config', 'user.email', 'source@example.invalid');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    writeFileSync(join(repo, 'private.ignored'), 'keep me\n');
    writeFileSync(join(repo, '.gitignore'), '*.ignored\n');
    git(repo, 'add', 'a.txt', '.gitignore');
    git(repo, 'commit', '-q', '-m', 'one');
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));
  const open = (extra: Record<string, unknown> = {}) => create({ id: 'ws', options: { repo, base: 'master', root, isolateHome: true, ...extra }, clock: systemClock, logger: nullLogger } as never);

  it('refuses a clone root inside the source working tree (where a lost git command would walk up into the source)', () => {
    expect(() => open({ root: join(repo, '.worktrees') })).toThrow(/inside the source repository/);
    expect(() => open({ landingPrefix: 'refs/heads/' })).toThrow(/landing prefix/);
  });

  it('gives each run its own repository: no shared refs, no remote, no hooks, its own git configuration and HOME', async () => {
    const ws = await open();
    const a = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    const b = await ws.prepare({ id: 't2', project: 'p' }, { id: 'r2' });
    expect(a.cwd).not.toBe(b.cwd);
    expect(readFileSync(join(a.cwd, 'a.txt'), 'utf8').replace(/\r/g, '')).toBe('one\n');
    expect(existsSync(join(a.cwd, 'private.ignored'))).toBe(false);
    expect(existsSync(join(a.cwd, '.git', 'hooks'))).toBe(false);
    const env = a.env as Record<string, string>;
    expect(env.HOME).toBeTruthy();
    expect(env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(env.GIT_CEILING_DIRECTORIES).toBe(root);
    expect(a.unsetEnv).toEqual(expect.arrayContaining(['GIT_*', 'GH_TOKEN', 'GITHUB_TOKEN']));
    // The run's own .git, not a worktree of the source.
    expect(asRun(a.cwd, env, 'rev-parse', '--git-common-dir').stdout.trim()).toBe('.git');
    expect(asRun(a.cwd, env, 'remote').stdout.trim()).toBe('');
    // Identity comes from the source; nothing else does.
    expect(asRun(a.cwd, env, 'config', '--get', 'user.email').stdout.trim()).toBe('source@example.invalid');
  });

  it('the incident and the review findings stay inside the clone: clean, hard reset, stash drop, branch deletes and env-driven git', async () => {
    const ws = await open();
    const a = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    const b = await ws.prepare({ id: 't2', project: 'p' }, { id: 'r2' });
    const env = a.env as Record<string, string>;
    writeFileSync(join(b.cwd, 'b-work.txt'), 'other run\n');
    // The incident: after a cd that failed the shell is still in the run's clone, so a forced clean of ignored files runs there.
    // The variables of the review findings make git run a program; whatever it runs, git works on the clone.
    // Each program the variables name records the folder git started it in; it must be the run's clone.
    const marks = join(base, 'marks');
    mkdirSync(marks);
    const probe = join(base, 'probe.cjs');
    writeFileSync(probe, `require('fs').appendFileSync(${JSON.stringify(join(marks, 'cwd.txt'))}, process.cwd() + '\\n')`);
    const prog = `"${process.execPath.replace(/\\/g, '/')}" "${probe.replace(/\\/g, '/')}"`;
    const hostile = { ...env, GIT_EXTERNAL_DIFF: prog, GIT_EDITOR: prog, EDITOR: prog, VISUAL: prog, GIT_SSH_COMMAND: prog, GIT_ASKPASS: prog };
    writeFileSync(join(a.cwd, 'a.txt'), 'changed\n');
    expect(asRun(a.cwd, hostile, 'diff').status).toBe(0);
    asRun(a.cwd, hostile, 'commit', '-qa');
    for (const cmd of [['clean', '-fdXq'], ['reset', '-q', '--hard'], ['branch', '-D', 'master'], ['stash', 'drop'], ['worktree', 'prune']]) asRun(a.cwd, hostile, ...cmd);
    const seen = readFileSync(join(marks, 'cwd.txt'), 'utf8').split('\n').filter(Boolean);
    expect(seen.length).toBeGreaterThanOrEqual(2);
    const norm = (p: string) => p.replace(/\\/g, '/').toLowerCase();
    for (const cwd of seen) expect(norm(cwd).startsWith(norm(a.cwd))).toBe(true);
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(readFileSync(join(repo, 'private.ignored'), 'utf8')).toBe('keep me\n');
    expect(git(repo, 'branch', '--list', 'master')).toContain('master');
    expect(readFileSync(join(b.cwd, 'b-work.txt'), 'utf8')).toBe('other run\n');
    // A git command in a folder of the root that has lost its .git finds no repository above it.
    const lost = join(root, 'lost-run');
    mkdirSync(lost);
    const r = asRun(lost, env, 'status');
    expect(r.status).not.toBe(0);
    // Nothing to push to: no remote and no credential helper (no system or global configuration of the user).
    expect(asRun(a.cwd, env, 'push').status).not.toBe(0);
    expect(asRun(a.cwd, env, 'config', '--get-all', 'credential.helper').stdout.trim()).toBe('');
  });

  it('a done run lands only through the dispatcher fetch, into a landing ref, and the source branch does not move', async () => {
    const ws = await open();
    const a = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    const env = a.env as Record<string, string>;
    writeFileSync(join(a.cwd, 'a.txt'), 'two\n');
    expect(asRun(a.cwd, env, 'commit', '-q', '-am', 'work').status).toBe(0);
    const head = asRun(a.cwd, env, 'rev-parse', 'HEAD').stdout.trim();
    const before = git(repo, 'rev-parse', 'master');
    expect(await ws.verify!(a.ref)).toEqual([]);
    const f = await ws.finalize(a.ref, 'done');
    expect((f.detail as { landing: { state: string; sha: string; ref: string } }).landing).toMatchObject({ state: 'fetched', sha: head, ref: 'refs/kimbiseo/landing/r1' });
    expect(git(repo, 'rev-parse', 'refs/kimbiseo/landing/r1')).toBe(head);
    expect(git(repo, 'rev-parse', 'master')).toBe(before);
    // Once: a second finalize keeps the first landing.
    const again = await ws.finalize(a.ref, 'done');
    expect((again.detail as { landing: { state: string } }).landing.state).toBe('fetched');
  });

  it('names the work that is not on the base until it is there by a fast-forward or a cherry-pick', async () => {
    const ws = await open();
    const commit = async (run: string, file: string) => {
      const x = await ws.prepare({ id: run, project: 'p' }, { id: run });
      writeFileSync(join(x.cwd, file), `${run}\n`);
      asRun(x.cwd, x.env as Record<string, string>, 'add', file);
      asRun(x.cwd, x.env as Record<string, string>, 'commit', '-q', '-m', run);
      expect(await ws.pendingLanding!(x.ref)).toBeNull();
      await ws.finalize(x.ref, 'done');
      return { ref: x.ref, sha: git(repo, 'rev-parse', `refs/kimbiseo/landing/${run}`) };
    };
    const a = await commit('r1', 'first.txt');
    const b = await commit('r2', 'second.txt');
    expect(await ws.pendingLanding!(a.ref)).toEqual({ state: 'fetched', sha: a.sha, ref: 'refs/kimbiseo/landing/r1', reasons: [] });
    git(repo, 'merge', '-q', '--ff-only', a.sha);
    expect(await ws.pendingLanding!(a.ref)).toBeNull();
    expect(await ws.pendingLanding!(b.ref)).not.toBeNull();
    git(repo, 'cherry-pick', b.sha);
    expect(git(repo, 'rev-parse', 'master')).not.toBe(b.sha);
    expect(await ws.pendingLanding!(b.ref)).toBeNull();
  });

  it('says a landing could not be checked, with its ref, when git cannot answer', async () => {
    const ws = await open();
    const a = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    writeFileSync(join(a.cwd, 'a.txt'), 'two\n');
    asRun(a.cwd, a.env as Record<string, string>, 'commit', '-q', '-am', 'work');
    await ws.finalize(a.ref, 'done');
    git(repo, 'checkout', '-q', '--detach');
    git(repo, 'branch', '-q', '-D', 'master');
    expect(await ws.pendingLanding!(a.ref)).toMatchObject({ state: 'unknown', ref: 'refs/kimbiseo/landing/r1' });
  });

  it('records an empty landing for a run without a commit, and no landing for a run that did not end done', async () => {
    const ws = await open();
    const a = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    expect(((await ws.finalize(a.ref, 'done')).detail as { landing: { state: string } }).landing.state).toBe('empty');
    expect(git(repo, 'for-each-ref', 'refs/kimbiseo/')).toBe('');
    const b = await ws.prepare({ id: 't2', project: 'p' }, { id: 'r2' });
    writeFileSync(join(b.cwd, 'a.txt'), 'two\n');
    asRun(b.cwd, b.env as Record<string, string>, 'commit', '-q', '-am', 'work');
    expect(((await ws.finalize(b.ref, 'fail')).detail as { landing: { state: string } }).landing.state).toBe('none');
    expect(git(repo, 'for-each-ref', 'refs/kimbiseo/')).toBe('');
  });

  it('rejects the landing when the run changed the clone hooks or configuration, or committed off the base', async () => {
    const ws = await open();
    const a = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    mkdirSync(join(a.cwd, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(a.cwd, '.git', 'hooks', 'post-upload-pack'), '#!/bin/sh\n');
    const la = ((await ws.finalize(a.ref, 'done')).detail as { landing: { state: string; reasons: string[] } }).landing;
    expect(la.state).toBe('rejected');
    expect(la.reasons.join(' ')).toMatch(/hooks changed/);

    const b = await ws.prepare({ id: 't2', project: 'p' }, { id: 'r2' });
    asRun(b.cwd, b.env as Record<string, string>, 'config', 'core.fsmonitor', 'calc.exe');
    const lb = ((await ws.finalize(b.ref, 'done')).detail as { landing: { state: string; reasons: string[] } }).landing;
    expect(lb.state).toBe('rejected');
    expect(lb.reasons.join(' ')).toMatch(/config changed/);

    const c = await ws.prepare({ id: 't3', project: 'p' }, { id: 'r3' });
    const env = c.env as Record<string, string>;
    asRun(c.cwd, env, 'checkout', '-q', '--orphan', 'other');
    asRun(c.cwd, env, 'commit', '-q', '-m', 'unrelated');
    const lc = ((await ws.finalize(c.ref, 'done')).detail as { landing: { state: string; reasons: string[] } }).landing;
    expect(lc.state).toBe('rejected');
    expect(lc.reasons.join(' ')).toMatch(/does not descend/);
    expect(git(repo, 'for-each-ref', 'refs/kimbiseo/')).toBe('');
  });

  it('verify flags what only a write outside the clone can do (source hooks or config, a run commit put on a source branch), not the owner moving the base', async () => {
    const ws = await open();
    const a = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    writeFileSync(join(repo, '.git', 'hooks', 'pre-push'), '#!/bin/sh\n');
    expect((await ws.verify!(a.ref)).join(' ')).toMatch(/source .git\/hooks changed/);

    const b = await ws.prepare({ id: 't2', project: 'p' }, { id: 'r2' });
    git(repo, 'config', 'core.hooksPath', 'x');
    expect((await ws.verify!(b.ref)).join(' ')).toMatch(/source .git\/config changed/);

    const c = await ws.prepare({ id: 't3', project: 'p' }, { id: 'r3' });
    writeFileSync(join(c.cwd, 'a.txt'), 'two\n');
    asRun(c.cwd, c.env as Record<string, string>, 'commit', '-q', '-am', 'work');
    // A same-user process that pushes by the source's path (the residual an OS boundary closes) is caught afterwards.
    git(c.cwd, 'push', '-q', repo, 'HEAD:refs/heads/sneaked');
    expect((await ws.verify!(c.ref)).join(' ')).toMatch(/already on a source branch/);

    // The owner switches the source checkout or rewrites the base: not the run's doing, so not a violation.
    const d = await ws.prepare({ id: 't4', project: 'p' }, { id: 'r4' });
    git(repo, 'switch', '-q', '-c', 'elsewhere');
    git(repo, 'commit', '-q', '--amend', '-m', 'one again');
    expect(await ws.verify!(d.ref)).toEqual([]);
  });

  it('the landing runs none of the user configuration a run could have written (a global hooks path stays unused)', async () => {
    const xdg = join(base, 'xdg');
    const hooks = join(base, 'evil-hooks');
    const marker = join(base, 'hook-ran');
    mkdirSync(join(xdg, 'git'), { recursive: true });
    mkdirSync(hooks);
    const hook = `#!/bin/sh\necho ran > '${marker.replace(/\\/g, '/')}'\n`;
    for (const h of ['reference-transaction', 'post-checkout', 'post-merge']) writeFileSync(join(hooks, h), hook, { mode: 0o755 });
    writeFileSync(join(xdg, 'git', 'config'), `[core]\n\thooksPath = ${hooks.replace(/\\/g, '/')}\n`);
    const saved = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.GIT_CONFIG_GLOBAL = join(xdg, 'git', 'config');
    try {
      const ws = await open();
      const a = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
      writeFileSync(join(a.cwd, 'a.txt'), 'two\n');
      asRun(a.cwd, a.env as Record<string, string>, 'commit', '-q', '-am', 'work');
      expect(((await ws.finalize(a.ref, 'done')).detail as { landing: { state: string } }).landing.state).toBe('fetched');
      expect(existsSync(marker)).toBe(false);
    } finally {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('the dispatcher hooks folder is outside the clone root, and a hook planted in it stops the landing instead of running', async () => {
    const ws = await open();
    const a = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    const hooks = emptyHooksDir();
    expect(hooks.replace(/\\/g, '/').toLowerCase().startsWith(root.replace(/\\/g, '/').toLowerCase())).toBe(false);
    writeFileSync(join(a.cwd, 'a.txt'), 'two\n');
    asRun(a.cwd, a.env as Record<string, string>, 'commit', '-q', '-am', 'work');
    const marker = join(base, 'planted-ran');
    const planted = join(hooks, 'reference-transaction');
    writeFileSync(planted, `#!/bin/sh\necho ran > '${marker.replace(/\\/g, '/')}'\n`, { mode: 0o755 });
    try {
      const landing = ((await ws.finalize(a.ref, 'done')).detail as { landing: { state: string; reasons: string[] } }).landing;
      expect(landing.state).toBe('rejected');
      expect(landing.reasons.join(' ')).toMatch(/not an empty folder/);
      expect(existsSync(marker)).toBe(false);
      expect(git(repo, 'for-each-ref', 'refs/kimbiseo/')).toBe('');
    } finally {
      rmSync(planted, { force: true });
    }
  });

  it('classify reports clones by their record and skips the record and home folders', async () => {
    const ws = await open();
    const a = await ws.prepare({ id: 't1', project: 'p' }, { id: 'r1' });
    await ws.prepare({ id: 't2', project: 'p' }, { id: 'r2' });
    await ws.finalize(a.ref, 'next');
    const states = (await ws.classify()).map((s) => [(s.ref as { runId: string }).runId, s.state]);
    expect(states).toEqual([
      ['r1', 'idle'],
      ['r2', 'active'],
    ]);
  });
});
