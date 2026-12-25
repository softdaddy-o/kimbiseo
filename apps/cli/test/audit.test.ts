import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

describe('kim audit (2168)', () => {
  let home: TestHome;
  afterEach(() => home.cleanup());

  it('prints the checks in use, puts them into the settings folder once, and lists what was found', async () => {
    home = makeHome();
    home.env.KIM_BACKGROUND = 'on';
    const file = join(home.home, 'config', 'audit.md');
    const built = await kim(home, ['audit', 'checks']);
    expect(built.stdout).toContain('## Task stands still');
    expect(built.stderr).toContain('built-in');
    expect((await kim(home, ['audit', 'checks', '--write'])).stdout).toContain(file);
    expect(readFileSync(file, 'utf8').trim()).toBe(built.stdout.trim());
    const again = await kim(home, ['audit', 'checks', '--write']);
    expect([again.code, again.stderr]).toEqual([2, expect.stringContaining('edit it there')]);
    writeFileSync(file, '## Mine\nx\n');
    expect((await kim(home, ['audit', 'checks'])).stderr).toContain('1 checks');
    expect((await kim(home, ['audit', 'list'])).stdout).toContain('no open findings');
    expect((await kim(home, ['audit', 'ack', 'nope'])).stderr).toContain('unknown-finding');
    expect((await kim(home, ['audit', 'run'])).code).toBe(3); // needs the server: nothing would run it
  });
});
