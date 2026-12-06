import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('import boundary check', () => {
  const script = resolve(fileURLToPath(new URL('../check-boundaries.mjs', import.meta.url)));

  function fakeRepo(files: Record<string, string>): string {
    const root = mkdtempSync(join(tmpdir(), 'kb-bound-'));
    for (const [rel, body] of Object.entries(files)) {
      const p = join(root, rel);
      mkdirSync(join(p, '..'), { recursive: true });
      writeFileSync(p, body);
    }
    return root;
  }
  const run = (root: string) => {
    try {
      execFileSync(process.execPath, [script, '--root', root], { encoding: 'utf8', stdio: 'pipe' });
      return { code: 0, out: '' };
    } catch (e) {
      const err = e as { status: number; stderr: string };
      return { code: err.status, out: err.stderr };
    }
  };
  const pkg = (name: string, deps: Record<string, string> = {}) => JSON.stringify({ name: `@kimbiseo/${name}`, dependencies: deps });
  const src = (...lines: string[]) => lines.join('\n') + '\n';

  it('passes for the real repository', () => {
    expect(run(resolve(fileURLToPath(new URL('../..', import.meta.url)))).code).toBe(0);
  });

  it('flags a package with a tsconfig that the root tsconfig does not reference, and passes when it does', () => {
    const files = (refs: string[]): Record<string, string> => ({
      'tsconfig.json': JSON.stringify({ files: [], references: refs.map((path) => ({ path })) }),
      'packages/contracts/package.json': pkg('contracts'),
      'packages/contracts/tsconfig.json': '{}',
      'packages/core/tracker/package.json': pkg('tracker', { '@kimbiseo/contracts': '*' }),
      'packages/core/tracker/tsconfig.json': '{}',
      'apps/cli/package.json': pkg('cli', { '@kimbiseo/contracts': '*' }),
      'apps/cli/tsconfig.json': '{}',
    });
    const missing = fakeRepo(files(['./packages/contracts', './apps/cli']));
    const complete = fakeRepo(files(['./packages/contracts', './packages/core/tracker/', 'apps/cli']));
    try {
      const r = run(missing);
      expect(r.code).toBe(1);
      expect(r.out).toContain('tsconfig-reference: packages/core/tracker has a tsconfig.json but the root tsconfig.json does not reference it');
      expect(r.out).not.toContain('packages/contracts has a tsconfig');
      expect(run(complete).code).toBe(0);
    } finally {
      rmSync(missing, { recursive: true, force: true });
      rmSync(complete, { recursive: true, force: true });
    }
  });

  it('flags a core module importing a plugin, another module, an app, and an id literal', () => {
    const root = fakeRepo({
      'packages/contracts/package.json': pkg('contracts'),
      'packages/contracts/src/index.ts': src('export const a = 1;'),
      'packages/core/ledger/package.json': pkg('ledger', { '@kimbiseo/provider-foo': '*' }),
      'packages/core/ledger/src/a.ts': src(
        "import { x } from '@kimbiseo/provider-foo';",
        "import { y } from '@kimbiseo/sessions';",
        "import { w } from '@kimbiseo/cli';",
        "const id = 'claude';",
      ),
      'packages/core/sessions/package.json': pkg('sessions'),
      'packages/core/sessions/src/b.ts': src("import { z } from '@kimbiseo/contracts';", "import '../../ledger/src/a.js';"),
      'packages/plugins/provider/foo/package.json': pkg('provider-foo', { '@kimbiseo/contracts': '*' }),
      'packages/plugins/provider/foo/src/index.ts': src("export const id = 'claude';"),
      'apps/cli/package.json': pkg('cli', { '@kimbiseo/contracts': '*', '@kimbiseo/ledger': '*' }),
      'apps/cli/src/index.ts': src("import { a } from '@kimbiseo/contracts';"),
    });
    try {
      const r = run(root);
      expect(r.code).toBe(1);
      expect(r.out).toContain('no-core-to-plugin: core (packages/core/ledger) must not import @kimbiseo/provider-foo (plugin)');
      expect(r.out).toContain('contract-only: core (packages/core/ledger) must not import @kimbiseo/sessions (core)');
      expect(r.out).toContain('nothing may depend on an app');
      expect(r.out).toContain('id-literal');
      expect(r.out).toContain('relative-escape');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('flags an app that imports a plugin directly', () => {
    const root = fakeRepo({
      'packages/contracts/package.json': pkg('contracts'),
      'packages/plugins/provider/foo/package.json': pkg('provider-foo', { '@kimbiseo/contracts': '*' }),
      'packages/plugins/provider/foo/src/index.ts': src('export const a = 1;'),
      'apps/cli/package.json': pkg('cli', { '@kimbiseo/contracts': '*' }),
      'apps/cli/src/index.ts': src("import { a } from '@kimbiseo/provider-foo';"),
    });
    try {
      const r = run(root);
      expect(r.code).toBe(1);
      expect(r.out).toContain('no-core-to-plugin: app (apps/cli) must not import @kimbiseo/provider-foo (plugin)');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps plugins out of tests and out of every sdk file, and sdk to contracts and the registry', () => {
    const root = fakeRepo({
      'packages/contracts/package.json': pkg('contracts'),
      'packages/plugins/provider/foo/package.json': pkg('provider-foo', { '@kimbiseo/contracts': '*' }),
      'packages/plugins/provider/foo/src/index.ts': src('export const a = 1;'),
      'packages/core/registry/package.json': pkg('registry', { '@kimbiseo/contracts': '*' }),
      'packages/core/ledger/package.json': pkg('ledger', { '@kimbiseo/contracts': '*' }),
      'packages/sdk/package.json': pkg('sdk', { '@kimbiseo/contracts': '*', '@kimbiseo/registry': '*', '@kimbiseo/provider-foo': '*' }),
      'packages/sdk/src/index.ts': src("import { a } from '@kimbiseo/provider-foo';"),
      'packages/sdk/src/testing.ts': src("export { a } from '@kimbiseo/provider-foo';", "export { r } from '@kimbiseo/registry';", "export { l } from '@kimbiseo/ledger';"),
      'packages/core/sessions/package.json': pkg('sessions', { '@kimbiseo/contracts': '*' }),
      'packages/core/sessions/src/b.ts': src("import { a } from '@kimbiseo/contracts';"),
      'packages/core/sessions/src/c.test.ts': src("import { a } from '@kimbiseo/provider-foo';"),
      'packages/core/sessions/test/b.test.ts': src("import { a } from '@kimbiseo/provider-foo';", "import { b } from '@kimbiseo/sdk';", "import { c } from '@kimbiseo/sdk/testing';"),
    });
    try {
      const r = run(root);
      expect(r.code).toBe(1);
      expect(r.out).toContain('packages/sdk/src/index.ts: no-core-to-plugin: sdk (packages/sdk) must not import @kimbiseo/provider-foo (plugin)');
      expect(r.out).toContain('packages/sdk/src/testing.ts: no-core-to-plugin: sdk (packages/sdk) must not import @kimbiseo/provider-foo (plugin)');
      expect(r.out).toContain('packages/sdk/src/testing.ts: layer: sdk (packages/sdk) may import only contracts and the registry, not @kimbiseo/ledger (core)');
      expect(r.out).not.toContain('@kimbiseo/registry (core)');
      expect(r.out).toContain('packages/core/sessions/test/b.test.ts: test-import: @kimbiseo/provider-foo');
      expect(r.out).toContain('packages/core/sessions/test/b.test.ts: test-import: @kimbiseo/sdk');
      expect(r.out).toContain('packages/core/sessions/src/c.test.ts: test-import: @kimbiseo/provider-foo');
      expect(r.out.match(/test-import/g)?.length).toBe(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not let another core module import core, and keeps plugins out of app tests', () => {
    const root = fakeRepo({
      'packages/contracts/package.json': pkg('contracts'),
      'packages/plugins/provider/foo/package.json': pkg('provider-foo', { '@kimbiseo/contracts': '*' }),
      'packages/plugins/provider/foo/src/index.ts': src('export const a = 1;'),
      'packages/core/sessions/package.json': pkg('sessions', { '@kimbiseo/contracts': '*' }),
      'packages/core/sessions/src/b.ts': src("import { a } from '@kimbiseo/contracts';"),
      'packages/core/tokens/package.json': pkg('tokens', { '@kimbiseo/sessions': '*' }),
      'packages/core/tokens/src/b.ts': src("import { s } from '@kimbiseo/sessions';"),
      'apps/cli/package.json': pkg('cli', { '@kimbiseo/contracts': '*' }),
      'apps/cli/test/e2e.test.ts': src("import { a } from '@kimbiseo/provider-foo';"),
    });
    try {
      const r = run(root);
      expect(r.code).toBe(1);
      expect(r.out).toContain('core (packages/core/tokens) must not import @kimbiseo/sessions (core)');
      expect(r.out).toContain('apps/cli/test/e2e.test.ts: test-import: @kimbiseo/provider-foo');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('allows the permitted layers', () => {
    const root = fakeRepo({
      'packages/contracts/package.json': pkg('contracts'),
      'packages/contracts/src/index.ts': src('export const a = 1;'),
      'packages/sdk/package.json': pkg('sdk', { '@kimbiseo/contracts': '*' }),
      'packages/sdk/src/index.ts': src("import { a } from '@kimbiseo/contracts';"),
      'packages/plugins/provider/foo/package.json': pkg('provider-foo', { '@kimbiseo/contracts': '*' }),
      'packages/plugins/provider/foo/src/index.ts': src("import { a } from '@kimbiseo/contracts';", "export const id = 'claude';"),
      'packages/core/sessions/package.json': pkg('sessions', { '@kimbiseo/contracts': '*' }),
      'packages/core/sessions/src/b.ts': src("import { a } from '@kimbiseo/contracts';"),
      'packages/core/host/package.json': pkg('host', { '@kimbiseo/contracts': '*', '@kimbiseo/sessions': '*' }),
      'packages/core/host/src/index.ts': src("import { a } from '@kimbiseo/contracts';", "import { b } from '@kimbiseo/sessions';"),
      'apps/cli/test/e2e.test.ts': src("import { h } from '@kimbiseo/host';", "import { a } from '@kimbiseo/contracts';", "import { t } from '@kimbiseo/sdk/testing';"),
      'apps/cli/package.json': pkg('cli', { '@kimbiseo/contracts': '*', '@kimbiseo/sessions': '*', '@kimbiseo/host': '*', '@kimbiseo/provider-foo': '*' }),
      'apps/cli/src/index.ts': src("import { a } from '@kimbiseo/contracts';", "import { b } from '@kimbiseo/sessions';"),
    });
    try {
      expect(run(root).code).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('flags a shell option and exec from child_process, and allows shell false and execFile', () => {
    const bad = fakeRepo({
      'packages/contracts/package.json': pkg('contracts'),
      'packages/contracts/src/index.ts': src('export const a = 1;'),
      'packages/core/packs/package.json': pkg('packs', { '@kimbiseo/contracts': '*' }),
      'packages/core/packs/src/a.ts': src(
        "import { execFile } from 'node:child_process';",
        "run('npm', ['pack'], { shell: process.platform === 'win32' });",
      ),
      'packages/core/packs/src/b.ts': src("import { exec } from 'node:child_process';", "spawn('x', [], { shell: true });"),
      // forms that a line-by-line scan misses
      'packages/core/packs/src/c.ts': src('import {', '  execFile,', '  exec,', "} from 'node:child_process';"),
      'packages/core/packs/src/d.ts': src("import * as cp from 'node:child_process';", "cp.exec('x');"),
      'packages/core/packs/src/e.cjs': src("require('child_process').execSync('x');"),
      'packages/core/packs/src/f.ts': src("spawn('cmd.exe', ['/c', 'x']);"),
      'packages/core/packs/src/h.ts': src("spawn(process.env.ComSpec, ['/c', 'x']);"),
      'packages/core/packs/src/i.ts': src("import * as cp from 'node:child_process';", "cp['exec']('x');"),
      'packages/core/packs/src/g.ts': src("run('x', [], {", '  shell:', '  true,', '});'),
    });
    const good = fakeRepo({
      'packages/contracts/package.json': pkg('contracts'),
      'packages/contracts/src/index.ts': src("import { execFile, spawnSync } from 'node:child_process';", "execFile('git', [], { shell: false });"),
    });
    try {
      const r = run(bad);
      expect(r.code).toBe(1);
      expect(r.out).toContain('packages/core/packs/src/a.ts: no-shell: line 2');
      expect(r.out).toContain('packages/core/packs/src/b.ts: no-shell: line 1');
      expect(r.out).toContain('packages/core/packs/src/b.ts: no-shell: line 2');
      for (const f of ['c.ts', 'd.ts', 'e.cjs', 'f.ts', 'g.ts', 'h.ts', 'i.ts']) expect(r.out).toContain(`packages/core/packs/src/${f}: no-shell`);
      expect(run(good).code).toBe(0);
    } finally {
      rmSync(bad, { recursive: true, force: true });
      rmSync(good, { recursive: true, force: true });
    }
  });
});
