#!/usr/bin/env node
// Selects the tests to run for a change: the test files of the packages whose files changed against a base commit, plus the
// test files of every package that depends on them (directly or through other packages). A dependency is any package
// named in the manifest or in a source, test or fixture file of the package (import specifiers with sub paths and the
// `package: '...'` strings that load plugins by name, in code and in JSON, YAML or TOML configuration). When the selector cannot tell what a change touches (a path that is
// neither inside a package nor a known document, or no usable base commit), it selects everything and says so.
//
//   node tools/changed-tests.mjs [--base <ref>] [--level unit|integration|all] [--list] [--root <dir>]
//
// Without --list it builds, then runs vitest on the selected files with the configuration of the level.
// The selection itself is a pure function (`selectTests`), which tools/test/changed.test.ts checks.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const toSlash = (p) => p.split('\\').join('/');

/** Files that change how every test runs: a change to one of them selects everything. */
export const GLOBAL_FILES = [
  /^package\.json$/,
  /^package-lock\.json$/,
  /^tsconfig(\.[a-z]+)?\.json$/,
  /^vitest(\.[a-z]+)?\.config\.ts$/,
  /^integration\.json$/,
  /^tools\/vitest\//,
  /^tools\/changed-tests\.mjs$/,
];

/** Paths that no test reads: a change to only these selects nothing. Everything else outside a package selects everything. */
export const DOCUMENT_FILES = [/^docs\//, /^[^/]+\.md$/, /^LICENSE[^/]*$/, /^\.gitignore$/, /^images\//];

/** The pseudo package that owns tools/ (its tests load every package, so it depends on all of them). */
export const TOOLS = 'tools';

/** Test files that inspect source outside their owning package. Keep this map as the
 * single declaration for path-based test dependencies that package imports cannot express. */
export const TEST_SOURCE_PATHS = {
  'packages/core/ledger/test/question-writers.test.ts': [
    'packages/core/dispatcher/src/',
    'packages/core/sessions/src/',
  ],
  'apps/server/test/report-logic.test.ts': ['packages/core/reports/src/'],
  'apps/kim-tools/test/judgment-batch.test.ts': ['packages/core/dispatcher/persona/kimbiseo/sites/'],
};

// Code and the configuration formats that name plugins (the shipped plugin list is JSON). Reading more only over-selects.
const SOURCE_FILE = /\.(ts|mts|cts|js|mjs|cjs|json|jsonc|yml|yaml|toml|ini|cfg)$/;

/** Every file under `rel` that is source text, without node_modules and dist. */
function sourceFilesIn(root, rel) {
  const out = [];
  const walk = (r) => {
    const abs = join(root, r);
    if (!existsSync(abs)) return;
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      const next = `${r}/${e.name}`;
      if (e.isDirectory()) walk(next);
      else if (SOURCE_FILE.test(e.name)) out.push(next);
    }
  };
  walk(toSlash(rel));
  return out;
}

const textOf = (root, files) => files.map((f) => readFileSync(join(root, f), 'utf8')).join('\n');

