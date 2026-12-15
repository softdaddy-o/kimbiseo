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
const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const git = (...a) => execFileSync('git', ['-C', RUN, ...a], { encoding: 'utf8' }).trim();
const npm = (...a) => execFileSync(process.execPath, [npmCli, ...a], { cwd: RUN, stdio: 'inherit', windowsHide: true });
const lockHash = () => createHash('sha256').update(readFileSync(join(RUN, 'package-lock.json'))).digest('hex');

if (git('status', '--porcelain', '--untracked-files=no') !== '') throw new Error('deploy checkout has local changes: ' + RUN);
const before = git('rev-parse', 'HEAD');
const lockBefore = lockHash();
git('fetch', 'origin');
git('merge', '--ff-only', 'origin/main');
const after = git('rev-parse', 'HEAD');
console.log('deploy ' + before.slice(0, 7) + ' -> ' + after.slice(0, 7));
if (lockHash() !== lockBefore) npm('ci', '--no-audit', '--no-fund');
npm('run', 'build');

// Global `kim`: the npm global link @kimbiseo/cli must point at the deploy checkout's CLI.
const prefix = execFileSync(process.execPath, [npmCli, 'prefix', '-g'], { encoding: 'utf8', windowsHide: true }).trim();
const link = join(prefix, 'node_modules', '@kimbiseo', 'cli');
const want = resolve(RUN, 'apps', 'cli');
let current = null;
try {
  if (lstatSync(link).isSymbolicLink()) current = resolve(readlinkSync(link));
} catch {}
if (current === null || current.toLowerCase() !== want.toLowerCase()) {
  if (existsSync(link) || current !== null) renameSync(link, link + '.old-' + Date.now());
  symlinkSync(want, link, 'junction');
  console.log('global kim -> ' + want);
}
