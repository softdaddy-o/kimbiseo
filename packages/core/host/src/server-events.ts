import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { TRACE_INPUT_SCHEMAS } from '@kimbiseo/contracts';

/**
 * Facts about the server that exist while the server is not running (core 4.4, server events):
 * - `server.exit` is written by a server that stops cleanly, so the next start can tell a clean stop from a crash.
 * - `server.events.jsonl` is where the service supervisor (outside the server) leaves its events, one JSON line each; the next server
 *   moves them into the trace log. The supervisor cannot write the log itself while the server is down.
 */
export const EXIT_FILE = 'server.exit';
export const PENDING_EVENTS_FILE = 'server.events.jsonl';
/**
 * The one record that a home is served by a server: a server start writes it before any other server trace, and nothing
 * removes it. `server.json` and `server.exit` come and go with a server and say nothing about this.
 */
export const SERVED_FILE = 'server.served';

export const PENDING_EVENT_NAMES = ['server.watchdog.killed', 'server.watchdog.cap_reached'] as const;
export type PendingEventName = (typeof PENDING_EVENT_NAMES)[number];

export interface PendingServerEvent {
  name: PendingEventName;
  /** When the supervisor saw it (ISO time). */
  at: string;
  inputs: Record<string, unknown>;
}

const PendingLine = z.object({ name: z.enum(PENDING_EVENT_NAMES), at: z.string(), inputs: z.record(z.string(), z.unknown()) });

/** Appends one event for the next server. Never throws: a supervisor that cannot write loses one event, not its restart. */
export function appendPendingServerEvent(home: string, event: PendingServerEvent): boolean {
  try {
    appendFileSync(join(home, PENDING_EVENTS_FILE), `${JSON.stringify(event)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** Reads and removes the pending events. A line that is not valid for its name is dropped (and counted), never trusted. */
export function takePendingServerEvents(home: string): { events: PendingServerEvent[]; dropped: number } {
  const file = join(home, PENDING_EVENTS_FILE);
  const taking = `${file}.taking`;
  const events: PendingServerEvent[] = [];
  let dropped = 0;
  // A `.taking` file left by a start that stopped between the rename and the delete is read first, so its lines are not lost.
  if (existsSync(taking)) dropped += takeFile(taking, events);
  if (!existsSync(file)) return { events, dropped };
  // Renamed first, so a supervisor that appends meanwhile starts a new file instead of losing a line.
  try {
    renameSync(file, taking);
  } catch {
    return { events, dropped };
  }
  dropped += takeFile(taking, events);
  return { events, dropped };
}

/** Reads one taken file into `events`, drops invalid lines (returns their count), and removes the file. A file that cannot be read is left for the next start. */
function takeFile(taking: string, events: PendingServerEvent[]): number {
  let text: string;
  try {
    text = readFileSync(taking, 'utf8');
  } catch {
    return 0;
  }
  let dropped = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = PendingLine.parse(JSON.parse(line));
      const ok = (TRACE_INPUT_SCHEMAS[parsed.name] as z.ZodType).safeParse(parsed.inputs).success;
      if (ok) events.push(parsed);
      else dropped += 1;
    } catch {
      dropped += 1;
    }
  }
  try {
    unlinkSync(taking);
  } catch {
    // Already gone.
  }
  return dropped;
}

/** What stands under the name of the record: the entry itself, never what a link points to. Server and CLI judge by this one. */
const servedEntry = (home: string) => lstatSync(join(home, SERVED_FILE), { throwIfNoEntry: false });

/** Written once. Throws when it cannot write: a server whose home is not marked must not start. */
export function markServed(home: string): void {
  mkdirSync(home, { recursive: true });
  const entry = servedEntry(home);
  if (!entry) writeFileSync(join(home, SERVED_FILE), '');
  // A folder or a link is not the record (a link could vanish with its target): the start stops, so that a person looks at it.
  else if (!entry.isFile()) throw new Error(`${join(home, SERVED_FILE)} is not a file: remove it, then start the server again`);
}

export const isServedHome = (home: string): boolean => servedEntry(home) !== undefined;

export function writeExitMarker(home: string, pid: number, nowMs: number): void {
  try {
    writeFileSync(join(home, EXIT_FILE), JSON.stringify({ pid, at: new Date(nowMs).toISOString(), clean: true }));
  } catch {
    // The next start reads "unknown" or "crash": a missing marker is not worse than no marker.
  }
}

/** Reads and removes the marker of a clean stop. */
export function takeExitMarker(home: string): { pid: number; atMs: number } | null {
  const file = join(home, EXIT_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown; at?: unknown; clean?: unknown };
    unlinkSync(file);
    if (raw.clean !== true || typeof raw.at !== 'string' || typeof raw.pid !== 'number') return null;
    const atMs = Date.parse(raw.at);
    return Number.isFinite(atMs) ? { pid: raw.pid, atMs } : null;
  } catch {
    return null;
  }
}

/**
 * How the previous server ended, decided by code from three facts, first match wins:
 * 1. the supervisor left a watchdog kill: `killed-hung`; 2. a clean-stop marker: `clean`; 3. a server.json of a process that is gone: `crash`; 4. nothing: `unknown`.
 * `downMs` is the time since the last fact that carries a time (null when none does).
 */
export function previousExitOf(f: { pending: PendingServerEvent[]; exitMarker: { atMs: number } | null; staleServerFile: boolean; nowMs: number }): { previousExit: 'clean' | 'crash' | 'killed-hung' | 'unknown'; downMs: number | null } {
  const killed = f.pending.filter((e) => e.name === 'server.watchdog.killed').map((e) => Date.parse(e.at)).filter(Number.isFinite);
  if (killed.length > 0) return { previousExit: 'killed-hung', downMs: Math.max(0, f.nowMs - Math.max(...killed)) };
  if (f.exitMarker) return { previousExit: 'clean', downMs: Math.max(0, f.nowMs - f.exitMarker.atMs) };
  if (f.staleServerFile) return { previousExit: 'crash', downMs: null };
  return { previousExit: 'unknown', downMs: null };
}
