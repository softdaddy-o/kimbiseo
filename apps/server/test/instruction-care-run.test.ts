import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fakeProviderCliPath, WAIT_LIMIT_MS } from '@kimbiseo/sdk/testing';
import { addPack } from '@kimbiseo/packs';
import { appVersion, createHost } from '@kimbiseo/host';
import { startServer } from '@kimbiseo/server';
import { connect, makeHome, waitFor } from './helpers.js';

// The weekly run of packs/instruction-care reads the ledger with the worker credential of its run. Here a real server starts a run
// whose provider first calls `kim instruction-care facts` with what the run's environment holds, then ends the usual way.

const pack = fileURLToPath(new URL('../../../packs/instruction-care', import.meta.url));
const cli = fileURLToPath(new URL('../../cli/dist/bin.js', import.meta.url));

const SCRIPT = `
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const r = spawnSync(process.execPath, [${JSON.stringify(cli)}, 'instruction-care', 'facts'], { encoding: 'utf8' });
writeFileSync(${'${JSON.stringify(OUT)}'}, JSON.stringify({ worker: Boolean(process.env.KIM_TOKEN), status: r.status, out: r.stdout, err: r.stderr }));
await import(pathToFileURL(${JSON.stringify(fakeProviderCliPath)}).href);
`;

describe('packs/instruction-care inside a run', () => {
  it('reads the words of the owner and the decisions with the worker credential of the run', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'kb-care-'));
    const out = join(tmp, 'facts.json');
    const home = makeHome();
    const script = join(tmp, 'run.mjs');
    writeFileSync(script, SCRIPT.replace('${JSON.stringify(OUT)}', JSON.stringify(out)));
    const config = join(home.home, 'config', 'plugins.json');
    const plugins = JSON.parse(readFileSync(config, 'utf8')) as { plugins: Array<{ id: string; options?: Record<string, unknown> }> };
    const provider = plugins.plugins.find((p) => p.id === 'fake-llm')!;
    provider.options = { ...provider.options, prefixArgs: [script] };
    writeFileSync(config, JSON.stringify(plugins));
    await addPack({ paths: { home: home.home, configDir: join(home.home, 'config') }, coreVersion: appVersion() }, pack);

    // What the owner said, written before the server starts (a test connection is no proven owner, so its comment would not be theirs).
    const host = await createHost({ home: home.home, env: home.env });
    const noted = (await host.ledger.create({ commandId: 'c0', title: 'earlier work', body: {}, lane: 'normal', actor: 'user', ack: 'auto', state: 'backlog' })) as { id: string };
    await host.ledger.addThread({ commandId: 'w1', taskId: noted.id, by: 'user', kind: 'comment', text: 'ask me less often' });
    await host.close();

    // A run inherits the environment of the server process, so the test home is named there, never the home of the user of this machine.
    const before = process.env.KIMBISEO_HOME;
    process.env.KIMBISEO_HOME = home.home;
    let server: Awaited<ReturnType<typeof startServer>> | null = null;
    try {
      server = await startServer({ home: home.home, env: home.env, idleTickMs: 60_000, minRoundGapMs: 20 });
      const c = await connect(home.home);
      try {
        const run = (await c.ledger.create({ commandId: 'c1', title: 'weekly', body: { prompt: 'say hello' }, lane: 'fast', actor: 'user', ack: 'auto' })) as { id: string };
        await waitFor('the run ended', async () => ((await c.ledger.get({ id: run.id }))?.state === 'done' ? true : null), WAIT_LIMIT_MS);
      } finally {
        await c.remote.close();
      }
      expect(existsSync(out)).toBe(true);
      const seen = JSON.parse(readFileSync(out, 'utf8')) as { worker: boolean; status: number; out: string; err: string };
      expect({ worker: seen.worker, status: seen.status, err: seen.err }).toEqual({ worker: true, status: 0, err: '' });
      expect(seen.out).toContain('1 owner words, 0 decisions, 0 unreadable');
      expect(seen.out).toContain('ask me less often');
    } finally {
      if (before === undefined) delete process.env.KIMBISEO_HOME;
      else process.env.KIMBISEO_HOME = before;
      await server?.stop();
      home.cleanup();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
