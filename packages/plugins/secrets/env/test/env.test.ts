import { describe, expect, it } from 'vitest';
import { createTestRegistry, runConformance } from '@kimbiseo/sdk/testing';
import { create } from '../src/index.js';

describe('secrets-env', () => {
  it('resolves a variable by name; empty, unset and odd names are undefined', async () => {
    const r = create({ options: { env: { TOKEN_A: 'v', EMPTY: '' } } });
    expect(await r.resolve('TOKEN_A')).toBe('v');
    expect(await r.resolve('EMPTY')).toBeUndefined();
    expect(await r.resolve('UNSET')).toBeUndefined();
    expect(await r.resolve('../x')).toBeUndefined();
    expect(await r.resolve('A B')).toBeUndefined();
  });

  it('loads through the registry and passes the secrets conformance suite', async () => {
    const reg = await createTestRegistry({ plugins: [{ id: 'secrets-env', package: '@kimbiseo/secrets-env', options: { env: { K: 'v' } } }] });
    expect(await reg.secrets.resolve('K')).toBe('v');
    const results = await runConformance(reg, 'secrets-env');
    expect(results.filter((x) => x.status === 'fail')).toEqual([]);
    expect(results.length).toBeGreaterThan(0);
  });
});
