#!/usr/bin/env node
// Receipt writer: runs the gate and the tests it is told to run on the current commit, and writes a receipt file that names
// the commit, the tree, the commands and their results. A reviewer checks the receipt (--verify) instead of rerunning the suite.
//
//   node tools/receipt.mjs [--base <ref>] [--test "<command>"]... [--out <file>] [--allow-dirty]
//   node tools/receipt.mjs --verify <file> [--commit <ref>]
//
// The gate is the type check (`tsc -b`), the type check of the test files against a baseline (tools/check-test-types.mjs), the import boundary check and the public gate in its three modes: the working tree,
// and the commit messages and the history of `<base>..HEAD` (base defaults to origin/main). Without --test the changed-package
// unit tests against the base run. A test command is split on spaces and started without a shell; `node` and `npm` run
// through the current Node. Every step runs even when an earlier one fails, so the receipt shows all results.
//
// The receipt is bound to a commit only when the working tree has no change (tracked or untracked, ignored files aside)
// before and after the run and HEAD did not move; otherwise it is written with `clean: false` and --verify refuses it (without
// --allow-dirty a working tree with changes is refused before the run, and one changed by the run makes the receipt fail).
// The default file is `.kimbiseo/receipts/<commit>.json` (ignored by git). Running the same command on the same commit
// reproduces the receipt, apart from times and output.
import { spawn, execFileSync } from 'node:child_process';
import { constants as osConstants, setPriority } from 'node:os';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const FORMAT_VERSION = 1;

/** The gate steps every receipt must hold, by name. */
export const GATE_STEPS = ['typecheck', 'test-types', 'boundaries', 'gate-tree', 'gate-commits', 'gate-history'];

/** Lines of output kept per step. */
const TAIL_LINES = 30;

