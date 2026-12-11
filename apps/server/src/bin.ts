#!/usr/bin/env node
import { ConfigError, StorageLockedError } from '@kimbiseo/contracts';
import { constants, setPriority } from 'node:os';
import { startServer } from './server.js';

const homeArg = process.argv.indexOf('--home');

async function run(): Promise<void> {
  // The server answers every command; a machine busy with builds or test gates must not starve it (the 12-11 stall: event loop
  // blocked up to 215 s while the machine ran at 100 %). Above normal needs no privilege; a refusal only leaves the default.
  // A server started by a test gate keeps the gate's lowered priority (KIM_SERVER_PRIORITY=inherit).
  // Windows only: elsewhere a higher priority (negative nice) needs privilege.
  if (process.platform === 'win32' && process.env.KIM_SERVER_PRIORITY !== 'inherit') {
    try {
      setPriority(process.pid, constants.priority.PRIORITY_ABOVE_NORMAL);
    } catch {
      process.stderr.write('kim-server: could not raise the process priority; running at the default\n');
    }
  }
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
