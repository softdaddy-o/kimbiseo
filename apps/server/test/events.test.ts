import { afterEach, describe, expect, it } from 'vitest';
import { healthContract, client } from '@kimbiseo/contracts';
import { startServer } from '@kimbiseo/server';
import type { RunningServer } from '@kimbiseo/server';
import { connect, makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

// The round times are written to the trace log (core 4.4), so they survive a restart.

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
