import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { FORMAT_VERSIONS } from '@kimbiseo/contracts';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';

// Integration level: the single-file wrapper (built by `npm run build`) is copied to a folder with no node_modules above it and run by the plain `node`.

const bundle = fileURLToPath(new URL('../dist/bundle/wrapper.cjs', import.meta.url));
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

/** A run folder holding a copy of the bundle, far from this repository, and a spec. */
function staged(spec: Record<string, unknown>): string {
  const d = mkdtempSync(join(tmpdir(), 'kb-bundle-'));
  dirs.push(d);
  mkdirSync(join(d, 'bundle'));
  copyFileSync(bundle, join(d, 'bundle', 'wrapper.cjs'));
  // The parent folder says "type": "module": a bundle named .js would be loaded as an ES module here and never start.
  writeFileSync(join(d, 'package.json'), JSON.stringify({ type: 'module' }));
  writeFileSync(join(d, 'spec.json'), JSON.stringify({ formatVersion: FORMAT_VERSIONS.runFile, args: [], env: {}, cwd: d, timeoutSec: 30, ...spec }));
  return d;
}

function run(d: string, path = dirname(process.execPath)) {
  const r = spawnSync(process.execPath, [join(d, 'bundle', 'wrapper.cjs'), '--run-id', 'r1', '--run-dir', d], { encoding: 'utf8', windowsHide: true, env: { ...process.env, PATH: path, Path: path } });
  const read = (n: string) => (existsSync(join(d, n)) ? JSON.parse(readFileSync(join(d, n), 'utf8')) : null);
  return { status: r.status, stderr: r.stderr, exit: read('exit.json'), receipt: read('receipt.json') };
}

describe('the wrapper bundle', () => {
  it('is one file that runs from a folder with nothing of this repository (even under a parent that says type module), and runs a program it resolves by name', () => {
    expect(existsSync(bundle), 'run `npm run build` first').toBe(true);
    const text = readFileSync(bundle, 'utf8');
    expect(text).not.toMatch(/require\(["']@kimbiseo/);
    const d = staged({ file: 'node', resolveFile: true, args: ['-e', 'process.exit(0)'] });
    const r = run(d);
    expect(r.stderr).toBe('');
    expect(r.exit).toMatchObject({ code: 0, timedOut: false });
    expect(r.exit.reason).toBeUndefined();
    expect(r.receipt).toMatchObject({ runId: 'r1' });
    expect(r.receipt.childPid).toBeGreaterThan(0);
  });

  it('ends a name that does not resolve with the reason executable-not-found, before anything is started', () => {
    const d = staged({ file: 'kb-no-such-program-xyz', resolveFile: true });
    const r = run(d);
    expect(r.exit).toMatchObject({ code: -1, reason: 'executable-not-found' });
    expect(r.exit.error).toMatch(/not found/);
    expect(r.receipt).toBeNull();
  });

  it('without resolveFile the file is used as given (a local run: the server already resolved it)', () => {
    const d = staged({ file: process.execPath, args: ['-e', 'process.exit(3)'] });
    expect(run(d).exit).toMatchObject({ code: 3 });
    const d2 = staged({ file: 'kb-no-such-program-xyz' });
    const r = run(d2);
    expect(r.exit.reason).toBeUndefined();
    expect(r.exit.code).toBe(-1);
  });

  it('a cancel marker still wins over the lookup', () => {
    const d = staged({ file: 'kb-no-such-program-xyz', resolveFile: true });
    writeFileSync(join(d, 'cancel'), 'x');
    expect(run(d).exit).toMatchObject({ code: -1, error: 'cancelled' });
  });
});
