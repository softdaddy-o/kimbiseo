import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startServer } from '@kimbiseo/server';
import { makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

// The record `server.served` is written before a start changes anything, so a start that cannot write it changes nothing.

const homes: TestHome[] = [];
afterEach(() => {
  for (const h of homes.splice(0)) h.cleanup();
});

describe('a server start that cannot write the mark of a served home', { timeout: 60_000 }, () => {
  it.each([
    ['server.exit', { pid: 999999, at: '2026-12-26T00:00:00Z', clean: true }],
    ['server.json', { formatVersion: 1, pid: 999999, endpoint: 'x', token: 'x'.repeat(48), version: '0.0.0', startedAt: '2026-12-26T00:00:00Z', home: 'h' }],
  ])('fails and leaves %s as it was', async (name, trace) => {
    const home = makeHome();
    homes.push(home);
    const old = JSON.stringify(trace);
    writeFileSync(join(home.home, name), old);
    // A junction to a folder that is not there: the mark reads as absent and cannot be written.
    symlinkSync(join(home.home, 'gone', 'away'), join(home.home, 'server.served'), 'junction');
    await expect(startServer({ home: home.home, env: home.env })).rejects.toThrow(/server\.served/);
    expect(readFileSync(join(home.home, name), 'utf8')).toBe(old);
    expect(existsSync(join(home.home, 'server.starting'))).toBe(false);
  });

  it('fails when something that is not a file stands under the name of the record', async () => {
    const home = makeHome();
    homes.push(home);
    mkdirSync(join(home.home, 'server.served'));
    await expect(startServer({ home: home.home, env: home.env })).rejects.toThrow(/is not a file/);
    expect(existsSync(join(home.home, 'server.starting'))).toBe(false);
  });
});
