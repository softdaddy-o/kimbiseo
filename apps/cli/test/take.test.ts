import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim take` and `kim release`: the chat-assignment entrance before M6 (core 4.10, M5 unit B1). The tracker is the fake plugin,
// seeded from plugins.json, so the tests need no outside system.

const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
const serverBin = join(root, 'apps', 'server', 'dist', 'bin.js');

const homes: TestHome[] = [];
const servers: Array<{ stop(): Promise<void> }> = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop();
  for (const h of homes.splice(0)) await h.cleanup();
});

/** A home whose plugin list also loads the fake tracker with the given issues. */
function homeWithTracker(trackers: Array<{ id: string; issues: Array<Record<string, unknown>> }> = [{ id: 'fake-tracker', issues: [{ id: 'EXT-1', title: 'fix the build', body: 'say hello' }] }]): TestHome {
  const h = makeHome();
  homes.push(h);
  const file = join(h.home, 'config', 'plugins.json');
  const doc = JSON.parse(readFileSync(file, 'utf8')) as { plugins: Array<Record<string, unknown>> };
  for (const t of trackers) doc.plugins.push({ id: t.id, slot: 'tracker', package: '@kimbiseo/tracker-fake', options: { issues: t.issues } });
  writeFileSync(file, JSON.stringify(doc));
  return h;
}

/** One home for the cases that only get refused (nothing is ever taken in it), built once for the file. */
let refusing: TestHome | undefined;
const refusingHome = (): TestHome => {
  if (!refusing) {
    refusing = homeWithTracker();
    homes.splice(homes.indexOf(refusing), 1); // the per-test cleanup must not remove it; afterAll does
  }
  return refusing;
};
afterAll(async () => {
  await refusing?.cleanup();
});

describe('kim take and kim release without a server (in-process host)', { timeout: 120_000 }, () => {
  it('take links the issue and creates a ready task; the same issue is refused the second time; release holds the task', async () => {
    const home = homeWithTracker();
    const taken = await kim(home, ['take', 'EXT-1', '--json']);
    expect(taken.code).toBe(0);
    const doc = JSON.parse(taken.stdout);
    expect(doc).toMatchObject({ ok: true, tracker: 'fake-tracker', externalId: 'EXT-1', linkId: 'fake-tracker:EXT-1' });
    expect(doc.commandId).toMatch(/^take:/);

    const shown = JSON.parse((await kim(home, ['show', doc.taskId, '--json'])).stdout);
    expect(shown.task).toMatchObject({ state: 'ready', title: 'fix the build', origin: 'tracker:fake-tracker' });

    const again = await kim(home, ['take', 'EXT-1']);
    expect(again.code).toBe(1);
    expect(again.stderr).toMatch(/take refused: the issue is already linked/);

    const released = await kim(home, ['release', 'EXT-1', '--json']);
    expect(released.code).toBe(0);
    expect(JSON.parse(released.stdout)).toMatchObject({ ok: true, tracker: 'fake-tracker' });
    expect(JSON.parse((await kim(home, ['show', doc.taskId, '--json'])).stdout).task.state).toBe('held');

    const twice = await kim(home, ['release', 'EXT-1']);
    expect(twice.code).toBe(0);
  });

  it('an issue that does not exist is refused with the reason and exit code 1, and nothing is created', async () => {
    const home = refusingHome();
    const r = await kim(home, ['take', 'NOPE-9']);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/take refused: the issue was not found/);
    const status = JSON.parse((await kim(home, ['status', '--json'])).stdout);
    expect(Object.values(status.tasks as Record<string, number>).reduce((a, b) => a + b, 0)).toBe(0);
  });

  it('releasing an issue that was never taken is refused', async () => {
    const home = refusingHome();
    const r = await kim(home, ['release', 'EXT-1']);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/release refused: no such link/);
  });

  it('with no tracker plugin the command says so; with several, --tracker is needed and a wrong name lists the loaded ones', async () => {
    const none = makeHome();
    homes.push(none);
    const a = await kim(none, ['take', 'EXT-1']);
    expect(a.code).toBe(1);
    expect(a.stderr).toMatch(/no tracker plugin is loaded/);

    const two = homeWithTracker([
      { id: 'tracker-a', issues: [{ id: 'EXT-1' }] },
      { id: 'tracker-b', issues: [{ id: 'EXT-1' }] },
    ]);
    const b = await kim(two, ['take', 'EXT-1']);
    expect(b.code).toBe(1);
    expect(b.stderr).toMatch(/several tracker plugins are loaded; choose one with --tracker \(tracker-a, tracker-b\)/);
    const c = await kim(two, ['take', 'EXT-1', '--tracker', 'tracker-c']);
    expect(c.code).toBe(1);
    expect(c.stderr).toMatch(/no tracker plugin "tracker-c" is loaded \(loaded: tracker-a, tracker-b\)/);
    const d = await kim(two, ['take', 'EXT-1', '--tracker', 'tracker-b', '--json']);
    expect(d.code).toBe(0);
    expect(JSON.parse(d.stdout).linkId).toBe('tracker-b:EXT-1');
  });
});

describe('kim import issue and its hidden alias kim take (roadmap MG2b)', { timeout: 120_000 }, () => {
  it('import issue does what take does: the same link and the same task; take prints the hint and gives the same result', async () => {
    const viaIssue = homeWithTracker();
    const viaTake = homeWithTracker();
    const a = await kim(viaIssue, ['import', 'issue', 'fake-tracker:EXT-1', '--json']);
    const b = await kim(viaTake, ['take', 'EXT-1', '--json']);
    expect(a.code, a.stderr).toBe(0);
    expect(b.code, b.stderr).toBe(0);
    expect(b.stderr).toMatch(/hint: "kim take" is now "kim import issue <tracker>:<id>"/);
    expect(a.stderr).not.toMatch(/hint:/);
    const da = JSON.parse(a.stdout);
    const db = JSON.parse(b.stdout);
    for (const d of [da, db]) expect(d).toMatchObject({ ok: true, tracker: 'fake-tracker', externalId: 'EXT-1', linkId: 'fake-tracker:EXT-1' });
    // The same request: both commands use the take command id form and name it in `via`.
    expect(da.commandId).toMatch(/^take:/);
    const ta = JSON.parse((await kim(viaIssue, ['show', da.taskId, '--json'])).stdout).task;
    const tb = JSON.parse((await kim(viaTake, ['show', db.taskId, '--json'])).stdout).task;
    const strip = (t: Record<string, unknown>) => ({ state: t.state, title: t.title, origin: t.origin, ack: t.ack, tier: t.tier, lane: t.lane });
    expect(strip(ta)).toEqual(strip(tb));
    expect(strip(ta)).toMatchObject({ state: 'ready', title: 'fix the build', origin: 'tracker:fake-tracker' });

    // A second hand-over of the same issue is refused the same way through both names.
    const again = await kim(viaIssue, ['import', 'issue', 'fake-tracker:EXT-1']);
    expect(again.code).toBe(1);
    expect(again.stderr).toMatch(/import refused: the issue is already linked/);
    const released = await kim(viaIssue, ['release', 'EXT-1', '--json']);
    expect(released.code).toBe(0);
  });

  it('the reference must be <tracker>:<id>; an unknown tracker lists the loaded ones; the id may contain colons', async () => {
    const home = homeWithTracker([{ id: 'fake-tracker', issues: [{ id: 'EXT-1' }, { id: 'A:B', title: 'colon id' }] }]);
    for (const bad of ['EXT-1', ':EXT-1', 'fake-tracker:']) {
      const r = await kim(home, ['import', 'issue', bad]);
      expect(r.code, bad).toBe(1);
      expect(r.stderr).toMatch(/is not <tracker>:<id>/);
    }
    const unknown = await kim(home, ['import', 'issue', 'other:EXT-1']);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toMatch(/no tracker plugin "other" is loaded \(loaded: fake-tracker\)/);
    const colon = await kim(home, ['import', 'issue', 'fake-tracker:A:B', '--json']);
    expect(colon.code, colon.stderr).toBe(0);
    expect(JSON.parse(colon.stdout)).toMatchObject({ externalId: 'A:B', linkId: 'fake-tracker:A:B' });
  });

  it('take is hidden from the help; import and its subcommands are listed', async () => {
    const home = refusingHome();
    const help = await kim(home, ['--help']);
    expect(help.stdout).not.toMatch(/^\s+take\b/m);
    expect(help.stdout).toMatch(/^\s+import\b/m);
    const sub = await kim(home, ['import', '--help']);
    for (const c of ['task', 'dir', 'issue']) expect(sub.stdout).toMatch(new RegExp('^\\s+' + c + '\\b', 'm'));
  });
});

describe('kim take with a resident server', { timeout: 180_000 }, () => {
  it('a taken issue is run by the server at once (its result waits for the acceptance of the user), and the health report carries tracker.sync_lag', async () => {
    const home = homeWithTracker();
    const child = spawn(process.execPath, [serverBin, '--home', home.home], { env: home.env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    child.stderr.on('data', (d) => (err += d));
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    servers.push({
      async stop() {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        await exited;
      },
    });
    const end = Date.now() + 90_000;
    for (;;) {
      const r = await kim(home, ['status', '--json', '--server']);
      if (r.code === 0 && JSON.parse(r.stdout).mode === 'server') break;
      if (Date.now() > end) throw new Error('server did not come up: ' + err);
      await new Promise((res) => setTimeout(res, 300));
    }

    const taken = await kim(home, ['take', 'EXT-1', '--json']);
    expect(taken.code).toBe(0);
    const { taskId } = JSON.parse(taken.stdout);
    expect(taken.stderr).not.toMatch(/no server is running/);

    // A task that came from a tracker has ack "user": its run ends with a result and the user is asked to accept it (core 4.10, V5).
    let shown: { task: { state: string }; runs: Array<{ status: string }>; openAsks: unknown[] } | null = null;
    const until = Date.now() + 90_000;
    while (Date.now() < until) {
      const r = await kim(home, ['show', taskId, '--json']);
      if (r.code !== 0) throw new Error(`kim show failed (${r.code}): ${r.stderr}`);
      shown = JSON.parse(r.stdout);
      if (shown && shown.openAsks.length > 0) break;
      await new Promise((res) => setTimeout(res, 300));
    }
    expect(shown?.runs.map((r) => r.status)).toEqual(['ended']);
    expect(shown?.openAsks).toHaveLength(1);

    const health = await kim(home, ['health', '--why', 'tracker.sync_lag', '--json']);
    expect(health.code).toBe(0);
    expect(JSON.parse(health.stdout)).toMatchObject({ id: 'tracker.sync_lag', module: 'tracker', level: 'green' });
  });
});
