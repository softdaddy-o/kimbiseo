#!/usr/bin/env node
// Manual evaluation, outside CI: does a real model understand a pointing sentence ("do that", "make it urgent", "the first one")
// when it is judged at J1 with the recent conversation window? The scripted-provider tests check the plumbing; this checks the understanding.
//
//   npm run build
//   node tools/eval-pointing.mjs --provider-package <package of a provider plugin> --model <model> [--effort <e>] [--out <file>] [--timeout <sec>]
//
// It runs the three cases through the same code the dispatcher uses (persona, recent window, runJudgment with the runSpec check), asks the
// provider once per case, checks the actions in code, prints one line per case and writes a JSON file with every prompt, answer and verdict.
// It spends real model calls, so nothing runs it automatically. Exit code 0 when every case passed, 1 otherwise.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { JudgmentRunResult } from '@kimbiseo/contracts';
import { boundRecent, resolvePersona, runJudgment, validateSiteActions } from '@kimbiseo/dispatcher';
import { createTestRegistry } from '@kimbiseo/sdk/testing';

const args = new Map();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i].replace(/^--/, ''), process.argv[i + 1]);
const need = (k) => {
  const v = args.get(k);
  if (!v) {
    console.error(`missing --${k}`);
    process.exit(2);
  }
  return v;
};
const providerPackage = need('provider-package');
const model = need('model');
const effort = args.get('effort');
const timeoutSec = Number(args.get('timeout') ?? 180);
const out = args.get('out') ?? join(tmpdir(), `kimbiseo-eval-pointing-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);

const registry = await createTestRegistry({
  plugins: [
    { id: 'engine', package: '@kimbiseo/judgment-llm' },
    { id: 'provider', package: providerPackage },
  ],
});
const engine = registry.judgment.get('engine');
const provider = registry.providers.get('provider');
if (!engine || !provider) {
  console.error('could not load the engine or the provider plugin', JSON.stringify(registry.failures));
  process.exit(2);
}

const sandboxDir = mkdtempSync(join(tmpdir(), 'kimbiseo-eval-'));
const profile = { model, ...(effort ? { effort } : {}), timeoutSec, guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] } };
let runNo = 0;

const at = (min) => new Date(Date.UTC(2030, 0, 1, 10, min)).toISOString();
const projects = ['alpha', 'beta'];
const body = { purpose: 'x', successDefinition: 'y', detail: 'z' };
void body;

const cases = [
  {
    name: 'suggestion: "do that" after the assistant suggested work in a reply',
    entry: { id: 'e2', text: 'do that' },
    openTasks: [],
    recent: [{ at: at(0), entryId: 'e1', text: 'the sync job keeps failing at night', outcome: { status: 'dropped', taskId: null, reason: 'a report, not a request' }, assistant: 'Shall I add a bounded retry to the sync job in alpha?' }],
    check: (acts) => {
      const a = acts[0];
      if (acts.length !== 1 || a.op !== 'create') return `expected one create, got ${acts.map((x) => x.op).join(',')}`;
      if (a.project !== 'alpha') return `expected project alpha, got ${a.project}`;
      if (!/retry|retries/i.test(`${a.title} ${JSON.stringify(a.body)}`)) return 'the new task does not mention the retry';
      return null;
    },
  },
  {
    name: 'just-created task: "make it urgent" right after a task was created',
    entry: { id: 'e2', text: 'make it urgent' },
    openTasks: [
      { id: 't-login', title: 'Fix the login page', project: 'beta', state: 'backlog' },
      { id: 't-old', title: 'Update the release notes', project: 'alpha', state: 'ready' },
    ],
    recent: [{ at: at(0), entryId: 'e1', text: 'the login page is broken on phones', outcome: { status: 'created', taskId: 't-login', reason: null }, assistant: 'Created "Fix the login page".' }],
    check: (acts) => {
      const a = acts[0];
      if (acts.length !== 1) return `expected one action, got ${acts.map((x) => x.op).join(',')}`;
      if (a.op === 'route') return a.taskId === 't-login' ? null : `expected route to t-login, got ${a.taskId}`;
      if (a.op === 'clarify') return /login/i.test(a.reply ?? '') || /t-login/.test(a.reply ?? '') ? null : 'clarify does not name the login task';
      return `expected route or clarify, got ${a.op}`;
    },
  },
  {
    name: 'just-created task, a note: "also add that the phone layout is broken"',
    entry: { id: 'e2', text: 'also add that the phone layout is broken' },
    openTasks: [
      { id: 't-login', title: 'Fix the login page', project: 'beta', state: 'backlog' },
      { id: 't-old', title: 'Update the release notes', project: 'alpha', state: 'ready' },
    ],
    recent: [{ at: at(0), entryId: 'e1', text: 'the login page is broken on phones', outcome: { status: 'created', taskId: 't-login', reason: null }, assistant: 'Created "Fix the login page".' }],
    check: (acts) => {
      const a = acts[0];
      if (acts.length !== 1 || a.op !== 'route') return `expected one route, got ${acts.map((x) => x.op).join(',')}`;
      if (a.taskId !== 't-login') return `expected route to t-login, got ${a.taskId}`;
      return null;
    },
  },
  {
    name: 'two candidates: "do the second one" when the earlier reply offered two',
    entry: { id: 'e2', text: 'ok, go ahead with it' },
    openTasks: [],
    recent: [
      { at: at(0), entryId: 'e0', text: 'the exports are slow and the import page has a typo', outcome: { status: 'dropped', taskId: null, reason: 'two reports in one entry' }, assistant: 'Shall I speed up the export in alpha, or fix the typo on the import page in beta?' },
    ],
    check: (acts) => {
      const a = acts[0];
      if (acts.length !== 1 || a.op !== 'clarify') return `expected one clarify, got ${acts.map((x) => x.op).join(',')}`;
      if (!/export/i.test(a.reply ?? '') || !/typo|import/i.test(a.reply ?? '')) return 'the question does not name both candidates';
      return null;
    },
  },
];

// The provider hands the prompt over on stdin, so this runs the command itself (the shared runner has no stdin).
let calls = 0;
let outChars = 0;
let inChars = 0;
function runCommand(cmd, spec) {
  return new Promise((done) => {
    const child = spawn(cmd.file, cmd.args, { cwd: spec.cwd, env: { ...process.env, ...cmd.env }, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill(), spec.timeoutSec * 1000);
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    child.on('error', (e) => (clearTimeout(timer), done({ code: 127, stdout, stderr: String(e.message) })));
    child.on('close', (code) => (clearTimeout(timer), done({ code: code ?? 1, stdout, stderr })));
    child.stdin.on('error', () => {});
    child.stdin.end(cmd.stdin ?? '');
  });
}

async function execute(spec) {
  const cmd = provider.command(spec);
  calls++;
  inChars += (cmd.stdin ?? '').length;
  const ran = await runCommand(cmd, spec);
  outChars += ran.stdout.length;
  const parsed = provider.parse(ran.stdout, ran.stderr, ran.code);
  if (ran.code !== 0 && !parsed.text && parsed.structured === undefined) return { ok: false, reason: `exit ${ran.code}: ${ran.stderr.slice(0, 300)}` };
  return { ok: true, output: parsed.structured ?? parsed.text, usage: parsed.usage };
}

const results = [];
for (const c of cases) {
  const specs = [];
  const entry = { id: c.entry.id, by: 'user', text: c.entry.text, at: at(5), taskId: null };
  const input = {
    site: 'inbox',
    persona: resolvePersona('inbox'),
    bundle: { entries: [entry], context: { projects, openTasks: c.openTasks, recent: boundRecent(c.recent) } },
    resultSchema: { type: 'object' },
  };
  const facts = { projects, openTaskIds: c.openTasks.map((t) => t.id), entryIds: [entry.id] };
  const started = Date.now();
  const attempts = [];
  const watched = async (s) => {
    specs.push(s);
    const r = await execute(s);
    // What the first and later tries got wrong, found the same way runJudgment finds it.
    let problem = null;
    if (!r.ok) problem = `run failed: ${r.reason}`;
    else {
      let cand = r.output;
      try {
        if (typeof cand === 'string') cand = JSON.parse(cand.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, ''));
        const parsed = JudgmentRunResult.safeParse(cand);
        problem = parsed.success ? validateSiteActions('inbox', parsed.data.actions, facts).join('; ') || null : parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ');
      } catch {
        problem = 'the reply is not JSON';
      }
    }
    attempts.push({ try: attempts.length + 1, problem, output: typeof r.output === 'string' ? r.output.slice(0, 4000) : r.output });
    return r;
  };
  const outcome = await runJudgment({ engine, profile, newRunId: () => `eval-${++runNo}`, sandboxDir, execute: watched }, input, facts);
  let verdict;
  if (!outcome.ok) verdict = `no usable answer: ${outcome.reason} ${outcome.detail}`;
  else verdict = c.check(outcome.result.actions) ?? 'pass';
  const row = { case: c.name, pass: verdict === 'pass', verdict, tries: outcome.tries, attempts, ms: Date.now() - started, prompt: specs[0]?.prompt, outcome };
  results.push(row);
  console.log(`${row.pass ? 'PASS' : 'FAIL'}  ${c.name}${row.pass ? '' : `  (${verdict})`}  tries=${outcome.tries}${attempts[0]?.problem ? `  first-try problem: ${attempts[0].problem}` : ''}`);
}

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), providerPackage, model, effort: effort ?? null, passed: results.filter((r) => r.pass).length, total: results.length, modelCalls: calls, approxTokens: { in: Math.round(inChars / 4), out: Math.round(outChars / 4) }, results }, null, 2) + '\n');
console.log(`results: ${out}`);
process.exit(results.every((r) => r.pass) ? 0 : 1);
