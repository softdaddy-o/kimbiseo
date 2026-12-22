#!/usr/bin/env node
// Ends what a land leaves behind. A process killed by pid runs no handler, and a `detached` child (a sessions wrapper) outlives its parent,
// so the cleanup cannot live in land itself: land starts this watcher, which is not its child, before the receipt run. When land, or the
// `npm run land` above it, is gone, the watcher ends by pid every process started since then that descends from land, and every node process
// whose command line names the worktree. It runs after a normal end too. If the process list cannot be read it warns and ends nothing.
//
// A process that already named the worktree before the receipt run is someone else's and is left alone, whatever its start time reads.
//
//   node tools/land-reaper.mjs --start <landPid> <sinceMs> <logFile> [<ownerPid,...>] [<sparedPid,...>]   (land calls this; it starts `--watch` detached and returns)
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Creation times from the OS are coarser than `Date.now()`. */
const SLACK_MS = 2000;
const POLL_MS = 500;
const NPM_LAND = /\bnpm(-cli\.js)?["']?\s+run(-script)?\s+land\b/;

const WINDOWS_QUERY = `[Console]::OutputEncoding = [Text.Encoding]::UTF8
Get-CimInstance Win32_Process | ForEach-Object {
  $born = if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }
  "{0}\`t{1}\`t{2}\`t{3}\`t{4}" -f $_.ProcessId, $_.ParentProcessId, $born, $_.Name, ($_.CommandLine -replace '\\s', ' ')
}`;

/** Every process of the machine as `{ pid, ppid, born, node, cmd }`. */
export function listProcesses(platform = process.platform) {
  const run = (file, args) => execFileSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000, maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
  if (platform === 'win32') {
    return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY]).split(/\r?\n/).filter(Boolean).map((line) => {
      const [pid, ppid, born, name, cmd = ''] = line.split('\t');
      return { pid: Number(pid), ppid: Number(ppid), born: Number(born), node: name?.toLowerCase() === 'node.exe', cmd };
    });
  }
  const now = Date.now();
  return run('ps', ['-eo', 'pid=,ppid=,etime=,args=']).split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.*)$/.exec(line);
    if (!m) return [];
    const [, pid, ppid, d = 0, h = 0, min, s, cmd] = m;
    const age = ((Number(d) * 24 + Number(h)) * 60 + Number(min)) * 60 + Number(s);
    return [{ pid: Number(pid), ppid: Number(ppid), born: now - age * 1000, node: /^(\S*\/)?node(\s|$)/.test(cmd), cmd }];
  });
}

/**
 * The processes between land and the `npm run land` that started it (the shell and npm), or none when npm did not. Killing npm by pid
 * can leave land running, so their end counts as land's.
 */
export function ownersOf(table, landPid) {
  const byPid = new Map(table.map((p) => [p.pid, p]));
  const chain = [];
  let cur = byPid.get(landPid);
  const seen = new Set([landPid]);
  while (cur) {
    const child = cur;
    cur = byPid.get(cur.ppid);
    // A parent is never younger than its child: a younger one holds a reused pid, and the chain ends there.
    if (!cur || seen.has(cur.pid) || cur.born > child.born + SLACK_MS) break;
    seen.add(cur.pid);
    chain.push(cur.pid);
    if (NPM_LAND.test(cur.cmd)) return chain;
  }
  return [];
}

const normPath = (s) => s.replaceAll('\\', '/').toLowerCase();
/** Whether a command line names this folder. The path must end there, so a sibling whose name only starts the same is not taken. */
const namesRoot = (root) => {
  const re = new RegExp(`${normPath(root).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=[/"'\\s]|$)`);
  return (cmd) => re.test(normPath(cmd));
};

/** The node processes that name `root` now: taken before the receipt run, these are not the run's. */
export function bystanders(table, root) {
  const named = namesRoot(root);
  return table.filter((p) => p.node && named(p.cmd)).map((p) => p.pid);
}

/** The pids to end: land itself, what descends from it, and the node processes that name `root`, all but `self` and its own children. */
export function leftovers(table, { root, since, landPid, self, spared = [] }) {
  const named = namesRoot(root);
  const keep = new Set(spared);
  const recent = (p) => p.born >= since - SLACK_MS;
  const found = new Set(table.filter((p) => (p.pid === landPid && p.born <= since + SLACK_MS) || (recent(p) && p.node && !keep.has(p.pid) && named(p.cmd))).map((p) => p.pid));
  const own = new Set([self]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of table) {
      if (!own.has(p.pid) && own.has(p.ppid)) { own.add(p.pid); grew = true; }
      if (!found.has(p.pid) && recent(p) && (p.ppid === landPid || found.has(p.ppid))) { found.add(p.pid); grew = true; }
    }
  }
  return [...found].filter((pid) => !own.has(pid) && !keep.has(pid));
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function watch({ root, landPid, since, logFile, owners, spared }) {
  const log = (text) => {
    try {
      appendFileSync(logFile, `${new Date().toISOString()} land ${landPid}: ${text}\n`);
    } catch {
      // nowhere to write: the cleanup still runs
    }
  };
  log(`watching pids ${[landPid, ...owners].join(', ')}`);
  while ([landPid, ...owners].every(alive)) await sleep(POLL_MS);
  // Again until nothing is left: a process may start another while the list is being read.
  for (let round = 0; round < 10; round++) {
    let pids;
    try {
      pids = leftovers(listProcesses(), { root, since, landPid, self: process.pid, spared });
    } catch (e) {
      return log(`warning: cannot list processes (${e.message}); ended nothing`);
    }
    if (!pids.length) return;
    for (const pid of pids) {
      try {
        process.kill(pid, 'SIGKILL');
        log(`ended pid ${pid}`);
      } catch (e) {
        if (e?.code !== 'ESRCH') log(`warning: cannot end pid ${pid} (${e.message})`);
      }
    }
    await sleep(POLL_MS);
  }
  log('warning: processes are still left after 10 rounds');
}

async function main([mode, landPid, since, logFile, owners = '', spared = '']) {
  const self = fileURLToPath(import.meta.url);
  if (mode === '--start') {
    // Started from a process that returns at once, so a tree kill of land does not reach the watcher.
    spawn(process.execPath, [self, '--watch', landPid, since, logFile, owners, spared], { cwd: tmpdir(), detached: true, stdio: 'ignore', windowsHide: true }).unref();
    return;
  }
  if (mode !== '--watch') throw new Error(`unknown argument: ${mode}`);
  await watch({ root: resolve(dirname(self), '..'), landPid: Number(landPid), since: Number(since), logFile, owners: owners.split(',').filter(Boolean).map(Number), spared: spared.split(',').filter(Boolean).map(Number) });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => { console.error(e.message); process.exit(1); });
}
