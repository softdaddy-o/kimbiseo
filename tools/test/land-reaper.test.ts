// Kills a real land by pid, in a throwaway repository with a receipt that only starts processes, and counts what is left.
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
// @ts-expect-error a tool script without declarations
import { pidAlive } from '../land.mjs';
// @ts-expect-error a tool script without declarations
import { leftovers, ownersOf } from '../land-reaper.mjs';

const TOOLS = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const started: number[] = [];
afterEach(() => {
  for (const pid of started.splice(0)) if (pidAlive(pid)) process.kill(pid);
});

/** The receipt of the fixture: a plain child, and a detached grandchild whose parent is gone (the shape of a sessions wrapper). */
const RECEIPT = `
import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
export const verifyReceipt = () => [];
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pids = join(root, '.kimbiseo', 'pids');
const note = (pid) => appendFileSync(pids, pid + '\\n');
const role = process.argv[2];
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const self = fileURLToPath(import.meta.url);
  if (role === 'middle') {
    const c = spawn(process.execPath, [self, 'sleeper'], { detached: true, stdio: 'ignore', windowsHide: true });
    note(c.pid);
    c.unref();
  } else {
    if (!role) {
      note(process.pid);
      spawn(process.execPath, [self, 'middle'], { stdio: 'ignore', windowsHide: true });
      note(spawn(process.execPath, [self, 'sleeper'], { stdio: 'ignore', windowsHide: true }).pid);
    }
    setTimeout(() => {}, 120_000);
  }
}
`;

function fixture() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'land-reap-')));
  const root = join(base, 'work');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, stdio: 'ignore', windowsHide: true });
  mkdirSync(join(root, 'tools'), { recursive: true });
  mkdirSync(join(root, '.kimbiseo'));
  git(base, 'init', '--bare', '-b', 'main', 'origin.git');
  git(root, 'init', '-b', 'main');
  for (const f of ['land.mjs', 'land-reaper.mjs']) if (existsSync(join(TOOLS, f))) copyFileSync(join(TOOLS, f), join(root, 'tools', f));
  writeFileSync(join(root, 'tools', 'receipt.mjs'), RECEIPT);
  writeFileSync(join(root, '.gitignore'), '.kimbiseo/\n');
  writeFileSync(join(root, 'package.json'), JSON.stringify({ private: true, scripts: { land: 'node tools/land.mjs' } }));
  git(root, 'add', '-A');
  git(root, 'commit', '-m', 'base');
  git(root, 'remote', 'add', 'origin', join(base, 'origin.git'));
  git(root, 'push', 'origin', 'main');
  git(root, 'commit', '--allow-empty', '-m', 'ahead');
  return { base, root };
}

/** Node processes whose command line names `root`, asked of the OS independently of the code under test. */
function nodesNaming(root: string): number[] {
  if (process.platform === 'win32') {
    const q = `Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('\\','/').ToLower().Contains($env:NEEDLE) } | ForEach-Object { $_.ProcessId }`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', q], { encoding: 'utf8', windowsHide: true, env: { ...process.env, NEEDLE: root.replaceAll('\\', '/').toLowerCase() } });
    return out.split(/\s+/).filter(Boolean).map(Number);
  }
  return execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).split('\n').filter((l) => l.includes(root) && /node/.test(l)).map((l) => Number(l.trim().split(/\s+/)[0]));
}

async function killAndCount(command: (root: string) => [string, string[]]) {
  const { base, root } = fixture();
  const [file, args] = command(root);
  const env: NodeJS.ProcessEnv = { ...process.env, KIMBISEO_HOME: join(base, 'home') };
  for (const k of Object.keys(env)) if (/^npm_/i.test(k)) delete env[k];
  const top = spawn(file, args, { cwd: root, env, stdio: 'ignore', windowsHide: true });
  started.push(top.pid!);
  const pidFile = join(root, '.kimbiseo', 'pids');
  const read = () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number) : []);
  for (let i = 0; i < 300 && read().length < 3; i++) await sleep(100);
  const pids = read();
  started.push(...pids);
  expect(pids).toHaveLength(3);
  expect(pids.every((p) => pidAlive(p))).toBe(true);

  process.kill(top.pid!); // the pid alone, as a timeout or a by-pid stop does

  let left = nodesNaming(root);
  for (const end = Date.now() + 25_000; Date.now() < end && (left.length > 0 || pids.some((p) => pidAlive(p))); ) {
    await sleep(500);
    left = nodesNaming(root);
  }
  started.push(...left);
  expect(left).toEqual([]);
  expect(pids.filter((p) => pidAlive(p))).toEqual([]);
}

describe('a land that is killed leaves no process of its worktree', () => {
  it('when `node tools/land.mjs` is killed by pid', { timeout: 90_000 }, async () => {
    await killAndCount((root) => [process.execPath, [join(root, 'tools', 'land.mjs')]]);
  });

  it('when the `npm run land` above it is killed by pid', { timeout: 90_000 }, async () => {
    const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    await killAndCount(() => [process.execPath, [npmCli, 'run', 'land']]);
  });
});

describe('which processes a finished land left', () => {
  const p = (pid: number, ppid: number, cmd: string, over: { born?: number; node?: boolean } = {}) => ({ pid, ppid, cmd, born: 10_000, node: true, ...over });
  const at = { root: '\\wt\\a', since: 10_000, landPid: 100, self: 900 };

  it('takes what descends from land and the node processes naming the worktree, and nothing else', () => {
    const table = [
      p(101, 100, 'node tools/receipt.mjs'),
      p(102, 101, 'git status', { node: false }),
      p(200, 7, 'node /wt/a/packages/core/sessions/dist/wrapper.js run'),
      p(300, 7, 'node /wt/a-other/x.js'),
      p(301, 7, 'node /wt/a/old.js', { born: 1 }),
      p(302, 7, 'editor.exe /wt/a/x.ts', { node: false }),
      p(900, 7, 'node /wt/a/tools/land-reaper.mjs --watch'),
      p(901, 900, 'powershell.exe', { node: false }),
    ];
    expect(leftovers(table, at).sort()).toEqual([101, 102, 200]);
    // One that named the worktree before the run is someone else's, whatever its start time reads.
    expect(leftovers(table, { ...at, spared: [200] }).sort()).toEqual([101, 102]);
  });

  it('follows the shell up to the npm that ran land, and no further', () => {
    const table = [p(100, 50, 'node tools/land.mjs'), p(50, 40, 'cmd.exe /d /s /c node tools/land.mjs'), p(40, 30, '"node.exe" "/n/npm-cli.js" run land'), p(30, 1, 'bash')];
    expect(ownersOf(table, 100)).toEqual([50, 40]);
    const deep = [p(100, 50, 'node tools/land.mjs'), p(50, 41, 'cmd.exe'), p(41, 42, 'pwsh.exe'), p(42, 43, 'cmd.exe'), p(43, 40, 'launcher'), p(40, 1, 'node npm-cli.js run land')];
    expect(ownersOf(deep, 100)).toEqual([50, 41, 42, 43, 40]);
    expect(ownersOf([p(100, 30, 'node tools/land.mjs'), p(30, 1, 'bash')], 100)).toEqual([]);
  });
});
