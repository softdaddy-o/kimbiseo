import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { killTree, nullLogger, sleep, systemClock } from '@kimbiseo/contracts';
import type { ContractClient, Provider, ProviderLookup, RunView, Storage, TraceEvent } from '@kimbiseo/contracts';
import { sessionsContract } from '@kimbiseo/contracts';
import { client, createLocalLink, loadFakeProvider, createInprocTransport, createTestRegistry, createTestStorage, fakeDialectCliPath, sequentialIds } from '@kimbiseo/sdk/testing';
import { createSessions, isToolCallMarkup, policyViolation } from '@kimbiseo/sessions';
import { endRuns } from './end-runs.js';
import type { ReservedRun } from './end-runs.js';
import { removeDirPatiently, WAIT_LIMIT_MS } from '@kimbiseo/sdk/testing';

// Sessions behaviour added in M2: policy outcome, the one schema re-request, adopt step (3), workspaces and the start-context event.

let storage: Storage;
let dir: string;
let registry: Awaited<ReturnType<typeof createTestRegistry>>;
let sessions: ContractClient<typeof sessionsContract>;
const dirs: string[] = [];

const emptyGuards = { hooks: [], allowTools: [], denyCommands: [], allowModels: [] };

async function setup(extra: Record<string, Provider> = {}) {
  storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  dir = mkdtempSync(join(tmpdir(), 'kb-m2-'));
  dirs.push(dir);
  registry = await createTestRegistry({
    plugins: [
      { id: 'cx', package: '@kimbiseo/provider-codex', options: { executable: process.execPath, prefixArgs: [fakeDialectCliPath, 'codex'] } },
      { id: 'gm', package: '@kimbiseo/provider-gemini', options: { executable: process.execPath, prefixArgs: [fakeDialectCliPath, 'gemini'] } },
      { id: 'ws-none', package: '@kimbiseo/workspace-none' },
      { id: 'ws-git', package: '@kimbiseo/workspace-git-worktree' },
      { id: 'ws-clone', package: '@kimbiseo/workspace-git-clone' },
    ],
  });
  // A provider that cannot enforce a profile: the strict fake with the guards and context taken off the spec before it builds the command.
  // These tests check what the core does when a run used something its profile forbids, so the run must start.
  const strict = await loadFakeProvider({ id: 'p1' });
  const fake: Provider = { ...strict, command: (spec) => strict.command({ ...spec, guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] }, context: undefined, instructions: undefined }) };
  const all = new Map<string, Provider>([['p1', fake], ...Object.entries(extra)]);
  for (const id of ['cx', 'gm']) all.set(id, registry.providers.get(id) as Provider);
  const providers: ProviderLookup = { get: (id) => all.get(id), list: () => [...all.values()].map((p) => ({ id: p.id, capabilities: p.capabilities })) };
  const mod = await createSessions({
    storage: storage.namespace('sessions'),
    providers,
    runRoot: join(dir, 'runs'),
    link: await createLocalLink(join(dir, 'runs')),
    ids: sequentialIds('run'),
    receiptTimeoutMs: WAIT_LIMIT_MS,
    workspaces: registry.workspaces,
    quiet: (machine, timeoutSec) => {
      quietAsked.push([machine, timeoutSec]);
      return quietAt !== null && quietAsked.length >= quietAt;
    },
  });
  quietAsked.length = 0;
  quietAt = null;
  const t = createInprocTransport({ validateResponses: true });
  t.mount(sessionsContract, mod.handlers);
  sessions = client(sessionsContract, t);
}

