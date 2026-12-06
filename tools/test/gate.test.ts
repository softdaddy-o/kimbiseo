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
});
