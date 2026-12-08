import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import unit from '../../vitest.unit.config.js';

const root = resolve(import.meta.dirname, '../..');
const text = (file: string) => readFileSync(resolve(root, file), 'utf8');
const pkg = JSON.parse(text('package.json')) as { scripts: Record<string, string> };
const LEVEL_CONFIG = /-c vitest\.(unit|integration)\.config\.ts/;

/** Every line of ci.yml that is not a comment, single-line `run:` and every line of a `run: |` block alike. */
const ciLines = text('.github/workflows/ci.yml')
  .split(/\r?\n/)
  .filter((l) => !/^\s*#/.test(l));

describe('the test levels that CI runs', () => {
  it('the unit configuration installs the process guard', () => {
    expect(unit.test?.setupFiles).toContain('tools/vitest/guard-setup.ts');
  });

  it('every vitest call in ci.yml (a single line or a line of a multi-line block) names the unit or the integration configuration', () => {
    const calls = ciLines.filter((l) => /\bvitest\b/.test(l) && !/^\s*-?\s*name:/.test(l));
    expect(calls.filter((l) => !LEVEL_CONFIG.test(l))).toEqual([]);
  });

  it('every vitest call in package.json names a level configuration, and `test` is the unit level then the integration level', () => {
    const calls = Object.entries(pkg.scripts).filter(([, v]) => /\bvitest\b/.test(v));
    expect(calls.filter(([, v]) => !LEVEL_CONFIG.test(v)).map(([k]) => k)).toEqual([]);
    expect(pkg.scripts.test).toMatch(/test:unit/);
    expect(pkg.scripts.test).toMatch(/test:integration/);
    expect(pkg.scripts['test:unit']).toMatch(/vitest\.unit\.config\.ts/);
    expect(pkg.scripts['test:integration']).toMatch(/vitest\.integration\.config\.ts/);
  });

  it('CI runs both levels, directly or through npm test / the test:unit and test:integration scripts', () => {
    const joined = ciLines.join('\n');
    const unitRuns = /vitest\.unit\.config\.ts|npm (run )?test(:unit)?\b/.test(joined);
    const integrationRuns = /vitest\.integration\.config\.ts|npm (run )?test(:integration)?\b/.test(joined);
    // `npm run test:unit` alone is not `npm test`: tell them apart
    const both = /npm (run )?test(\s|$)/.test(joined) || (/(vitest\.unit\.config\.ts|test:unit)/.test(joined) && /(vitest\.integration\.config\.ts|test:integration)/.test(joined));
    expect(unitRuns && integrationRuns && both).toBe(true);
  });
});
