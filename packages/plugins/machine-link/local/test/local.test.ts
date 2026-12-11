import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LinkError, killTree, newId, pidExists, sleep } from '@kimbiseo/contracts';
import type { MachineLink } from '@kimbiseo/contracts';
import { createTestRegistry, removeDirPatiently, runConformance } from '@kimbiseo/sdk/testing';

// Integration level: the link starts and stops real processes.

const dirs: string[] = [];
const pids: number[] = [];
afterEach(async () => {
  for (const pid of pids.splice(0)) killTree(pid);
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

const folder = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'kb-link-local-'));
  dirs.push(d);
  return d;
};

const registry = createTestRegistry({ plugins: [{ id: 'local', package: '@kimbiseo/link-local' }] });

async function open(workRoot = folder()): Promise<{ link: MachineLink; root: string }> {
  const link = await (await registry).links.open('local', { workRoot });
  if (!link) throw new Error('link-local did not load');
  return { link, root: workRoot };
}

/** A staged run folder (the folder of `runRel`), with a spec.json of the given timeout. */
function staged(link: MachineLink, root: string, timeoutSec = 600): { runId: string; dir: string } {
  const runId = newId();
  const dir = join(root, link.runRel(runId));
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'spec.json'), JSON.stringify({ formatVersion: 1, timeoutSec }));
  return { runId, dir };
}

const LONG = ['-e', 'setInterval(function(){},1000)'];

/** A process the test owns, with the start time the link records for identity. */
function longProcess(): { pid: number; bornAt: string } {
  const child = spawn(process.execPath, LONG, { stdio: 'ignore', windowsHide: true });
  child.unref();
  pids.push(child.pid as number);
  return { pid: child.pid as number, bornAt: new Date().toISOString() };
}

describe('link-local through the registry', () => {
  it('loads as a machine-link plugin and passes the whole conformance suite, with nothing skipped', async () => {
    const r = await registry;
    expect(r.failures).toEqual([]);
    expect(r.list()).toEqual([expect.objectContaining({ id: 'local', slot: 'machine-link', status: 'loaded' })]);
    const results = await runConformance(r, 'local');
    expect(results.length).toBeGreaterThanOrEqual(14);
    expect(results.filter((x) => x.status !== 'pass')).toEqual([]);
  });

  it('refuses a work folder that is not an absolute path', async () => {
    await expect((await registry).links.open('local', { workRoot: 'runs' })).rejects.toThrow(/workRoot/);
    await expect((await registry).links.open('local', {})).rejects.toThrow(/workRoot/);
  });
});

describe('probe', () => {
  it('starts a short detached process and reports the names of its environment, never the values', async () => {
    process.env.KB_PROBE_SECRET_VALUE = 'do-not-report-this-value';
    try {
      const { link } = await open();
      const p = await link.probe({ executables: [process.platform === 'win32' ? 'node' : 'node'] });
      expect(p.reachable).toBe(true);
      expect(p.canSpawnDetached).toBe(true);
      expect(p.workRootWritable).toBe(true);
      expect(p.spawnEnvNames).toContain('KB_PROBE_SECRET_VALUE');
      expect(JSON.stringify(p)).not.toContain('do-not-report-this-value');
      expect(p.node?.path).toBe(process.execPath);
      expect(p.executables.node).toMatch(/node/i);
    } finally {
      delete process.env.KB_PROBE_SECRET_VALUE;
    }
  });
});

