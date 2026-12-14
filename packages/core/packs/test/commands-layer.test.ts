import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, symlinkSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { loadPackLayer } from '@kimbiseo/packs';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { tmp, write } from './helpers.js';

// Pack commands (packs.md 1.10): command files are read into the layer; a refused one is left out with a warning.

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

const cmd = (over: Record<string, unknown> = {}) => ({ schemaVersion: 1, name: 'hello', description: 'says hello', entry: 'scripts/hello.mjs', ...over });

function setup(files: Record<string, unknown>, values?: Record<string, unknown>, enabled = true) {
  const root = tmp('cmdlayer');
  dirs.push(root);
  const dir = join(root, 'packs-src', 'demo');
  write(dir, {
    'package.json': { name: '@p/demo', version: '1.0.0', kimbiseo: { kind: 'pack', id: 'demo', apiVersion: '1.0', provides: { commands: ['commands/*.json'] } } },
    'scripts/hello.mjs': 'console.log("hi")\n',
    'scripts/other.mjs': 'console.log("other")\n',
    ...files,
  });
  const home = join(root, 'home');
  const configDir = join(home, 'config');
  write(configDir, { 'packs.json': { schemaVersion: 1, packs: [{ id: 'demo', enabled, source: { path: dir } }] }, ...(values ? { 'packs.values/demo.json': { schemaVersion: 1, descriptions: {}, values, hosts: {} } } : {}) });
  return { layer: loadPackLayer({ home, configDir }), dir, root };
}

