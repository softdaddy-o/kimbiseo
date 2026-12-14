#!/usr/bin/env node
import { ConfigError, StorageLockedError } from '@kimbiseo/contracts';
import { constants, setPriority } from 'node:os';
import { defaultHome } from '@kimbiseo/host';
import { recordServerExit } from './fatal-log.js';
import { startServer } from './server.js';

const homeArg = process.argv.indexOf('--home');
const stateHome = homeArg > 0 ? (process.argv[homeArg + 1] as string) : defaultHome(process.env);
// Every end of this process leaves a line in logs/server-exit.log: the wrapper hides stderr, so this is the only account of why a server went away.
recordServerExit(stateHome, 'start home=' + stateHome);
process.on('exit', (code) => recordServerExit(stateHome, 'exit code=' + code));
process.on('uncaughtException', (e) => {
  recordServerExit(stateHome, 'uncaughtException ' + ((e as Error)?.stack ?? String(e)));
  process.exit(1);
});
process.on('unhandledRejection', (e) => {
  recordServerExit(stateHome, 'unhandledRejection ' + ((e as Error)?.stack ?? String(e)));
  process.exit(1);
});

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
  // The signal is recorded inside the stop handler only: a listener that merely logs would stop the signal from ending the process during the start.
  const stop = (sig: string) => () => {
    recordServerExit(stateHome, 'signal ' + sig + ', stopping');
    void server.stop();
  };
  process.once('SIGINT', stop('SIGINT'));
  process.once('SIGTERM', stop('SIGTERM'));
  await server.whenStopped;
}

run().catch((e: unknown) => {
  recordServerExit(stateHome, 'start failed: ' + ((e as Error)?.stack ?? String(e)));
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
