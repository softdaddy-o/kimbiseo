import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { addPack, fetchSource, isGitSpec, isRegistrySpec, npmPackArgs, parseSourceSpec } from '@kimbiseo/packs';
import { manifest, packRepo, tmp } from './helpers.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// The review reproduced this on Windows: a spec with `&` ran a second command through cmd.exe.
const marker = (): string => join(mkdtempSync(join(tmpdir(), 'kb-inj-')), 'INJECTED');
const evil = (file: string): string[] => [
  `x@1&node -e "require('fs').writeFileSync('${file.replace(/\\/g, '/')}','x')"`,
  'x@1|echo hi',
  'x@1;echo hi',
  'x@1 && echo hi',
  'x@$(echo hi)',
  'x@`echo hi`',
  'x@>=1 <2',
  'x@^1.0.0^',
  'x@github:owner/repo',
  'x@git+https://example.com/o/r.git',
  'x@file:../other',
  'x@https://example.com/x.tgz',
  'x@npm:other@1',
  '@scope/x@1&echo hi',
  'x@1%PATH%',
];

describe('a package spec is a registry name and a plain version, nothing else', () => {
  it.each(['reports', 'reports@1', 'reports@1.2.3', 'reports@^1.2.0', 'reports@~1.2', 'reports@1.2.x', 'reports@1.0.0-rc.1', 'reports@latest', '@kimbiseo-packs/reports@^0.4'])('%s is accepted', (spec) => {
    expect(isRegistrySpec(spec)).toBe(true);
    expect(parseSourceSpec(spec, tmp('cwd'))).toEqual({ package: spec });
  });

  it('every spec with shell characters, operators, URLs or git forms is refused before anything runs', () => {
    const file = marker();
    dirs.push(join(file, '..'));
    for (const spec of evil(file)) {
      expect(isRegistrySpec(spec), spec).toBe(false);
      expect(() => parseSourceSpec(spec, tmp('cwd'), { dependency: true }), spec).toThrow();
    }
    expect(existsSync(file)).toBe(false);
  });

  it('fetchSource also refuses it, so a caller that skips the parser cannot reach npm or a shell', async () => {
    const file = marker();
    dirs.push(join(file, '..'));
    for (const spec of evil(file)) await expect(fetchSource({ package: spec }), spec).rejects.toThrow(/not an accepted package name/);
    expect(existsSync(file)).toBe(false);
  });

  it('npm is asked not to run install scripts', () => {
    expect(npmPackArgs('x@1', '/dest')).toEqual(['pack', 'x@1', '--silent', '--ignore-scripts', '--pack-destination', '/dest']);
  });
});

describe('a git address', () => {
  it.each(['https://example.com/o/r.git', 'https://example.com/o/r.git#v1.2.0', 'ssh://git@example.com/o/r.git#0123abcd', 'git@example.com:o/r.git'])('%s is accepted', (spec) => {
    expect(isGitSpec(spec)).toBe(true);
  });

  it.each(['--upload-pack=calc https://example.com/r.git', '-oProxyCommand=x', 'https://example.com/r.git#--upload-pack=x', 'https://example.com/r.git; echo hi', 'https://example.com/r.git#a b', 'ext::sh -c id'])('%s is refused', (spec) => {
    expect(isGitSpec(spec, true)).toBe(false);
  });
});

describe('a pack cannot name a source that runs something when another pack is added', () => {
  it('requires.packs.*.source with shell characters stops the add before anything is fetched or run', async () => {
    const file = marker();
    dirs.push(join(file, '..'));
    const repo = packRepo(
      { 'package.json': manifest({ requires: { slots: ['provider'], packs: { x: { source: evil(file)[0], range: '*' } } } }, '1.0.0', '@kimbiseo-packs/evil') },
      'v1',
    );
    dirs.push(repo.dir);
    const home = tmp('home');
    dirs.push(home);
    const o = { paths: { home, configDir: join(home, 'config') }, coreVersion: '1.0.0' };
    await expect(addPack(o, repo.url)).rejects.toThrow(/requires\.packs\.x\.source/);
    expect(existsSync(file)).toBe(false);
  });

  it('a dependency source that is a bare folder or a tarball path is refused', () => {
    expect(() => parseSourceSpec(tmpdir(), process.cwd(), { dependency: true })).toThrow(/cannot be used as the source of a required pack/);
  });
});
