#!/usr/bin/env node
// Type-checks the test files (tsconfig.tests.json). The package builds (`tsc -b`) only include `src`, and vitest strips types without checking them,
// so a test that calls a changed function with the old arguments used to pass every gate. This is a ratchet: the errors that existed when the check
// was added are listed in tools/test-types-baseline.txt; any error beyond that list (a new key, or more of one key) fails. Fix errors and shrink the
// baseline with `node tools/check-test-types.mjs --update`. It runs `tsc -b` first, because tests import the packages' declarations.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const baselinePath = join(root, 'tools', 'test-types-baseline.txt');
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
// The tests read the declarations the build writes (dist): build first, so a stale declaration cannot hide a new error.
const build = spawnSync(process.execPath, [tsc, '-b'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
if (build.status !== 0) {
  console.error('check-test-types: the build (tsc -b) failed:\n' + (build.stdout || '') + (build.stderr || ''));
  process.exit(1);
}
const r = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.tests.json', '--pretty', 'false'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const lines = `${r.stdout ?? ''}\n${r.stderr ?? ''}`.split(/\r?\n/).filter((l) => /error TS\d+/.test(l));
// A key has no line or column, so editing a test file does not move it; the message is kept as a short hash (it can name local paths, which the baseline file must not hold).
const keyOf = (l) => {
  const m = /^(.*?)\(\d+,\d+\): error (TS\d+): (.*)$/.exec(l.trim());
  return m ? `${m[1]} ${m[2]} ${createHash('sha1').update(m[3]).digest('hex').slice(0, 8)}` : l.trim();
};
const count = (keys) => keys.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map());
const now = count(lines.map(keyOf));
const shown = new Map(lines.map((l) => [keyOf(l), l.trim()]));
const fmt = (m) => [...m].sort(([a], [b]) => a.localeCompare(b)).map(([k, n]) => `${n}\t${k}`).join('\n') + '\n';

if (process.argv.includes('--update')) {
  writeFileSync(baselinePath, fmt(now));
  console.log(`test type baseline written: ${lines.length} errors`);
  process.exit(0);
}
if (r.status !== 0 && lines.length === 0) {
  console.error('check-test-types: tsc failed without errors to compare:\n' + (r.stderr || r.stdout));
  process.exit(1);
}
const base = new Map();
if (existsSync(baselinePath)) for (const l of readFileSync(baselinePath, 'utf8').split('\n')) if (l.trim()) base.set(l.slice(l.indexOf('\t') + 1), Number(l.slice(0, l.indexOf('\t'))));
const added = [];
for (const [k, n] of now) if (n > (base.get(k) ?? 0)) added.push(`${n - (base.get(k) ?? 0)} new: ${shown.get(k) ?? k}`);
const fixed = [...base].filter(([k, n]) => (now.get(k) ?? 0) < n).length;
if (added.length > 0) {
  console.error(`test type check failed: ${added.length} new error(s) in test files (the baseline lists the old ones):\n` + added.join('\n'));
  process.exit(1);
}
console.log(`test types ok (${lines.length} known errors in the baseline${fixed > 0 ? `; ${fixed} entries fixed, run with --update to shrink it` : ''})`);
