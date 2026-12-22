import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { installationId, loadConfig } from '@kimbiseo/host';

const made: string[] = [];
afterAll(() => made.forEach((f) => rmSync(f, { recursive: true, force: true })));
function home(media?: unknown): string {
  const d = mkdtempSync(join(tmpdir(), 'kb-mcfg-'));
  made.push(d);
  mkdirSync(join(d, 'config'));
  if (media !== undefined) writeFileSync(join(d, 'config', 'media.json'), JSON.stringify(media));
  return d;
}
const load = (media?: unknown) => loadConfig({ home: home(media), env: {} }).media;
const GIB = 1024 ** 3;

describe('config/media.json', () => {
  it('gives the defaults without a file', () => {
    expect(load()).toMatchObject({ store: { plugin: 'local-fs', id: 'local', options: {} }, capBytes: 10 * GIB, maxFileBytes: GIB, headroomBytes: Math.floor((10 * GIB) / 20), evict: 'oldest-first' });
  });

  it('never lets one file be more than half the cap', () => {
    expect(load({ schemaVersion: 1, capBytes: 1000 })).toMatchObject({ maxFileBytes: 500, headroomBytes: 50 });
  });

  it('names the file and the key of what is wrong', () => {
    for (const [bad, key] of [[{ capBytes: -1 }, 'capBytes'], [{ evict: 'newest' }, 'evict'], [{ capBytes: 10, headroomBytes: 10 }, 'headroomBytes'], [{ extra: 1 }, 'extra'], [{ store: { plugin: 'local-fs', id: 'Bad Id' } }, 'store.id'], [{ store: { plugin: 's3', id: 'b', options: { secretKey: 'abc' } } }, 'store.options.secretKey']] as const) {
      expect(() => load({ schemaVersion: 1, ...bad })).toThrow(new RegExp(`media\\.json[\\s\\S]*${key}`));
    }
  });

  it('makes the installation id once', () => {
    const d = home();
    const id = installationId(d);
    expect(id).toMatch(/^[0-9a-f]{16}$/);
    expect(installationId(d)).toBe(id);
  });
});
