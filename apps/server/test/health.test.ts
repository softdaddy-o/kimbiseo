import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { client, healthContract } from '@kimbiseo/contracts';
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

const logText = (home: string): string => (existsSync(join(home, 'logs', 'kim.log')) ? readFileSync(join(home, 'logs', 'kim.log'), 'utf8') : '');

describe('health in the server', { timeout: 120_000 }, () => {
  it('a Claude program that does not know --restricted: the judgment does not run, the entry stays new, and health names the reason', async () => {
    const home = makeHome();
    homes.push(home);
    // Stands for an older program: it refuses the unknown option before anything else, and notes every time it went on.
    const cli = join(home.home, 'old-cli.mjs');
    const ran = join(home.home, 'ran.txt');
    writeFileSync(cli, `import { appendFileSync } from 'node:fs';\nif (process.argv.includes('--restricted')) { console.error("error: unknown option '--restricted'"); process.exit(1); }\nappendFileSync(${JSON.stringify(ran)}, 'ran');\n`);
    const file = join(home.home, 'config', 'plugins.json');
    const plugins = JSON.parse(readFileSync(file, 'utf8')) as { plugins: Array<{ id: string; options?: Record<string, unknown> }> };
    plugins.plugins.find((p) => p.id === 'fake-llm')!.options = { executable: process.execPath, prefixArgs: [cli] };
    writeFileSync(file, JSON.stringify({ ...plugins, plugins: [...plugins.plugins, { id: 'judge', slot: 'judgment', package: '@kimbiseo/judgment-llm' }] }));
    writeFileSync(join(home.home, 'config', 'profiles', 'judgment.json'), JSON.stringify({ model: 'test-model', role: 'judgment', instructions: 'none', timeoutSec: 60, prefer: ['fake-llm'], estimateTokens: 100, context: { tools: [], skills: 'none', mcp: 'none' } }));
    const s = await startServer({ home: home.home, env: home.env, idleTickMs: 200, minRoundGapMs: 20, healthIntervalMs: 3_600_000, backup: { everyMs: 0 } });
    servers.push(s);
    const c = await connect(home.home);
    try {
      const h = client(healthContract, c.remote);
      expect((await h.signal({ id: 'dispatcher.judgment_refused' }))?.level).toBe('green');
      await c.ledger.addInbox({ commandId: 'i1', by: 'user', text: 'do X' });
      const red = await waitFor('the signal', async () => {
        const x = await h.signal({ id: 'dispatcher.judgment_refused' });
        return x?.level === 'red' ? x : null;
      });
      expect(red.reasons[0]?.note).toContain('confinement-unavailable: this Claude program does not know --restricted');
      expect((await c.ledger.inbox({ status: 'new' })).length).toBe(1);
      expect(existsSync(ran)).toBe(false);
    } finally {
      await c.remote.close();
    }
  });

  it('serves the report and one signal over the socket; thresholds come from health.json; a level change is logged', async () => {
    const home = makeHome();
    homes.push(home);
    writeFileSync(join(home.home, 'config', 'health.json'), JSON.stringify({ schemaVersion: 1, signals: { 'dispatcher.queue_age': { yellow: 0 }, 'not.a.signal': { yellow: 1 } } }));
    const s = await startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 20, healthIntervalMs: 3_600_000, backup: { everyMs: 0 } });
    servers.push(s);
    expect(logText(home.home)).toMatch(/not\.a\.signal/);
    const c = await connect(home.home);
    try {
      const h = client(healthContract, c.remote);
      const r = await h.report({});
      const ids = Object.values(r.modules).flatMap((m) => m.signals.map((x) => x.id));
      expect(ids).toHaveLength(35);
      expect(r.modules.dispatcher?.signals.find((x) => x.id === 'saga.inconsistency_age')?.level).toBe('green');
      expect(r.modules.ledger?.signals.find((x) => x.id === 'ledger.inbox_age')?.level).toBe('green');
      expect(r.modules.server?.signals.find((x) => x.id === 'server.backup_freshness')?.level).toBe('unknown'); // backups are off in this test
      expect(r.modules.server?.signals.find((x) => x.id === 'server.endpoint_protection')?.level).toBe('green');
      expect(await h.signal({ id: 'nope' })).toBeNull();

      // Stop starting runs, so a ready task waits; with yellow 0 any waiting is yellow.
      await c.server.drain({ commandId: 'd1' });
      const made = await c.ledger.create({ commandId: 'h1', title: 'waits', body: { prompt: 'x' }, lane: 'fast', actor: 'user', ack: 'auto' });
      expect(made.ok).toBe(true);
      await new Promise((res) => setTimeout(res, 50));
      const sig = await h.signal({ id: 'dispatcher.queue_age' });
      expect(sig?.level).toBe('yellow');
      expect(sig?.reasons[0]).toMatchObject({ taskId: (made as { id: string }).id });
      await s.evaluateHealth();
      expect(logText(home.home)).toMatch(/health\.level_changed/);
    } finally {
      await c.remote.close();
    }
  });
});

