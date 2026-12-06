// The real tokens module, not a fake module: its golden fixture must give the same results in one process,
// in two processes over stdio, and in two processes over a loopback socket. Only the layout file differs.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { nullLogger, systemClock } from '@kimbiseo/contracts';
import type { GoldenFixture } from '@kimbiseo/contracts';
import { loadTopologyFile, startTopologyHost } from '@kimbiseo/host';
import type { Topology, TopologyHost } from '@kimbiseo/host';
import { loadRegistry } from '@kimbiseo/registry';
import { fakeModules, runGolden } from '@kimbiseo/sdk/testing';

const here = dirname(fileURLToPath(import.meta.url));
const bin = resolve(here, '..', 'dist', 'bin.js');
const tokensEntry = resolve(here, '..', '..', '..', 'packages', 'core', 'tokens', 'dist', 'index.js');
const golden = JSON.parse(readFileSync(resolve(here, '..', '..', '..', 'packages', 'core', 'tokens', 'test', 'fixtures', 'lifecycle.json'), 'utf8')) as GoldenFixture;

const scratch: string[] = [];
const started: TopologyHost[] = [];
afterEach(async () => {
  for (const h of started.splice(0)) await h.close();
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function run(hosts: Topology['hosts'], crossProcess?: string): Promise<string[]> {
  const dir = mkdtempSync(join(tmpdir(), 'kb-tokens-'));
  scratch.push(dir);
  const file = join(dir, 'kimbiseo.topology.json');
  const modules = {
    alpha: { path: fakeModules.alpha.path, storage: 'memory-db' },
    tokens: { path: tokensEntry, storage: 'memory-db', options: { deterministic: { start: '2030-01-01T00:00:00.000Z', stepMs: 0, idPrefix: 'tok' }, accounts: [{ id: 'main', provider: 'p', windows: { '5h': { capacityTokens: 1000 } } }] } },
  };
  const layout = { hosts, modules, ...(crossProcess ? { transport: { sameProcess: 'inproc', crossProcess } } : {}) };
  writeFileSync(file, JSON.stringify(layout));
  const registry = await loadRegistry({ clock: systemClock, logger: nullLogger });
  const host = await startTopologyHost({
    topology: loadTopologyFile(file),
    baseDir: dir,
    host: 'main',
    registry,
    clock: systemClock,
    logger: nullLogger,
    resolveFrom: here,
    launch: (name) => ({ file: process.execPath, args: [bin, 'serve', '--topology', file, '--host', name, '--leaf'], env: { KIMBISEO_HOME: dir } }),
    validateResponses: true,
  });
  started.push(host);
  return runGolden(host.transport, golden);
}

describe('the real tokens module over every transport', () => {
  it('inproc', async () => {
    expect(await run({ main: { modules: ['alpha', 'tokens'] } })).toEqual([]);
  });
  it('stdio', async () => {
    expect(await run({ main: { modules: ['alpha'] }, second: { modules: ['tokens'] } })).toEqual([]);
  });
  it('socket', async () => {
    expect(await run({ main: { modules: ['alpha'] }, second: { modules: ['tokens'] } }, 'socket')).toEqual([]);
  });
});