export function parseArgs(argv) {
  const o = { base: 'origin/main', tests: [], out: null, allowDirty: false, verify: null, commit: 'HEAD' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === '--base') o.base = next();
    else if (a === '--test') o.tests.push(next());
    else if (a === '--out') o.out = next();
    else if (a === '--allow-dirty') o.allowDirty = true;
    else if (a === '--verify') o.verify = next();
    else if (a === '--commit') o.commit = next();
    else throw new Error(`unknown argument: ${a}`);
  }
  for (const t of o.tests) {
    if (!t.trim()) throw new Error('--test needs a command');
    if (/["'`]/.test(t)) throw new Error(`--test is split on spaces and runs without a shell, so quotes are not supported: ${t}`);
  }
  return o;
}

/** The steps of a receipt, in order. `baseSha` is the resolved base; `tests` are command strings (default: changed unit tests). */
export function planSteps({ baseSha, tests }) {
  const range = `${baseSha}..HEAD`;
  // Without --test: the unit tests and the integration tests of every package the change touches or that depends on it (two levels of one selection).
  // A level that selects no file runs nothing and passes, so a change that no integration file covers costs no time.
  const testCommands = tests.length > 0 ? tests : [`node tools/changed-tests.mjs --base ${baseSha}`, `node tools/changed-tests.mjs --base ${baseSha} --level integration`];
  return [
    // --force: every build output is written again from this commit. `tsc -b` alone trusts its build info and never reads the
    // outputs, so an ignored `dist` left by another commit or edited by hand would be tested as if it were this one.
    { name: 'typecheck', command: 'node node_modules/typescript/bin/tsc -b --force' },
    // The test files are type-checked against the baseline (tools/check-test-types.mjs): a test that no longer fits the source it calls fails here, which `tsc -b` (only `src`) and vitest (no type check) never say.
    { name: 'test-types', command: 'node tools/check-test-types.mjs' },
    { name: 'boundaries', command: 'node tools/check-boundaries.mjs' },
    { name: 'gate-tree', command: 'node tools/public-gate.mjs --tree' },
    { name: 'gate-commits', command: `node tools/public-gate.mjs --commits ${range}` },
    { name: 'gate-history', command: `node tools/public-gate.mjs --history ${range}` },
    ...testCommands.map((command, i) => ({ name: `test-${i + 1}`, command })),
  ];
}

/** Splits a command string into a program and arguments (spaces only, no quoting); `node` and `npm` run on the current Node. */
export function toArgv(command, opts = {}) {
  const execPath = opts.execPath ?? process.execPath;
  // An explicit `npmCli: undefined` means none (a test); only a missing key falls back to the environment that npm and npx set.
  const npmCli = 'npmCli' in opts ? opts.npmCli : process.env.npm_execpath;
  const words = command.trim().split(/\s+/);
  const [first, ...rest] = words;
  if (first === 'node') return [execPath, rest];
  if (first === 'npm') {
    const cli = npmCli && /\.(c?js|mjs)$/.test(npmCli) ? npmCli : join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
    return [execPath, [cli, ...rest]];
  }
  return [first, rest];
}

const tail = (text) => text.split(/\r?\n/).filter((l) => l.trim() !== '').slice(-TAIL_LINES);

/**
 * Runs the plan and returns the receipt. `git(args)` returns git output (trimmed); `run(step)` resolves to
 * `{ exitCode, output, durationMs }`. Both are injected so the receipt logic is tested without processes.
 */
export async function makeReceipt({ base, tests, allowDirty, git, run, deps = () => [], now = () => new Date() }) {
  const commit = git(['rev-parse', 'HEAD']);
  const tree = git(['rev-parse', 'HEAD^{tree}']);
  let baseSha;
  try { baseSha = git(['rev-parse', '--verify', `${base}^{commit}`]); } catch { throw new Error(`the base ${base} does not name a commit; pass --base`); }
  // Ignored files are not in `git status`. The build outputs are rewritten by the typecheck step; the installed packages are
  // compared with the lock file, and a difference counts as a change. The gate reads no other ignored path.
  const drift = deps();
  const dirtyBefore = [git(['status', '--porcelain', '--untracked-files=all']), ...drift.map((d) => `node_modules: ${d}`)].filter(Boolean).join('\n');
  if (dirtyBefore && !allowDirty) throw new Error(`the working tree has changes, so a receipt would not be bound to ${commit.slice(0, 8)}; commit them or pass --allow-dirty:\n${dirtyBefore}`);
  const startedAt = now().toISOString();
  const steps = [];
  for (const step of planSteps({ baseSha, tests })) {
    const r = await run(step);
    steps.push({ name: step.name, command: step.command, exitCode: r.exitCode, ok: r.exitCode === 0, durationMs: r.durationMs, outputTail: tail(r.output) });
  }
  const dirtyAfter = git(['status', '--porcelain', '--untracked-files=all']);
  // A checkout, reset or commit during the run means the steps did not all see this commit.
  const moved = git(['rev-parse', 'HEAD']) !== commit || git(['rev-parse', 'HEAD^{tree}']) !== tree;
  const clean = !dirtyBefore && !dirtyAfter && !moved;
  return {
    formatVersion: FORMAT_VERSION,
    commit,
    tree,
    base: { ref: base, sha: baseSha },
    clean,
    ...(clean ? {} : { changes: [...new Set([...dirtyBefore.split('\n'), ...dirtyAfter.split('\n'), ...(moved ? ['HEAD moved during the run'] : [])].filter(Boolean))] }),
    node: process.version,
    platform: process.platform,
    startedAt,
    endedAt: now().toISOString(),
    steps,
    // A receipt that is not bound to the commit is never ok; --allow-dirty only lets it be written.
    ok: steps.every((s) => s.ok) && clean,
  };
}

/** Checks a receipt against a commit and tree. Returns the list of problems (empty when the receipt holds). */
export function verifyReceipt(receipt, { commit, tree }) {
  const problems = [];
  if (receipt?.formatVersion !== FORMAT_VERSION) return [`unknown receipt format ${receipt?.formatVersion}`];
  if (receipt.commit !== commit) problems.push(`the receipt is for commit ${String(receipt.commit).slice(0, 8)}, not ${commit.slice(0, 8)}`);
  if (receipt.tree !== tree) problems.push(`the receipt tree ${String(receipt.tree).slice(0, 8)} is not the tree ${tree.slice(0, 8)} of the commit`);
  if (receipt.clean !== true) problems.push('the receipt was written on a working tree with changes, so it is not bound to the commit');
  const steps = Array.isArray(receipt.steps) ? receipt.steps : [];
  // The gate is rebuilt from the recorded base: the first steps must be exactly that plan, in order, and the rest numbered tests.
  const gate = planSteps({ baseSha: String(receipt.base?.sha), tests: ['-'] }).slice(0, GATE_STEPS.length);
  gate.forEach((want, i) => {
    const got = steps[i];
    if (!got || got.name !== want.name || got.command !== want.command) problems.push(`the gate step ${want.name} is missing or is not \`${want.command}\``);
  });
  const tests = steps.slice(GATE_STEPS.length);
  if (tests.length === 0) problems.push('no test command was run');
  tests.forEach((s, i) => {
    if (s.name !== `test-${i + 1}` || typeof s.command !== 'string' || !s.command.trim()) problems.push(`step ${i + GATE_STEPS.length + 1} is not test-${i + 1} with a command`);
  });
  // The default unit run alone is not enough: the integration level covers what the unit level does not (servers, processes, the command line).
  const unitDefault = tests.some((s) => /^node tools\/changed-tests\.mjs --base \S+$/.test(String(s.command)));
  const integration = tests.some((s) => /--level (integration|all)\b|^npm run test(:integration)?$/.test(String(s.command)));
  if (unitDefault && !integration) problems.push('the changed unit tests ran without the changed integration tests (`node tools/changed-tests.mjs --base <base> --level integration`)');
  for (const s of steps) if (s.exitCode !== 0) problems.push(`step ${s.name} (${s.command}) failed with exit code ${s.exitCode}`);
  if (receipt.ok !== true && problems.length === 0) problems.push('the receipt is not marked ok');
  return problems;
}

/**
 * The installed packages that differ from the lock file: each `node_modules/...` entry of package-lock.json must be installed
 * with the same version and integrity (npm keeps what it installed in node_modules/.package-lock.json). Workspace links are
 * compared by their link target. Empty when they match.
 */
export function compareInstalled(lock, installed) {
  const want = lock?.packages ?? {};
  const have = installed?.packages ?? {};
  const out = [];
  for (const [path, w] of Object.entries(want)) {
    if (!path.startsWith('node_modules/')) continue;
    const h = have[path];
    if (!h) {
      // An optional package (a binary for another platform) may be left out by npm.
      if (!w.optional) out.push(`${path} is not installed`);
      continue;
    }
    if (w.link ? h.resolved !== w.resolved : h.version !== w.version) out.push(`${path} is ${h.version ?? h.resolved}, the lock file says ${w.version ?? w.resolved}`);
    else if (!w.link && w.integrity && h.integrity !== w.integrity) out.push(`${path} ${h.version} has another integrity than the lock file`);
  }
  for (const path of Object.keys(have)) if (path.startsWith('node_modules/') && !(path in want)) out.push(`${path} is installed but not in the lock file`);
  return out;
}

export function dependencyDrift(root) {
  const read = (p) => JSON.parse(readFileSync(join(root, p), 'utf8'));
  if (!existsSync(join(root, 'node_modules', '.package-lock.json'))) return ['nothing is installed (run npm ci)'];
  return compareInstalled(read('package-lock.json'), read(join('node_modules', '.package-lock.json')));
}

/**
 * A gate shares the machine with a live server. Its steps run below normal priority so a full typecheck and test run cannot starve
 * the server (the 12-11 stall). The children the step starts inherit it on Windows. A refusal only leaves the default priority.
 */
export function lowerPriority(pid, set = setPriority) {
  if (!pid) return false;
  try {
    set(pid, osConstants.priority.PRIORITY_BELOW_NORMAL);
    return true;
  } catch {
    return false;
  }
}

/** Starts a step without a shell, echoes its output and resolves with the exit code, the output and the time taken. */
function runStep(root) {
  return (step) => new Promise((done) => {
    const [file, args] = toArgv(step.command);
    const started = Date.now();
    let output = '';
    console.log(`\n== ${step.name}: ${step.command}`);
    const child = spawn(file, args, { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, KIM_SERVER_PRIORITY: 'inherit' } });
    lowerPriority(child.pid);
    const take = (chunk, stream) => { output += chunk; stream.write(chunk); };
    child.stdout.on('data', (c) => take(c.toString(), process.stdout));
    child.stderr.on('data', (c) => take(c.toString(), process.stderr));
    let settled = false;
    const settle = (exitCode) => {
      if (settled) return;
      settled = true;
      done({ exitCode, output, durationMs: Date.now() - started });
    };
    // A program that cannot start emits `error` and may never emit `close`.
    child.on('error', (e) => { output += `\n${e.message}`; settle(1); });
    child.on('close', (code) => settle(code ?? 1));
  });
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const o = parseArgs(process.argv.slice(2));
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
  if (o.verify) {
    const receipt = JSON.parse(readFileSync(o.verify, 'utf8'));
    const commit = git(['rev-parse', '--verify', `${o.commit}^{commit}`]);
    const tree = git(['rev-parse', `${commit}^{tree}`]);
    const problems = verifyReceipt(receipt, { commit, tree });
    if (problems.length) {
      console.error(`receipt ${o.verify} does not hold:`);
      for (const p of problems) console.error(`  ${p}`);
      process.exit(1);
    }
    console.log(`receipt ok: commit ${commit.slice(0, 8)}, tree ${tree.slice(0, 8)}, base ${receipt.base.sha.slice(0, 8)}`);
    for (const s of receipt.steps) console.log(`  ${s.name}: ${s.command} (${s.durationMs} ms)`);
    return;
  }
  const receipt = await makeReceipt({ base: o.base, tests: o.tests, allowDirty: o.allowDirty, git, run: runStep(root), deps: () => dependencyDrift(root) });
  const out = o.out ? resolve(o.out) : join(root, '.kimbiseo', 'receipts', `${receipt.commit}.json`);
  if (!existsSync(dirname(out))) mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(receipt, null, 2) + '\n');
  console.log(`\nreceipt ${receipt.ok ? 'ok' : 'FAILED'}${receipt.clean ? '' : ' (working tree had changes)'}: ${out}`);
  for (const s of receipt.steps) console.log(`  ${s.ok ? 'ok  ' : 'FAIL'} ${s.name} (${s.durationMs} ms)`);
  if (!receipt.ok) process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e.message); process.exit(2); });
}
