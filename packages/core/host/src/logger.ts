import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import pino from 'pino';
import type { Logger } from '@kimbiseo/contracts';

/** A JSON-lines log file written synchronously, so a crash does not lose the last lines. */
export function makeLogger(file: string): { logger: Logger; flush: () => void } {
  mkdirSync(dirname(file), { recursive: true });
  const dest = pino.destination({ dest: file, sync: true, mkdir: true });
  const p = pino({ level: 'info' }, dest);
  const wrap = (level: 'debug' | 'info' | 'warn' | 'error') => (msg: string, fields?: Record<string, unknown>) => p[level](fields ?? {}, msg);
  return { logger: { debug: wrap('debug'), info: wrap('info'), warn: wrap('warn'), error: wrap('error') }, flush: () => dest.flushSync() };
}