/** The quiet hours of these tests: they hold from the n-th question on (null: never). */
let quietAt: number | null = null;
const quietAsked: Array<[string | null, number]> = [];
const reserved: ReservedRun[] = [];
let n = 0;
async function reserve(prompt: string, o: { provider?: string; model?: string; spec?: Record<string, unknown>; workspace?: { plugin: string; options?: Record<string, unknown>; project?: string | null } } = {}) {
  n++;
  const model = o.model ?? 'test-model';
  const { run } = await sessions.reserveRun({
    commandId: `m2c${n}`,
    runKey: `m2task${n}:1:0`,
    taskId: String(n),
    taskRev: 1,
    provider: o.provider ?? 'p1',
    model,
    profile: 'worker-small',
    attempt: 1,
    spec: { prompt, cwd: join(dir, 'work'), model, profile: 'worker-small', guards: emptyGuards, timeoutSec: 600, runId: 'x', ...(o.spec ?? {}) } as never,
    ...(o.workspace ? { workspace: { plugin: o.workspace.plugin, options: o.workspace.options ?? {}, project: o.workspace.project ?? null } } : {}),
  });
  reserved.push({ sessions, id: run.id, runDir: run.runDir });
  return run;
}

async function until(runId: string, pred: (r: RunView) => boolean, ms = WAIT_LIMIT_MS): Promise<RunView> {
  const end = Date.now() + ms;
  for (;;) {
    const { run } = await sessions.refresh({ runId });
    if (run && pred(run)) return run;
    if (Date.now() > end) throw new Error(`run ${runId} stuck in ${run?.status}`);
    await sleep(50);
  }
}
const finished = (r: RunView) => ['ended', 'lost', 'cancelled'].includes(r.status);

async function events(): Promise<TraceEvent[]> {
  return (await sessions.traceOutbox({ afterSeq: 0, limit: 500 })) as unknown as TraceEvent[];
}
const named = async (name: string) => (await events()).filter((e) => e.name === name);

beforeEach(() => setup());
afterEach(async () => {
  try {
    await endRuns(reserved);
  } finally {
    await storage.close();
  }
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

describe('quiet hours of the machine (placement.md 2b)', () => {
  it('a run is undone without a process when they hold at its start', async () => {
    const run = await reserve('hi', { workspace: { plugin: 'ws-none' } });
    quietAt = 1;
    const started = await sessions.start({ commandId: 's', runId: run.id });
    expect(started).toMatchObject({ ok: false, reason: 'machine-quiet', run: { status: 'cancelled', endCause: 'start-refused', pid: null } });
    expect(quietAsked).toEqual([[null, 600]]);
    expect(await named('sessions.workspace.prepared')).toHaveLength(0);
    expect(existsSync(join(run.runDir, 'spec.json'))).toBe(false);
  });

  it('a run is undone without a process when they came near while its workspace was prepared', async () => {
    const run = await reserve('hi', { workspace: { plugin: 'ws-none' } });
    quietAt = 2;
    const started = await sessions.start({ commandId: 's', runId: run.id });
    expect(started).toMatchObject({ ok: false, reason: 'machine-quiet', run: { status: 'cancelled', endCause: 'start-refused', pid: null } });
    expect(await named('sessions.workspace.prepared')).toHaveLength(1);
    expect(existsSync(join(run.runDir, 'spec.json'))).toBe(false);
  });

  it('there is no second pass when they would be reached by it', async () => {
    const schema = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } };
    const run = await reserve('[badjson] give me json', { provider: 'cx', model: 'default', spec: { schema } });
    expect((await sessions.start({ commandId: 's', runId: run.id })).ok).toBe(true);
    quietAt = 1;
    const ended = await until(run.id, finished);
    expect(ended).toMatchObject({ status: 'ended', outcome: 'invalid' });
    expect(await named('sessions.run.revalidated')).toHaveLength(0);
  });
});

describe('policy: a run that used something its profile forbids', () => {
  it('ends as policy, raises an alert event, and is not a plain failure', async () => {
    const run = await reserve('hi', { spec: { guards: { ...emptyGuards, allowModels: ['only-this'] } } });
    await sessions.start({ commandId: 's', runId: run.id });
    const ended = await until(run.id, finished);
    expect(ended.status).toBe('ended');
    expect(ended.outcome).toBe('policy');
    expect(ended.result).toMatchObject({ reason: 'policy', retryable: false });
    const alerts = await named('sessions.run.policy');
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'failure', runId: run.id });
  });

  it('accepts a model that matches the allowed list by alias', async () => {
    const run = await reserve('hi', { model: 'claude-test-model-1', spec: { guards: { ...emptyGuards, allowModels: ['test-model'] } } });
    await sessions.start({ commandId: 's', runId: run.id });
    expect((await until(run.id, finished)).outcome).toBe('result');
  });

  it('reports the size of the run input against the start budget without blocking the run', async () => {
    const run = await reserve('hi', { spec: { startBudget: 5 } });
    await sessions.start({ commandId: 's', runId: run.id });
    const ended = await until(run.id, finished);
    expect(ended.outcome).toBe('result');
    const e = (await named('sessions.run.ended'))[0];
    expect(e?.inputs).toMatchObject({ inputTokens: 17, startBudget: 5, overBudget: true });
  });
});

