import { readFileSync } from 'node:fs';

let cached: string | undefined;

/** The version of this program (the host package), written into backup heads and `_schema` records. */
export function appVersion(): string {
  cached ??= (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  return cached;
}
