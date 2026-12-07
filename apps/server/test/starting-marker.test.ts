import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost, startingFilePath } from '@kimbiseo/host';
import { startServer } from '@kimbiseo/server';
import type { RunningServer } from '@kimbiseo/server';
import { makeHome, waitFor } from './helpers.js';
import type { TestHome } from './helpers.js';

const homes: TestHome[] = [];
const servers: RunningServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop().catch(() => undefined);
  for (const h of homes.splice(0)) h.cleanup();
});

describe('the starting marker is renewed by its own timer', () => {
  it('a slow lock attempt (1.5 s each) does not let the marker grow old: its age stays far under the stale limit while the server waits', async () => {
    const home = makeHome();
    homes.push(home);
    const holder = await createHost({ home: home.home, env: home.env });
    const waiting = startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 20, lockWaitMs: 30_000, beforeLockAttempt: () => new Promise((r) => setTimeout(r, 1500)) });
    const ageMs = (): number | null => {
      try {
        return Date.now() - (JSON.parse(readFileSync(startingFilePath(home.home), 'utf8')) as { at: number }).at;
      } catch {
        return null;
      }
    };
    await waitFor('the marker', async () => (ageMs() !== null ? true : null), 20_000);
    let max = 0;
    for (const end = Date.now() + 4500; Date.now() < end; await new Promise((r) => setTimeout(r, 20))) max = Math.max(max, ageMs() ?? 0);
    // With one renewal per lock attempt the age would reach about 1.75 s; the timer keeps it near 250 ms.
    expect(max).toBeLessThan(1000);
    await holder.close();
    const server = await waiting;
    servers.push(server);
    expect(ageMs()).toBeNull(); // the marker is gone once the server serves
  }, 90_000);
});