describe('policy checks on a parsed run', () => {
  const spec = (guards: Record<string, string[]>) => ({ guards: { ...emptyGuards, ...guards } }) as never;
  it('treats a missing hook report as a violation when a hook guard is set, and not when none is', () => {
    expect(policyViolation(spec({ hooks: ['deny-rm'] }), { text: '', modelsUsed: [] } as never)).toMatch(/guard hooks did not run: deny-rm/);
    expect(policyViolation(spec({ hooks: ['deny-rm'] }), { text: '', modelsUsed: [], loaded: { hooks: ['x/deny-rm.js'] } } as never)).toBeNull();
    expect(policyViolation(spec({}), { text: '', modelsUsed: [] } as never)).toBeNull();
  });
});

describe('a hook guard and a run that did not finish normally', () => {
  const hookGuard = { ...emptyGuards, hooks: ['deny-rm'] };
  it('is an ordinary retryable failure when the run hits a rate limit or crashes, because no hook report is expected then', async () => {
    for (const marker of ['[rate]', '[crash]']) {
      const run = await reserve(marker + ' go', { spec: { guards: hookGuard } });
      await sessions.start({ commandId: 's' + marker, runId: run.id });
      const ended = await until(run.id, finished);
      expect(ended.outcome, marker).toBe('fail');
    }
  });

  it('is policy when the run succeeded but no hook report came with it', async () => {
    const run = await reserve('hi', { spec: { guards: hookGuard } });
    await sessions.start({ commandId: 's', runId: run.id });
    const ended = await until(run.id, finished);
    expect(ended.outcome).toBe('policy');
    expect(ended.result).toMatchObject({ detail: expect.stringContaining('guard hooks did not run') });
  });
});

describe('a forbidden model that ran in a failed run', () => {
  it('ends as policy, not as a retryable failure', async () => {
    const run = await reserve('[fail][model=forbidden-pro] go', { provider: 'gm', model: 'fake-model', spec: { guards: { ...emptyGuards, allowModels: ['fake-model'] } } });
    await sessions.start({ commandId: 's', runId: run.id });
    const ended = await until(run.id, finished);
    expect(ended.outcome).toBe('policy');
    expect(ended.result).toMatchObject({ reason: 'policy', retryable: false });
  });
});

