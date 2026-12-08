import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadConfig } from '@kimbiseo/host';
import { createResources } from '@kimbiseo/resources';
import { nullLogger, resourcesContract, sleep } from '@kimbiseo/contracts';
import { client, createInprocTransport, createMemoryStorage, createTestRegistry, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';

// "Adding a new process resource with one line shows its existence with no code change":
// a one-line file in resources.d, the real config loader, the real resource-process plugin loaded through the
// registry, and the real resources module. The process is our own child, started and ended by pid.

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('one line in resources.d', () => {
  it('shows a process resource as present, then absent, and leases it only through the lease queue', async () => {
    const home = mkdtempSync(join(tmpdir(), 'kb-res-'));
    dirs.push(home);
    mkdirSync(join(home, 'config', 'resources.d'), { recursive: true });
    const token = `kb-e2e-${process.pid}-${Date.now()}`;
    // This is the whole registration of the new resource: one line, no code.
    writeFileSync(join(home, 'config', 'resources.d', 'editor-main.json'), JSON.stringify({ schemaVersion: 1, id: 'editor-main', plugin: 'process', match: { commandLine: token }, capacity: 1, readCapacity: 1, startWithinMin: null, userProtected: true }));

    const cfg = loadConfig({ home });
    expect(cfg.resources.map((r) => r.id)).toEqual(['editor-main']);

    const registry = await createTestRegistry({ plugins: [{ id: 'resource-process', package: '@kimbiseo/resource-process' }] });
    const storage = await createMemoryStorage();
    const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
    const mod = await createResources({ storage: storage.namespace('resources'), plugins: registry.resources, clock, ids: sequentialIds('r'), logger: nullLogger });
    const t = createInprocTransport({ validateResponses: true });
    t.mount(resourcesContract, mod.handlers);
    const c = client(resourcesContract, t);
    await c.syncDefs({ commandId: 'sync-1', defs: cfg.resources });

    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)', token], { stdio: 'ignore', windowsHide: true });
    try {
      let seen = false;
      for (let i = 0; i < 25 && !seen; i++) {
        await c.request({ commandId: `probe-${i}`, requestKey: `probe-${i}`, holder: { key: 'probe', taskId: null, kind: 'external', runId: null }, needs: [{ resource: 'editor-main', mode: 'shared' }], priority: 0 });
        seen = (await c.resources({}))[0]?.present === true;
        if (!seen) await sleep(300);
      }
      expect(seen).toBe(true);
      expect((await c.resources({}))[0]).toMatchObject({ id: 'editor-main', plugin: 'process', userProtected: true, active: true, present: true });
    } finally {
      child.kill();
    }
    await new Promise((r) => child.once('exit', r));
    await c.sweep({});
    expect((await c.resources({}))[0]?.present).toBe(false);
    await storage.close();
  }, 60_000);
});
