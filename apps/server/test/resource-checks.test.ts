// A server whose resources do not answer keeps its rounds (#2308).
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { client, resourcesContract } from '@kimbiseo/contracts';
import { startServer } from '@kimbiseo/server';
import type { RunningServer } from '@kimbiseo/server';
import { connect, makeHome, waitFor } from './helpers.js';
import type { TestHome } from './helpers.js';

const homes: TestHome[] = [];
const servers: RunningServer[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop().catch(() => undefined);
  for (const h of homes.splice(0)) h.cleanup();
});

/** A resource plugin that answers after the time in its `delay.txt`; `never` never answers. */
function withSlowPlugin(home: TestHome): (delay: string) => void {
  const dir = join(home.home, 'slow-plugin');
  mkdirSync(dir, { recursive: true });
  const delay = join(dir, 'delay.txt');
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'slow-plugin', version: '1.0.0', type: 'module', kimbiseo: { slot: 'resource', apiVersion: '1.0.0', entry: './index.mjs' } }));
  writeFileSync(
    join(dir, 'index.mjs'),
    `import { readFileSync } from 'node:fs';
export const manifest = { slot: 'resource', apiVersion: '1.0.0', capabilities: { bind: false, stop: false, availability: true } };
export const create = () => ({ kind: 'slow', observe: () => new Promise((done) => { const d = readFileSync(${JSON.stringify(delay)}, 'utf8'); if (d !== 'never') setTimeout(() => done({ present: true, available: true }), Number(d)); }) });
`,
  );
  const file = join(home.home, 'config', 'plugins.json');
  const doc = JSON.parse(readFileSync(file, 'utf8')) as { plugins: unknown[] };
  doc.plugins.push({ id: 'slow', path: dir });
  writeFileSync(file, JSON.stringify(doc));
  mkdirSync(join(home.home, 'config', 'resources.d'), { recursive: true });
  for (const id of ['far', 'far.one', 'far.two']) writeFileSync(join(home.home, 'config', 'resources.d', `${id}.json`), JSON.stringify({ schemaVersion: 1, id, plugin: 'slow', capacity: 4, readCapacity: 4, startWithinMin: null }));
  return (d) => writeFileSync(delay, d);
}

describe('resource checks beside the rounds of a server', { timeout: 60_000 }, () => {
  it('a slow answer is waited for by the one who asks, and three grants on a machine that stopped answering cost the rounds nothing', async () => {
    const home = makeHome();
    homes.push(home);
    const set = withSlowPlugin(home);
    set('300');
    const s = await startServer({ home: home.home, env: home.env, idleTickMs: 100, minRoundGapMs: 20, healthIntervalMs: 3_600_000, backup: { everyMs: 0 } });
    servers.push(s);
    const c = await connect(home.home);
    try {
      const r = client(resourcesContract, c.remote);
      const ask = (id: string) => r.request({ commandId: `c-${id}`, requestKey: `k-${id}`, holder: { key: 'session-a', taskId: `t-${id}`, kind: 'external', runId: null }, needs: [{ resource: id, mode: 'write' }], priority: 0, etaMin: 60 });
      for (const id of ['far', 'far.one', 'far.two']) expect((await ask(id)).leases[0]?.state, id).toBe('granted');
      // The plugin was really asked: a resource whose plugin is missing would be granted too (a failed check is advisory).
      expect((await r.resources({})).map((x) => [x.id, x.present, x.available])).toEqual([['far', true, true], ['far.one', true, true], ['far.two', true, true]]);
      set('never');
      // The next checks of the three held resources never end. The rounds go on.
      await new Promise((res) => setTimeout(res, 11_000));
      const from = s.recentRounds().length;
      const late = await waitFor('twenty more rounds', async () => {
        const all = s.recentRounds();
        return all.length >= from + 20 ? all.slice(from) : null;
      });
      expect(Math.max(...late.map((x) => x.ms))).toBeLessThan(2_000);
      expect((await r.leases({ state: 'granted' })).length).toBe(3);
    } finally {
      await c.remote.close();
    }
  });

  it('a request whose check takes longer than the wait of the command is granted when the check ends, not at the next idle round', async () => {
    const home = makeHome();
    homes.push(home);
    withSlowPlugin(home)('7000');
    const s = await startServer({ home: home.home, env: home.env, idleTickMs: 600_000, minRoundGapMs: 20, healthIntervalMs: 3_600_000, backup: { everyMs: 0 } });
    servers.push(s);
    const c = await connect(home.home);
    try {
      const r = client(resourcesContract, c.remote);
      const l = (await r.request({ commandId: 'c', requestKey: 'k', holder: { key: 'session-a', taskId: 't', kind: 'external', runId: null }, needs: [{ resource: 'far', mode: 'write' }], priority: 0, etaMin: 60 })).leases[0]!;
      expect(l).toMatchObject({ state: 'requested', holdDetail: { cause: 'not-checked' } });
      await waitFor('the grant', async () => (await r.lease({ leaseId: l.id }))?.state === 'granted' || null);
    } finally {
      await c.remote.close();
    }
  });
});