describe('structured results: one re-request for a validated provider', () => {
  const schema = { type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } };

  it('re-asks once when the answer is not valid JSON, then takes the valid answer, and adds up the usage', async () => {
    const run = await reserve('[badjson] give me json', { provider: 'cx', model: 'default', spec: { schema } });
    await sessions.start({ commandId: 's', runId: run.id });
    const ended = await until(run.id, finished);
    expect(ended.outcome).toBe('result');
    expect(ended.result).toMatchObject({ text: '{"ok":true}' });
    expect(ended.usage).toMatchObject({ input: 400, cachedInput: 2000, output: 40 });
    expect(await named('sessions.run.revalidated')).toHaveLength(1);
    expect(existsSync(join(ended.runDir, 'stdout.1.jsonl'))).toBe(true);
    const doc = JSON.parse(readFileSync(join(ended.runDir, 'result.json'), 'utf8')) as { structured?: unknown };
    expect(doc.structured).toEqual({ ok: true });
  });

  it('a forbidden model used in the first pass still ends the run as policy, with no second pass', async () => {
    const run = await reserve('[badjson][model=forbidden-pro] give me json', { provider: 'gm', model: 'fake-model', spec: { schema, guards: { ...emptyGuards, allowModels: ['fake-model'] } } });
    await sessions.start({ commandId: 's', runId: run.id });
    const ended = await until(run.id, finished);
    expect(ended.outcome).toBe('policy');
    expect(ended.modelsUsed).toContain('forbidden-pro');
    expect(await named('sessions.run.revalidated')).toHaveLength(0);
    expect(await named('sessions.run.policy')).toHaveLength(1);
  });

  it('counts the models of both passes: a re-requested run lists its model once and passes the guard', async () => {
    const run = await reserve('[badjson][model=fake-model] give me json', { provider: 'gm', model: 'fake-model', spec: { schema, guards: { ...emptyGuards, allowModels: ['fake-model'] } } });
    await sessions.start({ commandId: 's', runId: run.id });
    const ended = await until(run.id, finished);
    expect(ended.outcome).toBe('result');
    expect(ended.modelsUsed).toEqual(['fake-model']);
    expect(JSON.parse(readFileSync(join(ended.runDir, 'revalidated'), 'utf8')).modelsUsed).toEqual(['fake-model']);
  });

  it('lists the models of both passes when they differ, and judges them together', async () => {
    const run = await reserve('[badjson][model=fake-first] give me json', { provider: 'gm', model: 'fake-model', spec: { schema, guards: { ...emptyGuards, allowModels: ['fake'] } } });
    await sessions.start({ commandId: 's', runId: run.id });
    const ended = await until(run.id, finished);
    expect(ended.outcome).toBe('result');
    expect([...(ended.modelsUsed ?? [])].sort()).toEqual(['fake-first', 'fake-model']);
  });

  it('asks only once: a second bad answer ends the run as invalid, never a third pass', async () => {
    const run = await reserve('[answer=still not json] give me json', { provider: 'cx', model: 'default', spec: { schema } });
    await sessions.start({ commandId: 's', runId: run.id });
    const ended = await until(run.id, finished);
    expect(ended.outcome).toBe('invalid');
    expect(ended.result).toMatchObject({ detail: expect.stringContaining('after one re-request') });
    expect(await named('sessions.run.revalidated')).toHaveLength(1);
    expect(existsSync(join(ended.runDir, 'stdout.2.jsonl'))).toBe(false);
  });

  it('a text that is only a tool call (a worker without the tool it tried) is no result: the run fails as a tool failure and is not retried', async () => {
    const run = await reserve('[answer=<invoke name="Read">] read the file', { provider: 'cx', model: 'default' });
    await sessions.start({ commandId: 's', runId: run.id });
    const ended = await until(run.id, finished);
    expect(ended.outcome).toBe('fail');
    expect(ended.result).toMatchObject({ reason: 'tool', retryable: false, detail: expect.stringContaining('tool call instead of an answer') });
    expect(isToolCallMarkup('\n<invoke name="Read">\n<parameter name="file_path">x</parameter>')).toBe(true);
    expect(isToolCallMarkup('<parameter name="Read">')).toBe(true);
    expect(isToolCallMarkup('Use the <invoke> tag like this')).toBe(false);
    expect(isToolCallMarkup('KimBiseo is a task ledger.')).toBe(false);
  });

  it('does not re-ask when the first answer is valid, and a provider that is not validated is never re-asked', async () => {
    const ok = await reserve('[answer={"ok":true}] go', { provider: 'gm', model: 'default', spec: { schema } });
    await sessions.start({ commandId: 's1', runId: ok.id });
    expect((await until(ok.id, finished)).outcome).toBe('result');
    expect(await named('sessions.run.revalidated')).toHaveLength(0);
    // p1 declares structuredOutput none: the schema is not its business, the answer is taken as it is.
    const plain = await reserve('hello', { spec: { schema } });
    await sessions.start({ commandId: 's2', runId: plain.id });
    expect((await until(plain.id, finished)).outcome).toBe('result');
    expect(await named('sessions.run.revalidated')).toHaveLength(0);
  });
});

