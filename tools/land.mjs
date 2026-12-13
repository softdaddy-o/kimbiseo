#!/usr/bin/env node
// Lands HEAD on origin/main in one command, so no hand-built shell chain can let a failed step through (a pipe swallows an exit code).
//
//   node tools/land.mjs        (npm run land)
//
// Steps, in order; the first that fails stops the run and nothing is pushed:
//   1. clean-tree  the working tree has no change (tracked or untracked)
//   2. fast-forward  origin/main is fetched and is an ancestor of HEAD, and HEAD is ahead of it
//   3. receipt  `tools/receipt.mjs` runs on HEAD
//   4. receipt-file  the receipt file of HEAD's exact commit says ok and clean, and `verifyReceipt` holds it
//   5. fast-forward again  origin/main did not move during the run
//   6. push  `git push origin HEAD:main`
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyReceipt } from './receipt.mjs';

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
export async function land({ git, gitOk, runReceipt, readReceipt, log = () => {} }) {
  const done = [];
  const step = (name, detail = '') => { done.push(name); log(`ok   ${name}${detail ? ` ${detail}` : ''}`); };

  const dirty = git(['status', '--porcelain', '--untracked-files=all']);
  if (dirty) throw new LandRefused('clean-tree', `the working tree has changes:\n${dirty}`);
  step('clean-tree');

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

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const run = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true }).trim();
  const git = (args) => run(args);
  const gitOk = (args) => spawnSync('git', args, { cwd: root, stdio: 'ignore', windowsHide: true }).status === 0;
  const runReceipt = async () => spawnSync(process.execPath, [join(root, 'tools', 'receipt.mjs')], { cwd: root, stdio: 'inherit', windowsHide: true }).status ?? 1;
  const readReceipt = (commit) => {
    const file = join(root, '.kimbiseo', 'receipts', `${commit}.json`);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
  };
  return land({ git, gitOk, runReceipt, readReceipt, log: (l) => console.log(`land: ${l}`) });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then(
    (r) => console.log(`\nlanded ${r.sha} on origin/main (${r.steps.join(', ')})`),
    (e) => { console.error(e instanceof LandRefused ? e.message : `land failed: ${e.message}`); process.exit(1); },
  );
}
