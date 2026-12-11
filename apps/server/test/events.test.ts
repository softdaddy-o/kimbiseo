import { unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { healthContract, parseTraceInputs, client } from '@kimbiseo/contracts';
import { EXIT_FILE, PENDING_EVENTS_FILE, appendPendingServerEvent, writeServerInfo } from '@kimbiseo/host';
import { startServer } from '@kimbiseo/server';
import type { RunningServer } from '@kimbiseo/server';
import { connect, makeHome, waitFor } from './helpers.js';
import type { TestHome } from './helpers.js';

// The server's measurements and its own start and stop are written to the trace log (core 4.4), so they survive a restart.

const homes: TestHome[] = [];
const servers: RunningServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop().catch(() => undefined);
  for (const h of homes.splice(0)) h.cleanup();
});

const quick = { idleTickMs: 60_000, minRoundGapMs: 20 } as const;
async function boot(home: TestHome, o: Parameters<typeof startServer>[0] = {}) {
  const s = await startServer({ home: home.home, env: home.env, ...quick, ...o });
  servers.push(s);
  return s;
}
const events = async (s: RunningServer, name: string) => {
  await s.host.flushTrace();
  return s.host.trace.query({ name, limit: 200 });
};

describe('round timings survive a restart', () => {
  it('the windows of the last hour are read back from the trace log, so the health signal still has the rounds of the stopped server', async () => {
    const home = makeHome();
    homes.push(home);
    const first = await boot(home, { roundWindowMs: 100 });
    for (let i = 0; i < 6; i++) {
      await first.roundNow();
      await new Promise((r) => setTimeout(r, 40));
    }
    const windows = await events(first, 'dispatcher.rounds.window');
    expect(windows.length).toBeGreaterThan(0);
    const before = windows.reduce((n, w) => n + (w.inputs as { n: number }).n, 0);
    await first.stop(); // a clean stop writes the open window too
    servers.splice(servers.indexOf(first), 1);
    const after = await (async () => {
      const r = await boot(home, { roundWindowMs: 60_000 });
      return r;
    })();
    const seeded = after.recentRounds().filter((r) => r.atMs < Date.parse(after.info.startedAt));
    // Every round the first server measured comes back as one row of its window (the stop flush added the rest).
    expect(seeded.length).toBeGreaterThanOrEqual(before);
    const c = await connect(home.home);
    try {
      const sig = await client(healthContract, c.remote).signal({ id: 'dispatcher.cycle_p95' });
      expect(sig).not.toBeNull();
      expect(sig!.value).not.toBeNull();
    } finally {
      await c.remote.close();
    }
  });
});

