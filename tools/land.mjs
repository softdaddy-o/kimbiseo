#!/usr/bin/env node
// Lands HEAD on origin/main in one command, so no hand-built shell chain can let a failed step through (a pipe swallows an exit code).
//
//   node tools/land.mjs        (npm run land)
//
// Steps, in order; the first that fails stops the run and nothing is pushed:
//   1. clean-tree  the working tree has no change (tracked or untracked)
//   2. lock  one land (one receipt) at a time on this machine: the lock file holds pid, sha, worktree and start time; a land that finds it
//      held prints who holds it and waits; a lock whose pid is dead is taken over; a lock that cannot be read or written refuses the land.
//      It is released when this process ends, however it ends.
//   3. fast-forward  origin/main is fetched and is an ancestor of HEAD, and HEAD is ahead of it (checked after the wait, so it is current)
//   4. receipt  `tools/receipt.mjs` runs on HEAD. `tools/land-reaper.mjs` is started first: however land ends (a kill by pid included), it
//      ends by pid the processes the run left
//   5. receipt-file  the receipt file of HEAD's exact commit says ok and clean, and `verifyReceipt` holds it
//   6. fast-forward again  origin/main did not move during the run
//   7. push  `git push origin HEAD:main`
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bystanders, listProcesses, ownersOf } from './land-reaper.mjs';
import { verifyReceipt } from './receipt.mjs';

/** Fixed per-user folder for the machine-wide lock. It never falls back to OS TEMP. */
export const lockDir = (env = process.env) => join(env.KIMBISEO_HOME && env.KIMBISEO_HOME !== '' ? env.KIMBISEO_HOME : join(homedir(), '.kimbiseo'), 'locks');

/** Whether a process with this pid exists. A pid we may not signal (EPERM) exists. */
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

/**
 * Takes the machine-wide land lock and returns a function that gives it back. The file is created exclusively (`wx`), so two lands never
 * both win. Held by a live pid: print who and wait (`pollMs`). Held by a dead pid: take it over. State that cannot be determined is a hard
 * refusal, because proceeding could allow concurrent lands.
 */
export async function acquireLock({ dir = lockDir(), info, isAlive = pidAlive, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = () => {}, pollMs = 5000, now = () => Date.now() }) {
  const file = join(dir, 'land.lock.json');
  const mine = { pid: process.pid, ...info, startedAt: new Date(now()).toISOString() };
  const release = () => {
    try {
      const cur = JSON.parse(readFileSync(file, 'utf8'));
      if (cur.pid === mine.pid && cur.startedAt === mine.startedAt) unlinkSync(file);
    } catch {
      // gone or not ours: nothing to give back
    }
  };
  let lastPrinted = -Infinity;
  for (;;) {
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(file, JSON.stringify(mine) + '\n', { flag: 'wx' });
      return release;
    } catch (e) {
      if (e?.code !== 'EEXIST') {
        throw new Error(`cannot take the land lock at ${file}: ${e?.message ?? e}`);
      }
    }
    let holder;
    try {
      holder = JSON.parse(readFileSync(file, 'utf8'));
      if (!holder || typeof holder.pid !== 'number') throw new Error('no pid in the lock file');
    } catch (e) {
      if (e?.code === 'ENOENT') continue; // released between our two calls: try again
      throw new Error(`cannot read the land lock at ${file}: ${e?.message ?? e}`);
    }
    if (!isAlive(holder.pid)) {
      log(`land lock held by pid ${holder.pid}, which is gone: taking it over`);
      const staleFile = `${file}.${process.pid}.${Date.now()}.stale`;
      try {
        renameSync(file, staleFile);
        unlinkSync(staleFile);
      } catch {
        // Another land renamed or replaced it first: the next round decides.
      }
      continue;
    }
    if (now() - lastPrinted >= 30_000) {
      log(`waiting for the land lock: held by pid ${holder.pid} (sha ${String(holder.sha).slice(0, 8)}, ${holder.worktree}, since ${holder.startedAt})`);
      lastPrinted = now();
    }
    await sleep(pollMs);
  }
}

export class LandRefused extends Error {
  constructor(step, reason) {
    super(`land refused at ${step}: ${reason}`);
    this.step = step;
  }
}

/**
 * Runs the steps. `git(args)` returns trimmed output and throws on a non-zero exit; `gitOk(args)` returns whether it exited zero;
 * `runReceipt()` resolves to the exit code of the receipt run; `readReceipt(commit)` returns the parsed receipt file or null.
 * All four are injected so the refuse paths are tested without processes.
 */
