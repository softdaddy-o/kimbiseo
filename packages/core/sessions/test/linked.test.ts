import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ACTIVE_RUN_STATUSES, LinkError, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { CommandSpec, ContractClient, MachineLink, Provider, ProviderLookup, RunSpec, RunView, Storage } from '@kimbiseo/contracts';
import { sessionsContract } from '@kimbiseo/contracts';
import { client, createFakeLink, createInprocTransport, createTestStorage, loadFakeProvider, removeDirPatiently } from '@kimbiseo/sdk/testing';
import type { FakeLinkWorld } from '@kimbiseo/sdk/testing';
import { createSessions } from '@kimbiseo/sessions';
import type { WorkerCredentials } from '@kimbiseo/sessions';

// Unit level: a run on a linked machine, through the scripted link (run folders in memory). No process is started and no socket opened.

const dirs: string[] = [];
const storages: Storage[] = [];
afterEach(async () => {
  for (const s of storages.splice(0)) await s.close();
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

type Link = MachineLink & { world: FakeLinkWorld };

async function setup(o: { wrap?: (link: Link, sessions: () => ContractClient<typeof sessionsContract>) => MachineLink; noLink?: boolean; workerCredentials?: WorkerCredentials; notRemote?: boolean; runFiles?: CommandSpec['runFiles']; noBundle?: boolean; machineExecutable?: (machine: string, provider: string) => string | undefined; workspaceNotRemote?: boolean; sessionsOpts?: Record<string, unknown>; workspaceFinalize?: () => Promise<{ kept: boolean }>; workspaceVerify?: () => Promise<string[]> } = {}) {
  const storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
  storages.push(storage);
  const dir = mkdtempSync(join(tmpdir(), 'kb-linked-'));
  dirs.push(dir);
  const fakeProvider = await loadFakeProvider({ id: 'p1' });
  // The fake provider builds no paths of its own: it is declared remote here, and records the spec it was asked to build a command for.
  const specs: RunSpec[] = [];
  const opened: Array<{ plugin: string; options: Record<string, unknown>; machine: string | null }> = [];
  const provider: Provider = {
    ...fakeProvider,
    capabilities: { ...fakeProvider.capabilities, remote: !o.notRemote },
    command: (spec) => {
      specs.push(spec);
      const c = fakeProvider.command(spec);
      return o.runFiles ? { ...c, runFiles: o.runFiles } : c;
    },
  };
  const bundleFile = join(dir, 'wrapper-bundle.js');
  writeFileSync(bundleFile, '// the wrapper bundle');
  const providers: ProviderLookup = { get: (id) => (id === 'p1' ? provider : undefined), list: () => [{ id: 'p1', capabilities: provider.capabilities }] };
  const fake = await createFakeLink();
  let sessions: ContractClient<typeof sessionsContract>;
  const link = o.wrap ? o.wrap(fake, () => sessions) : fake;
  const mod = await createSessions({
    storage: storage.namespace('sessions'),
    providers,
    runRoot: join(dir, 'runs'),
    receiptTimeoutMs: 50,
    wrapperBundlePath: o.noBundle ? join(dir, 'absent.js') : bundleFile,
    // A linked run always has a workspace on its machine; this one is a folder on the target and touches nothing here.
    workspaces: {
      open: async (id, options, machine) => {
        opened.push({ plugin: id, options, machine: machine?.id ?? null });
        if (!machine || o.workspaceNotRemote) return undefined;
        return { prepare: async () => ({ cwd: `/target/work/${id}`, ref: { dir: `/target/work/${id}` }, env: { GIT_CEILING_DIRECTORIES: '/target/work' } }), finalize: o.workspaceFinalize ?? (async () => ({ kept: true })), classify: async () => [], ...(o.workspaceVerify ? { verify: o.workspaceVerify } : {}) };
      },
    },
    ...(o.machineExecutable ? { machineExecutable: o.machineExecutable } : {}),
    links: { get: (m) => (m === 'build-2' && !o.noLink ? link : undefined) },
    ...(o.sessionsOpts ?? {}),
    ...(o.workerCredentials ? { workerCredentials: o.workerCredentials } : {}),
    // The local machine has no link here: nothing in these tests starts a local run.
  });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(sessionsContract, mod.handlers);
  sessions = client(sessionsContract, t);
  let n = 0;
  const reserve = async (over: { machine?: string | null; taskId?: string | null; runKey?: string; workspace?: { plugin: string; options: Record<string, unknown>; project: string | null } | null; kind?: 'work' | 'judgment' } = {}) => {
    n++;
    return sessions.reserveRun({
      commandId: `c${n}`,
      runKey: over.runKey ?? `task${n}:1:0`,
      taskId: over.taskId === undefined ? String(n) : over.taskId,
      taskRev: 1,
      provider: 'p1',
      model: 'test-model',
      profile: 'worker-small',
      attempt: 1,
      machine: over.machine === undefined ? 'build-2' : over.machine,
      ...(over.workspace !== undefined ? { workspace: over.workspace } : {}),
      ...(over.kind ? { kind: over.kind } : {}),
      spec: { prompt: 'hi', cwd: '/target/work', model: 'test-model', profile: 'worker-small', guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] }, timeoutSec: 30, runId: 'x' },
    });
  };
  const start = (runId: string) => sessions.start({ commandId: `s-${runId}`, runId });
  return { sessions, reserve, start, world: fake.world, link: fake, dir, specs, opened, sstorage: storage.namespace('sessions'), mod };
}

