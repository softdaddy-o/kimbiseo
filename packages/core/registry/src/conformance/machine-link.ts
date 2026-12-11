import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LINK_CONFORMANCE_COMMANDS, LinkError, isAbsoluteTargetPath, newId, sleep } from '@kimbiseo/contracts';
import type { MachineLink } from '@kimbiseo/contracts';
import type { ConformanceCase } from './types.js';

// The contract tests of the `machine-link` slot (machine-transport.md, section 1). `open` gives a fresh link whose work folder is empty;
// the suite starts only the two commands of `LINK_CONFORMANCE_COMMANDS` and writes only into folders it made.

export interface LinkMake {
  open(): Promise<MachineLink>;
  /** A fresh local folder for the files a case stages. */
  scratch(): string;
}

/** A local folder under the temp folder; the suite never writes elsewhere. */
export function scratchFolder(): string {
  return mkdtempSync(join(tmpdir(), 'kb-conf-link-scratch-'));
}

async function until(check: () => Promise<boolean>, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < end, `timed out waiting for ${what}`);
    await sleep(50);
  }
}

/** Stages named files (text) into the run folder through `put`. */
async function stage(m: LinkMake, link: MachineLink, runId: string, files: Record<string, string>): Promise<void> {
  const dir = m.scratch();
  const paths: string[] = [];
  for (const [name, body] of Object.entries(files)) {
    const p = join(dir, name);
    writeFileSync(p, body);
    paths.push(p);
  }
  await link.put(paths, link.runRel(runId));
}

const spec = JSON.stringify({ formatVersion: 1, timeoutSec: 600 });
const one = async (link: MachineLink, runId: string) => (await link.status([{ runId }]))[0]!;

async function refuses(fn: () => unknown, what: string): Promise<void> {
  let err: unknown;
  try {
    await fn();
  } catch (e) {
    err = e;
  }
  assert.ok(err instanceof LinkError, `${what}: expected a LinkError, got ${String(err)}`);
  assert.equal(err.kind, 'failed', `${what}: a refused value is a failure, not an unreachable machine`);
}

