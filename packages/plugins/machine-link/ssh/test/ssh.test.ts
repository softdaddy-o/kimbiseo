import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LinkError, findNodeProcessesByCommandLine, killTree, newId } from '@kimbiseo/contracts';
import type { MachineLink } from '@kimbiseo/contracts';
import { createTestRegistry, machineLinkCases, removeDirPatiently } from '@kimbiseo/sdk/testing';
import type { LinkMake } from '@kimbiseo/sdk/testing';

// The ssh options and the ops bundle can be replaced only with this test hook set (see the plugin).
process.env.KIMBISEO_LINK_SSH_TEST_HOOKS = '1';

// Integration level: a fake ssh and scp pair (fixtures/) makes a local folder "the target". The operations really run there, under a separate node.

const dirs: string[] = [];
const runIds: string[] = [];
/**
 * Ends every run process that a launch file in `dir` names. A run that is still starting has no launch file yet, and under load it can write one after the
 * first look, so this is called again on each retry of the removal below (the process would otherwise keep its folder busy: EBUSY on rmdir).
 */
function killRunsIn(dir: string): void {
  try {
    for (const id of readdirSync(join(dir, '.kimbiseo-runs/runs'))) {
      const launch = join(dir, '.kimbiseo-runs/runs', id, 'launch.json');
      if (!existsSync(launch)) continue;
      try {
        const pid = (JSON.parse(readFileSync(launch, 'utf8')) as { pid?: number }).pid;
        if (pid) killTree(pid);
      } catch {
        // a launch file that is being written: the next look reads it
      }
    }
  } catch {
    // no runs
  }
}

afterEach(async () => {
  for (const d of dirs.splice(0)) {
    const end = Date.now() + 60_000;
    for (;;) {
      killRunsIn(d);
      try {
        await removeDirPatiently(d, 2_000);
        break;
      } catch (e) {
        if (Date.now() > end) throw e;
      }
    }
  }
  runIds.length = 0;
});

const fixture = (name: string): string => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const registry = createTestRegistry({ plugins: [{ id: 'ssh', package: '@kimbiseo/link-ssh' }] });

/** The options of a link whose "target" is a fresh local folder (its home). */
function options(home: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    host: 'fake-target',
    shell: 'sh',
    workRoot: '.kimbiseo-runs',
    sshPath: process.execPath,
    scpPath: process.execPath,
    sshPrefixArgs: [fixture('fake-ssh.mjs'), '--home', home],
    scpPrefixArgs: [fixture('fake-scp.mjs'), '--home', home],
    connectTimeoutSec: 5,
    ...extra,
  };
}

function newHome(): string {
  const d = mkdtempSync(join(tmpdir(), 'kb-link-ssh-'));
  dirs.push(d);
  return d;
}

async function open(extra: Record<string, unknown> = {}): Promise<{ link: MachineLink; home: string }> {
  const home = newHome();
  const link = await (await registry).links.open('ssh', options(home, extra));
  if (!link) throw new Error('link-ssh did not load');
  return { link, home };
}

const control = (home: string, body: Record<string, unknown>): void => writeFileSync(join(home, '.fake-ssh.json'), JSON.stringify(body));

describe('link-ssh conformance (machine-transport.md, section 1)', () => {
  // One test per case of the suite: a single test that ran all of them shared one 120 s limit, so a busy machine failed it while every case was fine.
  const make: LinkMake = {
    open: async () => {
      const link = await (await registry).links.open('ssh', options(newHome()));
      if (!link) throw new Error('link-ssh did not load');
      return link;
    },
    scratch: () => {
      const d = mkdtempSync(join(tmpdir(), 'kb-link-ssh-scratch-'));
      dirs.push(d);
      return d;
    },
  };
  it('loads without failures and the suite still has all its cases', async () => {
    expect((await registry).failures).toEqual([]);
    expect(machineLinkCases.length).toBeGreaterThanOrEqual(14);
  });
  for (const c of machineLinkCases) {
    it(`passes: ${c.name}`, async () => {
      await registry;
      await c.run(make);
    });
  }
});

describe('link-ssh options', () => {
  const bad = async (extra: Record<string, unknown>): Promise<unknown> => {
    const home = newHome();
    return (await registry).links.open('ssh', options(home, extra));
  };
  it('refuses a host that could be read as an option, a work folder that is not plain, and programs that are not full paths', async () => {
    await expect(bad({ host: '-oProxyCommand=x' })).rejects.toThrow(/host/);
    await expect(bad({ host: 'a b' })).rejects.toThrow(/host/);
    await expect(bad({ workRoot: '../x' })).rejects.toThrow(/workRoot/);
    await expect(bad({ workRoot: '/abs' })).rejects.toThrow(/workRoot/);
    await expect(bad({ shell: 'fish' })).rejects.toThrow(/shell/);
    await expect(bad({ sshPath: 'ssh' })).rejects.toThrow(/sshPath/);
    await expect(bad({ scpPath: 'scp' })).rejects.toThrow(/scpPath/);
    await expect(bad({ nodePath: 'node; rm x' })).rejects.toThrow(/nodePath/);
  });
});