describe('dispatcher.queue_age counts only the tasks the dispatcher serves', { timeout: 120_000 }, () => {
  it('a ready task meant for a person is not in the queue (green); the same task once its project names no one is in the dispatcher queue (yellow, with the task as reason)', async () => {
    const home = makeHome();
    homes.push(home);
    writeFileSync(join(home.home, 'config', 'health.json'), JSON.stringify({ schemaVersion: 1, signals: { 'dispatcher.queue_age': { yellow: 0 } } }));
    const s = await startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 20, healthIntervalMs: 3_600_000, backup: { everyMs: 0 } });
    servers.push(s);
    const c = await connect(home.home);
    try {
      const h = client(healthContract, c.remote);
      await c.server.drain({ commandId: 'd1' });
      const project = (settings: Record<string, unknown>) => c.ledger.putProject({ commandId: `q-p${Math.random()}`, id: 'alpha', title: 'Alpha', status: 'active', goal: {}, settings } as never);
      expect((await project({ assignees: ['person:alice'] })).ok).toBe(true);
      const made = (await c.ledger.create({ commandId: 'q1', title: 'for alice', body: { prompt: 'x' }, lane: 'fast', actor: 'user', ack: 'auto', project: 'alpha' })) as { ok: boolean; id: string };
      expect(made.ok).toBe(true);
      await new Promise((res) => setTimeout(res, 50));
      expect((await h.signal({ id: 'dispatcher.queue_age' }))?.level).toBe('green');
      expect((await project({})).ok).toBe(true);
      await new Promise((res) => setTimeout(res, 50));
      const sig = await h.signal({ id: 'dispatcher.queue_age' });
      expect(sig?.level).toBe('yellow');
      expect(sig?.reasons[0]).toMatchObject({ taskId: made.id });
    } finally {
      await c.remote.close();
    }
  });
});

describe('external disk values in the server (core-extensions 4.15.15)', { timeout: 120_000 }, () => {
  const D = 'machine.disk_free_gib:buildmachine:D';
  const start = async (home: TestHome) => {
    const s = await startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 20, healthIntervalMs: 3_600_000, backup: { everyMs: 0 }, diskCollectIntervalMs: 0 });
    servers.push(s);
    return s;
  };

  it('keeps the latest value, shows it as a derived machines signal, refuses bad input, and posts one alert on the target task that survives a restart', async () => {
    const home = makeHome();
    homes.push(home);
    mkdirSync(join(home.home, 'config', 'messages'), { recursive: true });
    writeFileSync(join(home.home, 'config', 'messages', 'disk-alert.json'), JSON.stringify({ 'Builds may fail because the disk is full.': 'OWNER-WORDING-NOTE' }));
    writeFileSync(join(home.home, 'config', 'health.json'), JSON.stringify({ schemaVersion: 1, signals: { [D]: { yellow: 100, red: 80 }, 'machine.disk_free_gib:buildmachine:C': { yellow: 30, red: 15 } } }));
    let s = await start(home);
    expect(logText(home.home)).not.toMatch(/machine\.disk_free_gib.*is not a signal id/);
    let c = await connect(home.home);
    try {
      const h = client(healthContract, c.remote);
      const made = await c.ledger.create({ commandId: 'dk1', title: 'disk alerts', body: { prompt: 'x' }, lane: 'fast', actor: 'user', ack: 'auto' });
      const taskId = (made as { id: string }).id;
      writeFileSync(join(home.home, 'config', 'notify.json'), JSON.stringify({ diskAlert: { taskId } }));
      await expect(h.observe({ id: D, value: -3, source: 't' })).rejects.toThrow();
      expect(await h.external({})).toEqual([]);
      const at = new Date().toISOString();
      expect(await h.observe({ id: D, value: 150, at, source: 't' })).toEqual({ stored: true });
      expect(await h.observe({ id: 'machine.disk_free_gib:buildmachine:C', value: 40, at, source: 't' })).toEqual({ stored: true });
      expect(await h.observe({ id: D, value: 1, at: new Date(Date.now() - 600_000).toISOString(), source: 't' })).toEqual({ stored: false });
      expect((await h.external({ prefix: 'machine.' })).map((r) => [r.id, r.value])).toEqual([['machine.disk_free_gib:buildmachine:C', 40], [D, 150]]);
      const r = await h.report({});
      expect(r.modules.machines?.signals.map((x) => [x.id, x.level, x.unit])).toEqual([['machine.disk_free_gib:buildmachine:C', 'green', 'GiB'], [D, 'green', 'GiB']]);
      expect((await h.signal({ id: D }))?.sampledAt).toBe(at);
      await s.evaluateHealth();
      expect((await c.ledger.thread({ taskId })).filter((e) => e.kind === 'comment')).toHaveLength(0);

      // the drop: one comment, and nothing more while it stays low
      await h.observe({ id: D, value: 90, at: new Date().toISOString(), source: 't' });
      await s.evaluateHealth();
      await h.observe({ id: D, value: 70, at: new Date().toISOString(), source: 't' });
      await s.evaluateHealth();
      let posts = (await c.ledger.thread({ taskId })).filter((e) => e.text.includes('Low disk space'));
      expect(posts).toHaveLength(1);
      expect(posts[0]?.text).toContain('buildmachine D');
      // the wording comes from a messages file of the settings folder when there is one
      expect(posts[0]?.text).toContain('OWNER-WORDING-NOTE');
      expect(JSON.parse(readFileSync(join(home.home, 'disk-alert-state.json'), 'utf8')).lowSince[D]).toBeDefined();

      // a restart: the value is still there, the drive is still low, nothing is announced again
      await c.remote.close();
      await s.stop();
      s = await start(home);
      c = await connect(home.home);
      const h2 = client(healthContract, c.remote);
      expect((await h2.external({})).find((x) => x.id === D)?.value).toBe(70);
      await h2.observe({ id: D, value: 60, at: new Date().toISOString(), source: 't' });
      await s.evaluateHealth();
      posts = (await c.ledger.thread({ taskId })).filter((e) => e.text.includes('Low disk space'));
      expect(posts).toHaveLength(1);
    } finally {
      await c.remote.close();
    }
  });
});
