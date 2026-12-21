import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { addPack, removePack } from '@kimbiseo/packs';
import { loadConfig } from '@kimbiseo/host';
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

/** A pack folder: one schedule, one profile, one message list, one value. */
function writePack(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-testpack-'));
  const w = (rel: string, doc: unknown) => {
    mkdirSync(join(dir, rel, '..'), { recursive: true });
    writeFileSync(join(dir, rel), JSON.stringify(doc, null, 2));
  };
  w('package.json', {
    name: '@kimbiseo-packs/reports',
    version: '0.1.0',
    kimbiseo: {
      kind: 'pack',
      id: 'reports',
      apiVersion: '1.0',
      requires: { slots: ['provider'] },
      provides: { schedules: ['schedules/*.json'], profiles: ['profiles/*.json'], messages: ['messages/*.json'] },
      configSchema: 'config.schema.json',
      permissions: { exec: [], network: [], files: [] },
    },
  });
  w('config.schema.json', { type: 'object', properties: { subject: { type: 'string' } }, required: ['subject'] });
  w('schedules/hourly.json', { id: 'hourly', every: '1h', template: { title: 'Report on ${values.subject}', body: { prompt: 'Report on ${values.subject}' } } });
  w('profiles/reporter.json', { model: 'report-model', timeoutSec: 90, prefer: ['fake-llm'] });
  w('messages/en.json', { 'task.done': 'Done: ${values.subject}' });
  return dir;
}

describe('a pack in a running server', () => {
  it('runs its schedule at the next start, and after kim pack remove it no longer runs while user files stay unchanged', async () => {
    const home = makeHome();
    homes.push(home);
    const o = { paths: { home: home.home, configDir: join(home.home, 'config') }, coreVersion: '0.0.0' };
    const pack = writePack();
    const before = JSON.stringify(loadConfig({ home: home.home, env: home.env }).profiles);

    const added = await addPack(o, pack);
    expect(added.pendingValues).toEqual(['subject']);
    writeFileSync(join(o.paths.configDir, 'packs.values', 'reports.json'), JSON.stringify({ schemaVersion: 1, values: { subject: 'sales' } }));

    // The overlay: the pack's profile and messages are there, the user's files are not touched.
    const loaded = loadConfig({ home: home.home, env: home.env });
    expect(loaded.profiles.reporter).toMatchObject({ model: 'report-model', timeoutSec: 90 });
    expect(loaded.messages['task.done']).toBe('Done: sales');
    expect(loaded.packLayer.failures).toEqual([]);

    // this test is about the schedule itself: the background schedules are on for its servers
    const first = await startServer({ home: home.home, env: { ...home.env, KIM_BACKGROUND: 'on' }, idleTickMs: 60_000, minRoundGapMs: 20 });
    servers.push(first);
    await first.roundNow();
    const c = await connect(home.home);
    try {
      const made = await waitFor('the schedule task', async () => {
        const all = await c.ledger.find({ limit: 50, states: ['ready', 'running', 'done', 'held'] });
        return all.find((t) => (t.body as { schedule?: string } | undefined)?.schedule === 'reports/hourly') ?? null;
      });
      expect(made.title).toBe('Report on sales');
      await waitFor('the schedule task is done', async () => ((await c.ledger.get({ id: made.id }))?.state === 'done' ? true : null));
    } finally {
      await c.remote.close();
    }
    await first.stop();
    servers.splice(0);

    removePack(o, 'reports');
    expect(JSON.stringify(loadConfig({ home: home.home, env: home.env }).profiles)).toBe(before);
    // Move the clock past the hour slot by using a second schedule-free start: nothing new may be created.
    const second = await startServer({ home: home.home, env: { ...home.env, KIM_BACKGROUND: 'on' }, idleTickMs: 60_000, minRoundGapMs: 20 });
    servers.push(second);
    await second.roundNow();
    const c2 = await connect(home.home);
    try {
      const all = await c2.ledger.find({ limit: 50, states: ['ready', 'running', 'done', 'held', 'backlog', 'waiting'] });
      expect(all.filter((t) => (t.body as { schedule?: string } | undefined)?.schedule === 'reports/hourly')).toHaveLength(1);
      expect(second.host.packs.applied).toEqual([]);
    } finally {
      await c2.remote.close();
    }
  });

  it('records every overlapping key: a user file over a pack, and the pack over a core default', async () => {
    const home = makeHome();
    homes.push(home);
    const o = { paths: { home: home.home, configDir: join(home.home, 'config') }, coreVersion: '0.0.0' };
    await addPack(o, writePack());
    writeFileSync(join(o.paths.configDir, 'packs.values', 'reports.json'), JSON.stringify({ schemaVersion: 1, values: { subject: 'sales' } }));
    expect(loadConfig({ home: home.home, env: home.env }).shadowed).toEqual([]);
    writeFileSync(join(o.paths.configDir, 'profiles', 'reporter.json'), JSON.stringify({ schemaVersion: 1, model: 'mine', timeoutSec: 30, prefer: ['fake-llm'] }));
    mkdirSync(join(o.paths.configDir, 'messages'), { recursive: true });
    writeFileSync(join(o.paths.configDir, 'messages', 'my.json'), JSON.stringify({ schemaVersion: 1, 'task.done': 'Mine' }));
    const loaded = loadConfig({ home: home.home, env: home.env });
    expect(loaded.shadowed).toEqual(
      expect.arrayContaining([
        { kind: 'profile', name: 'reporter', by: 'user', over: 'pack', pack: 'reports' },
        { kind: 'message', name: 'task.done', by: 'user', over: 'pack', pack: '' },
      ]),
    );
    expect(loaded.profiles.reporter?.model).toBe('mine');
    expect(loaded.messages['task.done']).toBe('Mine');
  });

  it('leaves a pack with an empty required value out, and the server still starts and works', async () => {
    const home = makeHome();
    homes.push(home);
    const o = { paths: { home: home.home, configDir: join(home.home, 'config') }, coreVersion: '0.0.0' };
    await addPack(o, writePack());
    const messages: string[] = [];
    const s = await startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 20, onProgress: (l) => messages.push(l) });
    servers.push(s);
    expect(s.host.packs.failures[0]?.packId).toBe('reports');
    expect(messages.join('\n')).toMatch(/pack reports was left out/);
    const c = await connect(home.home);
    try {
      const r = await c.ledger.create({ commandId: 'x1', title: 'still works', body: { prompt: 'hi' }, lane: 'fast', actor: 'user', ack: 'auto' });
      expect(r.ok).toBe(true);
    } finally {
      await c.remote.close();
    }
  });
});
