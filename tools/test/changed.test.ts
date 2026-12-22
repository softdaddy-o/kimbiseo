import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TOOLS, atLevel, ownerOf, readWorkspace, selectTests } from '../changed-tests.mjs';

/** A small workspace: a depends on nothing, b on a, c on b (through devDependencies), d stands alone; sdk loads plugin p by name. */
function fakeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'kb-changed-'));
  const put = (rel: string, body: string) => {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), body);
  };
  put('package.json', JSON.stringify({ name: 'root', workspaces: ['packages/*', 'packages/plugins/*/*'] }));
  const pkg = (name: string, deps: string[] = [], dev: string[] = []) =>
    JSON.stringify({ name: `@kimbiseo/${name}`, dependencies: Object.fromEntries(deps.map((d) => [`@kimbiseo/${d}`, '*'])), devDependencies: Object.fromEntries(dev.map((d) => [`@kimbiseo/${d}`, '*'])) });
  put('packages/a/package.json', pkg('a'));
  put('packages/a/test/a.test.ts', '');
  put('packages/b/package.json', pkg('b', ['a']));
  put('packages/b/test/b.test.ts', '');
  put('packages/c/package.json', pkg('c', [], ['b']));
  put('packages/c/test/c.test.ts', '');
  put('packages/d/package.json', pkg('d'));
  put('packages/d/test/d.test.ts', '');
  put('packages/f/package.json', pkg('f'));
  put('packages/f/test/f.test.ts', "import { x } from '@kimbiseo/a/testing';\nconst script = 'win-script.ps1';\n");
  put('tools/win-script.ps1', '');
  put('packages/sdk/package.json', pkg('sdk', ['a']));
  put('packages/sdk/src/testing.ts', "const plugins = [{ id: 'x', package: '@kimbiseo/p' }];\n");
  put('packages/sdk/test/sdk.test.ts', '');
  put('packages/plugins/slot/p/package.json', pkg('p', ['a']));
  put('packages/plugins/slot/p/test/p.test.ts', '');
  put('packages/e/package.json', pkg('e', [], ['sdk']));
  put('packages/e/test/e.test.ts', '');
  put('tools/test/t.test.ts', '');
  return root;
}

const pick = (root: string, changed: string[]) => selectTests({ packages: readWorkspace(root), changed });

describe('test selection for a change', () => {
  const root = fakeRepo();

  it('reads packages with their declared dependencies and the plugins the sdk loads by name', () => {
    const ws = readWorkspace(root);
    expect(Object.keys(ws).sort()).toEqual(['@kimbiseo/a', '@kimbiseo/b', '@kimbiseo/c', '@kimbiseo/d', '@kimbiseo/e', '@kimbiseo/f', '@kimbiseo/p', '@kimbiseo/sdk', TOOLS].sort());
    expect(ws['@kimbiseo/sdk']?.deps.sort()).toEqual(['@kimbiseo/a', '@kimbiseo/p']);
    expect(ws['@kimbiseo/p']?.dir).toBe('packages/plugins/slot/p');
  });

  it('a change in a leaf package selects only that package and the tools tests', () => {
    expect(pick(root, ['packages/d/src/x.ts']).packages).toEqual(['@kimbiseo/d', TOOLS].sort());
  });

  it('a change in one package selects it and everything that depends on it, directly or through others', () => {
    expect(pick(root, ['packages/b/src/x.ts']).packages).toEqual(['@kimbiseo/b', '@kimbiseo/c', TOOLS].sort());
    const fromA = pick(root, ['packages/a/src/x.ts']);
    expect(fromA.packages).toEqual(['@kimbiseo/a', '@kimbiseo/b', '@kimbiseo/c', '@kimbiseo/e', '@kimbiseo/f', '@kimbiseo/p', '@kimbiseo/sdk', TOOLS].sort());
    expect(fromA.packages).not.toContain('@kimbiseo/d');
  });

  it('a change in a plugin the sdk loads by name reaches the sdk and the packages that use the sdk', () => {
    expect(pick(root, ['packages/plugins/slot/p/src/index.ts']).packages).toEqual(['@kimbiseo/e', '@kimbiseo/p', '@kimbiseo/sdk', TOOLS].sort());
  });

  it('a change under tools selects only the tools tests', () => {
    expect(pick(root, ['tools/public-gate.mjs']).packages).toEqual([TOOLS]);
  });

  it('known documents select nothing', () => {
    expect(pick(root, ['docs/architecture/roadmap.md', 'README.md'])).toEqual({ all: false, reason: null, packages: [], files: [] });
  });

  it('a file outside every package that is not a known document selects everything and says why', () => {
    const sel = pick(root, ['packs/content-policy/rules.example.json']);
    expect(sel.all).toBe(true);
    expect(sel.reason).toMatch(/packs\/content-policy\/rules\.example\.json/);
    expect(sel.files.length).toBe(Object.values(readWorkspace(root)).flatMap((p) => p.tests).length);
  });

  it('unknown changes (no usable base) select everything and say so', () => {
    const sel = selectTests({ packages: readWorkspace(root), changed: null });
    expect(sel).toMatchObject({ all: true, reason: expect.stringMatching(/unknown/) });
  });

  it('a package that names another package only in its tests still depends on it', () => {
    const ws = readWorkspace(root);
    expect(ws['@kimbiseo/d']?.deps).toEqual([]);
    expect(ws['@kimbiseo/e']?.deps).toContain('@kimbiseo/sdk');
  });

  it('a global file selects every test', () => {
    const ws = readWorkspace(root);
    const total = Object.values(ws).flatMap((p) => p.tests).length;
    for (const f of ['package.json', 'package-lock.json', 'tsconfig.base.json', 'vitest.unit.config.ts', 'integration.json', 'tools/vitest/no-process.ts']) {
      const sel = selectTests({ packages: ws, changed: [f] });
      expect(sel.all, f).toBe(true);
      expect(sel.files.length, f).toBe(total);
    }
  });

  it('lists the test files of the selected packages, sorted, and narrows them to a level', () => {
    const sel = pick(root, ['packages/b/src/x.ts']);
    expect(sel.files).toEqual(['packages/b/test/b.test.ts', 'packages/c/test/c.test.ts', 'tools/test/t.test.ts']);
    expect(atLevel(sel.files, ['packages/c/test/c.test.ts'], 'unit')).toEqual(['packages/b/test/b.test.ts', 'tools/test/t.test.ts']);
    expect(atLevel(sel.files, ['packages/c/test/c.test.ts'], 'integration')).toEqual(['packages/c/test/c.test.ts']);
    expect(atLevel(sel.files, ['packages/c/test/c.test.ts'], 'all')).toEqual(sel.files);
  });

  it('gives a file to the package with the longest matching folder', () => {
    const ws = readWorkspace(root);
    expect(ownerOf('packages/plugins/slot/p/src/a.ts', ws)).toBe('@kimbiseo/p');
    expect(ownerOf('packages/a/test/a.test.ts', ws)).toBe('@kimbiseo/a');
    expect(ownerOf('docs/x.md', ws)).toBeUndefined();
  });
});

