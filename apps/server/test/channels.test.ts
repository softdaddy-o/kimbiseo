import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer } from '@kimbiseo/server';
import type { RunningServer } from '@kimbiseo/server';
import { connect, makeHome, waitFor } from './helpers.js';
import type { TestHome } from './helpers.js';

// M6 6.3: a channel in channels/*.json is opened by the server, told when a task finishes, and replaces the notify.json stop-gap.

const homes: TestHome[] = [];
const servers: RunningServer[] = [];
const receivers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await s.stop().catch(() => undefined);
  for (const r of receivers.splice(0)) await new Promise((ok) => r.close(() => ok(undefined)));
  for (const h of homes.splice(0)) h.cleanup();
});

async function receiver() {
  const got: Array<{ auth: string | undefined; body: Record<string, unknown> }> = [];
  const srv = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      got.push({ auth: req.headers.authorization, body: JSON.parse(b) as Record<string, unknown> });
      res.statusCode = 204;
      res.end();
    });
  });
  receivers.push(srv);
  await new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(undefined)));
  const port = (srv.address() as { port: number }).port;
  return { got, url: `http://127.0.0.1:${port}/hook` };
}

describe('channels', () => {
  it('a webhook channel is told when a task finishes; the secret header comes from the environment; notify.json is then ignored', async () => {
    const r = await receiver();
    const home = makeHome();
    homes.push(home);
    mkdirSync(join(home.home, 'config', 'channels'), { recursive: true });
    writeFileSync(join(home.home, 'config', 'channels', 'hook.json'), JSON.stringify({ plugin: 'channel-webhook', events: ['done'], options: { url: r.url, headers: { authorization: { env: 'KIM_TEST_HOOK_TOKEN' } } } }));
    writeFileSync(join(home.home, 'config', 'notify.json'), JSON.stringify({ enabled: true, channel: { kind: 'telegram', tokenEnv: 'KIM_TEST_TG_TOKEN', chatIdEnv: 'KIM_TEST_TG_CHAT' } }));
    const server = await startServer({ home: home.home, env: { ...home.env, KIM_TEST_HOOK_TOKEN: 'Bearer abc' }, idleTickMs: 60_000, minRoundGapMs: 20 });
    servers.push(server);
    const c = await connect(home.home);
    try {
      const created = await c.ledger.create({ commandId: 'c1', title: 'say hello', body: { prompt: 'say hello' }, lane: 'fast', actor: 'user', ack: 'auto' });
      const id = (created as { id: string }).id;
      const msg = await waitFor('webhook told', async () => r.got.find((g) => g.body.taskId === id), 30_000);
      expect(msg.auth).toBe('Bearer abc');
      expect(String(msg.body.text)).toContain('say hello');
      expect(typeof msg.body.dedupeKey).toBe('string');
      const log = join(home.home, 'logs', 'kim.log');
      const text = existsSync(log) ? readFileSync(log, 'utf8') : '';
      expect(text).toContain('server.notify.stopgap_off');
      expect(text).not.toContain('Bearer abc');
    } finally {
      await c.remote.close();
    }
  });
  it('a channel that cannot open is left out with a warning: the server starts, and the stop-gap stays off', async () => {
    const home = makeHome();
    homes.push(home);
    mkdirSync(join(home.home, 'config', 'channels'), { recursive: true });
    writeFileSync(join(home.home, 'config', 'channels', 'hook.json'), JSON.stringify({ plugin: 'channel-webhook', events: ['done'], options: { url: { env: 'KIM_TEST_UNSET_HOOK_URL' } } }));
    writeFileSync(join(home.home, 'config', 'notify.json'), JSON.stringify({ enabled: true, channel: { kind: 'telegram', tokenEnv: 'KIM_TEST_TG_TOKEN', chatIdEnv: 'KIM_TEST_TG_CHAT' } }));
    const server = await startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 20 });
    servers.push(server);
    const text = readFileSync(join(home.home, 'logs', 'kim.log'), 'utf8');
    expect(text).toContain('a channel could not open');
    expect(text).toContain('server.notify.stopgap_off');
    expect(text).not.toContain('notify.no_secrets');
  });
});