/** Reads the workspace: packages with their folder, dependencies (manifest and actual use) and test files. */
export function readWorkspace(root) {
  const rootPkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const dirs = [];
  for (const pattern of rootPkg.workspaces ?? []) {
    const parts = pattern.split('/');
    let level = [''];
    for (const part of parts) {
      const next = [];
      for (const base of level) {
        if (part === '*') {
          const abs = join(root, base);
          if (!existsSync(abs)) continue;
          for (const e of readdirSync(abs, { withFileTypes: true })) if (e.isDirectory() && e.name !== 'node_modules') next.push(base ? `${base}/${e.name}` : e.name);
        } else next.push(base ? `${base}/${part}` : part);
      }
      level = next;
    }
    for (const d of level) if (existsSync(join(root, d, 'package.json'))) dirs.push(d);
  }
  const packages = {};
  for (const dir of dirs) {
    const pkg = JSON.parse(readFileSync(join(root, dir, 'package.json'), 'utf8'));
    packages[pkg.name] = {
      name: pkg.name,
      dir,
      deps: [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})].filter((d) => d.startsWith('@kimbiseo/')),
      text: textOf(root, sourceFilesIn(root, dir)),
      tests: testFilesIn(root, join(dir, 'test')),
    };
  }
  // Actual use: a package named anywhere in a package's sources, tests or fixtures is a dependency, declared or not.
  // This covers `@kimbiseo/sdk/testing` and plugins loaded by name through the registry.
  for (const p of Object.values(packages)) {
    const found = new Set(p.deps);
    for (const m of p.text.matchAll(/@kimbiseo\/([a-z0-9][a-z0-9-]*)/g)) {
      const name = `@kimbiseo/${m[1]}`;
      if (name !== p.name && packages[name]) found.add(name);
    }
    p.deps = [...found].sort();
  }
  packages[TOOLS] = { name: TOOLS, dir: 'tools', deps: Object.keys(packages), text: textOf(root, sourceFilesIn(root, 'tools')), tests: testFilesIn(root, 'tools/test') };
  return packages;
}

function testFilesIn(root, rel) {
  const out = [];
  const walk = (r) => {
    const abs = join(root, r);
    if (!existsSync(abs)) return;
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === 'dist') continue;
      const next = `${r}/${e.name}`;
      if (e.isDirectory()) walk(next);
      else if (e.name.endsWith('.test.ts')) out.push(toSlash(next));
    }
  };
  walk(toSlash(rel));
  return out.sort();
}

/** The package that owns a file: the one with the longest matching folder. */
export function ownerOf(file, packages) {
  let best;
  for (const p of Object.values(packages)) {
    if (file === p.dir || file.startsWith(`${p.dir}/`)) if (!best || p.dir.length > best.dir.length) best = p;
  }
  return best?.name;
}

/**
 * The selection. `changed` is a list of repository-relative files with forward slashes, or null when the changes are unknown.
 * Returns `{ all, reason, packages, files }`: `all` is true when everything is selected, and `reason` says why.
 */
export function selectTests({ packages, changed }) {
  let reason = null;
  if (changed === null) reason = 'the changed files are unknown';
  else {
    const global = changed.find((f) => GLOBAL_FILES.some((re) => re.test(f)));
    if (global) reason = `a global file changed: ${global}`;
    else {
      const unknown = changed.find((f) => !ownerOf(f, packages) && !DOCUMENT_FILES.some((re) => re.test(f)));
      if (unknown) reason = `a file outside every package and not a known document changed: ${unknown}`;
    }
  }
  const all = reason !== null;
  const dependents = new Map(Object.keys(packages).map((n) => [n, new Set()]));
  for (const p of Object.values(packages)) for (const d of p.deps) dependents.get(d)?.add(p.name);
  const hit = new Set();
  if (all) for (const n of Object.keys(packages)) hit.add(n);
  else {
    const queue = [];
    const add = (n) => {
      if (n && !hit.has(n)) {
        hit.add(n);
        queue.push(n);
      }
    };
    for (const f of changed) {
      const owner = ownerOf(f, packages);
      add(owner);
      // A data file of tools (a script a test reads) also selects the packages whose files name it.
      if (owner === TOOLS && !f.startsWith('tools/test/')) {
        const base = f.split('/').pop();
        for (const p of Object.values(packages)) if (p.name !== TOOLS && p.text.includes(base)) add(p.name);
      }
    }
    while (queue.length) {
      const n = queue.pop();
      for (const d of dependents.get(n) ?? []) add(d);
    }
    // A test may read source by path instead of importing its package. Select that
    // test whenever one of its declared source roots changes.
    for (const [test, roots] of Object.entries(TEST_SOURCE_PATHS)) {
      if (changed.some((file) => roots.some((root) => file.startsWith(root)))) {
        const owner = ownerOf(test, packages);
        if (owner) add(owner);
      }
    }
  }
  const files = [...hit].flatMap((n) => packages[n].tests).sort();
  return { all, reason, packages: [...hit].sort(), files };
}

