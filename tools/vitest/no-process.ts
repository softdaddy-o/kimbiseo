import { createRequire, syncBuiltinESMExports } from 'node:module';

/**
 * The unit level of the test suite starts no child process and opens no socket or server. This guard is loaded by the
 * unit configuration before every test file; a call to a function that would do either throws, so the test fails and
 * the unit run fails with it. Tests that need such a call belong to the integration level (see `integration.json`).
 */
const require = createRequire(import.meta.url);

const PROCESS_FUNCTIONS = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const;

const refusals: string[] = [];

/** The calls the guard refused since the last call of this function. A test that swallowed the error still shows up here. */
export function takeRefusals(): string[] {
  return refusals.splice(0);
}

export const GUARD_MESSAGE = 'a unit test must not start a process or open a socket; move the test to the integration level';

export function installGuard(): () => void {
  const cp = require('node:child_process') as Record<string, unknown>;
  const net = require('node:net') as { Server: { prototype: { listen: unknown } }; Socket: { prototype: { connect: unknown } } };
  const saved: Array<() => void> = [];
  const refuser = (what: string) => (): never => {
    refusals.push(what);
    throw new Error(`${GUARD_MESSAGE} [${what}]`);
  };
  for (const name of PROCESS_FUNCTIONS) {
    const original = cp[name];
    cp[name] = refuser(`child_process.${name}`);
    saved.push(() => {
      cp[name] = original;
    });
  }
  const listen = net.Server.prototype.listen;
  const connect = net.Socket.prototype.connect;
  net.Server.prototype.listen = refuser('net.Server.listen');
  net.Socket.prototype.connect = refuser('net.Socket.connect');
  saved.push(() => {
    net.Server.prototype.listen = listen;
    net.Socket.prototype.connect = connect;
  });
  syncBuiltinESMExports();
  return () => {
    for (const undo of saved) undo();
    syncBuiltinESMExports();
  };
}