describe('spawnDetached', () => {
  it('adds the given variables, drops the unset names and a prefix, and runs in the run folder', async () => {
    process.env.KB_SECRET_ONE = 'a';
    process.env.KB_SECRET_TWO = 'b';
    try {
      const { link, root } = await open();
      const { runId, dir } = staged(link, root);
      const script = 'require("node:fs").writeFileSync("env.json", JSON.stringify({ added: process.env.KB_ADDED, one: process.env.KB_SECRET_ONE ?? null, two: process.env.KB_SECRET_TWO ?? null }))';
      const r = await link.spawnDetached({ runId, file: process.execPath, args: ['-e', script], env: { KB_ADDED: 'yes' }, unsetEnv: ['KB_SECRET_*'] });
      expect(r.state).toBe('created');
      for (let i = 0; i < 100 && !existsSync(join(dir, 'env.json')); i++) await sleep(50);
      expect(JSON.parse(readFileSync(join(dir, 'env.json'), 'utf8'))).toEqual({ added: 'yes', one: null, two: null });
    } finally {
      delete process.env.KB_SECRET_ONE;
      delete process.env.KB_SECRET_TWO;
    }
  });

  it('a program that cannot start leaves no launch record and no lock, so the launch can be asked again', async () => {
    const { link, root } = await open();
    const { runId, dir } = staged(link, root);
    await expect(link.spawnDetached({ runId, file: join(root, 'no-such-program-xyz'), args: [] })).rejects.toMatchObject({ kind: 'failed' });
    expect(existsSync(join(dir, 'launch.json'))).toBe(false);
    expect(existsSync(join(dir, 'wrapper.lock'))).toBe(false);
    const again = await link.spawnDetached({ runId, file: process.execPath, args: ['-e', '0'] });
    expect(again.state).toBe('created');
  });

  it('a fresh lock means a launch is in progress (code lock-held); a stale lock is taken over', async () => {
    const { link, root } = await open();
    const { runId, dir } = staged(link, root);
    writeFileSync(join(dir, 'wrapper.lock'), '');
    const err = await link.spawnDetached({ runId, file: process.execPath, args: ['-e', '0'] }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LinkError);
    expect((err as LinkError).code).toBe('lock-held');
    expect(existsSync(join(dir, 'launch.json'))).toBe(false);
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(join(dir, 'wrapper.lock'), old, old);
    const r = await link.spawnDetached({ runId, file: process.execPath, args: ['-e', '0'] });
    expect(r.state).toBe('created');
    expect(existsSync(join(dir, 'wrapper.lock'))).toBe(false);
  });

  it('an earlier launch left creating answers creating: no pid is known, so nothing is started again', async () => {
    const { link, root } = await open();
    const { runId, dir } = staged(link, root);
    writeFileSync(join(dir, 'launch.json'), JSON.stringify({ formatVersion: 1, state: 'creating', attemptAt: new Date().toISOString() }));
    const r = await link.spawnDetached({ runId, file: process.execPath, args: LONG });
    expect(r.state).toBe('creating');
    expect((await link.status([{ runId }]))[0]!.wrapper).toBeNull();
  });
});

