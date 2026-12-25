#!/usr/bin/env node
// Before going back from a version that keeps judgment marks in the ledger (#2287) to the one before it: that version does not know the marks, nor answers in the owner's own words.
//
//   node tools/rollback-check.mjs [--upgrade] [--allow-unread]
//
// 1. Waits until the server has scanned everything with no judgment run active, so the read positions the earlier version starts from are up to date.
// 2. Lists what the earlier version would treat wrongly: inbox entries whose attempts are used up (it asks them again) typed answers nobody has read yet (it does not know them), and answers that were read but lie after the read position (it takes them for new comments).
// 3. If there are any it stops with exit code 1 and has changed nothing; `--allow-unread` goes on anyway.
// 4. With `--upgrade` it hands the traces on and runs `kim service upgrade` at once, so little can happen in between. Land the revert first.
// What can still go wrong is in docs/architecture/core.md, "Going back".
import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCAN_MS = 6_000; // the dispatcher reads the threads at most every 5 s
const ROUNDS = 3;

/** Waits for `ROUNDS` rounds in a row, each a scan apart, with no judgment run active. False when that does not happen in `maxMs`. */
export async function waitForScan({ server, sessions, sleep, now, maxMs = 300_000 }) {
  const until = now() + maxMs;
  let quiet = 0;
  while (now() < until) {
    const busy = async () => (await sessions.active({ kinds: ['judgment'] })).length > 0;
    const before = await server.info({});
    const active = await busy();
    await sleep(SCAN_MS);
    await server.wake({});
    for (;;) {
      if ((await server.info({})).rounds > before.rounds + 1) break; // one whole round started after the wait
      if (now() >= until) return false;
      await server.wake({});
      await sleep(500);
    }
    quiet = active || (await busy()) ? 0 : quiet + 1;
    if (quiet >= ROUNDS) return true;
  }
  return false;
}

/** What the earlier version would treat wrongly, one line each. */
export async function openPoints(ledger, dispatcher) {
  const lines = [];
  const inbox = await ledger.inbox({ statuses: ['new', 'clarifying'], limit: 1000 });
  const marks = inbox.length === 0 ? [] : await ledger.judgmentMarks({ keys: inbox.map((r) => `inbox:${r.id}`) });
  inbox.forEach((r, i) => marks[i].state === 'given-up' && lines.push(`inbox entry ${r.id}: its attempts are used up`));
  if (inbox.length === 1000) lines.push('there are more inbox entries than one list holds, so this check is not complete');
  const read = new Map((await dispatcher.judgmentPositions({})).map((x) => [x.taskId, x.seq]));
  for (const a of await ledger.typedAnswers({})) {
    if (!a.read) lines.push(`${a.taskId !== null ? `task ${a.taskId}` : `milestone ${a.milestoneId}`}: a typed answer is not read yet`);
    else if (a.commentSeq > (read.get(a.taskId) ?? 0)) lines.push(`task ${a.taskId}: a typed answer was read already, but the earlier version would take it for a new comment`);
  }
  return lines;
}

/** @returns {Promise<number>} the exit code */
export async function run({ backend, allowUnread, upgrade, out, sleep, now }) {
  if (!(await waitForScan({ ...backend, sleep, now }))) {
    out('stopped: the judgment runs did not come to rest in five minutes; nothing was changed');
    return 1;
  }
  const found = await openPoints(backend.ledger, backend.dispatcher);
  for (const l of found) out(l);
  if (found.length > 0 && !allowUnread) {
    out(`stopped: ${found.length} open; nothing was changed. Let them be handled and run this again, or give --allow-unread`);
    return 1;
  }
  out(found.length > 0 ? `going on with ${found.length} open (--allow-unread)` : 'nothing open');
  if (upgrade) {
    await backend.trace.pull({}); // the traces the earlier version does not know are handed on before it starts
    await upgrade();
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const unknown = args.find((a) => !['--upgrade', '--allow-unread'].includes(a));
  if (unknown) throw new Error(`unknown option ${unknown}`);
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const { openBackend } = await import(pathToFileURL(join(root, 'apps/cli/dist/backend.js')).href);
  const opened = await openBackend({ serverOnly: true });
  if (!opened.ok) throw new Error(`no server: ${opened.reason}`);
  let go = false;
  try {
    process.exitCode = await run({ backend: opened.backend, allowUnread: args.includes('--allow-unread'), upgrade: args.includes('--upgrade') ? () => void (go = true) : null, out: console.log, sleep: (ms) => new Promise((r) => setTimeout(r, ms)), now: Date.now });
  } finally {
    await opened.backend.close();
  }
  if (go) execFileSync(process.execPath, [join(root, 'apps/cli/dist/bin.js'), 'service', 'upgrade'], { stdio: 'inherit', windowsHide: true });
}
