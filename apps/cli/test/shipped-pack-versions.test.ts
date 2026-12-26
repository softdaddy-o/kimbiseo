import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readPackManifest, satisfies } from '@kimbiseo/packs';
import { appVersion } from '@kimbiseo/host';

const packs = fileURLToPath(new URL('../../../packs', import.meta.url));

describe('the version of this program', () => {
  const shipped = readdirSync(packs).filter((name) => existsSync(join(packs, name, 'package.json')));

  it.each(shipped)('satisfies what the shipped pack %s requires', (name) => {
    const range = readPackManifest(join(packs, name)).manifest.requires?.core ?? '';
    expect({ range, accepted: satisfies(appVersion(), range) }).toEqual({ range, accepted: true });
  });
});