describe('adopt step (3): the wrapper is gone and left no exit file', () => {
  const stream = (withUsage: boolean) =>
    [
      JSON.stringify({ type: 'system', subtype: 'init', model: 'test-model', session_id: 'sx' }),
      JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'recovered answer', session_id: 'sx', ...(withUsage ? { usage: { input_tokens: 3, output_tokens: 2 } } : {}), modelUsage: { 'test-model': {} } }),
    ].join('\n') + '\n';

  async function killedMidRun(output: string): Promise<RunView> {
    const run = await reserve('[sleep=60000] long');
    const started = await sessions.start({ commandId: 's', runId: run.id });
    expect(started.run.status).toBe('running');
    killTree(started.run.pid as number);
    // The child died with the wrapper; what it had written stays in the output file.
    for (let i = 0; i < 100 && !existsSync(join(started.run.runDir, 'stdout.jsonl')); i++) await sleep(50);
    await sleep(500);
    writeFileSync(join(started.run.runDir, 'stdout.jsonl'), output);
    return until(run.id, finished);
  }

  it('applies a completed result found in the output instead of re-running the task', async () => {
    const ended = await killedMidRun(stream(true));
    expect(ended.status).toBe('ended');
    expect(ended.outcome).toBe('result');
    expect(ended.result).toMatchObject({ summary: 'recovered answer' });
  });

  it('calls the run lost when the output holds no completed turn', async () => {
    const ended = await killedMidRun(JSON.stringify({ type: 'system', subtype: 'init', model: 'test-model' }) + '\n');
    expect(ended.status).toBe('lost');
  });
});

describe('start refusal', () => {
  it('marks the run lost, starts nothing, and says why when the provider refuses to build the command', async () => {
    await storage.close();
    const refusing: Provider = {
      ...(await loadFakeProvider({ id: 'refuser' })),
      command() {
        throw new Error('refused: --bare reads no hooks');
      },
    };
    await setup({ refuser: refusing });
    const run = await reserve('hi', { provider: 'refuser' });
    const started = await sessions.start({ commandId: 's', runId: run.id });
    expect(started.ok).toBe(false);
    expect(started.reason).toMatch(/--bare reads no hooks/);
    expect(started.run.status).toBe('lost');
    expect(existsSync(join(started.run.runDir, 'receipt.json'))).toBe(false);
    expect((await named('sessions.run.lost'))[0]).toMatchObject({ reason: 'command-refused' });
  });
});

describe('start context event', () => {
  it('records the sizes of the task history the dispatcher added, and not its text', async () => {
    const run = await reserve('hi', { spec: { taskContext: { entries: 3, artifacts: 1, bytes: 420, cap: 1000, truncated: false } } });
    await sessions.start({ commandId: 's', runId: run.id });
    await until(run.id, finished);
    const ev = (await named('sessions.run.context'))[0];
    expect((ev?.inputs as { taskContext: unknown }).taskContext).toEqual({ entries: 3, artifacts: 1, bytes: 420, cap: 1000, truncated: false });
  });

  it('records name, size and hash of each instruction source, and never the text', async () => {
    const work = join(dir, 'work');
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, 'rules.md'), 'secret-looking text that must not be recorded');
    const run = await reserve('hi', { spec: { context: { systemAppend: 'rules.md', mandatoryReads: ['missing.md'] }, startBudget: 1000, role: 'worker' } });
    await sessions.start({ commandId: 's', runId: run.id });
    await until(run.id, finished);
    const ev = (await named('sessions.run.context'))[0];
    expect(ev).toBeDefined();
    const inputs = ev?.inputs as { sources: Array<{ name: string; bytes: number | null; hash: string | null }>; startBudget: number };
    expect(inputs.startBudget).toBe(1000);
    expect(inputs.sources[0]).toMatchObject({ name: 'rules.md', bytes: 45 });
    expect(inputs.sources[0]?.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(inputs.sources[1]).toEqual({ name: 'missing.md', bytes: null, hash: null });
    expect(JSON.stringify(ev)).not.toContain('secret-looking');
  });
});

