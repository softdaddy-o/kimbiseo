#!/usr/bin/env node
// Folder-based import boundary and literal checks for the monorepo (no external dependencies).
//
// Layout and what each folder may import (from package sources and package.json dependencies):
//   packages/contracts          nothing from this repo
//   packages/sdk                contracts and core/registry (plugins are reached only through the registry)
//   packages/core/<module>      contracts only; core/host (the composition root) may also import core
//   packages/plugins/<s>/<n>    contracts only
//   apps/<app>                  contracts, core; plugins are loaded at run time through the registry, so an
//                               app's package.json (not its sources) may list the built-in plugins to install
//   nothing imports apps
//   tests import only contracts, their own package and `@kimbiseo/sdk/testing` (app tests may also import core)
//
// Rules reported:
//   no-core-to-plugin: contracts, core, sdk or an app importing a plugin statically
//   contract-only  : a core module or plugin importing anything but contracts (host may also import core)
//   layer          : any other import or dependency that the table above does not allow
//   no-deep-import : `@kimbiseo/<pkg>/<internal path>` (`sdk/testing` excepted)
//   test-import    : a test file importing anything but contracts, its own package or `sdk/testing`
//   unknown-package: an `@kimbiseo/*` import that matches no package in the repository
//   relative-escape: a relative import that leaves its own package
//   id-literal     : provider or storage id string literals outside plugins
//   tsconfig-reference: a package with a tsconfig.json that the root tsconfig.json does not reference (`tsc -b` would not build it,
//                     and a stale dist could hide that). Checked when the root has a tsconfig.json.
//   no-shell       : `shell: true` (or a computed shell option) and `exec`/`execSync` from child_process in any source file; programs run through
//                    `runProgram` / `runProgramSync` of contracts, or `execFile`/`spawn` without a shell, so text from outside never becomes a command
import { readdirSync, readFileSync, statSync, existsSync } from 'node:fs';
import { basename, join, resolve, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const rootArg = process.argv.indexOf('--root');
const root = resolve(rootArg > 0 ? process.argv[rootArg + 1] : fileURLToPath(new URL('..', import.meta.url)));
const ID_LITERALS = /(['"`])(claude|codex|gemini|pglite|jira)\1/i;

const SPEC = /^(@kimbiseo\/[^/]+)(?:\/(.+))?$/;

const ALLOWED = {
  contracts: new Set(),
  sdk: new Set(['contracts', 'core']),
  core: new Set(['contracts']),
  plugin: new Set(['contracts']),
  app: new Set(['contracts', 'core']),
};

const violations = [];
const fail = (file, rule, detail) => violations.push(`${relative(root, file).split(sep).join('/')}: ${rule}: ${detail}`);

function kindOf(rel) {
  const parts = rel.split('/');
  if (parts[0] === 'apps' && parts.length === 2) return 'app';
  if (parts[0] !== 'packages') return null;
  if (parts.length === 2 && parts[1] === 'contracts') return 'contracts';
  if (parts.length === 2 && parts[1] === 'sdk') return 'sdk';
  if (parts.length === 3 && parts[1] === 'core') return 'core';
  if (parts.length === 4 && parts[1] === 'plugins') return 'plugin';
  return null;
}

function listPackages() {
  const out = [];
  const visit = (dir, depth) => {
    if (depth > 4 || !existsSync(dir)) return;
    if (existsSync(join(dir, 'package.json')) && depth > 0) {
      const rel = relative(root, dir).split(sep).join('/');
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      out.push({ dir, rel, kind: kindOf(rel), manifest });
      return;
    }
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist') continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) visit(p, depth + 1);
    }
  };
  visit(join(root, 'packages'), 0);
  visit(join(root, 'apps'), 0);
  return out;
}

function* walk(dir) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist') continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) yield* walk(p);
    else if (/\.(ts|mts|cts|js|mjs|cjs)$/.test(entry)) yield p;
  }
}