describe('test selection on this repository', () => {
  const root = resolve(import.meta.dirname, '../..');
  const ws = readWorkspace(root);

  it('every workspace package with a test folder has its tests listed', () => {
    const withTests = Object.values(ws).filter((p) => p.tests.length > 0).length;
    expect(withTests).toBeGreaterThan(20);
  });

  it('a change in the tokens package selects tokens and its dependents but not unrelated packages', () => {
    const sel = selectTests({ packages: ws, changed: ['packages/core/tokens/src/index.ts'] });
    expect(sel.packages).toContain('@kimbiseo/tokens');
    expect(sel.packages).toContain(TOOLS);
    expect(sel.packages).not.toContain('@kimbiseo/ledger');
    expect(sel.files).toContain('packages/core/tokens/test/decision.test.ts');
    expect(sel.files).not.toContain('packages/core/ledger/test/ledger.test.ts');
  });

  it('a change in the contracts package selects every package that depends on it', () => {
    const sel = selectTests({ packages: ws, changed: ['packages/contracts/src/util.ts'] });
    expect(sel.packages).toContain('@kimbiseo/ledger');
    expect(sel.packages).toContain('@kimbiseo/tokens');
  });

  it('a change to a plugin the sdk loads reaches the packages that test through the sdk', () => {
    const sel = selectTests({ packages: ws, changed: ['packages/plugins/storage/memory/src/index.ts'] });
    expect(sel.packages).toContain('@kimbiseo/sdk');
    expect(sel.packages).toContain('@kimbiseo/tokens');
  });
});

describe('test selection regressions on this repository', () => {
  const root = resolve(import.meta.dirname, '../..');
  const ws = readWorkspace(root);

  it('a change in a path-read source package reaches the reader test', () => {
    const sel = selectTests({ packages: ws, changed: ['packages/core/dispatcher/src/audit.ts'] });
    expect(sel.files).toContain('packages/core/ledger/test/question-writers.test.ts');
  });

  it('a change to the sdk testing entry reaches the plugin and contract tests that import it without declaring it', () => {
    const sel = selectTests({ packages: ws, changed: ['packages/sdk/src/testing.ts'] });
    expect(sel.files).toContain('packages/plugins/storage/memory/test/storage.test.ts');
    expect(sel.files).toContain('packages/contracts/test/version.test.ts');
  });

  it('a change to a plugin named only in a shipped JSON list reaches the registry test that loads the list', () => {
    const sel = selectTests({ packages: ws, changed: ['packages/plugins/provider/codex/src/index.ts'] });
    expect(sel.files).toContain('packages/core/registry/test/registry.test.ts');
    for (const pkg of ['provider-claude', 'usage-claude', 'judgment-llm', 'provider-codex', 'provider-gemini', 'workspace-none']) {
      expect(ws['@kimbiseo/registry']?.deps, pkg).toContain(`@kimbiseo/${pkg}`);
    }
  });

  it('a change to a pack data file that a test reads selects everything', () => {
    const sel = selectTests({ packages: ws, changed: ['packs/content-policy/rules.example.json'] });
    expect(sel.all).toBe(true);
    expect(sel.files).toContain('packages/plugins/policy/content/test/content.test.ts');
  });

  it('a change to a script under tools that a package test reads selects that package', () => {
    const sel = selectTests({ packages: ws, changed: ['tools/win-windows.ps1'] });
    expect(sel.all).toBe(false);
    expect(sel.files).toContain('packages/core/sessions/test/m2.test.ts');
  });

  it('a change to a package folder moved between packages selects both sides (fake workspace)', () => {
    const fake = fakeRepo();
    const sel = pick(fake, ['packages/a/src/x.ts', 'packages/d/src/x.ts']);
    expect(sel.packages).toContain('@kimbiseo/a');
    expect(sel.packages).toContain('@kimbiseo/d');
  });

  it('a script under tools that a fake package test names selects that package and not unrelated ones', () => {
    const fake = fakeRepo();
    const sel = pick(fake, ['tools/win-script.ps1']);
    expect(sel.packages).toContain('@kimbiseo/f');
    expect(sel.packages).not.toContain('@kimbiseo/d');
  });
});
