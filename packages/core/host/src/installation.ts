import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The id of this installation, made once in `<home>/state/installation-id`. A media store keeps its objects under it, so a
 * shared folder holds other things safely (media.md 2.2).
 */
export function installationId(home: string): string {
  const file = join(home, 'state', 'installation-id');
  const read = (): string => readFileSync(file, 'utf8').trim();
  try {
    return read();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  mkdirSync(join(home, 'state'), { recursive: true });
  try {
    writeFileSync(file, `${randomBytes(8).toString('hex')}\n`, { flag: 'wx', mode: 0o600 });
  } catch (e) {
    // Another process of this home made it first.
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  return read();
}