describe('workspaces', () => {
  it('starts the run in the folder the workspace plugin prepares, and tells the plugin when the run ends', async () => {
    const folder = join(dir, 'shared');
    const run = await reserve('hi', { workspace: { plugin: 'ws-none', options: { dir: folder } } });
    const started = await sessions.start({ commandId: 's', runId: run.id });
    const spec = JSON.parse(readFileSync(join(started.run.runDir, 'spec.json'), 'utf8')) as { cwd: string };
    expect(spec.cwd).toBe(folder);
    await until(run.id, finished);
    expect((await named('sessions.workspace.prepared')).length).toBe(1);
    expect((await named('sessions.workspace.finalized')).length).toBe(1);
  });

  it('refuses to start in a guessed folder when the workspace plugin is not loaded', async () => {
    const run = await reserve('hi', { workspace: { plugin: 'nope' } });
    const started = await sessions.start({ commandId: 's', runId: run.id });
    expect(started.ok).toBe(false);
    expect(started.run.status).toBe('lost');
    expect((await named('sessions.run.lost'))[0]).toMatchObject({ reason: 'workspace-unavailable' });
  });

  it('gives each run its own git worktree as the run folder, and leaves it classified as an orphan after the run', async () => {
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: repo, stdio: 'ignore', windowsHide: true });
    git('init', '-q');
    writeFileSync(join(repo, 'README.md'), 'x\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const root = join(dir, 'worktrees');
    const options = { repo, root };
    const run = await reserve('hi', { workspace: { plugin: 'ws-git', options } });
    const started = await sessions.start({ commandId: 's', runId: run.id });
    const spec = JSON.parse(readFileSync(join(started.run.runDir, 'spec.json'), 'utf8')) as { cwd: string };
    expect(spec.cwd).toBe(join(root, run.id));
    expect(existsSync(join(spec.cwd, 'README.md'))).toBe(true);
    const ws = await registry.workspaces.open('ws-git', options);
    expect((await ws?.classify())?.map((c) => c.state)).toEqual(['active']);
    await until(run.id, finished);
    // The run is over: the worktree is still there, reported as left over, and nothing deleted it.
    expect(existsSync(spec.cwd)).toBe(true);
    expect((await ws?.classify())?.map((c) => c.state)).toEqual(['orphan']);
  });
});

describe('a workspace with its own repository', () => {
  it('passes the workspace environment and the names to unset to the wrapper, and traces the landing when the run ends', async () => {
    const repo = join(dir, 'repo-clone');
    mkdirSync(repo, { recursive: true });
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: repo, stdio: 'ignore', windowsHide: true });
    git('init', '-q');
    writeFileSync(join(repo, 'README.md'), 'x\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const options = { repo, root: join(dir, 'clones'), isolateHome: true };
    const run = await reserve('hi', { workspace: { plugin: 'ws-clone', options } });
    const started = await sessions.start({ commandId: 'sc', runId: run.id });
    const spec = JSON.parse(readFileSync(join(started.run.runDir, 'spec.json'), 'utf8')) as { cwd: string; env: Record<string, string>; unsetEnv: string[] };
    expect(spec.cwd).toBe(join(dir, 'clones', run.id));
    expect(spec.env.GIT_CONFIG_NOSYSTEM).toBe('1');
    expect(spec.env.HOME).toBe(join(dir, 'clones', '.homes', run.id));
    expect(spec.unsetEnv).toEqual(expect.arrayContaining(['GIT_*', 'GH_TOKEN']));
    await until(run.id, finished);
    const fin = await named('sessions.workspace.finalized');
    expect(fin).toHaveLength(1);
    expect((fin[0]!.inputs as { landing: { state: string } }).landing.state).toBe('empty');
  });

  it('lists the commit of a done run as pending until the base branch has it', async () => {
    const repo = join(dir, 'repo-clone-land');
    mkdirSync(repo, { recursive: true });
    const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd, encoding: 'utf8', windowsHide: true }).trim();
    git(repo, 'init', '-q', '-b', 'master');
    writeFileSync(join(repo, 'README.md'), 'x\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'init');
    const options = { repo, base: 'master', root: join(dir, 'clones-land') };
    const run = await reserve('[sleep=3000] hi', { workspace: { plugin: 'ws-clone', options } });
    await sessions.start({ commandId: 'scl', runId: run.id });
    const clone = join(dir, 'clones-land', run.id);
    writeFileSync(join(clone, 'work.txt'), 'w\n');
    git(clone, 'add', 'work.txt');
    git(clone, 'commit', '-q', '-m', 'work');
    const sha = git(clone, 'rev-parse', 'HEAD');
    await until(run.id, finished);
    const taskId = run.taskId!;
    expect(await sessions.pendingLandings({ taskId })).toEqual([{ runId: run.id, state: 'fetched', sha, ref: `refs/kimbiseo/landing/${run.id}`, reasons: [] }]);
    git(repo, 'merge', '-q', '--ff-only', sha);
    expect(await sessions.pendingLandings({ taskId })).toEqual([]);
  });

  it('a write outside the clone (the residual an OS boundary would close) ends the run as a policy outcome with an event, and nothing lands', async () => {
    const repo = join(dir, 'repo-clone-bad');
    mkdirSync(repo, { recursive: true });
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: repo, stdio: 'ignore', windowsHide: true });
    git('init', '-q');
    writeFileSync(join(repo, 'README.md'), 'x\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const options = { repo, root: join(dir, 'clones-bad') };
    const run = await reserve('[sleep=2000] hi', { workspace: { plugin: 'ws-clone', options } });
    await sessions.start({ commandId: 'scb', runId: run.id });
    // While the run is going, something with the user's rights writes the source's hooks by path.
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n');
    const ended = await until(run.id, finished);
    expect(ended.outcome).toBe('policy');
    const policy = await named('sessions.run.policy');
    expect(policy).toHaveLength(1);
    expect(JSON.stringify(policy[0]!.inputs)).toContain('source .git/hooks changed');
    const fin = await named('sessions.workspace.finalized');
    expect((fin.at(-1)!.inputs as { landing: { state: string } }).landing.state).toBe('none');
  });
});