const folder = (id: string) => `runs/${id}`;

describe('reserveRun on a linked machine', () => {
  it('stores the machine on the run once; a local run has no machine, no step and no pending cancel', async () => {
    const { reserve } = await setup();
    const a = await reserve();
    expect(a.run).toMatchObject({ status: 'reserved', machine: 'build-2', step: null, pendingCancel: false });
    const b = await reserve({ machine: null });
    expect(b.run).toMatchObject({ machine: null, step: null, pendingCancel: false });
  });

  it('refuses a second run for a task that has a live run on any machine, and does not remember the refusal under its command id', async () => {
    const { sessions, reserve } = await setup();
    const first = await reserve({ taskId: '7', runKey: '7:1:0' });
    expect(first.created).toBe(true);
    expect(first.refused).toBeUndefined();
    const second = await reserve({ taskId: '7', runKey: '7:1:1', machine: null });
    expect(second).toMatchObject({ created: false, refused: 'task-has-live-run' });
    expect(second.run.id).toBe(first.run.id);
    expect((await sessions.byTask({ taskId: '7' })).length).toBe(1);
    // The same runKey is the same run, not a refusal.
    const again = await reserve({ taskId: '7', runKey: '7:1:0' });
    expect(again).toMatchObject({ created: false });
    expect(again.refused).toBeUndefined();
    // Once the live run is over, the task can have another.
    await sessions.cancel({ commandId: 'x', runId: first.run.id, reason: 'test' });
    const third = await reserve({ taskId: '7', runKey: '7:1:1' });
    expect(third).toMatchObject({ created: true });
    expect(third.refused).toBeUndefined();
  });

  it('a run that is `unknown` is live: it blocks a second run of its task', async () => {
    const { sessions, reserve, start, world } = await setup();
    const { run } = await reserve({ taskId: '9', runKey: '9:1:0' });
    world.failNext.push({ op: 'spawnDetached', kind: 'unreachable' });
    const started = await start(run.id);
    expect(started.run.status).toBe('unknown');
    expect(ACTIVE_RUN_STATUSES).toContain('unknown');
    const second = await reserve({ taskId: '9', runKey: '9:1:1' });
    expect(second).toMatchObject({ created: false, refused: 'task-has-live-run' });
    expect((await sessions.active({})).map((r) => r.id)).toContain(run.id);
  });

  it('does not check a run without a task (a judgment run)', async () => {
    const { reserve } = await setup();
    const a = await reserve({ taskId: null, runKey: 'j:1', kind: 'judgment', machine: null });
    const b = await reserve({ taskId: null, runKey: 'j:2', kind: 'judgment', machine: null });
    expect([a.created, b.created]).toEqual([true, true]);
  });
});