describe('link-ssh operations', () => {
  it('copies the ops script once under ops by the hash of its text, and the values file is gone after each call', async () => {
    const { link, home } = await open();
    await link.exec('echo', { a: 1 }, { timeoutSec: 10 });
    await link.exec('echo', { a: 2 }, { timeoutSec: 10 });
    const ops = readdirSync(join(home, '.kimbiseo-runs', 'ops'));
    expect(ops.filter((n) => n.endsWith('.cjs'))).toHaveLength(1);
    expect(ops.filter((n) => n.startsWith('v-'))).toEqual([]);
  });

  it('puts the ops script again when it went missing from the target, and repeats the call once', async () => {
    const { link, home } = await open();
    await link.exec('echo', {}, { timeoutSec: 10 });
    const ops = join(home, '.kimbiseo-runs', 'ops');
    const script = readdirSync(ops).find((n) => n.endsWith('.cjs')) as string;
    await removeDirPatiently(ops);
    mkdirSync(ops, { recursive: true });
    const r = await link.exec('echo', { b: 2 }, { timeoutSec: 10 });
    expect(r.result).toEqual({ b: 2 });
    expect(existsSync(join(ops, script))).toBe(true);
  });

  it('STOPGAP op disk-free: the target answers the free and total bytes of its fixed drives, read-only', async () => {
    const { link } = await open();
    const r = await link.exec('disk-free', {}, { timeoutSec: 60 });
    const drives = (r.result as { drives: Array<{ drive: string; freeBytes: number; totalBytes: number }> }).drives;
    expect(r.exitCode).toBe(0);
    expect(drives.length).toBeGreaterThan(0);
    for (const d of drives) {
      expect(d.drive).toMatch(/^[A-Za-z0-9_-]{1,16}$/);
      expect(d.totalBytes).toBeGreaterThan(0);
      expect(d.freeBytes).toBeGreaterThanOrEqual(0);
      expect(d.freeBytes).toBeLessThanOrEqual(d.totalBytes);
    }
    await expect(link.exec('format-disk', {}, { timeoutSec: 10 })).rejects.toThrow(/no op/);
  });

  it('an unreachable machine is the error kind unreachable, and probe never throws', async () => {
    const { link, home } = await open();
    control(home, { unreachable: true });
    await expect(link.exec('echo', {}, { timeoutSec: 10 })).rejects.toMatchObject({ kind: 'unreachable' });
    const p = await link.probe();
    expect(p.reachable).toBe(false);
    expect(p.limits.length).toBeGreaterThan(0);
    control(home, {});
    expect((await link.probe()).reachable).toBe(true);
  });

  it('runs a plugin script on the target with the work folder as its working folder', async () => {
    const { link, home } = await open();
    const script = { name: 't', node: `const fs=require('fs');const v=JSON.parse(fs.readFileSync(process.argv[2],'utf8'));process.stdout.write('\\n@@KB-RESULT-BEGIN@@\\n'+JSON.stringify({ok:true,cwd:process.cwd(),v})+'\\n@@KB-RESULT-END@@\\n');` };
    const r = await link.exec('t.op', { x: 'y' }, { timeoutSec: 20, script });
    expect(r.exitCode).toBe(0);
    const res = r.result as { cwd: string; v: { x: string } };
    expect(res.v).toEqual({ x: 'y' });
    expect(res.cwd.replace(/\\/g, '/').toLowerCase().endsWith('/.kimbiseo-runs')).toBe(true);
    expect(home.length).toBeGreaterThan(0);
  });

  it('a launch whose answer is dropped after the process was created is repeated safely: the earlier launch is returned and no second process starts', async () => {
    const { link, home } = await open();
    const runId = newId();
    const stageDir = mkdtempSync(join(tmpdir(), 'kb-link-ssh-stage-'));
    dirs.push(stageDir);
    writeFileSync(join(stageDir, 'spec.json'), JSON.stringify({ formatVersion: 1, timeoutSec: 600 }));
    await link.put([join(stageDir, 'spec.json')], link.runRel(runId));
    control(home, { dropAfterOp: { op: 'spawn', times: 1 } });
    const runDir = join(home, '.kimbiseo-runs', 'runs', runId);
    const input = { runId, file: process.execPath, args: ['-e', 'setInterval(function(){},1000)', runDir] };
    await expect(link.spawnDetached(input)).rejects.toMatchObject({ kind: 'unreachable' });
    // The process exists on the target although the answer was lost.
    const s = (await link.status([{ runId }]))[0]!;
    expect(s.launch?.state).toBe('created');
    expect(s.wrapper).toBe('alive');
    const again = await link.spawnDetached(input);
    expect(again.state).toBe('created');
    if (again.state === 'created') {
      expect(again.existing).toBe(true);
      expect(again.pid).toBe(s.launch?.pid);
    }
    // Exactly one process carries the run folder in its command line, before and after the repeat.
    expect(await findNodeProcessesByCommandLine(runDir)).toHaveLength(1);
    expect((await link.stop(runId)).stopped).toBe(true);
  });

  it('a launch left creating while its answer was dropped is completed by status from the command line, and a repeat returns it', async () => {
    const { link, home } = await open();
    const runId = newId();
    const runDir = join(home, '.kimbiseo-runs', 'runs', runId);
    const stageDir = mkdtempSync(join(tmpdir(), 'kb-link-ssh-stage-'));
    dirs.push(stageDir);
    writeFileSync(join(stageDir, 'spec.json'), JSON.stringify({ formatVersion: 1, timeoutSec: 600 }));
    await link.put([join(stageDir, 'spec.json')], link.runRel(runId));
    const input = { runId, file: process.execPath, args: ['-e', 'setInterval(function(){},1000)', runDir] };
    // The process runs, but the launch record still says creating (the writer died before it could be completed).
    const child = (await import('node:child_process')).spawn(process.execPath, input.args, { stdio: 'ignore', detached: true });
    child.unref();
    try {
      writeFileSync(join(runDir, 'launch.json'), JSON.stringify({ formatVersion: 1, state: 'creating', attemptAt: new Date().toISOString(), pid: null, bornAt: null, deadlineAt: new Date(Date.now() + 600_000).toISOString() }));
      const s = (await link.status([{ runId }]))[0]!;
      expect(s.launch?.state).toBe('created');
      expect(s.launch?.pid).toBe(child.pid);
      const again = await link.spawnDetached(input);
      expect(again.state).toBe('created');
      if (again.state === 'created') expect(again.existing).toBe(true);
      expect(await findNodeProcessesByCommandLine(runDir)).toHaveLength(1);
    } finally {
      if (child.pid) killTree(child.pid);
    }
  });

  it('refuses an environment for a launch, and takes a run id for removeRun only', async () => {
    const { link } = await open();
    await expect(link.spawnDetached({ runId: newId(), file: 'node', args: [], env: { A: 'b' } })).rejects.toBeInstanceOf(LinkError);
    await expect(link.removeRun('../x')).rejects.toBeInstanceOf(LinkError);
  });

  it('puts the layout of a remote machine: the run folder is runs/<id> under the work folder in the home of the user', async () => {
    const { link, home } = await open();
    const runId = newId();
    const stageDir = mkdtempSync(join(tmpdir(), 'kb-link-ssh-stage-'));
    dirs.push(stageDir);
    writeFileSync(join(stageDir, 'a.txt'), 'hello');
    await link.put([join(stageDir, 'a.txt')], link.runRel(runId));
    expect(readFileSync(join(home, '.kimbiseo-runs', 'runs', runId, 'a.txt'), 'utf8')).toBe('hello');
    const back = mkdtempSync(join(tmpdir(), 'kb-link-ssh-back-'));
    dirs.push(back);
    await link.get(link.runRel(runId), back, ['a.txt']);
    expect(readFileSync(join(back, 'a.txt'), 'utf8')).toBe('hello');
  });
});

describe('link-ssh environment (machine-transport.md, 4.2 item 7)', () => {
  it('hands ProgramData to ssh (Windows OpenSSH needs it) and nothing else of the server environment', async () => {
    const saved = { programData: process.env.ProgramData, secret: process.env.KB_SSH_TEST_SECRET };
    process.env.ProgramData = 'C:\\ProgramData';
    process.env.KB_SSH_TEST_SECRET = 'not-for-ssh';
    try {
      const { link, home } = await open();
      await link.probe();
      const names = (JSON.parse(readFileSync(join(home, '.fake-ssh-env.json'), 'utf8')) as string[]).map((n) => n.toLowerCase());
      expect(names).toContain('programdata');
      expect(names).not.toContain('kb_ssh_test_secret');
    } finally {
      if (saved.programData === undefined) delete process.env.ProgramData;
      else process.env.ProgramData = saved.programData;
      if (saved.secret === undefined) delete process.env.KB_SSH_TEST_SECRET;
      else process.env.KB_SSH_TEST_SECRET = saved.secret;
    }
  });
});