describe('status', () => {
  it('completes a launch left creating from the receipt, and reports the wrapper from its identity', async () => {
    const { link, root } = await open();
    const { runId, dir } = staged(link, root);
    const p = longProcess();
    writeFileSync(join(dir, 'launch.json'), JSON.stringify({ formatVersion: 1, state: 'creating', attemptAt: new Date().toISOString() }));
    writeFileSync(join(dir, 'receipt.json'), JSON.stringify({ runId, wrapperPid: p.pid, wrapperBornAt: p.bornAt, childPid: null }));
    const s = (await link.status([{ runId }]))[0]!;
    expect(s.launch).toMatchObject({ state: 'created', pid: p.pid });
    expect(JSON.parse(readFileSync(join(dir, 'launch.json'), 'utf8'))).toMatchObject({ state: 'created', pid: p.pid });
    expect(s.wrapper).toBe('alive');
    expect(s.proc).toBe('alive');
    expect(s.receipt.present).toBe(true);
    expect(s.verdict).toBeNull();
  });

  it('a launch left creating with no receipt and no process is notStarted only after the receipt timeout', async () => {
    const { link, root } = await open();
    const { runId, dir } = staged(link, root);
    writeFileSync(join(dir, 'launch.json'), JSON.stringify({ formatVersion: 1, state: 'creating', attemptAt: new Date(Date.now() - 200_000).toISOString() }));
    expect((await link.status([{ runId }], { receiptTimeoutSec: 600 }))[0]!.verdict).toBeNull();
    expect((await link.status([{ runId }], { receiptTimeoutSec: 120 }))[0]!.verdict).toBe('notStarted');
    writeFileSync(join(dir, 'exit.json'), JSON.stringify({ code: 1 }));
    expect((await link.status([{ runId }], { receiptTimeoutSec: 120 }))[0]!.verdict).toBeNull();
  });

  it('a dead wrapper with a live child is alive; past the deadline the status ends that child, by identity', async () => {
    const { link, root } = await open();
    const { runId, dir } = staged(link, root, 5);
    const child = longProcess();
    // The wrapper's pid belongs to a process that has ended.
    const gone = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore', windowsHide: true });
    await new Promise<void>((res) => gone.once('exit', () => res()));
    const goneAt = new Date().toISOString();
    writeFileSync(join(dir, 'launch.json'), JSON.stringify({ formatVersion: 1, state: 'created', attemptAt: goneAt, pid: gone.pid, bornAt: goneAt, deadlineAt: new Date(Date.now() + 3_600_000).toISOString() }));
    writeFileSync(join(dir, 'receipt.json'), JSON.stringify({ runId, wrapperPid: gone.pid, wrapperBornAt: goneAt, childPid: child.pid, childBornAt: child.bornAt }));
    const before = (await link.status([{ runId }]))[0]!;
    expect(before.wrapper).toBe('dead');
    expect(before.child).toBe('alive');
    expect(before.proc).toBe('alive');
    // The deadline passes: the orphan is ended.
    writeFileSync(join(dir, 'launch.json'), JSON.stringify({ formatVersion: 1, state: 'created', attemptAt: goneAt, pid: gone.pid, bornAt: goneAt, deadlineAt: new Date(Date.now() - 1000).toISOString() }));
    const after = (await link.status([{ runId }]))[0]!;
    expect(after.child).toBe('dead');
    expect(after.proc).toBe('dead');
    for (let i = 0; i < 60 && pidExists(child.pid); i++) await sleep(50);
    expect(pidExists(child.pid)).toBe(false);
  });

  it('a child whose pid now belongs to another process is not ended', async () => {
    const { link, root } = await open();
    const { runId, dir } = staged(link, root, 1);
    const other = longProcess();
    const old = new Date(Date.now() - 3_600_000).toISOString();
    writeFileSync(join(dir, 'launch.json'), JSON.stringify({ formatVersion: 1, state: 'created', attemptAt: old, pid: 999_999, bornAt: old, deadlineAt: old }));
    // The receipt names the pid of a process that started an hour after the recorded start time: another process, so the identity does not match.
    writeFileSync(join(dir, 'receipt.json'), JSON.stringify({ runId, wrapperPid: 999_999, wrapperBornAt: old, childPid: other.pid, childBornAt: old }));
    const s = (await link.status([{ runId }]))[0]!;
    expect(s.child).toBe('dead');
    expect(pidExists(other.pid)).toBe(true);
  });
});

describe('stop', () => {
  it('ends a live child when the wrapper is gone, and a wrapper that left no identity is found by its run folder', async () => {
    const { link, root } = await open();
    const a = staged(link, root);
    const child = longProcess();
    const gone = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore', windowsHide: true });
    await new Promise<void>((res) => gone.once('exit', () => res()));
    const at = new Date().toISOString();
    writeFileSync(join(a.dir, 'launch.json'), JSON.stringify({ formatVersion: 1, state: 'created', attemptAt: at, pid: gone.pid, bornAt: at, deadlineAt: null }));
    writeFileSync(join(a.dir, 'receipt.json'), JSON.stringify({ runId: a.runId, wrapperPid: gone.pid, wrapperBornAt: at, childPid: child.pid, childBornAt: child.bornAt }));
    expect((await link.stop(a.runId)).stopped).toBe(true);
    for (let i = 0; i < 60 && pidExists(child.pid); i++) await sleep(50);
    expect(pidExists(child.pid)).toBe(false);

    // No launch record: a process that has the run folder on its command line is the wrapper.
    const b = staged(link, root);
    const wrapper = spawn(process.execPath, ['-e', 'setInterval(function(){},1000)', '--', '--run-dir', b.dir], { stdio: 'ignore', windowsHide: true });
    wrapper.unref();
    pids.push(wrapper.pid as number);
    await sleep(300);
    expect((await link.stop(b.runId)).stopped).toBe(true);
    for (let i = 0; i < 60 && pidExists(wrapper.pid as number); i++) await sleep(50);
    expect(pidExists(wrapper.pid as number)).toBe(false);
  });
});

