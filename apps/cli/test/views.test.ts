import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, runToEnd } from './helpers.js';
import type { TestHome } from './helpers.js';

// The read-only views that the web pages repeat (#1969): each has a command with the same content.

const homes: TestHome[] = [];
const fresh = () => {
  const h = makeHome();
  homes.push(h);
  return h;
};
afterEach(() => {
  for (const h of homes.splice(0)) h.cleanup();
});

describe('kim status', () => {
  it('prints the dispatcher numbers in text and in json', async () => {
    const home = fresh();
    const text = await kim(home, ['status']);
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toMatch(/dispatcher: 0 active run\(s\), 0 ready, 0 running/);
    const json = await kim(home, ['status', '--json']);
    expect(JSON.parse(json.stdout)).toMatchObject({ dispatcher: { activeRuns: 0, ready: 0, running: 0 } });
  });
});

describe('kim sessions', () => {
  it('says so when no run is active, also after a run has ended, and gives a json list', async () => {
    const home = fresh();
    const none = await kim(home, ['sessions']);
    expect(none.code, none.stderr).toBe(0);
    expect(none.stdout).toContain('no run is active');
    const done = await runToEnd(home, 'say hello in one word');
    expect(done.code, done.stderr + done.stdout).toBe(0);
    const after = await kim(home, ['sessions', '--json']);
    expect(JSON.parse(after.stdout)).toEqual([]);
  });
});

describe('kim grant directives', () => {
  it('lists none on a new home, refuses an unknown state, and gives json', async () => {
    const home = fresh();
    const r = await kim(home, ['grant', 'directives']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('no directive');
    expect(JSON.parse((await kim(home, ['grant', 'directives', '--json', '--resource', 'x'])).stdout)).toEqual([]);
    const bad = await kim(home, ['grant', 'directives', '--state', 'weird']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('--state is one of');
  });
});

describe('kim machines', () => {
  it('prints the machines of the report and gives the same as json', async () => {
    const home = fresh();
    const text = await kim(home, ['machines']);
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout).toContain('Machines');
    const json = await kim(home, ['machines', '--json']);
    expect(Array.isArray(JSON.parse(json.stdout))).toBe(true);
  });
});