describe('start on a linked machine', () => {
  it('stages spec.json, starts the process and answers ok with the run awaiting its receipt, without a credential', async () => {
    const issued: string[] = [];
    const workerCredentials: WorkerCredentials = { issue: async (id) => (issued.push(id), 'tok'), revoke: async () => {} };
    const { reserve, start, world } = await setup({ workerCredentials });
    const { run } = await reserve();
    const r = await start(run.id);
    expect(r.ok).toBe(true);
    expect(r.run).toMatchObject({ status: 'launching', step: 'awaiting-receipt', machine: 'build-2' });
    expect(r.run.pid).toBeGreaterThan(0);
    expect(r.run.bornAt).not.toBeNull();
    const spec = JSON.parse(world.files.get(`${folder(run.id)}/spec.json`) as string) as Record<string, unknown>;
    expect(spec).toMatchObject({ cwd: '/target/work/workspace-none', timeoutSec: 30 });
    expect((spec.env as Record<string, string>).KIM_RUN_ID).toBe(run.id);
    expect(world.calls.map((c) => c.op)).toEqual(['probe', 'put', 'put', 'spawnDetached']);
    expect(world.files.has(`${folder(run.id)}/bundle/wrapper.cjs`)).toBe(true);
    expect(spec.resolveFile).toBe(true);
    // A remote run never calls the server: it gets no run credential.
    expect(issued).toEqual([]);
    // A second start is the same answer and starts nothing.
    const again = await start(run.id);
    expect(again.ok).toBe(true);
    expect(world.calls.filter((c) => c.op === 'spawnDetached')).toHaveLength(1);
  });

  it.each(['unreachable', 'failed'] as const)('a put that fails (%s) starts no process: the run is lost with start-failed', async (kind) => {
    const { sessions, reserve, start, world } = await setup();
    const { run } = await reserve();
    world.failNext.push({ op: 'put', kind });
    const r = await start(run.id);
    expect(r.ok).toBe(false);
    expect(r.run.status).toBe('lost');
    // The leftover folder is asked to be removed (a failure of that is only logged; machine-transport.md, 5).
    expect(world.calls.map((c) => c.op)).toEqual(['probe', 'put', 'removeRun']);
    const out = await sessions.traceOutbox({ afterSeq: 0, limit: 50 });
    expect(out.find((e) => e.name === 'sessions.run.lost')).toMatchObject({ reason: 'start-failed', error: { class: 'start-failed' } });
  });

  it('a cancel marker found by the launch ends the run cancelled', async () => {
    const { reserve, start, world } = await setup();
    const { run } = await reserve();
    world.files.set(`${folder(run.id)}/cancel`, 'stop');
    const r = await start(run.id);
    expect(r.ok).toBe(false);
    expect(r.run.status).toBe('cancelled');
  });

  it.each([
    ['unreachable', { kind: 'unreachable' as const }],
    ['failed', { kind: 'failed' as const }],
    ['failed with the lock held by another launch', { kind: 'failed' as const, code: 'lock-held' as const }],
    ['failed in the script', { kind: 'failed' as const, code: 'script-error' as const }],
  ])('a spawn that is %s leaves the run `unknown` in step spawning, never lost: a process may exist', async (_name, f) => {
    const { reserve, start, world } = await setup();
    const { run } = await reserve();
    world.failNext.push({ op: 'spawnDetached', ...f });
    const r = await start(run.id);
    expect(r.ok).toBe(true);
    expect(r.run).toMatchObject({ status: 'unknown', step: 'spawning', endedAt: null });
  });

  it('an earlier launch left creating (no pid) is `unknown`, not a started run', async () => {
    const { reserve, start, world } = await setup();
    const { run } = await reserve();
    world.files.set(`${folder(run.id)}/launch.json`, JSON.stringify({ formatVersion: 1, state: 'creating', attemptAt: new Date().toISOString() }));
    const r = await start(run.id);
    expect(r.ok).toBe(true);
    expect(r.run).toMatchObject({ status: 'unknown', step: 'spawning', pid: null });
  });

  it('an earlier launch that was created answers with its identity and starts nothing again', async () => {
    const { reserve, start, world } = await setup();
    const { run } = await reserve();
    world.files.set(`${folder(run.id)}/launch.json`, JSON.stringify({ formatVersion: 1, state: 'created', attemptAt: new Date().toISOString(), pid: 4321, bornAt: new Date().toISOString() }));
    const r = await start(run.id);
    expect(r.run).toMatchObject({ status: 'launching', step: 'awaiting-receipt', pid: 4321 });
    expect([...world.processes.keys()]).toEqual([]);
  });

  it('a workspace plugin that cannot work through a link is not used: the run is lost before anything is staged', async () => {
    const { sessions, reserve, start, world } = await setup({ workspaceNotRemote: true });
    const { run } = await reserve({ workspace: { plugin: 'workspace-p4', options: {}, project: 'p' } });
    const r = await start(run.id);
    expect(r.ok).toBe(false);
    expect(r.run.status).toBe('lost');
    expect(world.calls.map((c) => c.op)).toEqual(['probe']);
    expect((await sessions.traceOutbox({ afterSeq: 0, limit: 50 })).find((e) => e.name === 'sessions.run.lost')).toMatchObject({ reason: 'workspace-not-remote' });
  });

  it('a machine with no link is not a place to start: the run is lost', async () => {
    const { reserve, start } = await setup({ noLink: true });
    const { run } = await reserve();
    const r = await start(run.id);
    expect(r.ok).toBe(false);
    expect(r.run.status).toBe('lost');
  });

  it('a cancel that arrives while the files are going over cancels the run when staging ends and removes the folder', async () => {
    let cancelled = false;
    const { sessions, reserve, start, world } = await setup({
      wrap: (fake, sessions) => ({
        ...fake,
        async put(files: string[], rel: string) {
          // The call comes in while this one is in flight: the run is `launching` by now, so the cancel is only recorded (its own marker goes through here too).
          if (!cancelled) {
            cancelled = true;
            await sessions().cancel({ commandId: 'c-mid', runId: rel.split('/')[1] as string, reason: 'owner' });
          }
          return fake.put(files, rel);
        },
      }),
    });
    const { run } = await reserve();
    const r = await start(run.id);
    expect(r.ok).toBe(false);
    expect(r.run.status).toBe('cancelled');
    expect(world.calls.map((c) => c.op)).toEqual(['probe', 'put', 'put', 'put', 'removeRun']);
    expect([...world.files.keys()].filter((k) => k.startsWith(`${folder(run.id)}/`))).toEqual([]);
    expect(world.processes.size).toBe(0);
    expect((await sessions.get({ runId: run.id }))?.status).toBe('cancelled');
  });
});