export const machineLinkCases: ConformanceCase<LinkMake>[] = [
  {
    name: 'probe: never throws, and answers with every field the core reads',
    async run(m) {
      const link = await m.open();
      const p = await link.probe({ executables: ['kb-no-such-command-xyz'] });
      assert.equal(typeof p.reachable, 'boolean');
      assert.equal(p.reachable, true);
      for (const k of ['os', 'shell', 'home', 'tmp'] as const) assert.equal(typeof p[k], 'string', k);
      assert.ok(p.node === null || (typeof p.node.path === 'string' && typeof p.node.version === 'string'));
      assert.equal(typeof p.workRoot, 'string', 'workRoot');
      assert.ok(isAbsoluteTargetPath(p.workRoot), `workRoot is the absolute path of the work folder on the target, got ${p.workRoot}`);
      assert.equal(typeof p.workRootWritable, 'boolean');
      assert.equal(typeof p.canSpawnDetached, 'boolean');
      assert.ok(Array.isArray(p.spawnEnvNames) && Array.isArray(p.limits));
      assert.equal(typeof p.executables['kb-no-such-command-xyz'], 'string', 'a requested executable that does not resolve gets a reason');
      assert.ok(Number.isFinite(p.latencyMs) && p.latencyMs >= 0);
    },
  },
  {
    name: 'runRel: names the run folder as a plain relative folder, one per run',
    async run(m) {
      const link = await m.open();
      const a = link.runRel('run-a');
      const b = link.runRel('run-b');
      assert.notEqual(a, b);
      assert.match(a, /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/);
      await refuses(() => link.runRel('../x'), 'runRel with a path');
    },
  },
  {
    name: 'put and get: named files go into one folder and come back unchanged',
    async run(m) {
      const link = await m.open();
      const runId = newId();
      const body = 'x'.repeat(70_000) + '\n{"a":1}';
      await stage(m, link, runId, { 'spec.json': spec, 'blob.txt': body });
      const back = m.scratch();
      const { bytes } = await link.get(link.runRel(runId), back, ['spec.json', 'blob.txt']);
      assert.equal(bytes, Buffer.byteLength(spec) + Buffer.byteLength(body));
      assert.equal(readFileSync(join(back, 'blob.txt'), 'utf8'), body);
      assert.equal(readFileSync(join(back, 'spec.json'), 'utf8'), spec);
      // Putting a file again replaces it.
      await stage(m, link, runId, { 'blob.txt': 'short' });
      const again = m.scratch();
      await link.get(link.runRel(runId), again, ['blob.txt']);
      assert.equal(readFileSync(join(again, 'blob.txt'), 'utf8'), 'short');
    },
  },
  {
    name: 'put and get: a missing file is a failure, not an empty answer',
    async run(m) {
      const link = await m.open();
      const runId = newId();
      await stage(m, link, runId, { 'spec.json': spec });
      await refuses(() => link.get(link.runRel(runId), m.scratch(), ['receipt.json']), 'get of a file that is not there');
      await refuses(() => link.put([join(m.scratch(), 'nope.txt')], link.runRel(runId)), 'put of a local file that is not there');
    },
  },
  {
    name: 'put and get: refuse a folder that is not a plain relative one and a name that is a path, before anything runs',
    async run(m) {
      const link = await m.open();
      const dir = m.scratch();
      const f = join(dir, 'a.txt');
      writeFileSync(f, 'a');
      const drive = `${String.fromCharCode(67)}:/x`;
      for (const rel of ['../x', '/abs', 'a/../b', drive, 'a\\b', './a', 'a//b', '']) {
        await refuses(() => link.put([f], rel), `put into ${JSON.stringify(rel)}`);
        await refuses(() => link.get(rel, dir, ['a.txt']), `get from ${JSON.stringify(rel)}`);
      }
      for (const name of ['../a.txt', 'sub/a.txt', 'a\\b', '..', '']) await refuses(() => link.get('runs/x', dir, [name]), `get of ${JSON.stringify(name)}`);
    },
  },
  {
    name: 'exec: the op echo prints its values back; an op the link does not have fails',
    async run(m) {
      const link = await m.open();
      const values = { a: 1, b: ['x', { c: null }], text: 'caf\u00e9 \u4e2d\u6587' };
      const r = await link.exec('echo', values, { timeoutSec: 10 });
      assert.equal(r.exitCode, 0);
      assert.equal(r.timedOut, false);
      assert.deepEqual(r.result, values);
      await refuses(() => link.exec('no-such-op-xyz', {}, { timeoutSec: 10 }), 'an unknown op');
      await refuses(() => link.exec('echo', {}, { timeoutSec: 0 }), 'a call without a time limit');
    },
  },
  {
    name: 'spawnDetached: starts one process that status sees, a repeat answers the earlier launch, and stop ends it',
    async run(m) {
      const link = await m.open();
      const runId = newId();
      await stage(m, link, runId, { 'spec.json': spec });
      const input = { runId, ...LINK_CONFORMANCE_COMMANDS.long, args: [...LINK_CONFORMANCE_COMMANDS.long.args] };
      const first = await link.spawnDetached(input);
      assert.equal(first.state, 'created');
      if (first.state !== 'created') return;
      assert.ok(Number.isInteger(first.pid) && first.pid > 0);
      assert.equal(first.existing, false);
      const s = await one(link, runId);
      assert.equal(s.folder, true);
      assert.equal(s.launch?.state, 'created');
      assert.equal(s.launch?.pid, first.pid);
      assert.equal(s.wrapper, 'alive');
      assert.equal(s.proc, 'alive');
      assert.equal(s.verdict, null);
      // A launch asked again (an answer that was lost) returns the earlier one and starts nothing.
      const again = await link.spawnDetached(input);
      assert.equal(again.state, 'created');
      if (again.state === 'created') {
        assert.equal(again.pid, first.pid);
        assert.equal(again.existing, true);
      }
      const stop = await link.stop(runId);
      assert.equal(stop.stopped, true);
      await until(async () => (await one(link, runId)).proc === 'dead', 'the stopped process to be seen as dead');
      // Nothing is left to stop.
      assert.equal((await link.stop(runId)).stopped, false);
    },
  },
  {
    name: 'spawnDetached: a process that ends by itself is seen as dead, with the exit file it left',
    async run(m) {
      const link = await m.open();
      const runId = newId();
      await stage(m, link, runId, { 'spec.json': spec });
      const r = await link.spawnDetached({ runId, ...LINK_CONFORMANCE_COMMANDS.short, args: [...LINK_CONFORMANCE_COMMANDS.short.args] });
      assert.equal(r.state, 'created');
      await until(async () => (await one(link, runId)).proc === 'dead', 'the ended process to be seen as dead');
      await stage(m, link, runId, { 'exit.json': JSON.stringify({ code: 0 }), heartbeat: String(Date.now()) });
      const s = await one(link, runId);
      assert.equal(s.exit.present, true);
      assert.deepEqual(s.exit.content, { code: 0 });
      assert.ok(s.heartbeatAgeSec !== null && s.heartbeatAgeSec >= 0 && s.heartbeatAgeSec < 60);
    },
  },
  {
    name: 'spawnDetached: a cancel marker answers cancelled and starts nothing',
    async run(m) {
      const link = await m.open();
      const runId = newId();
      await stage(m, link, runId, { 'spec.json': spec, cancel: 'stop' });
      const r = await link.spawnDetached({ runId, ...LINK_CONFORMANCE_COMMANDS.long, args: [...LINK_CONFORMANCE_COMMANDS.long.args] });
      assert.equal(r.state, 'cancelled');
      const s = await one(link, runId);
      assert.equal(s.launch, null);
      assert.equal(s.verdict, 'cancelledBeforeLaunch');
    },
  },
  {
    name: 'spawnDetached: an expired lease, or no time left, answers expired and starts nothing',
    async run(m) {
      const link = await m.open();
      for (const extra of [{ expired: true }, { remainingSec: 0 }, { remainingSec: -5 }]) {
        const runId = newId();
        await stage(m, link, runId, { 'spec.json': spec });
        const r = await link.spawnDetached({ runId, ...LINK_CONFORMANCE_COMMANDS.long, args: [...LINK_CONFORMANCE_COMMANDS.long.args], ...extra });
        assert.equal(r.state, 'expired', JSON.stringify(extra));
        const s = await one(link, runId);
        assert.equal(s.launch, null);
        assert.equal(s.verdict, 'neverLaunched');
      }
    },
  },
  {
    name: 'spawnDetached: with time left it caps the run time in spec.json and records the deadline',
    async run(m) {
      const link = await m.open();
      const runId = newId();
      await stage(m, link, runId, { 'spec.json': spec });
      const r = await link.spawnDetached({ runId, ...LINK_CONFORMANCE_COMMANDS.long, args: [...LINK_CONFORMANCE_COMMANDS.long.args], remainingSec: 90 });
      try {
        assert.equal(r.state, 'created');
        if (r.state !== 'created') return;
        assert.ok(r.deadlineAt !== null, 'a capped launch records its deadline');
        const left = (Date.parse(r.deadlineAt as string) - Date.now()) / 1000;
        assert.ok(left > 60 && left <= 91, `the deadline is about 90 seconds ahead, was ${left}`);
        const back = m.scratch();
        await link.get(link.runRel(runId), back, ['spec.json']);
        assert.equal((JSON.parse(readFileSync(join(back, 'spec.json'), 'utf8')) as { timeoutSec: number }).timeoutSec, 90);
      } finally {
        await link.stop(runId);
      }
    },
  },
  {
    name: 'spawnDetached: a run folder that was never staged is a failure',
    async run(m) {
      const link = await m.open();
      await refuses(() => link.spawnDetached({ runId: newId(), ...LINK_CONFORMANCE_COMMANDS.long, args: [...LINK_CONFORMANCE_COMMANDS.long.args] }), 'a launch of an unstaged run');
    },
  },
  {
    name: 'status: a missing folder, a staged run that was never launched, and results in the order asked',
    async run(m) {
      const link = await m.open();
      const a = newId();
      const b = newId();
      const missing = newId();
      await stage(m, link, a, { 'spec.json': spec });
      await stage(m, link, b, { 'spec.json': spec, cancel: 'x' });
      const [sa, sb, sm] = await link.status([{ runId: a }, { runId: b }, { runId: missing }]);
      assert.deepEqual([sa!.runId, sb!.runId, sm!.runId], [a, b, missing]);
      assert.equal(sa!.verdict, 'neverLaunched');
      assert.equal(sb!.verdict, 'cancelledBeforeLaunch');
      assert.equal(sm!.folder, false);
      assert.equal(sm!.launch, null);
    },
  },
  {
    name: 'stop: a run that never launched has nothing to stop',
    async run(m) {
      const link = await m.open();
      const runId = newId();
      await stage(m, link, runId, { 'spec.json': spec });
      assert.equal((await link.stop(runId)).stopped, false);
    },
  },
  {
    name: 'removeRun: removes the run folder, can be repeated, and takes a run id only',
    async run(m) {
      const link = await m.open();
      const runId = newId();
      await stage(m, link, runId, { 'spec.json': spec, 'a.txt': 'a' });
      assert.equal((await one(link, runId)).folder, true);
      await link.removeRun(runId);
      assert.equal((await one(link, runId)).folder, false);
      await link.removeRun(runId);
      for (const bad of ['../x', 'runs', 'run-a', runId.toLowerCase(), `${runId}/x`, '']) await refuses(() => link.removeRun(bad), `removeRun of ${JSON.stringify(bad)}`);
    },
  },
];

/** Makes a scratch folder tree helper for the registry: a fresh local work folder per link. */
export function freshWorkRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-conf-link-'));
  mkdirSync(dir, { recursive: true });
  return dir;
}