function specifiers(text) {
  const found = [];
  const re = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|\bimport\s+)(['"])([^'"\n]+)\1/g;
  let m;
  while ((m = re.exec(text)) !== null) found.push(m[2]);
  return found;
}

const packages = listPackages();
const byName = new Map(packages.map((p) => [p.manifest.name, p]));

function testImportOk(pkg, name, sub) {
  const target = byName.get(name);
  return (
    name === '@kimbiseo/contracts' ||
    name === pkg.manifest.name ||
    (name === '@kimbiseo/sdk' && sub === 'testing') ||
    (pkg.kind === 'app' && target?.kind === 'core')
  );
}

const isHost = (pkg) => pkg.rel === 'packages/core/host';

function layerCheck(file, pkg, targetName, how) {
  const target = byName.get(targetName);
  if (!target) return false;
  const isManifest = basename(file) === 'package.json';
  if (target.kind === 'app') {
    fail(file, 'layer', `${how} ${targetName}: nothing may depend on an app`);
  } else if (!pkg.kind) {
    fail(file, 'layer', `package is outside the known folders, ${how} ${targetName}`);
  } else if (isManifest && pkg.kind === 'app' && target.kind === 'plugin') {
    // installation wiring only; sources are checked separately
  } else if (pkg.kind === 'sdk' && target.kind === 'core' && target.manifest.name !== '@kimbiseo/registry') {
    fail(file, 'layer', `sdk (${pkg.rel}) may import only contracts and the registry, not ${targetName} (core)`);
  } else if (!ALLOWED[pkg.kind].has(target.kind) && !(isHost(pkg) && target.kind === 'core')) {
    const rule = target.kind === 'plugin' ? 'no-core-to-plugin' : pkg.kind === 'core' || pkg.kind === 'plugin' ? 'contract-only' : 'layer';
    fail(file, rule, `${pkg.kind} (${pkg.rel}) must not ${how} ${targetName} (${target.kind})`);
  }
  return true;
}

for (const pkg of packages) {
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    for (const dep of Object.keys(pkg.manifest[field] ?? {})) {
      if (dep.startsWith('@kimbiseo/')) layerCheck(join(pkg.dir, 'package.json'), pkg, dep, 'depend on');
    }
  }

  const testDir = join(pkg.dir, 'test');
  if (pkg.kind && existsSync(testDir)) {
    for (const file of walk(testDir)) {
      for (const spec of specifiers(readFileSync(file, 'utf8'))) {
        const m = SPEC.exec(spec);
        if (!m) continue;
        const [, name, sub] = m;
        if (!testImportOk(pkg, name, sub)) fail(file, 'test-import', spec);
      }
    }
  }

  const srcDir = join(pkg.dir, 'src');
  if (!existsSync(srcDir)) continue;
  for (const file of walk(srcDir)) {
    const text = readFileSync(file, 'utf8');
    const isTest = /\.test\.[mc]?[jt]s$/.test(file);
    for (const spec of specifiers(text)) {
      if (spec.startsWith('.')) {
        const target = resolve(join(file, '..'), spec);
        if (!target.startsWith(pkg.dir + sep)) fail(file, 'relative-escape', spec);
        continue;
      }
      const m = /^(@kimbiseo\/[^/]+)(?:\/(.+))?$/.exec(spec);
      if (!m) continue;
      const [, name, sub] = m;
      const target = byName.get(name);
      if (!target) {
        if (!isTest) fail(file, 'unknown-package', spec);
        continue;
      }
      if (sub && !(target.kind === 'sdk' && sub === 'testing')) fail(file, 'no-deep-import', spec);
      if (isTest) {
        // a test file that lives under src/ follows the test rules, not the source rules
        if (!testImportOk(pkg, name, sub)) fail(file, 'test-import', spec);
        continue;
      }
      layerCheck(file, pkg, name, 'import');
    }
    if (!isTest) {
      // Scanned over the whole text, so a statement that spans lines is found; the reported line is that of the match.
      const EXEC = 'exec/execSync run a shell; use runProgram';
      const cp = String.raw`['"](?:node:)?child_process['"]`;
      const rules = [
        [/\bshell\s*:(?!\s*false\b)/g, 'a shell option other than false'],
        [new RegExp(String.raw`import\s*(?:type\s*)?\{[^}]*\bexec(?:Sync)?\b[^}]*\}\s*from\s*` + cp, 'g'), EXEC],
        [new RegExp(String.raw`\{[^}]*\bexec(?:Sync)?\b[^}]*\}\s*=\s*(?:await\s+import|require)\(\s*` + cp, 'g'), EXEC],
        [new RegExp(String.raw`(?:require|import)\(\s*` + cp + String.raw`\s*\)\s*\.exec(?:Sync)?\b`, 'g'), EXEC],
        [/\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*process\.env\.(?:ComSpec|COMSPEC|SHELL)\b/g, 'the shell program of the environment started; use runProgram with the real program'],
        [/\b\w+\[\s*['"]exec(?:Sync)?['"]\s*\]/g, EXEC],
        [/\b(?:spawn|spawnSync|execFile|execFileSync)\s*\(\s*['"](?:cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh|sh|bash)['"]/g, 'a shell program started by name; use runProgram with the real program'],
      ];
      // `import * as cp from 'node:child_process'` (or a default import), then `cp.exec(`.
      const ns = new RegExp(String.raw`import\s+(?:\*\s+as\s+(\w+)|(\w+))\s+from\s*` + cp).exec(text);
      const nsName = ns ? (ns[1] ?? ns[2]) : null;
      if (nsName) rules.push([new RegExp(String.raw`\b` + nsName + String.raw`\.exec(?:Sync)?\s*\(`, 'g'), EXEC]);
      for (const [re, why] of rules) {
        for (const m of text.matchAll(re)) fail(file, 'no-shell', `line ${text.slice(0, m.index).split('\n').length}: ${why}`);
      }
    }
    if (pkg.kind !== 'plugin' && !isTest) {
      text.split('\n').forEach((line, i) => {
        if (ID_LITERALS.test(line)) fail(file, 'id-literal', `line ${i + 1}`);
      });
    }
  }
}

const rootConfig = join(root, 'tsconfig.json');
if (existsSync(rootConfig)) {
  const norm = (p) => p.split(sep).join('/').replace(/^\.\//, '').replace(/\/$/, '');
  const referenced = new Set((JSON.parse(readFileSync(rootConfig, 'utf8')).references ?? []).map((r) => norm(r.path)));
  for (const pkg of packages) {
    if (existsSync(join(pkg.dir, 'tsconfig.json')) && !referenced.has(pkg.rel)) {
      fail(rootConfig, 'tsconfig-reference', `${pkg.rel} has a tsconfig.json but the root tsconfig.json does not reference it`);
    }
  }
}

if (violations.length) {
  console.error('boundary check FAILED:');
  for (const v of violations) console.error('  ' + v);
  process.exit(1);
}
console.log('boundary check ok');