describe('workspace integrity', () => {
  it('ends a run as a policy outcome when it edited the repository hooks, and not when it did not', async () => {
    const repo = join(dir, 'repo-int');
    mkdirSync(repo, { recursive: true });
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], { cwd: repo, stdio: 'ignore', windowsHide: true });
    git('init', '-q');
    writeFileSync(join(repo, 'README.md'), 'x\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const options = { repo, root: join(dir, 'worktrees-int') };
    const clean = await reserve('hi', { workspace: { plugin: 'ws-git', options } });
    await sessions.start({ commandId: 'si1', runId: clean.id });
    expect((await until(clean.id, finished)).outcome).toBe('result');
    const bad = await reserve('[sleep=2000] hi', { workspace: { plugin: 'ws-git', options } });
    await sessions.start({ commandId: 'si2', runId: bad.id });
    writeFileSync(join(repo, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n');
    const ended = await until(bad.id, finished);
    expect(ended.outcome).toBe('policy');
    expect(JSON.stringify(ended.result)).toContain('hooks changed');
  });
});

describe('no console window opens during a run (Windows)', () => {
  const ps1 = fileURLToPath(new URL('../../../../tools/win-windows.ps1', import.meta.url));
  const consoleClasses = new Set(['ConsoleWindowClass', 'CASCADIA_HOSTING_WINDOW_CLASS', 'PseudoConsoleWindow']);
  const snapshot = (): Array<{ hwnd: string; class: string }> =>
    JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1, '-Snapshot'], { encoding: 'utf8', windowsHide: true }));

  it.skipIf(process.platform !== 'win32')('detached start with a hidden window shows no console window while the wrapper and the provider run', async () => {
    const before = new Set(snapshot().map((w) => w.hwnd));
    const run = await reserve('[sleep=3000] hi');
    const started = await sessions.start({ commandId: 's', runId: run.id });
    expect(started.run.status).toBe('running');
    const seen = new Set<string>();
    for (let i = 0; i < 4; i++) {
      for (const w of snapshot()) if (!before.has(w.hwnd) && consoleClasses.has(w.class)) seen.add(`${w.class}:${w.hwnd}`);
      await sleep(500);
    }
    await until(run.id, finished);
    expect([...seen]).toEqual([]);
  });
});