describe('the command of a run on a linked machine (machine-transport.md, 3)', () => {
  it('is built for the target the probe reports, and the run folder there', async () => {
    const { reserve, start, specs, world } = await setup();
    world.probe = { os: 'linux', home: '/srv/t', tmp: '/srv/t/tmp', node: { path: '/opt/node/bin/node', version: 'v22.0.0' }, workRoot: '/srv/t/.kimbiseo-runs/' } as never;
    const { run } = await reserve();
    await start(run.id);
    expect(specs).toHaveLength(1);
    expect(specs[0]?.target).toEqual({ os: 'linux', home: '/srv/t', tmp: '/srv/t/tmp', nodePath: '/opt/node/bin/node', runDir: `/srv/t/.kimbiseo-runs/runs/${run.id}` });
  });

  it('stages the run files the provider named into the bundle folder, next to the wrapper', async () => {
    const dirs0: string[] = [];
    const src = mkdtempSync(join(tmpdir(), 'kb-runfile-'));
    dirs0.push(src);
    const file = join(src, 'hook.js');
    writeFileSync(file, '// hook');
    const { reserve, start, world } = await setup({ runFiles: [{ source: file, name: 'guard-main.cjs' }] });
    const { run } = await reserve();
    const r = await start(run.id);
    expect(r.ok).toBe(true);
    expect(world.files.get(`${folder(run.id)}/bundle/guard-main.cjs`)).toBe('// hook');
    expect(world.files.get(`${folder(run.id)}/bundle/wrapper.cjs`)).toBe('// the wrapper bundle');
    for (const d of dirs0) await removeDirPatiently(d);
  });

  it('refuses a run file whose name is a path, and a missing wrapper bundle, before anything is put', async () => {
    const a = await setup({ runFiles: [{ source: 'x', name: '../escape.js' }] });
    const ra = await a.reserve();
    const sa = await a.start(ra.run.id);
    expect(sa.ok).toBe(false);
    expect(sa.run.status).toBe('lost');
    expect(a.world.calls.map((c) => c.op)).toEqual(['probe']);
    const b = await setup({ noBundle: true });
    const rb = await b.reserve();
    const sb = await b.start(rb.run.id);
    expect(sb.ok).toBe(false);
    expect(sb.reason).toMatch(/wrapper bundle is missing/);
    expect(sb.run.status).toBe('lost');
    expect((await b.sessions.traceOutbox({ afterSeq: 0, limit: 50 })).find((e) => e.name === 'sessions.run.lost')).toMatchObject({ reason: 'bundle-missing' });
    expect(b.world.calls.map((c) => c.op)).toEqual(['probe']);
  });

  it.each([
    ['a provider that is not remote', { notRemote: true }, undefined, 'provider-not-remote'],
    ['a machine that does not answer the probe', {}, { reachable: false }, 'machine-unreachable'],
    ['a machine with no node', {}, { node: null }, 'no-node-on-target'],
    ['a machine that cannot start a detached process', {}, { canSpawnDetached: false }, 'machine-unfit'],
    ['a machine whose work folder is not an absolute path', {}, { workRoot: 'relative/runs' }, 'machine-unfit'],
  ] as const)('%s: the run is lost before anything is staged', async (_n, opts, probe, reason) => {
    const { sessions, reserve, start, world } = await setup(opts);
    if (probe) world.probe = probe as never;
    const { run } = await reserve();
    const r = await start(run.id);
    expect(r.ok).toBe(false);
    expect(r.run.status).toBe('lost');
    expect(world.calls.filter((c) => c.op !== 'probe')).toEqual([]);
    expect((await sessions.traceOutbox({ afterSeq: 0, limit: 50 })).find((e) => e.name === 'sessions.run.lost')).toMatchObject({ reason });
  });
});

describe('the workspace of a run on a linked machine (machine-transport.md, 2)', () => {
  it('opens the mapped plugin for the machine, and the run starts in the folder it prepared there, not in a server path', async () => {
    const { reserve, start, specs, opened, world } = await setup();
    const { run } = await reserve({ workspace: { plugin: 'workspace-git-worktree', options: { repo: '/srv/repo' }, project: 'p1' } });
    const r = await start(run.id);
    expect(r.ok).toBe(true);
    expect(opened).toEqual([{ plugin: 'workspace-git-worktree', options: { repo: '/srv/repo' }, machine: 'build-2' }]);
    expect(specs[0]?.cwd).toBe('/target/work/workspace-git-worktree');
    const spec = JSON.parse(world.files.get(`${folder(run.id)}/spec.json`) as string) as { cwd: string; env: Record<string, string> };
    expect(spec.cwd).toBe('/target/work/workspace-git-worktree');
    expect(spec.env.GIT_CEILING_DIRECTORIES).toBe('/target/work');
  });

  it('a run without a mapping uses workspace-none on the machine: its cwd is never the server folder the run was reserved with', async () => {
    const { reserve, start, specs, opened } = await setup();
    const { run } = await reserve();
    expect((await start(run.id)).ok).toBe(true);
    expect(opened).toEqual([{ plugin: 'workspace-none', options: {}, machine: 'build-2' }]);
    expect(specs[0]?.cwd).toBe('/target/work/workspace-none');
  });

  it('the provider is refused and the workspace is never prepared when the machine cannot take the run', async () => {
    const { reserve, start, opened } = await setup({ notRemote: true });
    const { run } = await reserve();
    expect((await start(run.id)).ok).toBe(false);
    expect(opened).toEqual([]);
  });

  it('a local run is opened without a machine, as before', async () => {
    const { reserve, opened } = await setup();
    await reserve({ machine: null });
    expect(opened).toEqual([]);
  });

  it('uses the provider executable the machine entry names, and the provider own name otherwise', async () => {
    const a = await setup({ machineExecutable: (m, p) => (m === 'build-2' && p === 'p1' ? '/opt/tools/agent' : undefined) });
    const ra = await a.reserve();
    await a.start(ra.run.id);
    expect((JSON.parse(a.world.files.get(`${folder(ra.run.id)}/spec.json`) as string) as { file: string }).file).toBe('/opt/tools/agent');
    const b = await setup();
    const rb = await b.reserve();
    await b.start(rb.run.id);
    expect((JSON.parse(b.world.files.get(`${folder(rb.run.id)}/spec.json`) as string) as { file: string }).file).not.toBe('/opt/tools/agent');
  });
});

