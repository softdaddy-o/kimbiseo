#!/usr/bin/env node
// Reads CI result files and prints the tasks that failed runs should become, as one JSON document on stdout.
//   node route.mjs --results <dir> --jobs <name,name,...> --project <id> [--ci <address>] [--state <file>] [--priority 2]
// Result file (one JSON file per finished run): { "job": "<name>", "build": <number|string>, "status": "passed|failed|...",
//   "summary": "<one line>", "tests": [{ "name": "...", "status": "failed" }] }
// A run becomes a task only once: the routed (job, build) pairs are kept in the state file, which carries a
// `formatVersion`. A state file of a newer version is not touched and nothing is routed (the run is reported as skipped).
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const FORMAT_VERSION = 1;
const FAILED = new Set(['failed', 'failure', 'error', 'unstable', 'aborted']);

export function readState(file, fs = { existsSync, readFileSync }) {
  if (!fs.existsSync(file)) return { formatVersion: FORMAT_VERSION, routed: [] };
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const v = doc.formatVersion ?? 0;
  if (!Number.isInteger(v) || v > FORMAT_VERSION) throw new Error(`state file ${file} has version ${v}; this script reads up to ${FORMAT_VERSION}`);
  return { formatVersion: FORMAT_VERSION, routed: Array.isArray(doc.routed) ? doc.routed : [] };
}

export function writeState(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  renameSync(tmp, file);
}

export function taskFor(r, { project, ci, priority }) {
  const failedTests = (r.tests ?? []).filter((t) => FAILED.has(String(t.status).toLowerCase())).map((t) => t.name);
  const link = ci ? `${ci.replace(/\/$/, '')}/${encodeURIComponent(r.job)}/${encodeURIComponent(String(r.build))}` : null;
  const lines = [`CI job ${r.job}, build ${r.build}: ${r.status}.`];
  if (r.summary) lines.push(String(r.summary));
  if (failedTests.length) lines.push(`Failed tests (${failedTests.length}): ${failedTests.slice(0, 20).join(', ')}${failedTests.length > 20 ? ', ...' : ''}`);
  if (link) lines.push(`Link: ${link}`);
  return {
    key: `${r.job}#${r.build}`,
    title: `CI failed: ${r.job} #${r.build}`,
    body: lines.join('\n'),
    project,
    priority,
    lane: 'normal',
  };
}

export function route({ files, jobs, project, ci = '', priority = 2, state }) {
  const wanted = new Set(jobs);
  const routed = new Set(state.routed);
  const tasks = [];
  const skipped = [];
  for (const f of files) {
    let r;
    try {
      r = JSON.parse(f.text);
    } catch {
      skipped.push({ file: f.name, reason: 'not valid JSON' });
      continue;
    }
    if (!r || typeof r.job !== 'string' || r.build === undefined) {
      skipped.push({ file: f.name, reason: 'no job or build' });
      continue;
    }
    if (!wanted.has(r.job)) continue;
    if (!FAILED.has(String(r.status).toLowerCase())) continue;
    const key = `${r.job}#${r.build}`;
    if (routed.has(key)) continue;
    routed.add(key);
    tasks.push(taskFor(r, { project, ci, priority }));
  }
  return { formatVersion: FORMAT_VERSION, tasks, skipped, state: { formatVersion: FORMAT_VERSION, routed: [...routed] } };
}

function arg(argv, name, fallback) {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const argv = process.argv.slice(2);
  const dir = arg(argv, 'results');
  const jobs = String(arg(argv, 'jobs', '')).split(',').map((s) => s.trim()).filter(Boolean);
  const project = arg(argv, 'project');
  if (!dir || jobs.length === 0 || !project) {
    console.error('usage: route.mjs --results <dir> --jobs <name,name> --project <id> [--ci <address>] [--state <file>] [--priority 2]');
    process.exit(2);
  }
  const stateFile = arg(argv, 'state', 'ci-routing.state.json');
  let state;
  try {
    state = readState(stateFile);
  } catch (e) {
    console.error(String(e.message));
    process.exit(3);
  }
  const files = existsSync(dir)
    ? readdirSync(dir).filter((n) => n.endsWith('.json')).sort().map((n) => ({ name: n, text: readFileSync(join(dir, n), 'utf8') }))
    : [];
  const out = route({ files, jobs, project, ci: arg(argv, 'ci', ''), priority: Number(arg(argv, 'priority', 2)), state });
  // The state is written only after the tasks are printed, so a crash in between routes again rather than losing a failure.
  process.stdout.write(JSON.stringify({ formatVersion: out.formatVersion, tasks: out.tasks, skipped: out.skipped }) + '\n', () => writeState(stateFile, out.state));
}
