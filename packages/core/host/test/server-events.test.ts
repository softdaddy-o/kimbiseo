import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EXIT_FILE, PENDING_EVENTS_FILE, appendPendingServerEvent, previousExitOf, takeExitMarker, takePendingServerEvents, writeExitMarker } from '@kimbiseo/host';

const dir = () => mkdtempSync(join(tmpdir(), 'kb-sev-'));
const killed = (at: string) => ({ name: 'server.watchdog.killed' as const, at, inputs: { reason: 'no-heartbeat', silentMs: 1000, restartCount: 1 } });

describe('events left for the next server', () => {
  it('the supervisor appends, the server takes them once, and a line that does not match its name is dropped', () => {
    const home = dir();
    expect(takePendingServerEvents(home)).toEqual({ events: [], dropped: 0 });
    expect(appendPendingServerEvent(home, killed('2030-01-01T00:00:00.000Z'))).toBe(true);
    writeFileSync(join(home, PENDING_EVENTS_FILE), `${JSON.stringify({ name: 'server.watchdog.killed', at: 'x', inputs: { reason: 1 } })}\n{broken\n${JSON.stringify({ name: 'server.load.window', at: 'x', inputs: {} })}\n`, { flag: 'a' });
    const r = takePendingServerEvents(home);
    expect(r.events).toEqual([killed('2030-01-01T00:00:00.000Z')]);
    expect(r.dropped).toBe(3);
    expect(existsSync(join(home, PENDING_EVENTS_FILE))).toBe(false);
    expect(takePendingServerEvents(home).events).toEqual([]);
  });

  it('a .taking file left by a start that stopped half way is read at the next start, with the new lines after it', () => {
    const home = dir();
    writeFileSync(join(home, `${PENDING_EVENTS_FILE}.taking`), `${JSON.stringify(killed('2030-01-01T00:00:00.000Z'))}
`);
    expect(appendPendingServerEvent(home, killed('2030-01-02T00:00:00.000Z'))).toBe(true);
    const r = takePendingServerEvents(home);
    expect(r.events).toEqual([killed('2030-01-01T00:00:00.000Z'), killed('2030-01-02T00:00:00.000Z')]);
    expect(existsSync(join(home, `${PENDING_EVENTS_FILE}.taking`))).toBe(false);
    expect(takePendingServerEvents(home)).toEqual({ events: [], dropped: 0 });
  });

  it('an exit marker is read once and then gone; a marker that is not a clean stop is not trusted', () => {
    const home = dir();
    writeExitMarker(home, 42, 1_000_000);
    expect(takeExitMarker(home)).toEqual({ pid: 42, atMs: 1_000_000 });
    expect(takeExitMarker(home)).toBeNull();
    writeFileSync(join(home, EXIT_FILE), JSON.stringify({ pid: 1, at: 'x', clean: false }));
    expect(takeExitMarker(home)).toBeNull();
  });
});

describe('previousExitOf: first match wins', () => {
  const now = Date.parse('2030-01-01T01:00:00.000Z');
  const base = { pending: [], exitMarker: null, staleServerFile: false, nowMs: now };
  it('a supervisor kill beats a clean marker, a clean marker beats a stale server file, and nothing is unknown', () => {
    expect(previousExitOf({ ...base, pending: [killed('2030-01-01T00:59:00.000Z')], exitMarker: { atMs: now - 1 }, staleServerFile: true })).toEqual({ previousExit: 'killed-hung', downMs: 60_000 });
    expect(previousExitOf({ ...base, exitMarker: { atMs: now - 5000 }, staleServerFile: true })).toEqual({ previousExit: 'clean', downMs: 5000 });
    expect(previousExitOf({ ...base, staleServerFile: true })).toEqual({ previousExit: 'crash', downMs: null });
    expect(previousExitOf(base)).toEqual({ previousExit: 'unknown', downMs: null });
  });
});