describe('exec of a plugin script (machine-transport.md, 4.2)', () => {
  const script = (body: string) => ({ name: 'test-script', node: `const fs = require('fs'); const v = JSON.parse(fs.readFileSync(process.argv[2], 'utf8')); ${body}` });
  const print = (expr: string) => `process.stdout.write('\\n@@KB-RESULT-BEGIN@@\\n' + JSON.stringify(${expr}) + '\\n@@KB-RESULT-END@@\\n');`;

  it('runs the script with the values, in the work folder, and returns what it printed between the sentinel lines', async () => {
    const { link, root } = await open();
    const r = await link.exec('t.op', { a: 1, text: 'héllo' }, { timeoutSec: 20, script: script(`${print('{ ok: true, got: v, cwd: process.cwd() }')}`) });
    expect(r.exitCode).toBe(0);
    expect(r.timedOut).toBe(false);
    const res = r.result as { ok: boolean; got: unknown; cwd: string };
    expect(res.got).toEqual({ a: 1, text: 'héllo' });
    expect(realpathSync(res.cwd)).toBe(realpathSync(root));
  });

  it('copies the script once under ops by the hash of its text, and removes the values file', async () => {
    const { link, root } = await open();
    const sc = script(`${print('{ ok: true }')}`);
    await link.exec('t.op', {}, { timeoutSec: 20, script: sc });
    await link.exec('t.op', {}, { timeoutSec: 20, script: sc });
    await link.exec('t.op', {}, { timeoutSec: 20, script: script(`${print('{ ok: 2 }')}`) });
    const names = readdirSync(join(root, 'ops'));
    expect(names.filter((n) => n.endsWith('.cjs'))).toHaveLength(2);
    expect(names.filter((n) => n.startsWith('v-'))).toEqual([]);
  });

  it('a script that prints no result, or fails, gives result null and its exit code; it is not an error of the link', async () => {
    const { link } = await open();
    const none = await link.exec('t.op', {}, { timeoutSec: 20, script: script(`console.log('nothing');`) });
    expect(none).toMatchObject({ exitCode: 0, result: null, timedOut: false });
    const bad = await link.exec('t.op', {}, { timeoutSec: 20, script: script(`process.exit(3);`) });
    expect(bad).toMatchObject({ exitCode: 3, result: null });
  });

  it('takes the markers only as whole lines: marker text inside the payload or in other output is not a marker', async () => {
    const { link } = await open();
    const r = await link.exec('t.op', {}, { timeoutSec: 20, script: script(`console.log('noise @@KB-RESULT-BEGIN@@ {"ok":false}'); ${print('{ ok: true, text: "a @@KB-RESULT-END@@ b\\n@@KB-RESULT-END@@ c" }')} console.log('@@KB-RESULT-END@@ trailing');`) });
    expect(r.result).toEqual({ ok: true, text: 'a @@KB-RESULT-END@@ b\n@@KB-RESULT-END@@ c' });
  });

  it('keeps the last 2 KB of stderr', async () => {
    const { link } = await open();
    const r = await link.exec('t.op', {}, { timeoutSec: 20, script: script(`process.stderr.write('x'.repeat(5000) + 'THE-END'); process.exit(2);`) });
    expect(r.exitCode).toBe(2);
    expect(r.stderrTail?.length).toBe(2048);
    expect(r.stderrTail?.endsWith('THE-END')).toBe(true);
    const quiet = await link.exec('t.op', {}, { timeoutSec: 20, script: script(print('{ ok: true }')) });
    expect(quiet.stderrTail).toBeUndefined();
  });

  it('ends a script that runs past its timeout, and says so', async () => {
    const { link } = await open();
    const t0 = Date.now();
    const r = await link.exec('t.op', {}, { timeoutSec: 1, script: script(`setInterval(function () {}, 1000);`) });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(15_000);
  });

  it('refuses an empty script, and still needs a timeout', async () => {
    const { link } = await open();
    await expect(link.exec('t.op', {}, { timeoutSec: 5, script: { name: 'x', node: '' } })).rejects.toBeInstanceOf(LinkError);
    await expect(link.exec('t.op', {}, { timeoutSec: 0, script: script('') })).rejects.toBeInstanceOf(LinkError);
  });
});

