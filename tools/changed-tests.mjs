#!/usr/bin/env node
// Selects the tests to run for a change: the test files of the packages whose files changed against a base commit, plus the
// test files of every package that depends on them (directly or through other packages).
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

/** The pseudo package that owns tools/ (its tests load every package, so it depends on all of them). */
export const TOOLS = 'tools';

/** Reads the workspace: packages with their folder, declared dependencies and test files. */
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
    packages[pkg.name] = { name: pkg.name, dir, deps: [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})].filter((d) => d.startsWith('@kimbiseo/')), tests: testFilesIn(root, join(dir, 'test')) };
  }
  // The SDK's testing entry loads plugins by name through the registry; those names are dependencies the manifest cannot show.
  const sdk = packages['@kimbiseo/sdk'];
  if (sdk) {
    const src = join(root, sdk.dir, 'src');
    const found = new Set();
    if (existsSync(src)) for (const f of readdirSync(src)) if (f.endsWith('.ts')) for (const m of readFileSync(join(src, f), 'utf8').matchAll(/package:\s*'(@kimbiseo\/[a-z0-9-]+)'/g)) found.add(m[1]);
    sdk.deps = [...new Set([...sdk.deps, ...found])];
  }
  packages[TOOLS] = { name: TOOLS, dir: 'tools', deps: Object.keys(packages), tests: testFilesIn(root, 'tools/test') };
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
 * The selection. `changed` is a list of repository-relative files with forward slashes.
 * Returns `{ all, packages, files }`: `all` is true when a global file changed.
 */
export function selectTests({ packages, changed }) {
  const all = changed.some((f) => GLOBAL_FILES.some((re) => re.test(f)));
  const dependents = new Map(Object.keys(packages).map((n) => [n, new Set()]));
  for (const p of Object.values(packages)) for (const d of p.deps) dependents.get(d)?.add(p.name);
  const hit = new Set();
  if (all) for (const n of Object.keys(packages)) hit.add(n);
  else {
    const queue = [];
    for (const f of changed) {
      const owner = ownerOf(f, packages);
      if (owner && !hit.has(owner)) {
        hit.add(owner);
        queue.push(owner);
      }
    }
    while (queue.length) {
      const n = queue.pop();
      for (const d of dependents.get(n) ?? []) if (!hit.has(d)) {
        hit.add(d);
        queue.push(d);
      }
    }
  }
  const files = [...hit].flatMap((n) => packages[n].tests).sort();
  return { all, packages: [...hit].sort(), files };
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

const git = (root, ...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).split(/\r?\n/).filter(Boolean).map(toSlash);

/** Files changed against the base commit (committed, staged and unstaged) plus files git does not track yet. */
export function changedFiles(root, base) {
  const mergeBase = git(root, 'merge-base', base, 'HEAD')[0] ?? base;
  const tracked = git(root, 'diff', '--name-only', mergeBase);
  const untracked = git(root, 'ls-files', '--others', '--exclude-standard');
  return [...new Set([...tracked, ...untracked])].sort();
}

function main() {
  const o = parseArgs(process.argv.slice(2));
  const packages = readWorkspace(o.root);
  const changed = changedFiles(o.root, o.base);
  const integration = JSON.parse(readFileSync(join(o.root, 'integration.json'), 'utf8')).files;
  const sel = selectTests({ packages, changed });
  const files = atLevel(sel.files, integration, o.level);
  console.log(`changed files: ${changed.length}; packages to test: ${sel.packages.length}${sel.all ? ' (a global file changed)' : ''}; ${o.level} test files: ${files.length}`);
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
