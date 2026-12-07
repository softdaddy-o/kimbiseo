import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { backupConfigFolder } from '@kimbiseo/host';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'kb-cb-'));
  dirs.push(root);
  const config = join(root, 'config');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'a.json'), '{"x":1}');
  return { config, target: join(root, 'backups') };
}
const T = (h: number, m = 0) => new Date(Date.UTC(2030, 0, 1, h, m));
const count = (target: string) => readdirSync(join(target, 'config')).filter((n) => n.endsWith('.json')).length;

describe('settings-only backup (a row per rule)', () => {
  it('writes the first one, nothing while the folder is unchanged within a day, one on a change, one after a day', () => {
    const { config, target } = setup();
    expect(backupConfigFolder(config, target, T(1)).reason).toBe('first');
    expect(backupConfigFolder(config, target, T(2)).written).toBeNull();
    writeFileSync(join(config, 'a.json'), '{"x":2}');
    expect(backupConfigFolder(config, target, T(3)).reason).toBe('changed');
    expect(backupConfigFolder(config, target, T(4)).written).toBeNull();
    expect(backupConfigFolder(config, target, new Date(T(3).getTime() + 25 * 3600_000)).reason).toBe('daily');
    expect(count(target)).toBe(3);
  });

  it('keeps the newest 30', () => {
    const { config, target } = setup();
    for (let i = 0; i < 35; i++) {
      writeFileSync(join(config, 'a.json'), JSON.stringify({ i }));
      backupConfigFolder(config, target, T(1, i));
    }
    expect(count(target)).toBe(30);
  });

  it('a new file in a subfolder counts as a change', () => {
    const { config, target } = setup();
    backupConfigFolder(config, target, T(1));
    mkdirSync(join(config, 'profiles'));
    writeFileSync(join(config, 'profiles', 'p.json'), '{}');
    expect(backupConfigFolder(config, target, T(2)).reason).toBe('changed');
  });
});

describe('backup target inside the settings folder', () => {
  it('its own bundles do not count as settings, so nothing new is written while the settings are unchanged', () => {
    const { config } = setup();
    const target = join(config, 'backups');
    expect(backupConfigFolder(config, target, T(1)).reason).toBe('first');
    expect(backupConfigFolder(config, target, T(2)).written).toBeNull();
    expect(backupConfigFolder(config, target, T(3)).written).toBeNull();
    expect(count(target)).toBe(1);
  });
});
