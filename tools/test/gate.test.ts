import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const gate = resolve(fileURLToPath(new URL('../public-gate.mjs', import.meta.url)));
const identity = {
  GIT_AUTHOR_NAME: 'tester',
  GIT_AUTHOR_EMAIL: 'tester@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'tester',
  GIT_COMMITTER_EMAIL: 'tester@users.noreply.github.com',
};

function run(cwd: string, args: string[], env: Record<string, string | undefined>) {
  try {
    const out = execFileSync(process.execPath, [gate, ...args], { cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, CI: '', ...identity, ...env } });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status: number; stderr: string; stdout: string };
    return { code: err.status, out: `${err.stdout}${err.stderr}` };
  }
}

function git(cwd: string, args: string[]) {
  execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, ...identity } });
}

/** Assembled at run time so this file itself holds no mail address for the gate to find. */
const personal = ['person', 'private-company.test'].join(String.fromCharCode(64));

describe('public gate', () => {
  /** The deny list lives outside the scanned repository, as it does for real. */
  const outsideDirs: string[] = [];
  afterEach(() => {
    for (const d of outsideDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const denyFile = (text: string) => {
    const outside = mkdtempSync(join(tmpdir(), 'kb-deny-'));
    outsideDirs.push(outside);
    const p = join(outside, 'deny.txt');
    writeFileSync(p, text);
    return p;
  };

  it('fails closed in CI when no private deny-list is available, and only warns locally', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-gate-'));
    try {
      git(dir, ['init', '-q']);
      writeFileSync(join(dir, 'a.txt'), 'hello\n');
      git(dir, ['add', '.']);
      const missing = join(dir, 'nope.txt');
      const ci = run(dir, ['--tree'], { CI: 'true', KIM_DENYLIST_FILE: missing, KIM_DENYLIST: '' });
      expect(ci.code).toBe(1);
      expect(ci.out).toContain('deny-list is empty in CI');
      const local = run(dir, ['--tree'], { CI: '', KIM_DENYLIST_FILE: missing, KIM_DENYLIST: '' });
      expect(local.code).toBe(0);
      const withList = run(dir, ['--tree'], { CI: 'true', KIM_DENYLIST_FILE: denyFile('zzz-private-term\n') });
      expect(withList.code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails locally without a deny-list when a remote is on a public host, unless the clone says it never publishes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-gate-'));
    try {
      git(dir, ['init', '-q']);
      writeFileSync(join(dir, 'a.txt'), 'hello\n');
      git(dir, ['add', '.']);
      git(dir, ['commit', '-q', '-m', 'A clean start']);
      const none = { CI: '', KIM_DENYLIST_FILE: join(dir, 'nope.txt'), KIM_DENYLIST: '' };
      git(dir, ['remote', 'add', 'mirror', join(dir, 'elsewhere.git')]);
      expect(run(dir, ['--tree'], none).code).toBe(0);
      git(dir, ['remote', 'add', 'origin', 'https://github.com/example/repo.git']);
      for (const args of [['--tree'], ['--commits', 'HEAD'], ['--history', 'HEAD']]) {
        const r = run(dir, args, none);
        expect(r.code).toBe(1);
        expect(r.out).toContain('remote origin (github.com) is a public host');
      }
      git(dir, ['remote', 'set-url', 'origin', ['git', 'gitlab.com:example/repo.git'].join(String.fromCharCode(64))]);
      expect(run(dir, ['--tree'], none).code).toBe(1);
      expect(run(dir, ['--tree'], { ...none, KIM_DENYLIST_FILE: denyFile('zzz-private-term\n') }).code).toBe(0);
      git(dir, ['config', 'kimbiseo.denylistOptional', 'true']);
      const optional = run(dir, ['--tree'], none);
      expect(optional.code).toBe(0);
      expect(optional.out).toContain('0 private entries loaded');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('catches a planted forbidden string in a file, in a commit message and in history, and an author email that is not a noreply address', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-gate-'));
    try {
      const env = { KIM_DENYLIST_FILE: denyFile('zzz-private-term\nsecond-term\n') };
      git(dir, ['init', '-q']);
      writeFileSync(join(dir, 'clean.txt'), 'nothing to see\n');
      git(dir, ['add', '.']);
      git(dir, ['commit', '-q', '-m', 'A clean start']);
      expect(run(dir, ['--tree'], env).code).toBe(0);
      expect(run(dir, ['--commits', 'HEAD'], env).code).toBe(0);
      expect(run(dir, ['--history', 'HEAD'], env).code).toBe(0);

      // a planted string in a file: found in the tree (tracked or not) and, once committed, in history
      writeFileSync(join(dir, 'notes.txt'), 'see the ZZZ-Private-Term here\n');
      const tree = run(dir, ['--tree'], env);
      expect(tree.code).toBe(1);
      expect(tree.out).toContain('notes.txt:1: denylist entry #1');
      git(dir, ['add', '.']);
      git(dir, ['commit', '-q', '-m', 'Add notes']);
      expect(run(dir, ['--history', 'HEAD'], env).code).toBe(1);

      // a planted string in a commit message, and a mail address in a file
      writeFileSync(join(dir, 'clean.txt'), 'changed\n');
      git(dir, ['commit', '-q', '-am', 'Mention second-term in the message']);
      const messages = run(dir, ['--commits', 'HEAD'], env);
      expect(messages.code).toBe(1);
      expect(messages.out).toContain('message:1: denylist entry #2');
      writeFileSync(join(dir, 'mail.txt'), `write to ${personal} please\n`);
      expect(run(dir, ['--tree'], env).out).toContain('mail.txt:1: email');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses an author email that is not a noreply address, in the commit range and in the commit message hook', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-gate-'));
    try {
      const env = { KIM_DENYLIST_FILE: denyFile('zzz-private-term\n') };
      git(dir, ['init', '-q']);
      writeFileSync(join(dir, 'a.txt'), 'hello\n');
      git(dir, ['add', '.']);
      execFileSync('git', ['commit', '-q', '-m', 'Commit with a personal address'], {
        cwd: dir,
        stdio: 'pipe',
        env: { ...process.env, ...identity, GIT_AUTHOR_EMAIL: personal, GIT_COMMITTER_EMAIL: personal },
      });
      const range = run(dir, ['--commits', 'HEAD'], env);
      expect(range.code).toBe(1);
      expect(range.out).toContain('author email is not a noreply address');
      expect(range.out).toContain('committer email is not a noreply address');

      const message = join(dir, 'MSG');
      writeFileSync(message, 'A fine message\n');
      expect(run(dir, ['--message-file', message], { ...env, GIT_AUTHOR_EMAIL: personal }).out).toContain('author email is not a noreply address');
      expect(run(dir, ['--message-file', message], env).code).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('checks the root commit message and every patch line in history, including removed lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-gate-'));
    try {
      const env = { KIM_DENYLIST_FILE: denyFile('zzz-private-term\n') };
      git(dir, ['init', '-q']);
      writeFileSync(join(dir, 'a.txt'), 'hello\n');
      git(dir, ['add', 'a.txt']);
      git(dir, ['commit', '-q', '-m', `Root commit mentions ${'K'}-1234`]);
      writeFileSync(join(dir, 'a.txt'), 'hello zzz-private-term\n');
      git(dir, ['commit', '-q', '-am', 'second']);
      writeFileSync(join(dir, 'a.txt'), 'hello again\n');
      git(dir, ['commit', '-q', '-am', 'third']);

      const commits = run(dir, ['--commits', 'HEAD'], env);
      expect(commits.code).toBe(1);
      expect(commits.out).toContain('ticket-number');

      // The term was added and removed again: the final tree is clean, the history is not.
      const tree = run(dir, ['--tree'], env);
      expect(tree.code).toBe(0);
      const history = run(dir, ['--history', 'HEAD'], env);
      expect(history.code).toBe(1);
      expect(history.out).toContain('denylist entry #1');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('history: a patch prefix is not part of an address (`+@file` is an import line), and a real address on an added line is still found', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-gate-'));
    try {
      const env = { KIM_DENYLIST_FILE: denyFile('zzz-private-term\n') };
      git(dir, ['init', '-q']);
      writeFileSync(join(dir, 'CLAUDE.md'), '@AGENTS.md\n');
      git(dir, ['add', 'CLAUDE.md']);
      git(dir, ['commit', '-q', '-m', 'import line']);
      expect(run(dir, ['--history', 'HEAD'], env).code).toBe(0);
      writeFileSync(join(dir, 'CLAUDE.md'), `@AGENTS.md\nwrite to ${personal}\n`);
      git(dir, ['commit', '-q', '-am', 'address']);
      const found = run(dir, ['--history', 'HEAD'], env);
      expect(found.code).toBe(1);
      expect(found.out).toContain('email');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
