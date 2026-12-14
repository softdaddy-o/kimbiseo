import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';

// Integration level: the single-file guard hook (built by `npm run build`) runs from a folder with no node_modules above it.

const bundle = fileURLToPath(new URL('../dist/bundle/guard-main.cjs', import.meta.url));
const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

const DRIVE = ['X', ':'].join('');
const ROOT = process.platform === 'win32' ? `${DRIVE}/w/repo/.worktrees/t1-r1` : '/home/user/repo-worktrees/r1';

describe('the guard hook bundle', () => {
  it('refuses and allows exactly as the unbundled hook does, from a folder that holds only that file', () => {
    expect(existsSync(bundle), 'run `npm run build` first').toBe(true);
    const d = mkdtempSync(join(tmpdir(), 'kb-guard-'));
    dirs.push(d);
    // The parent folder says "type": "module": a bundle named .js would be loaded as an ES module here, and the hook would fail without a word.
    writeFileSync(join(d, 'package.json'), JSON.stringify({ type: 'module' }));
    const copy = join(d, 'guard-main.cjs');
    copyFileSync(bundle, copy);
    const hook = (command: string) => {
      const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd: ROOT });
      const r = spawnSync(process.execPath, [copy], { input, encoding: 'utf8', env: { ...process.env, KIM_GUARD_ROOTS: JSON.stringify([ROOT]) }, windowsHide: true });
      return { code: r.status, stderr: r.stderr };
    };
    const refused = hook('cd ../gone && npm test; git clean -fdXq');
    expect(refused.code).toBe(2);
    expect(refused.stderr).toMatch(/KimBiseo guard refused/);
    expect(hook('git add -A && git commit -m "change"').code).toBe(0);
  });
});
