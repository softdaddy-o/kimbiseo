import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost } from '@kimbiseo/host';
import { StorageLockedError, killTree, pidExists } from '@kimbiseo/contracts';
import { kim, kimBackground, makeHome, readLines, runToEnd, seedTask, waitFor } from './helpers.js';
import type { TestHome } from './helpers.js';

const homes: TestHome[] = [];
const fresh = (...a: Parameters<typeof makeHome>) => {
  const h = makeHome(...a);
  homes.push(h);
  return h;
};
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

async function inspect(home: TestHome, taskId: string) {
  const host = await createHost({ home: home.home, env: home.env });
  try {
    await host.flushTrace();
    return {
      task: await host.ledger.get({ id: taskId }),
      transitions: await host.ledger.transitions({ taskId }),
      runs: await host.sessions.byTask({ taskId }),
      usage: await host.tokens.usage({ taskId }),
      trace: await host.trace.query({ taskId, limit: 1000 }),
    };
  } finally {
    await host.close();
  }
}

describe('a task through the whole path', () => {
  it('reloads resources.d atomically without restarting the host', async () => {
    const home = fresh();
    const dir = join(home.home, 'config', 'resources.d');
    mkdirSync(dir, { recursive: true });
    const def = (capacity: number) => ({ schemaVersion: 1, id: 'editor', plugin: 'process', match: { name: 'editor.exe' }, capacity, readCapacity: 1, startWithinMin: null });
    writeFileSync(join(dir, 'editor.json'), JSON.stringify(def(1)));
    const host = await createHost({ home: home.home, env: home.env });
    try {
      writeFileSync(join(dir, 'editor.json'), JSON.stringify(def(2)));
      const result = await host.reloadConfig();
      expect(result.changed).toBe(true);
      expect(result.resources).toBe(1);
      expect((await host.resources.resources({})).find((r) => r.id === 'editor')?.capacity).toBe(2);
    } finally {
      await host.close();
    }
  });

  it('creates a task, runs it once, ends done, and shows the whole chain on one screen', async () => {
    const home = fresh();
    const r = await runToEnd(home, 'say hello in one word');
    expect(r.code).toBe(0);
    const id = r.taskId;
    expect(r.stdout).toContain('state:  done');
    expect(r.stdout).toContain('result: hello');
    expect(r.stdout).toMatch(/usage run \w+: input 12, cached 5, output 3, cost \$0\.0012/);

    const names = (r.stdout.split('trace:')[1] ?? '').split('\n').filter(Boolean).map((l) => /\s(\w+\.\w+(?:\.\w+)*)\s+\[/.exec(l)?.[1]);
    const idx = (n: string, nth = 0) => names.map((x, i) => (x === n ? i : -1)).filter((i) => i >= 0)[nth] ?? -1;
    // V1 -> candidate chosen -> run started -> V4 -> run ended -> V6
    const chain = [idx('ledger.transition.applied', 0), idx('dispatcher.candidate.selected'), idx('sessions.run.started'), idx('ledger.transition.applied', 1), idx('sessions.run.ended'), idx('ledger.transition.applied', 2)];
    expect(chain.every((i) => i >= 0)).toBe(true);
    expect([...chain].sort((a, b) => a - b)).toEqual(chain);

    const state = await inspect(home, id);
    expect(state.task?.state).toBe('done');
    expect(state.transitions.map((t) => t.rule)).toEqual(['V1', 'V4', 'V6']);
    expect(state.runs).toHaveLength(1);
    expect(state.usage).toHaveLength(1);
    expect(state.trace.some((e) => e.name === 'tokens.usage.recorded')).toBe(true);

    const shown = await kim(home, ['show', id]);
    expect(shown.code).toBe(0);
    expect(shown.stdout).toContain('state:  done');
    const traced = await kim(home, ['trace', '--task', id]);
    expect(traced.stdout).toContain('ledger.transition.applied');
    expect(traced.stdout).toContain('sessions.run.ended');
  });

  it('does not open a second process on the same database', async () => {
    const home = fresh();
    const host = await createHost({ home: home.home, env: home.env });
    try {
      const r = await kim(home, ['show', 'whatever']);
      expect(r.code).toBe(3);
      expect(r.stderr).toMatch(/in use/);
      await expect(createHost({ home: home.home, env: home.env })).rejects.toBeInstanceOf(StorageLockedError);
    } finally {
      await host.close();
    }
  });

  it('retries a failing run with backoff, then puts the task in a judgment wait after the attempt limit (V11)', async () => {
    const home = fresh({ maxAttempts: 3 });
    const r = await runToEnd(home, '[fail] this will not work');
    expect(r.code).toBe(1);
    const id = r.taskId;
    const state = await inspect(home, id);
    // M6 6.2: the host runs the ledger with exhaustion 'judgment', so the last failure opens a judgment wait instead of holding the task.
    expect(state.task?.state).toBe('waiting');
    expect(state.runs.map((x) => x.attempt)).toEqual([1, 2, 3]);
    expect(state.transitions.map((t) => t.rule)).toEqual(['V1', 'V4', 'V10', 'V4', 'V10', 'V4', 'V11']);
    // One usage-less failure row per run is fine; what matters is that every run was settled once.
    expect(state.trace.filter((e) => e.name === 'dispatcher.task.held')).toHaveLength(0);
  });

  it('puts a task whose provider executable cannot be started in a judgment wait (V11 from ready; code never holds a task)', async () => {
    const home = fresh({ executable: 'definitely-not-a-real-program-xyz', prefixArgs: [] });
    const r = await runToEnd(home, 'hi');
    expect(r.code).toBe(1);
    const state = await inspect(home, r.taskId);
    expect(state.task?.state).toBe('waiting');
    expect(state.transitions.at(-1)).toMatchObject({ rule: 'V11', event: 'start-failed' });
    expect(state.trace.some((e) => e.name === 'dispatcher.run.start_failed')).toBe(true);
    expect(state.trace.some((e) => e.name === 'dispatcher.task.start_failed_wait')).toBe(true);

    // A judgment answers `met`: the task is ready again, the starts fail again, and a second V11 opens a new judgment wait (no silent loop).
    const host = await createHost({ home: home.home, env: home.env });
    let first: string;
    try {
      const open = await host.ledger.waits({ taskId: r.taskId, open: true });
      expect(open).toHaveLength(1);
      first = open[0]!.id;
      const t = (await host.ledger.get({ id: r.taskId }))!;
      expect(await host.ledger.transition({ commandId: 'judge-met-1', taskId: r.taskId, event: 'resolve-judgment', rev: t.rev, actor: 'judgment', evidence: { waitId: first, verdict: 'met' } })).toMatchObject({ ok: true, state: 'ready' });
    } finally {
      await host.close();
    }
    await kim(home, ['run']);
    const again = await inspect(home, r.taskId);
    expect(again.task?.state).toBe('waiting');
    expect(again.transitions.filter((t) => t.event === 'start-failed').map((t) => t.rule)).toEqual(['V11', 'V11']);
    expect(again.transitions.some((t) => t.event === 'hold')).toBe(false);
    const host2 = await createHost({ home: home.home, env: home.env });
    try {
      const waits = await host2.ledger.waits({ taskId: r.taskId });
      expect(waits.map((w) => [w.kind, w.resolution])).toEqual([['judgment', 'met'], ['judgment', null]]);
      expect(waits[1]!.id).not.toBe(first);
    } finally {
      await host2.close();
    }
  });
});

describe('restart recovery', () => {
  /** Seeds a slow task, starts `kim run` in the background and waits until the provider process is running. */
  async function startSlow(home: TestHome, sleepMs: number) {
    const marker = join(home.home, 'marker.txt');
    const id = await seedTask(home, `[mark=${marker}][sleepfirst=${sleepMs}] slow job`);
    const bg = kimBackground(home, ['run']);
    await waitFor('provider start', () => readLines(marker).length > 0, 30_000);
    const runsDir = join(home.home, 'runs');
    const runId = await waitFor('run folder', () => readdirSync(runsDir)[0], 10_000);
    const receipt = await waitFor('receipt', () => {
      const p = join(runsDir, runId, 'receipt.json');
      return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as { wrapperPid: number; childPid: number }) : undefined;
    });
    return { bg, id, marker, runDir: join(runsDir, runId), receipt };
  }

  it('re-attaches to a live wrapper after kim was killed, and applies the result exactly once', async () => {
    const home = fresh();
    // The run must still be in flight when the restarted kim has booted (a local boot takes 4 to 5 s, more under load), or there is nothing left to re-attach to.
    const { bg, id, marker, receipt, runDir } = await startSlow(home, 20_000);
    bg.child.kill(); // hard stop of kim only
    await bg.exited;
    expect(pidExists(receipt.wrapperPid)).toBe(true); // the detached wrapper survived
    expect(existsSync(join(runDir, 'exit.json'))).toBe(false); // the run is still in flight, so only a re-attach can finish it

    const r = await kim(home, ['run']);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/re-attached to run/);
    const state = await inspect(home, id);
    // The live-wrapper path was taken: the dispatcher traced the re-attach and the run was never adopted from files alone.
    expect(state.trace.some((e) => e.name === 'dispatcher.run.reattached')).toBe(true);
    expect(state.task?.state).toBe('done');
    expect(readLines(marker)).toHaveLength(1); // the provider ran once
    expect(state.transitions.map((t) => t.rule)).toEqual(['V1', 'V4', 'V6']);
    expect(state.usage).toHaveLength(1);
  });

  it.runIf(process.platform === 'win32')('opens no visible window for the wrapper or the provider (real kim run)', async () => {
    const home = fresh();
    const { bg, receipt } = await startSlow(home, 6000);
    const script = `foreach ($id in ${receipt.wrapperPid},${receipt.childPid}) { $p = Get-Process -Id $id -ErrorAction Stop; "$id $($p.MainWindowHandle)" }`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true });
    for (const line of out.trim().split(String.fromCharCode(10))) expect(line.trim().split(' ')[1]).toBe('0');
    await bg.exited;
    await waitFor('wrapper end', () => !pidExists(receipt.wrapperPid), 30_000); // nothing may still hold the run folder
  }, 60_000);

  it('applies the exit file when the run finished while kim was down', async () => {
    const home = fresh();
    const { bg, id, marker, runDir } = await startSlow(home, 1500);
    bg.child.kill();
    await bg.exited;
    await waitFor('exit file', () => existsSync(join(runDir, 'exit.json')), 30_000);

    const r = await kim(home, ['run']);
    expect(r.code).toBe(0);
    const state = await inspect(home, id);
    expect(state.task?.state).toBe('done');
    expect(readLines(marker)).toHaveLength(1);
    expect(state.transitions.map((t) => t.rule)).toEqual(['V1', 'V4', 'V6']);
    expect(state.runs[0]?.status).toBe('ended');
  });

  it('marks the run lost when the wrapper died too, runs the task once more, and applies one result', async (ctx) => {
    const home = fresh();
    const { bg, id, marker, receipt } = await startSlow(home, 30_000);
    bg.child.kill();
    await bg.exited;
    if (!killTree(receipt.wrapperPid) && pidExists(receipt.wrapperPid)) {
      ctx.skip(); // this environment does not let us end processes
    }
    await waitFor('wrapper gone', () => !pidExists(receipt.wrapperPid), 10_000);
    const second = await kim(home, ['run']);
    expect(second.code).toBe(0);
    const state = await inspect(home, id);
    expect(state.task?.state).toBe('done');
    expect(state.runs.map((x) => x.status)).toEqual(['lost', 'ended']);
    expect(state.transitions.map((t) => t.rule)).toEqual(['V1', 'V4', 'V10', 'V4', 'V6']);
    expect(readLines(marker)).toHaveLength(2); // run again exactly once
    expect(state.usage).toHaveLength(1); // and only the finished run is billed
  }, 120_000);
});