export async function land({ git, gitOk, runReceipt, readReceipt, lock = async () => () => {}, log = () => {} }) {
  const done = [];
  const step = (name, detail = '') => { done.push(name); log(`ok   ${name}${detail ? ` ${detail}` : ''}`); };

  const dirty = git(['status', '--porcelain', '--untracked-files=all']);
  if (dirty) throw new LandRefused('clean-tree', `the working tree has changes:\n${dirty}`);
  step('clean-tree');

  // One receipt at a time on this machine. The lock is held to the end (push or refusal) and given back in `finally`.
  const release = await lock(git(['rev-parse', 'HEAD']));
  step('lock');
  try {
    return await landLocked();
  } finally {
    release();
  }

  async function landLocked() {
  const fastForward = (name) => {
    git(['fetch', '--quiet', 'origin', 'main']);
    if (!gitOk(['merge-base', '--is-ancestor', 'origin/main', 'HEAD'])) throw new LandRefused(name, 'HEAD is not a fast-forward of origin/main; rebase on it first');
  };
  fastForward('fast-forward');
  const head = git(['rev-parse', 'HEAD']);
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  if (head === git(['rev-parse', 'origin/main'])) throw new LandRefused('fast-forward', 'HEAD is origin/main, so there is nothing to land');
  step('fast-forward', head.slice(0, 8));

  const exitCode = await runReceipt();
  if (exitCode !== 0) throw new LandRefused('receipt', `the receipt run exited with ${exitCode}`);
  step('receipt');

  const receipt = readReceipt(head);
  if (!receipt) throw new LandRefused('receipt-file', `no receipt file for ${head.slice(0, 8)}`);
  if (receipt.commit !== head) throw new LandRefused('receipt-file', `the receipt is for ${String(receipt.commit).slice(0, 8)}, not ${head.slice(0, 8)}`);
  if (receipt.ok !== true) throw new LandRefused('receipt-file', 'the receipt is not ok');
  if (receipt.clean !== true) throw new LandRefused('receipt-file', 'the receipt is not clean (the tree changed during the run)');
  const problems = verifyReceipt(receipt, { commit: head, tree });
  if (problems.length) throw new LandRefused('receipt-file', problems.join('; '));
  step('receipt-file', `${receipt.steps.length} steps`);

  if (git(['rev-parse', 'HEAD']) !== head) throw new LandRefused('fast-forward again', 'HEAD moved during the receipt run');
  fastForward('fast-forward again');
  step('fast-forward again');

  git(['push', 'origin', 'HEAD:main']);
  step('push');
  return { sha: head, steps: done };
  }
}

/** Starts the watcher of this land. A failure to start only leaves the cleanup out: it never refuses a land. */
function startReaper(root, log) {
  const dir = join(root, '.kimbiseo');
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // the watcher then only has no log
  }
  const since = Date.now();
  // Read here, before the receipt: once npm is killed its shell is gone and the chain cannot be followed any more.
  let owners = [];
  let spared = [];
  try {
    const table = listProcesses();
    owners = ownersOf(table, process.pid);
    spared = bystanders(table, root).filter((pid) => pid !== process.pid);
  } catch (e) {
    log(`warning: cannot list processes (${e.message}); a kill of npm alone will not end this land`);
  }
  const args = [join(root, 'tools', 'land-reaper.mjs'), '--start', String(process.pid), String(since), join(dir, 'land-reaper.log'), owners.join(','), spared.join(',')];
  const r = spawnSync(process.execPath, args, { stdio: 'ignore', windowsHide: true });
  if (r.status !== 0) log('warning: cannot start the process cleanup; a killed land may leave processes behind');
}

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const run = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true }).trim();
  const git = (args) => run(args);
  const gitOk = (args) => spawnSync('git', args, { cwd: root, stdio: 'ignore', windowsHide: true }).status === 0;
  // Not spawnSync: it blocks the event loop, so a signal to land would wait for the whole receipt run.
  const runReceipt = () => new Promise((done) => {
    startReaper(root, log);
    const child = spawn(process.execPath, [join(root, 'tools', 'receipt.mjs')], { cwd: root, stdio: 'inherit', windowsHide: true });
    child.on('error', () => done(1));
    child.on('close', (code) => done(code ?? 1));
  });
  const readReceipt = (commit) => {
    const file = join(root, '.kimbiseo', 'receipts', `${commit}.json`);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  };
  const log = (l) => console.log(`land: ${l}`);
  const lock = async (sha) => {
    const release = await acquireLock({ info: { sha, worktree: root }, log });
    // Given back however this process ends: normal exit, an exception, or a signal (a killed process leaves a dead pid, which the next land takes over).
    process.on('exit', release);
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { release(); process.exit(1); });
    return release;
  };
  return land({ git, gitOk, runReceipt, readReceipt, lock, log });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (r) => console.log(`\nlanded ${r.sha} on origin/main (${r.steps.join(', ')})`),
    (e) => { console.error(e instanceof LandRefused ? e.message : `land failed: ${e.message}`); process.exit(1); },
  );
}


