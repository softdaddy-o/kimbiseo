#!/usr/bin/env node
// Default install step of `kim service upgrade` (override with --install-cmd).
// Fast-forwards the deploy checkout to origin/main, installs packages when the lock file changed, builds,
// and points the global `kim` command at the deploy checkout so it follows every deploy.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, renameSync, symlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The deploy checkout is the repository this file sits in, unless KIMBISEO_DEPLOY_DIR names another one.
const RUN = process.env.KIMBISEO_DEPLOY_DIR || resolve(dirname(fileURLToPath(import.meta.url)), '..');
const npmCliPath = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const haveNpmCli = existsSync(npmCliPath);
const git = (...a) => execFileSync('git', ['-C', RUN, ...a], { encoding: 'utf8', windowsHide: true }).trim();
// Next to node on Windows; elsewhere the npm on the PATH.
const npmRun = (opts, ...a) => (haveNpmCli ? execFileSync(process.execPath, [npmCliPath, ...a], opts) : execFileSync('npm', a, opts));
const npm = (...a) => npmRun({ cwd: RUN, stdio: 'inherit', windowsHide: true }, ...a);
const lockHash = () => createHash('sha256').update(readFileSync(join(RUN, 'package-lock.json'))).digest('hex');

// Preflight: everything that can refuse the deploy is checked before anything is changed, so a refusal leaves the checkout as it was.
// `kim service upgrade` runs this with --check before it drains and stops the server.
if (resolve(git('rev-parse', '--git-dir')) !== resolve(git('rev-parse', '--git-common-dir')) && process.env.KIMBISEO_ALLOW_WORKTREE_DEPLOY !== '1')
  throw new Error('the deploy checkout is a linked worktree: ' + RUN + ' (the service must run from the deploy checkout; set KIMBISEO_DEPLOY_DIR, or KIMBISEO_ALLOW_WORKTREE_DEPLOY=1 to override)');
if (git('status', '--porcelain', '--untracked-files=no') !== '') throw new Error('deploy checkout has local changes: ' + RUN);
git('fetch', 'origin');
try {
  git('merge-base', '--is-ancestor', 'HEAD', 'origin/main');
} catch {
  throw new Error('deploy checkout has commits that origin/main does not have (it cannot be fast-forwarded): ' + RUN);
}
if (process.argv.includes('--check')) {
  console.log('deploy check ok: ' + RUN);
  process.exit(0);
}
const before = git('rev-parse', 'HEAD');
const lockBefore = lockHash();
git('merge', '--ff-only', 'origin/main');
const after = git('rev-parse', 'HEAD');
console.log('deploy ' + before.slice(0, 7) + ' -> ' + after.slice(0, 7));
try {
  if (lockHash() !== lockBefore) npm('ci', '--no-audit', '--no-fund');
  npm('run', 'build');
} catch (e) {
  console.error('install or build failed; to go back to the old code: git -C ' + RUN + ' reset --hard ' + before + ', then npm ci and npm run build in that folder, then kim service start');
  throw e;
}

// Global `kim`: the npm global link @kimbiseo/cli must point at the deploy checkout's CLI.
const prefix = npmRun({ encoding: 'utf8', windowsHide: true }, 'prefix', '-g').trim();
const link = join(prefix, 'node_modules', '@kimbiseo', 'cli');
const want = resolve(RUN, 'apps', 'cli');
let current = null;
try {
  if (lstatSync(link).isSymbolicLink()) current = resolve(readlinkSync(link));
} catch {}
if (current === null || (process.platform === 'win32' ? current.toLowerCase() !== want.toLowerCase() : current !== want)) {
  if (existsSync(link) || current !== null) renameSync(link, link + '.old-' + Date.now());
  symlinkSync(want, link, 'junction');
  console.log('global kim -> ' + want);
}
