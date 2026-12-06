import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Logger } from '@kimbiseo/contracts';

/** A line-per-event JSON log file. Standard output carries the protocol, so logs never go there. */
export function createLogger(file: string): Logger {
  mkdirSync(dirname(file), { recursive: true });
  const write = (level: string) => (msg: string, fields?: Record<string, unknown>) => {
    try {
      appendFileSync(file, JSON.stringify({ time: new Date().toISOString(), level, msg, ...(fields ?? {}) }) + '\n');
    } catch {
      // logging must never break serving
    }
  };
  return { debug: write('debug'), info: write('info'), warn: write('warn'), error: write('error') };
}
