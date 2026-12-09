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

type Level = 'unit' | 'integration';
/** The levels a line starts: a vitest call with a level configuration, `npm run test:<level>`, or plain `npm test` (both). Several calls on one line count each. */
function levelsOf(line: string): Level[] {
  const out: Level[] = [];
  for (const m of line.matchAll(/vitest\.(unit|integration)\.config\.ts|npm (?:run )?test:(unit|integration)\b|npm (?:run )?test(?![:\w-])/g)) {
    if (m[1] ?? m[2]) out.push((m[1] ?? m[2]) as Level);
    else out.push('unit', 'integration');
  }
  return out;
}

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

  it('CI starts the unit level and the integration level, each by its own configuration or through the npm scripts that do', () => {
    const levels = new Set(ciLines.flatMap(levelsOf));
    expect([...levels].sort()).toEqual(['integration', 'unit']);
  });

  it('the integration level runs only on a milestone tag or a manual run, and the test job is skipped only for a push to main', () => {
    const all = text('.github/workflows/ci.yml').split(/\r?\n/);
    const step = all.findIndex((l) => /vitest\.integration\.config\.ts/.test(l));
    const stepIf = all.slice(Math.max(0, step - 3), step).find((l) => /^\s*if:/.test(l));
    expect(stepIf).toMatch(/startsWith\(github\.ref, 'refs\/tags\/milestone\/'\)/);
    expect(stepIf).toMatch(/github\.event_name == 'workflow_dispatch'/);
    const jobIf = ciLines.find((l) => /^ {4}if:/.test(l) && /refs\/heads\/main/.test(l));
    expect(jobIf).toMatch(/github\.event_name != 'push' \|\| github\.ref != 'refs\/heads\/main'/);
    expect(ciLines.join('\n')).toMatch(/tags: \['milestone\/\*\*'\]/);
    expect(ciLines.join('\n')).toMatch(/workflow_dispatch:/);
  });

  it('the level detection tells a plain npm test from a single level, and counts two calls on one line', () => {
    expect(levelsOf('run: npm run test:integration')).toEqual(['integration']);
    expect(levelsOf('run: npm run test:unit')).toEqual(['unit']);
    expect(levelsOf('run: npm test')).toEqual(['unit', 'integration']);
    expect(levelsOf('run: npm run test:unit && npm run test:integration')).toEqual(['unit', 'integration']);
    expect(levelsOf('run: npx vitest run -c vitest.unit.config.ts; npx vitest run -c vitest.integration.config.ts')).toEqual(['unit', 'integration']);
    expect(levelsOf('run: npm run test:changed')).toEqual([]);
  });
});