describe('cancel and refresh of a run on a linked machine', () => {
  it('a reserved run is cancelled at once (nothing exists on the machine)', async () => {
    const { sessions, reserve, world } = await setup();
    const { run } = await reserve();
    const r = await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'test' });
    expect(r.run?.status).toBe('cancelled');
    expect(world.calls).toEqual([]);
  });

  it('a started run is not cancelled: pendingCancel is set and the marker is put; stopping comes from a status call that sees it gone', async () => {
    const { sessions, reserve, start, world } = await setup();
    const { run } = await reserve();
    await start(run.id);
    const r = await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'task-held' });
    expect(r.run).toMatchObject({ status: 'launching', pendingCancel: true });
    expect(world.files.get(`${folder(run.id)}/cancel`)).toBe('task-held');
    // Asked again: the same state, one trace event.
    await sessions.cancel({ commandId: 'x2', runId: run.id, reason: 'task-held' });
    const out = await sessions.traceOutbox({ afterSeq: 0, limit: 100 });
    expect(out.filter((e) => e.name === 'sessions.run.cancel-requested')).toHaveLength(1);
    expect(world.processes.size).toBe(1);
    expect([...world.processes.values()][0]?.alive).toBe(false); // the scripted process of a short command has ended by itself, and nothing was stopped
  });

  it('a cancel of an `unknown` run sets pendingCancel and leaves the status, even when the machine cannot be reached', async () => {
    const { sessions, reserve, start, world } = await setup();
    const { run } = await reserve();
    world.failNext.push({ op: 'spawnDetached', kind: 'unreachable' });
    await start(run.id);
    world.reachable = false;
    const r = await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'task-held' });
    expect(r.run).toMatchObject({ status: 'unknown', step: 'spawning', pendingCancel: true });
    expect(world.files.has(`${folder(run.id)}/cancel`)).toBe(false);
  });

  it('refresh leaves a run on a linked machine as it is: this machine\'s files and processes say nothing about it', async () => {
    const { sessions, reserve, start, world } = await setup();
    const { run } = await reserve();
    const started = await start(run.id);
    world.processes.get(started.run.pid as number)!.alive = true;
    await new Promise((r) => setTimeout(r, 120)); // past the receipt timeout
    const { run: after } = await sessions.refresh({ runId: run.id });
    expect(after).toMatchObject({ status: 'launching', step: 'awaiting-receipt' });
  });
});

describe('the run view', () => {
  it('a run on a linked machine is listed by byTask and active with its machine and step', async () => {
    const { sessions, reserve, start } = await setup();
    const { run } = await reserve({ taskId: '11', runKey: '11:1:0' });
    await start(run.id);
    expect((await sessions.byTask({ taskId: '11' }))[0]).toMatchObject({ machine: 'build-2', step: 'awaiting-receipt' });
    expect((await sessions.active({})).map((r: RunView) => r.id)).toEqual([run.id]);
  });
});

