import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import unit from '../../vitest.unit.config.js';

const root = resolve(import.meta.dirname, '../..');

describe('the test levels that CI runs', () => {
  it('the unit configuration installs the process guard', () => {
    expect(unit.test?.setupFiles).toContain('tools/vitest/guard-setup.ts');
  });

  it('ci.yml runs the unit and the integration configuration, and no step runs the default configuration that has no guard', () => {
    const runs = [...readFileSync(resolve(root, '.github/workflows/ci.yml'), 'utf8').matchAll(/run:\s*(npx vitest .*)$/gm)].map((m) => (m[1] as string).trim());
    expect(runs).toContain('npx vitest run -c vitest.unit.config.ts');
    expect(runs).toContain('npx vitest run -c vitest.integration.config.ts');
    expect(runs.filter((r) => !/-c vitest\.(unit|integration)\.config\.ts/.test(r))).toEqual([]);
  });
});