describe('server.started', () => {
  it('says unknown at the first start, clean after a clean stop, crash after a server.json whose process is gone, and killed-hung after a supervisor kill', async () => {
    const home = makeHome();
    homes.push(home);
    const a = await boot(home);
    const [first] = await events(a, 'server.started');
    expect(first!.inputs).toEqual(expect.objectContaining({ previousExit: 'unknown', downMs: null, pid: process.pid }));
    expect(parseTraceInputs('server.started', first!.inputs)).toEqual({ ok: true });
    await a.stop();
    servers.splice(servers.indexOf(a), 1);

    const b = await boot(home);
    const started = await events(b, 'server.started');
    const clean = started.find((e) => (e.inputs as { previousExit: string }).previousExit === 'clean');
    expect(clean).toBeDefined();
    expect((clean!.inputs as { downMs: number }).downMs).toBeGreaterThanOrEqual(0);
    await b.stop();
    servers.splice(servers.indexOf(b), 1);

    // a crash: the server file of a process that is gone, and no clean-stop marker (the one the stop above wrote is removed)
    unlinkSync(join(home.home, EXIT_FILE));
    writeServerInfo(home.home, { pid: 2_147_483_000, endpoint: 'x', token: 'x'.repeat(32), version: '0', startedAt: new Date().toISOString(), home: home.home });
    const c = await boot(home);
    const crashed = (await events(c, 'server.started')).filter((e) => (e.inputs as { previousExit: string }).previousExit === 'crash');
    expect(crashed).toHaveLength(1);
    await c.stop();
    servers.splice(servers.indexOf(c), 1);

    // a kill by the supervisor: its event line waits in the file; one bad line is dropped and the rest is kept
    const killedAt = new Date(Date.now() - 5000).toISOString();
    expect(appendPendingServerEvent(home.home, { name: 'server.watchdog.killed', at: killedAt, inputs: { reason: 'no-heartbeat', silentMs: 120_000, restartCount: 1 } })).toBe(true);
    writeFileSync(join(home.home, PENDING_EVENTS_FILE), `${JSON.stringify({ name: 'server.watchdog.cap_reached', at: killedAt, inputs: { restartCount: 3, windowMs: 3_600_000 } })}\nnot json\n`, { flag: 'a' });
    const d = await boot(home);
    const killed = (await events(d, 'server.started')).filter((e) => (e.inputs as { previousExit: string }).previousExit === 'killed-hung');
    expect(killed).toHaveLength(1);
    expect((killed[0]!.inputs as { downMs: number }).downMs).toBeGreaterThanOrEqual(5000);
    const kill = await events(d, 'server.watchdog.killed');
    expect(kill).toHaveLength(1);
    expect(kill[0]).toEqual(expect.objectContaining({ kind: 'failure', component: 'server', reason: 'supervisor' }));
    expect(kill[0]!.inputs).toEqual(expect.objectContaining({ reason: 'no-heartbeat', silentMs: 120_000, restartCount: 1, observedAt: killedAt }));
    expect(parseTraceInputs('server.watchdog.killed', kill[0]!.inputs)).toEqual({ ok: true });
    const cap = await events(d, 'server.watchdog.cap_reached');
    expect(cap).toHaveLength(1);
    expect(parseTraceInputs('server.watchdog.cap_reached', cap[0]!.inputs)).toEqual({ ok: true });
    // the file was taken: a later start does not write the same events again
    await d.stop();
    servers.splice(servers.indexOf(d), 1);
    const e = await boot(home);
    expect(await events(e, 'server.watchdog.killed')).toHaveLength(1);
  });
});

describe('server.load.window', () => {
  it('is written once per window with the loop lag, the memory and the live runs, and matches its schema', async () => {
    const home = makeHome();
    homes.push(home);
    const s = await boot(home, { loadSampleMs: 20, loadWindowMs: 100 });
    const w = await waitFor('a load window', async () => {
      const rows = await events(s, 'server.load.window');
      return rows[0] ?? null;
    });
    expect(w).toEqual(expect.objectContaining({ component: 'server', kind: 'action', outcome: 'recorded' }));
    expect(parseTraceInputs('server.load.window', w.inputs)).toEqual({ ok: true });
    const inp = w.inputs as { samples: number; rssMb: number; loopLagMs: { p95: number; max: number }; headlessRuns: number | null };
    expect(inp.samples).toBeGreaterThan(0);
    expect(inp.rssMb).toBeGreaterThan(0);
    expect(inp.loopLagMs.max).toBeGreaterThanOrEqual(inp.loopLagMs.p95);
    expect(inp.headlessRuns).toBe(0);
  });
});

describe('server.loop.blocked', () => {
  it('a blocked event loop is written at once with its lag and whether a round was running, and matches its schema', async () => {
    const home = makeHome();
    homes.push(home);
    const s = await boot(home, { loadSampleMs: 20, loadWindowMs: 60_000, loopBlockedMs: 150 });
    // Block the loop well past the threshold: the next sample comes that late.
    const until = Date.now() + 400;
    while (Date.now() < until) {
      /* busy wait */
    }
    const b = await waitFor('a loop-blocked event', async () => (await events(s, 'server.loop.blocked'))[0] ?? null);
    expect(b).toEqual(expect.objectContaining({ component: 'server', kind: 'failure', outcome: 'recorded' }));
    expect(parseTraceInputs('server.loop.blocked', b.inputs)).toEqual({ ok: true });
    const inp = b.inputs as { lagMs: number; blockedLoopMs: number; inRound: boolean; roundMs: number | null };
    expect(inp.lagMs).toBeGreaterThanOrEqual(150);
    expect(inp.blockedLoopMs).toBe(150);
    expect(inp.inRound ? typeof inp.roundMs === 'number' : inp.roundMs === null).toBe(true);
  });
});
