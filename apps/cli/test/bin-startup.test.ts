import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';

describe('CLI startup', () => {
  it('enables the Node module compile cache before loading the command graph', async () => {
    const source = await readFile(fileURLToPath(new URL('../src/bin.ts', import.meta.url)), 'utf8');
    expect(source.indexOf("import { enableCompileCache } from 'node:module';")).toBeGreaterThanOrEqual(0);
    expect(source.indexOf('enableCompileCache?.();')).toBeLessThan(source.indexOf("await import('./main.js')"));
  });
});
