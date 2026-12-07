#!/usr/bin/env node
import { ConfigError, StorageLockedError } from '@kimbiseo/contracts';
import { startServer } from './server.js';

const homeArg = process.argv.indexOf('--home');

async function run(): Promise<void> {
  const lockWait = process.env.KIM_SERVER_LOCK_WAIT_MS ? Number(process.env.KIM_SERVER_LOCK_WAIT_MS) : undefined;
  const server = await startServer({ ...(lockWait !== undefined ? { lockWaitMs: lockWait } : {}), ...(homeArg > 0 ? { home: process.argv[homeArg + 1] as string } : {}), onProgress: (l) => process.stderr.write(l + '\n') });
  process.stderr.write(`kim-server ${server.info.version} listening on ${server.info.endpoint} (pid ${server.info.pid})\n`);
  const stop = () => void server.stop();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await server.whenStopped;
}

run().catch((e: unknown) => {
  if (e instanceof ConfigError) {
    process.stderr.write('error: the configuration cannot be used, nothing was started:\n');
    for (const p of e.problems) process.stderr.write(`  ${p.file}${p.field ? `: ${p.field}` : ''}: ${p.reason}\n`);
    process.exitCode = 2;
  } else if (e instanceof StorageLockedError) {
    process.stderr.write(`error: ${e.message}. Another server (or kim command) holds the database.\n`);
    process.exitCode = 3;
  } else {
    process.stderr.write(`error: ${(e as Error).message}\n`);
    process.exitCode = 1;
  }
});