/** Narrows the selected files to one level, by the integration list. */
export function atLevel(files, integrationFiles, level) {
  if (level === 'all') return files;
  const integration = new Set(integrationFiles);
  return files.filter((f) => (level === 'integration') === integration.has(f));
}

function parseArgs(argv) {
  const o = { base: 'origin/main', level: 'unit', list: false, root: resolve(dirname(fileURLToPath(import.meta.url)), '..') };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') o.list = true;
    else if (a === '--base') o.base = argv[++i];
    else if (a === '--level') o.level = argv[++i];
    else if (a === '--root') o.root = resolve(argv[++i]);
    else throw new Error(`unknown argument ${a}`);
  }
  if (!['unit', 'integration', 'all'].includes(o.level)) throw new Error('--level is unit, integration or all');
  return o;
}

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true, maxBuffer: 256 * 1024 * 1024 }).split('\0').filter(Boolean).map(toSlash);

/**
 * Files changed against the base commit (committed, staged and unstaged, with a rename counted as a delete plus an add so
 * the source folder is seen too) plus files git does not track yet. Returns null when there is no usable base.
 */
export function changedFiles(root, base) {
  try {
    const mergeBase = execFileSync('git', ['merge-base', base, 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const tracked = git(root, 'diff', '--name-only', '--no-renames', '-z', mergeBase);
    const untracked = git(root, 'ls-files', '-z', '--others', '--exclude-standard');
    return [...new Set([...tracked, ...untracked])].sort();
  } catch {
    return null;
  }
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  const packages = readWorkspace(o.root);
  const changed = changedFiles(o.root, o.base);
  const integration = JSON.parse(readFileSync(join(o.root, 'integration.json'), 'utf8')).files;
  const sel = selectTests({ packages, changed });
  const files = atLevel(sel.files, integration, o.level);
  console.log(`changed files: ${changed === null ? 'unknown' : changed.length}; packages to test: ${sel.packages.length}${sel.all ? ` (everything: ${sel.reason})` : ''}; ${o.level} test files: ${files.length}`);
  if (o.list) {
    for (const f of files) console.log(f);
    return;
  }
  if (files.length === 0) {
    console.log('nothing to run');
    return;
  }
  const build = spawnSync(process.execPath, [join(o.root, 'node_modules/typescript/bin/tsc'), '-b'], { cwd: o.root, stdio: 'inherit', windowsHide: true });
  if (build.status !== 0) process.exit(build.status ?? 1);
  // The same build as `npm run build`: the integration level runs the bundles (the wrapper, the ops scripts of the machine links), which `tsc -b` does not make.
  const bundles = spawnSync(process.execPath, [join(o.root, 'tools', 'build-bundles.mjs')], { cwd: o.root, stdio: 'inherit', windowsHide: true });
  if (bundles.status !== 0) process.exit(bundles.status ?? 1);
  const configs = o.level === 'integration' ? ['vitest.integration.config.ts'] : o.level === 'unit' ? ['vitest.unit.config.ts'] : ['vitest.unit.config.ts', 'vitest.integration.config.ts'];
  let status = 0;
  for (const c of configs) {
    const own = o.level === 'all' ? atLevel(files, integration, c.includes('integration') ? 'integration' : 'unit') : files;
    if (own.length === 0) continue;
    const r = spawnSync(process.execPath, [join(o.root, 'node_modules/vitest/vitest.mjs'), 'run', '-c', c, ...own], { cwd: o.root, stdio: 'inherit', windowsHide: true });
    if (r.status !== 0) status = r.status ?? 1;
  }
  process.exit(status);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