describe('pack layer: commands', () => {
  it('loads a command with its rendered default and absolute real entry', () => {
    const { layer, dir } = setup(
      { 'commands/hello.json': cmd({ args: [{ name: 'who', required: true, description: 'a' }], options: [{ flag: '--json', description: 'j' }, { flag: '--check', value: 'command', description: 'c', default: '${values.check}' }] }) },
      { check: 'a; b && c "d"' },
    );
    expect(layer.failures).toEqual([]);
    expect(layer.warnings).toEqual([]);
    expect(layer.commands).toHaveLength(1);
    const c = layer.commands[0]!;
    expect(c).toMatchObject({ packId: 'demo', name: 'hello', description: 'says hello' });
    expect(c.entry).toBe(realpathSync(join(dir, 'scripts', 'hello.mjs')));
    expect(c.packDir).toBe(realpathSync(dir));
    expect(c.args).toEqual([{ name: 'who', required: true, description: 'a' }]);
    expect(c.options[1]).toMatchObject({ flag: '--check', value: 'command', default: 'a; b && c "d"' });
  });

  it('refuses every file with a duplicate name in one pack and keeps the other commands', () => {
    const { layer } = setup({ 'commands/a.json': cmd(), 'commands/b.json': cmd({ entry: 'scripts/other.mjs' }), 'commands/c.json': cmd({ name: 'bye', entry: 'scripts/other.mjs' }) });
    expect(layer.commands.map((c) => c.name)).toEqual(['bye']);
    expect(layer.warnings.filter((w) => /used twice/.test(w))).toHaveLength(2);
  });

  it.each([
    ['an entry with ..', () => cmd({ entry: 'scripts/../scripts/hello.mjs' }), /\.\./],
    ['an entry that is not a file', () => cmd({ entry: 'scripts' }), /not a file/],
    ['an entry that does not exist', () => cmd({ entry: 'scripts/none.mjs' }), /not a file/],
  ])('refuses %s', (_n, make, re) => {
    const { layer } = setup({ 'commands/bad.json': make(), 'commands/ok.json': cmd({ name: 'fine' }) });
    expect(layer.commands.map((c) => c.name)).toEqual(['fine']);
    expect(layer.warnings.join('\n')).toMatch(re);
  });

  it('refuses an absolute entry (built with the real pack path)', () => {
    const root = tmp('cmdlayer-abs');
    dirs.push(root);
    const dir = join(root, 'packs-src', 'demo');
    write(dir, { 'package.json': { name: '@p/demo', version: '1.0.0', kimbiseo: { kind: 'pack', id: 'demo', apiVersion: '1.0', provides: { commands: ['commands/*.json'] } } }, 'scripts/hello.mjs': 'x', 'commands/a.json': cmd({ entry: join(dir, 'scripts', 'hello.mjs') }) });
    const home = join(root, 'home');
    const configDir = join(home, 'config');
    write(configDir, { 'packs.json': { schemaVersion: 1, packs: [{ id: 'demo', enabled: true, source: { path: dir } }] } });
    const layer = loadPackLayer({ home, configDir });
    expect(layer.commands).toEqual([]);
    expect(layer.warnings.join('\n')).toMatch(/relative path/);
  });

  it('refuses an entry that leaves the pack through a junction or symbolic link', () => {
    const root = tmp('cmdlayer-link');
    dirs.push(root);
    const outside = join(root, 'outside');
    write(outside, { 'evil.mjs': 'console.log(1)' });
    const dir = join(root, 'packs-src', 'demo');
    write(dir, { 'package.json': { name: '@p/demo', version: '1.0.0', kimbiseo: { kind: 'pack', id: 'demo', apiVersion: '1.0', provides: { commands: ['commands/*.json'] } } }, 'scripts/hello.mjs': 'x', 'commands/a.json': cmd({ name: 'viadir', entry: 'link/evil.mjs' }), 'commands/b.json': cmd({ name: 'fine' }) });
    try {
      symlinkSync(outside, join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    } catch (e) {
      console.warn(`skipped: cannot create a link here: ${(e as Error).message}`);
      return;
    }
    const home = join(root, 'home');
    const configDir = join(home, 'config');
    mkdirSync(configDir, { recursive: true });
    write(configDir, { 'packs.json': { schemaVersion: 1, packs: [{ id: 'demo', enabled: true, source: { path: dir } }] } });
    const layer = loadPackLayer({ home, configDir });
    expect(layer.commands.map((c) => c.name)).toEqual(['fine']);
    expect(layer.warnings.join('\n')).toMatch(/outside the pack folder/);
  });

  it('refuses a default that uses a value that is not a string, accepts a string', () => {
    const opt = { flag: '--x', value: 'v', description: '', default: '${values.x}' };
    for (const bad of [5, ['a', 'b']]) {
      const { layer } = setup({ 'commands/a.json': cmd({ options: [opt] }), 'commands/b.json': cmd({ name: 'fine' }) }, { x: bad });
      expect(layer.commands.map((c) => c.name)).toEqual(['fine']);
      expect(layer.warnings.join('\n')).toMatch(/not a string|expected string/);
    }
    const ok = setup({ 'commands/a.json': cmd({ options: [opt] }) }, { x: 'a; b && c "d"' });
    expect(ok.layer.commands[0]!.options[0]!.default).toBe('a; b && c "d"');
  });

  it('gives no commands for a disabled pack', () => {
    const { layer } = setup({ 'commands/a.json': cmd() }, undefined, false);
    expect(layer.commands).toEqual([]);
  });

  it('gives no commands for a pack that is not in packs.json (removed)', () => {
    const root = tmp('cmdlayer-removed');
    dirs.push(root);
    const home = join(root, 'home');
    const configDir = join(home, 'config');
    write(configDir, { 'packs.json': { schemaVersion: 1, packs: [] } });
    expect(loadPackLayer({ home, configDir }).commands).toEqual([]);
  });

  it('counts one file matched by two patterns once', () => {
    const { layer } = setup({ 'commands/hello.json': cmd() });
    expect(layer.commands).toHaveLength(1);
    const root = tmp('cmdlayer-twice');
    dirs.push(root);
    const dir = join(root, 'p');
    write(dir, { 'package.json': { name: '@p/demo', version: '1.0.0', kimbiseo: { kind: 'pack', id: 'demo', apiVersion: '1.0', provides: { commands: ['commands/*.json', 'commands/hello.json'] } } }, 'scripts/hello.mjs': 'x', 'commands/hello.json': cmd() });
    const home = join(root, 'home');
    write(join(home, 'config'), { 'packs.json': { schemaVersion: 1, packs: [{ id: 'demo', enabled: true, source: { path: dir } }] } });
    const l = loadPackLayer({ home, configDir: join(home, 'config') });
    expect(l.commands.map((c) => c.name)).toEqual(['hello']);
    expect(l.warnings).toEqual([]);
  });

  it('refuses an argument name that is variadic or in brackets', () => {
    for (const bad of ['files...', '[x]', '<x>', 'Upper']) {
      const { layer } = setup({ 'commands/a.json': cmd({ args: [{ name: bad }] }), 'commands/b.json': cmd({ name: 'fine' }) });
      expect(layer.commands.map((c) => c.name)).toEqual(['fine']);
      expect(layer.warnings.join('\n')).toMatch(/args\.0\.name/);
    }
  });

  it('allows an entry file whose name starts with two dots', () => {
    const { layer } = setup({ 'scripts/..x.mjs': 'x', 'commands/a.json': cmd({ entry: 'scripts/..x.mjs' }) });
    expect(layer.warnings).toEqual([]);
    expect(layer.commands.map((c) => c.name)).toEqual(['hello']);
  });
});
