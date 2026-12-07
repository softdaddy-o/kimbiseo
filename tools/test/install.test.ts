import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error plain script without types
import { install, launchers, PROGRAMS } from '../install-kim.mjs';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'kb-inst-'));
  dirs.push(d);
  return d;
};

describe('install-kim', () => {
  it('dry run and check write nothing', () => {
    const bin = join(tmp(), 'bin');
    const dry = install({ binDir: bin, dryRun: true });
    expect(dry.files.length).toBe(PROGRAMS.length);
    expect(existsSync(bin)).toBe(false);
    expect(install({ binDir: bin, check: true }).files.every((f: { present: boolean }) => !f.present)).toBe(true);
  });

  it('writes one launcher per program, and a second run changes nothing', () => {
    const repo = tmp();
    for (const p of PROGRAMS) {
      const f = join(repo, p.entry);
      execFileSync(process.execPath, ['-e', `require('fs').mkdirSync(require('path').dirname(${JSON.stringify(f)}),{recursive:true});require('fs').writeFileSync(${JSON.stringify(f)},'')`]);
    }
    const bin = join(tmp(), 'bin');
    const first = install({ binDir: bin, repoRoot: repo, platform: 'win32', env: { PATH: bin } });
    expect(first.written).toHaveLength(2);
    expect(first.onPath).toBe(true);
    expect(readFileSync(join(bin, 'kim.cmd'), 'utf8')).toContain(join(repo, 'apps', 'cli', 'dist', 'bin.js'));
    expect(install({ binDir: bin, repoRoot: repo, platform: 'win32', env: {} }).written).toEqual([]);
  });

  it('refuses when nothing was built, naming the missing file', () => {
    expect(() => install({ binDir: join(tmp(), 'b'), repoRoot: tmp() })).toThrow(/build first/);
  });

  it('a unix launcher is a shell script', () => {
    expect(launchers(PROGRAMS[0], '/r', 'linux')[0][1]).toMatch(/^#!\/bin\/sh\nexec node /);
  });
});