describe('the status poll of a run on a linked machine (machine-transport.md, 4.5 and 5)', () => {
  const POLL = { sessionsOpts: { linkPollMs: 0, linkReceiptTimeoutMs: 60_000, cancelGraceMs: 0 } };
  const put = (world: FakeLinkWorld, id: string, name: string, body: string) => world.files.set(`${folder(id)}/${name}`, body);
  const resultLine = JSON.stringify({ type: 'result', result: 'all done', model: 'test-model', usage: { input_tokens: 3, output_tokens: 4 } });
  const exitDoc = (over: Record<string, unknown> = {}) => JSON.stringify({ formatVersion: 1, code: 0, signal: null, endedAt: new Date().toISOString(), timedOut: false, ...over });
  const receiptDoc = (pid: number) => JSON.stringify({ formatVersion: 1, wrapperPid: pid, wrapperBornAt: new Date().toISOString(), childPid: null, childBornAt: null });

  async function started(o: Parameters<typeof setup>[0] = {}) {
    const ctx = await setup({ ...POLL, ...o });
    const { run } = await ctx.reserve();
    const r = await ctx.start(run.id);
    expect(r.run.step).toBe('awaiting-receipt');
    const pid = r.run.pid as number;
    ctx.world.processes.get(pid)!.alive = true;
    return { ...ctx, runId: run.id, pid };
  }

  it('a receipt moves the run to running, with the identity of the receipt and the age of the heartbeat', async () => {
    const { sessions, runId, pid, world } = await started();
    put(world, runId, 'receipt.json', receiptDoc(pid));
    put(world, runId, 'heartbeat', String(Date.now() - 5000));
    const { run } = await sessions.refresh({ runId });
    expect(run).toMatchObject({ status: 'running', step: null, pid, linkState: 'reachable' });
    expect(run?.lastSeenAt).not.toBeNull();
    expect(run?.heartbeatAt).not.toBeNull();
    const out = await sessions.traceOutbox({ afterSeq: 0, limit: 100 });
    expect(out.find((e) => e.name === 'sessions.run.started')).toMatchObject({ reason: 'receipt' });
  });

  it('one status call serves every run of the machine for one poll, and a refresh inside the poll time reads the last answer', async () => {
    const ctx = await setup({ sessionsOpts: { linkPollMs: 60_000 } });
    const a = await ctx.reserve();
    const b = await ctx.reserve();
    await ctx.start(a.run.id);
    await ctx.start(b.run.id);
    await ctx.sessions.refresh({ runId: a.run.id });
    await ctx.sessions.refresh({ runId: b.run.id });
    await ctx.sessions.refresh({ runId: a.run.id });
    expect(ctx.world.calls.filter((c) => c.op === 'status')).toHaveLength(1);
    expect(ctx.world.calls.find((c) => c.op === 'status')?.target).toContain(a.run.id);
    expect(ctx.world.calls.find((c) => c.op === 'status')?.target).toContain(b.run.id);
  });

  it('a machine that does not answer makes the run unknown, never lost; when it answers again the run returns to its state', async () => {
    const { sessions, runId, pid, world } = await started();
    put(world, runId, 'receipt.json', receiptDoc(pid));
    expect((await sessions.refresh({ runId })).run?.status).toBe('running');
    world.reachable = false;
    const gone = (await sessions.refresh({ runId })).run;
    expect(gone).toMatchObject({ status: 'unknown', linkState: 'unreachable' });
    // Still unknown, still not lost, however often it is asked.
    expect((await sessions.refresh({ runId })).run?.status).toBe('unknown');
    world.reachable = true;
    expect((await sessions.refresh({ runId })).run).toMatchObject({ status: 'running', linkState: 'reachable' });
  });

  it('a finished run: the exit file is collected into the mirror, the outcome applied as for a local run, and the folder on the machine removed', async () => {
    const { sessions, runId, pid, world } = await started();
    put(world, runId, 'receipt.json', receiptDoc(pid));
    put(world, runId, 'stdout.jsonl', `${resultLine}\n`);
    put(world, runId, 'exit.json', exitDoc());
    world.processes.get(pid)!.alive = false;
    const { run } = await sessions.refresh({ runId });
    expect(run).toMatchObject({ status: 'ended', outcome: 'result', machine: 'build-2' });
    expect((run?.result as { summary?: string }).summary).toBe('all done');
    expect(world.calls.filter((c) => c.op === 'get').length).toBeGreaterThan(0);
    expect(world.files.has(`${folder(runId)}/exit.json`)).toBe(false);
  });

  it('collecting that cannot be done keeps the run held at the step, and the next poll completes it', async () => {
    const { sessions, runId, pid, world } = await started();
    put(world, runId, 'receipt.json', receiptDoc(pid));
    put(world, runId, 'stdout.jsonl', `${resultLine}\n`);
    put(world, runId, 'exit.json', exitDoc());
    world.failNext.push({ op: 'get', kind: 'unreachable' });
    const held = (await sessions.refresh({ runId })).run;
    expect(held).toMatchObject({ status: 'running', step: 'collecting' });
    const done = (await sessions.refresh({ runId })).run;
    expect(done?.status).toBe('ended');
  });

  it('an unreachable machine while the workspace is verified is not a violation: the run is held at finalizing and finished at the next poll', async () => {
    let calls = 0;
    const { sessions, runId, pid, world } = await started({
      workspaceVerify: async () => {
        if (calls++ === 0) throw new LinkError('unreachable', 'cannot connect');
        return [];
      },
    });
    // The record of the workspace that the start wrote (a plugin with a verify step).
    put(world, runId, 'receipt.json', receiptDoc(pid));
    put(world, runId, 'stdout.jsonl', `${resultLine}\n`);
    put(world, runId, 'exit.json', exitDoc());
    const first = (await sessions.refresh({ runId })).run;
    expect(first).toMatchObject({ status: 'running', step: 'finalizing' });
    const second = (await sessions.refresh({ runId })).run;
    expect(second).toMatchObject({ status: 'ended', outcome: 'result' });
  });

  it('a workspace finalize that fails when the run ends is made again at a later poll, then the folder is removed', async () => {
    let n = 0;
    const ctx = await started({
      workspaceFinalize: async () => {
        if (n++ === 0) throw new LinkError('unreachable', 'gone');
        return { kept: true };
      },
    });
    const { sessions, runId, pid, world } = ctx;
    put(world, runId, 'receipt.json', receiptDoc(pid));
    put(world, runId, 'stdout.jsonl', `${resultLine}\n`);
    put(world, runId, 'exit.json', exitDoc());
    expect((await sessions.refresh({ runId })).run?.status).toBe('ended');
    expect(world.calls.filter((c) => c.op === 'removeRun')).toHaveLength(0);
    // A poll that finds the machine asks again (a poll needs a live run to ask about, so another run is started on it).
    const other = await ctx.reserve();
    const otherStarted = await ctx.start(other.run.id);
    world.processes.get(otherStarted.run.pid as number)!.alive = true;
    await sessions.refresh({ runId: other.run.id });
    expect(n).toBe(2);
    expect(world.calls.filter((c) => c.op === 'removeRun').map((c) => c.target)).toContain(runId);
  });

  it('both processes dead with no exit file: what the output holds decides; without a finished answer the run is lost', async () => {
    const a = await started();
    put(a.world, a.runId, 'receipt.json', receiptDoc(a.pid));
    await a.sessions.refresh({ runId: a.runId });
    a.world.processes.get(a.pid)!.alive = false;
    expect((await a.sessions.refresh({ runId: a.runId })).run).toMatchObject({ status: 'lost' });
    const b = await started();
    put(b.world, b.runId, 'receipt.json', receiptDoc(b.pid));
    put(b.world, b.runId, 'stdout.jsonl', `${resultLine}\n`);
    await b.sessions.refresh({ runId: b.runId });
    b.world.processes.get(b.pid)!.alive = false;
    expect((await b.sessions.refresh({ runId: b.runId })).run).toMatchObject({ status: 'ended', outcome: 'result' });
  });

  it('a launch that left no launch file is repeated once, then the cancel marker is put, and the marker makes the run cancelled', async () => {
    const { sessions, runId, world } = await started();
    const gone = () => world.files.delete(`${folder(runId)}/launch.json`);
    gone();
    await sessions.refresh({ runId });
    expect(world.calls.filter((c) => c.op === 'spawnDetached')).toHaveLength(2);
    gone();
    await sessions.refresh({ runId });
    expect(world.files.has(`${folder(runId)}/cancel`)).toBe(true);
    expect((await sessions.refresh({ runId })).run?.status).toBe('cancelled');
  });

  it('a cancel is completed by the poll: marker put, stop after the grace time, cancelled only when the process is seen gone', async () => {
    const { sessions, runId, pid, world } = await started();
    put(world, runId, 'receipt.json', receiptDoc(pid));
    await sessions.refresh({ runId });
    const asked = await sessions.cancel({ commandId: 'c', runId, reason: 'stop it' });
    expect(asked.run).toMatchObject({ status: 'running', pendingCancel: true });
    expect(world.files.has(`${folder(runId)}/cancel`)).toBe(true);
    // The process is still alive at this poll: stop is called (grace 0), and the run stays running with the cancel pending.
    const during = (await sessions.refresh({ runId })).run;
    expect(world.calls.some((c) => c.op === 'stop')).toBe(true);
    expect(during?.status === 'running' || during?.status === 'cancelled').toBe(true);
    const after = (await sessions.refresh({ runId })).run;
    expect(after?.status).toBe('cancelled');
  });

  it('a run that is not reachable at cancel time stays pending: nothing is called cancelled that could not be seen', async () => {
    const { sessions, runId, pid, world } = await started();
    put(world, runId, 'receipt.json', receiptDoc(pid));
    await sessions.refresh({ runId });
    await sessions.cancel({ commandId: 'c', runId, reason: 'x' });
    world.reachable = false;
    const r = (await sessions.refresh({ runId })).run;
    expect(r).toMatchObject({ status: 'unknown', pendingCancel: true });
  });

  it('a run found mid-staging by a server that restarted is staged again once from the mirror, then lost', async () => {
    const ctx = await setup({ ...POLL });
    const { run } = await ctx.reserve();
    await ctx.start(run.id);
    const asStaging = () => ctx.sstorage.transaction((tx) => tx.update('runs', run.id, { status: 'launching', step: 'staging', pid: null }, {}));
    await asStaging();
    ctx.world.files.delete(`${folder(run.id)}/spec.json`);
    const after = (await ctx.sessions.refresh({ runId: run.id })).run;
    expect(ctx.world.files.has(`${folder(run.id)}/spec.json`)).toBe(true);
    expect(after?.status).toBe('launching');
    await asStaging();
    expect((await ctx.sessions.refresh({ runId: run.id })).run?.status).toBe('lost');
  });

  const SLOW = { sessionsOpts: { linkPollMs: 60_000, linkReceiptTimeoutMs: 60_000, cancelGraceMs: 0 } };

  it('one status answer is applied once: refreshes inside the poll time do not repeat a launch or put a cancel marker on a run just launched', async () => {
    const { sessions, runId, world } = await started(SLOW);
    world.files.delete(`${folder(runId)}/launch.json`);
    for (let i = 0; i < 3; i++) await sessions.refresh({ runId });
    // One repeat of the launch (the first answer), and nothing more from the two cached reads.
    expect(world.calls.filter((c) => c.op === 'spawnDetached')).toHaveLength(2);
    expect(world.files.has(`${folder(runId)}/cancel`)).toBe(false);
    expect(world.calls.some((c) => c.op === 'removeRun')).toBe(false);
    expect((await sessions.get({ runId }))?.status).toBe('launching');
    expect(world.calls.filter((c) => c.op === 'status')).toHaveLength(1);
  });

  it('a restage after a restart is done once per answer, and a staging run is not judged by a cached answer', async () => {
    const ctx = await setup({ ...POLL, ...SLOW });
    const { run } = await ctx.reserve();
    await ctx.start(run.id);
    await ctx.sstorage.transaction((tx) => tx.update('runs', run.id, { status: 'launching', step: 'staging', pid: null }, {}));
    await ctx.sessions.refresh({ runId: run.id });
    const puts = ctx.world.calls.filter((c) => c.op === 'put').length;
    await ctx.sessions.refresh({ runId: run.id });
    await ctx.sessions.refresh({ runId: run.id });
    expect(ctx.world.calls.filter((c) => c.op === 'put')).toHaveLength(puts);
    expect((await ctx.sessions.get({ runId: run.id }))?.status).toBe('launching');
  });

  it('a cancel calls stop at most once per poll', async () => {
    const { sessions, runId, pid, world } = await started(SLOW);
    put(world, runId, 'receipt.json', receiptDoc(pid));
    await sessions.refresh({ runId });
    await sessions.cancel({ commandId: 'c', runId, reason: 'x' });
    for (let i = 0; i < 4; i++) await sessions.refresh({ runId });
    expect(world.calls.filter((c) => c.op === 'stop').length).toBeLessThanOrEqual(1);
    expect(world.calls.filter((c) => c.op === 'status')).toHaveLength(1);
  });

  it('a workspace finalize that could not be made is kept on disk and made again by the sweep, also when no run of the machine is live any more', async () => {
    let n = 0;
    const ctx = await started({
      workspaceFinalize: async () => {
        if (n++ === 0) throw new LinkError('unreachable', 'gone');
        return { kept: true };
      },
    });
    const { sessions, runId, pid, world, dir, mod } = ctx;
    put(world, runId, 'receipt.json', receiptDoc(pid));
    put(world, runId, 'stdout.jsonl', `${resultLine}\n`);
    put(world, runId, 'exit.json', exitDoc());
    expect((await sessions.refresh({ runId })).run?.status).toBe('ended');
    const marker = join(dir, 'runs', '.finalize-pending', runId);
    expect(existsSync(marker)).toBe(true);
    // Nothing else is live on the machine, so no poll would ask again: the sweep does.
    await mod.retryPendingFinalize();
    expect(n).toBe(2);
    expect(existsSync(marker)).toBe(false);
    expect(world.calls.filter((c) => c.op === 'removeRun').map((c) => c.target)).toContain(runId);
  });

  it('a workspace finalize in progress is not started again when the poll retry and the sweep reach the same run at once', async () => {
    let n = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const ctx = await started({
      workspaceFinalize: async () => {
        // The first call fails (the machine did not answer); the second one waits for the gate.
        if (n++ === 0) throw new LinkError('unreachable', 'gone');
        await gate;
        return { kept: true };
      },
    });
    const { sessions, runId, pid, world, mod } = ctx;
    put(world, runId, 'receipt.json', receiptDoc(pid));
    put(world, runId, 'stdout.jsonl', `${resultLine}\n`);
    put(world, runId, 'exit.json', exitDoc());
    expect((await sessions.refresh({ runId })).run?.status).toBe('ended');
    expect(n).toBe(1);
    // Both paths reach the pending run while the finalize is blocked.
    // A second run keeps the machine live, so its refresh makes a poll, and the poll asks again for the pending finalize.
    const other = await ctx.reserve();
    const otherStarted = await ctx.start(other.run.id);
    world.processes.get(otherStarted.run.pid as number)!.alive = true;
    const sweep = mod.retryPendingFinalize();
    const poll = sessions.refresh({ runId: other.run.id });
    for (let i = 0; i < 100 && n < 2; i++) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    expect(n).toBe(2);
    release();
    await Promise.all([sweep, poll]);
    await mod.retryPendingFinalize();
    expect(n).toBe(2);
    const out = await sessions.traceOutbox({ afterSeq: 0, limit: 200 });
    expect(out.filter((e) => e.name === 'sessions.workspace.finalized' && e.runId === runId)).toHaveLength(1);
  });

  it('a run at finalizing whose folder is gone from the machine finishes from the local copy', async () => {
    let calls = 0;
    const { sessions, runId, pid, world } = await started({
      workspaceVerify: async () => {
        if (calls++ === 0) throw new LinkError('unreachable', 'cannot connect');
        return [];
      },
    });
    put(world, runId, 'receipt.json', receiptDoc(pid));
    put(world, runId, 'stdout.jsonl', `${resultLine}\n`);
    put(world, runId, 'exit.json', exitDoc());
    expect((await sessions.refresh({ runId })).run).toMatchObject({ status: 'running', step: 'finalizing' });
    for (const k of [...world.files.keys()]) if (k.startsWith(`${folder(runId)}/`)) world.files.delete(k);
    expect((await sessions.refresh({ runId })).run).toMatchObject({ status: 'ended', outcome: 'result' });
  });

  it('a process that is dead before any receipt, with a finished answer in its output, ends the run from the output at once', async () => {
    const { sessions, runId, pid, world } = await started();
    put(world, runId, 'stdout.jsonl', `${resultLine}\n`);
    world.processes.get(pid)!.alive = false;
    expect((await sessions.refresh({ runId })).run).toMatchObject({ status: 'ended', outcome: 'result' });
  });
});
