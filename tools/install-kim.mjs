#!/usr/bin/env node
// Registers the `kim` and `kim-server` commands: small launcher files in one folder that run the built programs of this checkout.
//   node tools/install-kim.mjs [--bin-dir <dir>] [--dry-run] [--check]
// --dry-run lists what would be written. --check reports whether the launchers exist and whether the folder is on PATH.
// Nothing is registered outside the folder; add that folder to PATH yourself if --check says it is not there.
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));

export const PROGRAMS = [
  { name: 'kim', entry: join('apps', 'cli', 'dist', 'bin.js') },
  { name: 'kim-server', entry: join('apps', 'server', 'dist', 'bin.js') },
];

/** The launcher files for one program on one platform: `[fileName, text]`. */
export function launchers(program, repoRoot, platform) {
  const entry = join(repoRoot, program.entry);
  if (platform === 'win32') {
    return [[program.name + '.cmd', '@echo off\r\n"node" "' + entry + '" %*\r\n']];
  }
  return [[program.name, '#!/bin/sh\nexec node "' + entry + '" "$@"\n']];
}

export function defaultBinDir(platform, env) {
  if (env.KIMBISEO_BIN) return resolve(env.KIMBISEO_BIN);
  return platform === 'win32' ? join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'KimBiseo', 'bin') : join(homedir(), '.local', 'bin');
}

export function install({ binDir, platform = process.platform, repoRoot = root, dryRun = false, check = false, env = process.env }) {
  const dir = resolve(binDir ?? defaultBinDir(platform, env));
  const files = PROGRAMS.flatMap((p) => launchers(p, repoRoot, platform).map(([file, text]) => ({ path: join(dir, file), text, entry: join(repoRoot, p.entry) })));
  const onPath = (env.PATH ?? env.Path ?? '').split(delimiter).some((p) => p && resolve(p).toLowerCase() === dir.toLowerCase());
  const report = { dir, onPath, files: files.map((f) => ({ path: f.path, present: existsSync(f.path), builtEntry: existsSync(f.entry) })), written: [] };
  if (check || dryRun) return report;
  const missing = report.files.filter((f) => !f.builtEntry);
  if (missing.length > 0) throw new Error('build first (npm run build); not found: ' + missing.map((f) => f.path).join(', '));
  mkdirSync(dir, { recursive: true });
  for (const f of files) {
    if (existsSync(f.path) && readFileSync(f.path, 'utf8') === f.text) continue;
    writeFileSync(f.path, f.text);
    if (platform !== 'win32') chmodSync(f.path, 0o755);
    report.written.push(f.path);
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const at = args.indexOf('--bin-dir');
  const binDir = at >= 0 ? args[at + 1] : undefined;
  const dryRun = args.includes('--dry-run');
  const check = args.includes('--check');
  try {
    const r = install({ ...(binDir ? { binDir } : {}), dryRun, check });
    for (const f of r.files) console.log((dryRun ? 'would write ' : check ? (f.present ? 'present  ' : 'missing  ') : 'wrote ') + f.path);
    if (!dryRun && !check && r.written.length === 0) console.log('already up to date');
    if (!r.onPath) console.log('note: ' + r.dir + ' is not on PATH; add it to use kim from any folder');
  } catch (e) {
    console.error('error: ' + e.message);
    process.exitCode = 1;
  }
}
