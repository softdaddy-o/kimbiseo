import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nullLogger, sleep, systemClock } from '@kimbiseo/contracts';
import type { ContractClient, MachineLink, Storage } from '@kimbiseo/contracts';
import { sessionsContract } from '@kimbiseo/contracts';
import { client, createInprocTransport, createLocalLink, createTestStorage, loadFakeProvider, removeDirPatiently, sequentialIds } from '@kimbiseo/sdk/testing';
import { WORKER_HANDOFF_ENV, createSessions } from '@kimbiseo/sessions';
import type { WorkerCredentials } from '@kimbiseo/sessions';

// Integration level: a real process is started through link-local, without the `launcher` test hook. The program it runs is swapped for one
// that writes down its own environment; everything else (stripping, hand-off, the link's spawn) is the real path.

const dirs: string[] = [];
const storages: Storage[] = [];
afterEach(async () => {
  for (const s of storages.splice(0)) await s.close();
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

const DUMP = "const e = process.env; require('fs').writeFileSync(process.argv[1] + '/env-dump.json', JSON.stringify({ names: Object.keys(e), handoff: e.KIM_RUN_CREDENTIAL || null }))";

describe('a local run through link-local', () => {
  it('starts without the server secrets and hands the run credential over in the start environment only', async () => {
    const saved = { ...process.env };
    process.env.KIM_HTTP_TOKEN = 'server-http';
    process.env.KIM_TELEGRAM_TOKEN = 'server-telegram';
    process.env.KIM_TELEGRAM_CHAT = 'server-chat';
    process.env.KIM_TOKEN = 'server-own';
    process.env.KIM_SESSION_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
    try {
      const storage = await createTestStorage({ id: 's', options: {}, clock: systemClock, logger: nullLogger });
      storages.push(storage);
      const dir = mkdtempSync(join(tmpdir(), 'kb-localenv-'));
      dirs.push(dir);
      const real = await createLocalLink(join(dir, 'runs'));
      // Only the program is replaced; the environment given to the link is what sessions built.
      const link: MachineLink = { ...real, spawnDetached: (input) => real.spawnDetached({ ...input, file: process.execPath, args: ['-e', DUMP, input.args[4] as string] }) };
      const issued: Array<{ runId: string; token: string }> = [];
      const workerCredentials: WorkerCredentials = {
        issue: async (runId) => {
          const token = `tok-${runId}-${'x'.repeat(24)}`;
          issued.push({ runId, token });
          return token;
        },
        revoke: async () => {},
      };
      const provider = await loadFakeProvider({ id: 'p1' });
      const mod = await createSessions({
        storage: storage.namespace('sessions'),
        providers: { get: (id) => (id === 'p1' ? provider : undefined), list: () => [{ id: 'p1', capabilities: provider.capabilities }] },
        runRoot: join(dir, 'runs'),
        ids: sequentialIds('run'),
        receiptTimeoutMs: 300,
        link,
        workerCredentials,
      });
      const t = createInprocTransport({ validateResponses: true });
      t.mount(sessionsContract, mod.handlers);
      const sessions: ContractClient<typeof sessionsContract> = client(sessionsContract, t);
      const { run } = await sessions.reserveRun({
        commandId: 'c1',
        runKey: 'task1:1:0',
        taskId: '1',
        taskRev: 1,
        provider: 'p1',
        model: 'test-model',
        profile: 'worker-small',
        attempt: 1,
        spec: { prompt: 'hi', cwd: join(dir, 'work'), model: 'test-model', profile: 'worker-small', guards: { hooks: [], allowTools: [], denyCommands: [], allowModels: [] }, timeoutSec: 30, runId: 'x' },
      });
      await sessions.start({ commandId: 's1', runId: run.id });
      const out = join(dir, 'runs', run.id, 'env-dump.json');
      for (const end = Date.now() + 20_000; !existsSync(out) && Date.now() < end; ) await sleep(50);
      expect(existsSync(out)).toBe(true);
      // The file is written in one call; wait a moment for the content to land.
      await sleep(100);
      const dump = JSON.parse(readFileSync(out, 'utf8')) as { names: string[]; handoff: string | null };
      const names = dump.names.map((n) => n.toUpperCase());
      for (const n of ['KIM_HTTP_TOKEN', 'KIM_TELEGRAM_TOKEN', 'KIM_TELEGRAM_CHAT', 'KIM_TOKEN', 'KIM_SESSION_ID']) expect(names, n).not.toContain(n);
      expect(names).toContain('PATH');
      expect(WORKER_HANDOFF_ENV).toBe('KIM_RUN_CREDENTIAL');
      expect(dump.handoff).toBe(issued[0]!.token);
      expect(issued).toHaveLength(1);
      await sessions.cancel({ commandId: 'x', runId: run.id, reason: 'done' });
    } finally {
      for (const k of ['KIM_HTTP_TOKEN', 'KIM_TELEGRAM_TOKEN', 'KIM_TELEGRAM_CHAT', 'KIM_TOKEN', 'KIM_SESSION_ID']) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
    }
  });
});
