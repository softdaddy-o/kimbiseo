// The list of changed files against a real (scratch) git repository: starts git, so it is an integration file.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { changedFiles } from '../changed-tests.mjs';

describe('the list of changed files', () => {
  function repo(): string {
    const dir = mkdtempSync(join(tmpdir(), 'kb-changed-git-'));
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'core.quotePath=true', ...a], { cwd: dir, stdio: 'pipe' });
    git('init', '-q', '-b', 'main');
    for (const f of ['packages/a/src/x.ts', 'packages/a/src/sp ace.ts', 'packages/a/src/\u00e9\u00e8.ts']) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), `${f}\n`.repeat(20));
    }
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    return dir;
  }
  const git = (dir: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir, stdio: 'pipe' });

  it('lists both the source and the destination of a move between packages', () => {
    const dir = repo();
    mkdirSync(join(dir, 'packages/b/src'), { recursive: true });
    git(dir, 'mv', 'packages/a/src/x.ts', 'packages/b/src/x.ts');
    expect(changedFiles(dir, 'HEAD')).toEqual(['packages/a/src/x.ts', 'packages/b/src/x.ts']);
  });

  it('keeps non-ASCII and spaced paths as they are, for deleted, modified and untracked files', () => {
    const dir = repo();
    writeFileSync(join(dir, 'packages/a/src/sp ace.ts'), 'changed\n');
    git(dir, 'rm', '-q', 'packages/a/src/\u00e9\u00e8.ts');
    writeFileSync(join(dir, 'packages/a/src/\ud55c\uae00.ts'), 'new\n');
    expect(changedFiles(dir, 'HEAD')).toEqual(['packages/a/src/sp ace.ts', 'packages/a/src/\u00e9\u00e8.ts', 'packages/a/src/\ud55c\uae00.ts'].sort());
  });

  it('returns null when there is no usable base, so the caller runs everything', () => {
    expect(changedFiles(repo(), 'does-not-exist')).toBeNull();
  });
});
