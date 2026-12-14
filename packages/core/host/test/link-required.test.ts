import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createHost } from '@kimbiseo/host';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';

// Integration level: a real host is opened on a scratch home.

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

function home(): string {
  const h = mkdtempSync(join(tmpdir(), 'kb-linkreq-'));
  dirs.push(h);
  mkdirSync(join(h, 'config'), { recursive: true });
  writeFileSync(join(h, 'config', 'plugins.json'), JSON.stringify({ schemaVersion: 1, plugins: [{ id: 'link-local', enabled: false }] }));
  return h;
}

describe('the local link at boot', () => {
  it('a host that can start runs refuses to boot when link-local is not loaded, and says why', async () => {
    const h = home();
    await expect(createHost({ home: h })).rejects.toThrow(/link-local.*not loaded/);
    expect(existsSync(h)).toBe(true);
  });

  it('a read-only host does not need it', async () => {
    const h = home();
    const host = await createHost({ home: h, readOnly: true });
    await host.close();
  });
});
