import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ContractError, client, defineContract } from '@kimbiseo/contracts';
import { createTestRegistry, echoHostPath } from '@kimbiseo/sdk/testing';
import { runCases, transportCases } from '@kimbiseo/sdk/testing';
import { connectSocket } from '@kimbiseo/transport-socket';

const echo = defineContract({
  module: 'echo',
  version: '1.0.0',
  commands: { add: { req: z.object({ commandId: z.string(), n: z.number() }), res: z.object({ total: z.number() }) } },
  queries: {
    get: { req: z.object({}), res: z.object({ total: z.number(), pid: z.number() }) },
    fail: { req: z.object({}), res: z.object({}) },
  },
});

const target = { file: process.execPath, args: [echoHostPath], env: { KIM_ECHO_TRANSPORT: 'socket' } };

describe('socket transport', () => {
  it('passes the transport conformance cases', async () => {
    const registry = await createTestRegistry({ plugins: [{ id: 'socket', package: '@kimbiseo/transport-socket' }] });
    const { kit } = await registry.openTransport('socket');
    const results = await runCases('transport', transportCases, kit);
    expect(results.filter((r) => r.status === 'fail')).toEqual([]);
    expect(results.filter((r) => r.status === 'pass').length).toBeGreaterThan(0);
  });

  it('calls a module in a child process over a socket, answers calls in flight, and reports failures', async () => {
    const remote = await connectSocket(target);
    try {
      const c = client(echo, remote);
      await Promise.all(Array.from({ length: 20 }, (_, i) => c.add({ commandId: `c${i}`, n: 1 })));
      const got = await c.get({});
      expect(got.total).toBe(20);
      expect(got.pid).not.toBe(process.pid);
      await expect(c.fail({})).rejects.toThrow(/echo failed on purpose/);
      await expect(remote.call('echo', 'add', { commandId: 'x', n: 'no' })).rejects.toBeInstanceOf(ContractError);
    } finally {
      await remote.close();
    }
    await expect(remote.call('echo', 'get', {})).rejects.toThrow(/closed|exited/);
  });

  it('listens on the loopback address only, and refuses a connection without the token', async () => {
    const child = spawn(target.file, target.args, { env: { ...process.env, ...target.env, KIM_SOCKET_TOKEN: 'secret-token' }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    try {
      const first = await new Promise<{ listen: { host: string; port: number } }>((res) => createInterface({ input: child.stdout }).once('line', (l) => res(JSON.parse(l))));
      expect(first.listen.host).toBe('127.0.0.1');
      const sock = connect({ host: '127.0.0.1', port: first.listen.port });
      const closed = new Promise<void>((r) => sock.once('close', () => r()));
      sock.on('error', () => {});
      const heard: string[] = [];
      sock.on('data', (d) => heard.push(String(d)));
      sock.write(JSON.stringify({ auth: 'wrong' }) + '\n');
      await closed;
      expect(heard.join('')).toBe('');
    } finally {
      child.stdin.end();
      await new Promise<void>((r) => child.once('exit', () => r()));
    }
  });

  it('refuses a child that exits before it listens, and one that cannot start', async () => {
    await expect(connectSocket({ file: process.execPath, args: ['-e', 'process.exit(0)'] })).rejects.toThrow(/exited/);
    await expect(connectSocket({ file: 'no-such-program-here', args: [] })).rejects.toThrow(/could not start|exited/);
  });

  it('refuses to serve without a token, and closes a connection that never authenticates', async () => {
    const noToken = spawn(target.file, target.args, { env: { ...process.env, ...target.env, KIM_SOCKET_TOKEN: '' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const code = await new Promise<number | null>((r) => noToken.once('exit', (c) => r(c)));
    expect(code).not.toBe(0);

    const child = spawn(target.file, target.args, { env: { ...process.env, ...target.env, KIM_SOCKET_TOKEN: 'secret-token' }, stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    try {
      const first = await new Promise<{ listen: { port: number } }>((res) => createInterface({ input: child.stdout }).once('line', (l) => res(JSON.parse(l))));
      const sock = connect({ host: '127.0.0.1', port: first.listen.port });
      sock.on('error', () => {});
      const t0 = Date.now();
      await new Promise<void>((r) => sock.once('close', () => r()));
      expect(Date.now() - t0).toBeLessThan(6000);
    } finally {
      child.stdin.end();
      await new Promise<void>((r) => child.once('exit', () => r()));
    }
  });
});