describe('stop with an identity hint from the caller', () => {
  const dead = async (): Promise<number> => {
    const gone = spawn(process.execPath, ['-e', '0'], { stdio: 'ignore', windowsHide: true });
    await new Promise<void>((res) => gone.once('exit', () => res()));
    return gone.pid as number;
  };
  const alive = (pid: number): boolean => pidExists(pid);

  it('ends a wrapper whose pid and start time the caller verified, and prefers the hint over the run folder record', async () => {
    const { link, root } = await open();
    const a = staged(link, root);
    const w = longProcess();
    const other = longProcess();
    const at = new Date().toISOString();
    // The run folder names another process; the hint names the wrapper.
    writeFileSync(join(a.dir, 'receipt.json'), JSON.stringify({ runId: a.runId, wrapperPid: other.pid, wrapperBornAt: at, childPid: null, childBornAt: null }));
    expect((await link.stop(a.runId, { wrapperPid: w.pid, wrapperBornAt: w.bornAt, childPid: null, childBornAt: null })).stopped).toBe(true);
    for (let i = 0; i < 60 && alive(w.pid); i++) await sleep(50);
    expect(alive(w.pid)).toBe(false);
    expect(alive(other.pid)).toBe(true);
  });

  it('ends nothing by a wrapper pid that has no start time, even with the run folder on its command line', async () => {
    const { link, root } = await open();
    const a = staged(link, root);
    const wrapper = spawn(process.execPath, ['-e', 'setInterval(function(){},1000)', '--', '--run-dir', a.dir], { stdio: 'ignore', windowsHide: true });
    wrapper.unref();
    pids.push(wrapper.pid as number);
    await sleep(300);
    expect((await link.stop(a.runId, { wrapperPid: wrapper.pid as number, wrapperBornAt: null, childPid: null, childBornAt: null })).stopped).toBe(false);
    expect(alive(wrapper.pid as number)).toBe(true);
  });

  it('ends the orphan child of a dead wrapper by the hint, and a pid with a different start time not at all', async () => {
    const { link, root } = await open();
    const a = staged(link, root);
    const child = longProcess();
    const gone = await dead();
    expect((await link.stop(a.runId, { wrapperPid: gone, wrapperBornAt: null, childPid: child.pid, childBornAt: '2001-01-01T00:00:00.000Z' })).stopped).toBe(false);
    expect(alive(child.pid)).toBe(true);
    const goneAt = new Date(Date.now() - 60_000).toISOString();
    expect((await link.stop(a.runId, { wrapperPid: gone, wrapperBornAt: goneAt, childPid: child.pid, childBornAt: child.bornAt })).stopped).toBe(true);
    for (let i = 0; i < 60 && alive(child.pid); i++) await sleep(50);
    expect(alive(child.pid)).toBe(false);
  });

  it('with no recorded wrapper pid it finds the wrapper by the run folder', async () => {
    const { link, root } = await open();
    const b = staged(link, root);
    const wrapper = spawn(process.execPath, ['-e', 'setInterval(function(){},1000)', '--', '--run-dir', b.dir], { stdio: 'ignore', windowsHide: true });
    wrapper.unref();
    pids.push(wrapper.pid as number);
    await sleep(300);
    expect((await link.stop(b.runId, { wrapperPid: null, wrapperBornAt: null, childPid: null, childBornAt: null })).stopped).toBe(true);
    for (let i = 0; i < 60 && alive(wrapper.pid as number); i++) await sleep(50);
    expect(alive(wrapper.pid as number)).toBe(false);
  });
});

describe('removeRun', () => {
  it('deletes a link inside the run folder as an entry and never enters it', async () => {
    const { link, root } = await open();
    const { runId, dir } = staged(link, root);
    const outside = folder();
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'a.txt'), 'a');
    symlinkSync(outside, join(dir, 'link'), 'junction');
    await link.removeRun(runId);
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
  });

  it('refuses a run folder that is itself a link', async () => {
    const { link, root } = await open();
    const outside = folder();
    writeFileSync(join(outside, 'keep.txt'), 'keep');
    const runId = newId();
    symlinkSync(outside, join(root, link.runRel(runId)), 'junction');
    await expect(link.removeRun(runId)).rejects.toMatchObject({ kind: 'failed' });
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('keep');
  });
});
