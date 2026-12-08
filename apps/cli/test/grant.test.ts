import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

const homes: TestHome[] = [];
const fresh = () => {
  const h = makeHome();
  homes.push(h);
  // One fake resource plugin and two resources of capacity 1.
  const pluginsFile = join(h.home, 'config', 'plugins.json');
  const plugins = JSON.parse(readFileSync(pluginsFile, 'utf8')) as { plugins: unknown[] };
  const world = { m1: { present: true, available: true }, m2: { present: true, available: true } };
  plugins.plugins.push({ id: 'fake-res', slot: 'resource', package: '@kimbiseo/resource-fake', options: { world } });
  writeFileSync(pluginsFile, JSON.stringify(plugins));
  const dir = join(h.home, 'config', 'resources.d');
  mkdirSync(dir, { recursive: true });
  for (const id of ['m1', 'm2']) writeFileSync(join(dir, `${id}.json`), JSON.stringify({ schemaVersion: 1, id, plugin: 'fake', capacity: 1, readCapacity: 1, startWithinMin: null }));
  return h;
};
afterEach(() => {
  for (const h of homes.splice(0)) h.cleanup();
});

const json = (s: string) => JSON.parse(s) as Record<string, any>;

describe('kim grant: a session asks for, holds and gives back a grant', () => {
  it('grants a free resource, shows the queue place of a second request, hands over on release', async () => {
    const home = fresh();
    const a = await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka', '--json']);
    expect(a.code, a.stderr).toBe(0);
    expect(json(a.stdout)).toMatchObject({ state: 'held', event: 'granted' });

    const b = await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb', '--json']);
    expect(b.code, b.stderr).toBe(0);
    expect(json(b.stdout)).toMatchObject({ state: 'open', reply: { rank: 1 } });

    // asking again with the same id gives the same grant
    const again = await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb', '--json']);
    expect(json(again.stdout).leases.map((l: { id: string }) => l.id)).toEqual(json(b.stdout).leases.map((l: { id: string }) => l.id));

    const list = await kim(home, ['grant', 'list', '--json']);
    expect(json(`{"x":${list.stdout}}`).x).toHaveLength(2);

    const rel = await kim(home, ['grant', 'release', 'ka', '--session', 'sess-a', '--contract-protection', 'free', '--json']);
    expect(rel.code, rel.stderr).toBe(0);
    expect(json(rel.stdout).released).toHaveLength(1);

    const waited = await kim(home, ['grant', 'wait', 'kb', '--timeout', '20', '--json']);
    expect(waited.code, waited.stderr).toBe(0);
    expect(json(waited.stdout)).toMatchObject({ state: 'held', event: 'granted' });
    expect(json((await kim(home, ['grant', 'status', 'ka', '--json'])).stdout)).toMatchObject({ state: 'ended', event: 'released' });
  });

  it('refuses a release by a session that does not hold the grant, and changes nothing', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    const r = await kim(home, ['grant', 'release', 'ka', '--session', 'sess-other', '--contract-protection', 'free', '--json']);
    expect(r.code).toBe(1);
    expect(json(r.stdout).refusals[0].refusal).toBe('not-holder');
    expect(json((await kim(home, ['grant', 'status', 'ka', '--json'])).stdout)).toMatchObject({ state: 'held' });
  });

  it('a release without the contract protection check is refused: unreadable counts as needed', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    const r = await kim(home, ['grant', 'release', 'ka', '--session', 'sess-a', '--json']);
    expect(r.code).toBe(1);
    expect(json(r.stdout).refusals[0].refusal).toBe('contract-needs-lease');
  });

  it('R14-b: a wait or status on an id that no lease carries is refused unknown-request', async () => {
    const home = fresh();
    const w = await kim(home, ['grant', 'wait', 'nothing', '--json']);
    expect(w.code).toBe(2);
    expect(json(w.stdout).refusal).toBe('unknown-request');
    expect((await kim(home, ['grant', 'status', 'nothing'])).code).toBe(2);
  });

  it('R14-a: a wait on a withdrawn request ends with that event', async () => {
    const home = fresh();
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-a', '--key', 'ka']);
    await kim(home, ['grant', 'request', 'm1', '--session', 'sess-b', '--key', 'kb']);
    expect((await kim(home, ['grant', 'release', 'kb', '--session', 'sess-b', '--json'])).code).toBe(0);
    const w = await kim(home, ['grant', 'wait', 'kb', '--json']);
    expect(w.code).toBe(1);
    expect(json(w.stdout)).toMatchObject({ state: 'ended', event: 'withdrawn' });
  });

  it('R14-e: a free resource is granted with no work item and nothing else to read', async () => {
    const home = fresh();
    const r = await kim(home, ['grant', 'request', 'm2', '--session', 'sess-a', '--key', 'k2', '--json']);
    expect(r.code, r.stderr).toBe(0);
    expect(json(r.stdout)).toMatchObject({ state: 'held', leases: [{ taskId: null, state: 'granted' }] });
  });

  it('needs a session id', async () => {
    const home = fresh();
    const r = await kim(home, ['grant', 'request', 'm1']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('--session');
  });
});
