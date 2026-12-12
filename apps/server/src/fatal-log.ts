import { appendFileSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Where a server that ends without a word is explained. The service wrapper runs the server with no window, so what it prints to stderr is lost
 * (2026-12-12 04:52Z: a started server vanished and the wrapper ended, with nothing in any file). One line per event, never throws.
 */
export const FATAL_LOG = 'server-exit.log';

export function recordServerExit(home: string, line: string, nowMs: number = Date.now()): void {
  try {
    const dir = join(home, 'logs');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, FATAL_LOG);
    // A crash loop must not fill the disk: the first megabyte holds the cause.
    try {
      if (statSync(file).size > 1_048_576) return;
    } catch {
      // No file yet.
    }
    appendFileSync(file, `${new Date(nowMs).toISOString()} pid=${process.pid} ${line.replace(/\s*\r?\n\s*/g, ' | ').slice(0, 1500)}\n`);
  } catch {
    // The record is a hint; a failed write must not change how the server ends.
  }
}
