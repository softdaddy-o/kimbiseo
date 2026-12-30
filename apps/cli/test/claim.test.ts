import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim claim`, `kim submit`, `kim handback` and the worker views (`kim ls --by`, `kim sessions --by`) for work done outside the dispatcher.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

async function externalReady(h: TestHome, text: string): Promise<string> {
  const id = await seedTask(h, text, { state: 'ready' });
  expect((await kim(h, ['task', 'executor', id, 'external'])).code).toBe(0);
  return id;
}

describe('kim claim / submit / handback', () => {
  it('a person claim shows the task as running with its worker, then submit finishes it', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await externalReady(h, 'outside work');
    const c = await kim(h, ['claim', id, '--for', 'person:min', '--json']);
    expect(c.code).toBe(0);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.state).toBe('running');
    const ls = JSON.parse((await kim(h, ['ls', '--state', 'running', '--by', 'person:min', '--json'])).stdout) as { tasks: Array<{ id: string; worker: { kind: string; id: string } }> };
    expect(ls.tasks.map((t) => t.id)).toEqual([id]);
    expect(ls.tasks[0]!.worker).toEqual({ kind: 'person', id: 'person:min', actor: 'person:min' });
    const none = JSON.parse((await kim(h, ['ls', '--state', 'running', '--by', 'kim', '--json'])).stdout) as { tasks: unknown[] };
    expect(none.tasks).toEqual([]);
    const sess = JSON.parse((await kim(h, ['sessions', '--by', 'elsewhere', '--json'])).stdout) as unknown[];
    expect(sess).toHaveLength(1);
    expect((await kim(h, ['show', id])).stdout).toMatch(/by person:min \(person, due /);
    expect((await kim(h, ['sessions', '--by', 'elsewhere'])).stdout).toMatch(/#\d+\s+running\s+.*by person:min/);
    expect((await kim(h, ['claim', id, '--for', 'person:other'])).code).toBe(2);
    const s = await kim(h, ['submit', id, '--next', 'continue later']);
    expect(s.code).toBe(0);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.state).not.toBe('running');
  });

  it('a submitted result that waits for the owner says so, not "the task is now running"; a result taken at once names the new state', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'outside work for review', { state: 'ready', ack: 'user' });
    expect((await kim(h, ['task', 'executor', id, 'external'])).code).toBe(0);
    expect((await kim(h, ['claim', id, '--for', 'person:min'])).code).toBe(0);
    const file = join(h.home, 'result.md');
    writeFileSync(file, 'what landed');
    // no kind: refused with a command to repeat per kind, nothing is stored, the claim goes on
    const bare = await kim(h, ['submit', id, '--result', file, '--summary', "it's in", '--keep-grants']);
    expect(bare.code).toBe(2);
    for (const k of ['done', 'progress', 'blocked']) expect(bare.stderr).toContain(`kim submit ${id} --result '${file}' --kind ${k} --summary 'it'\\''s in' --keep-grants  # `);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout)).toMatchObject({ openAsks: [] });
    const s = await kim(h, ['submit', id, '--result', file, '--kind', 'done']);
    expect(s.code).toBe(0);
    expect(s.stdout).toContain(`submitted #${id}: the result waits for the owner's review`);
    expect((JSON.parse((await kim(h, ['show', id, '--json'])).stdout).openAsks as Array<{ kind: string }>).map((a) => a.kind)).toEqual(['result_review']);
    const auto = await externalReady(h, 'outside work taken at once');
    expect((await kim(h, ['claim', auto, '--for', 'person:min'])).code).toBe(0);
    expect((await kim(h, ['submit', auto, '--result', file, '--kind', 'done'])).stdout).toContain(`submitted #${auto}: the task is now done`);
  });

  it('handback ends the claim; claiming a task the dispatcher owns is refused', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await externalReady(h, 'outside work');
    expect((await kim(h, ['claim', id, '--for', 'owner'])).code).toBe(0);
    expect((await kim(h, ['handback', id, '--note', 'cannot do it'])).code).toBe(0);
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.state).toBe('ready');
    const kimTask = await seedTask(h, 'dispatcher work', { state: 'backlog' });
    const r = await kim(h, ['claim', kimTask, '--for', 'person:min']);
    expect(r.code).toBe(2);
  });
});

describe('a session that declares itself', () => {
  it('claims for itself, is the only one who can submit, and shows as the worker', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await externalReady(h, 'session work');
    const guid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    h.env.KIM_SESSION_ID = guid;
    const c = await kim(h, ['claim', id]);
    expect(c.code).toBe(0);
    const ls = JSON.parse((await kim(h, ['ls', '--by', `declared:${guid}`, '--json'])).stdout) as { tasks: Array<{ id: string }> };
    expect(ls.tasks.map((t) => t.id)).toEqual([id]);
    h.env.KIM_SESSION_ID = '1f8fad5b-d9cb-469f-a165-70867728950e';
    expect((await kim(h, ['submit', id, '--next', 'x'])).code).toBe(2);
    h.env.KIM_SESSION_ID = guid;
    expect((await kim(h, ['submit', id, '--next', 'later'])).code).toBe(0);
  });

  it('an id that is not a GUID is refused, never read as the owner', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await externalReady(h, 'session work');
    h.env.KIM_SESSION_ID = 'not-a-guid';
    const r = await kim(h, ['claim', id]);
    expect(r.code).not.toBe(0);
    delete h.env.KIM_SESSION_ID;
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.state).toBe('ready');
  });
});

describe('handback --to (A5)', () => {
  it('refuses actors that are not valid before anything is sent', async () => {
    const h = makeHome();
    homes.push(h);
    const r = await kim(h, ['handback', '1', '--to', 'nonsense,person:mina']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/--to is kim, inherit, or actors separated by commas/);
  });
});

describe('grants of a claimed worker (13.9)', () => {
  it('a request takes the claimed task by default, shows who works it, and submit reminds or releases', async () => {
    const h = makeHome();
    homes.push(h);
    const pluginsFile = join(h.home, 'config', 'plugins.json');
    const plugins = JSON.parse(readFileSync(pluginsFile, 'utf8')) as { plugins: unknown[] };
    plugins.plugins.push({ id: 'fake-res', slot: 'resource', package: '@kimbiseo/resource-fake', options: { world: { m1: { present: true, available: true } } } });
    writeFileSync(pluginsFile, JSON.stringify(plugins));
    const dir = join(h.home, 'config', 'resources.d');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'm1.json'), JSON.stringify({ schemaVersion: 1, id: 'm1', plugin: 'fake', capacity: 1, readCapacity: 1, startWithinMin: null }));
    const id = await externalReady(h, 'needs a machine');
    const guid = '2f8fad5b-d9cb-469f-a165-70867728950e';
    h.env.KIM_SESSION_ID = guid;
    expect((await kim(h, ['claim', id])).code).toBe(0);
    const g = await kim(h, ['grant', 'request', 'm1', '--key', 'kg', '--json']);
    expect(g.code, g.stderr).toBe(0);
    const leases = JSON.parse((await kim(h, ['grant', 'list', '--json'])).stdout) as Array<{ holder: string; taskId: string | null; state: string }>;
    expect(leases[0]).toMatchObject({ holder: guid, taskId: id, state: 'granted' });
    // the end of the claim gives the session's grants for the task back, and the answer says so
    const s = await kim(h, ['submit', id, '--next', 'later']);
    expect(s.code).toBe(0);
    expect(s.stdout).toMatch(/released m1/);
    expect(JSON.parse((await kim(h, ['grant', 'list', '--json'])).stdout).filter((l: { state: string }) => l.state === 'granted')).toEqual([]);
    // --keep-grants: the next step uses the same machine, so the grant stays and the answer names it
    expect((await kim(h, ['claim', id])).code).toBe(0);
    expect((await kim(h, ['grant', 'request', 'm1', '--key', 'kg2', '--json'])).code).toBe(0);
    const k = await kim(h, ['submit', id, '--next', 'again', '--keep-grants']);
    expect(k.code).toBe(0);
    expect(k.stdout).not.toMatch(/released m1/);
    expect(k.stderr).toMatch(/still holding m1/);
    // a handback by the holder gives it back too
    expect((await kim(h, ['claim', id])).code).toBe(0);
    const r = await kim(h, ['handback', id]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/released m1/);
  });

  it('a forced release by the owner releases nothing of the claimer: the answer lists the grant as held', async () => {
    const h = makeHome();
    homes.push(h);
    const pluginsFile = join(h.home, 'config', 'plugins.json');
    const plugins = JSON.parse(readFileSync(pluginsFile, 'utf8')) as { plugins: unknown[] };
    plugins.plugins.push({ id: 'fake-res', slot: 'resource', package: '@kimbiseo/resource-fake', options: { world: { m1: { present: true, available: true } } } });
    writeFileSync(pluginsFile, JSON.stringify(plugins));
    const dir = join(h.home, 'config', 'resources.d');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'm1.json'), JSON.stringify({ schemaVersion: 1, id: 'm1', plugin: 'fake', capacity: 1, readCapacity: 1, startWithinMin: null }));
    const id = await externalReady(h, 'forced');
    const guid = '4f8fad5b-d9cb-469f-a165-70867728950e';
    h.env.KIM_SESSION_ID = guid;
    expect((await kim(h, ['claim', id])).code).toBe(0);
    expect((await kim(h, ['grant', 'request', 'm1', '--key', 'kf', '--json'])).code).toBe(0);
    delete h.env.KIM_SESSION_ID;
    const r = await kim(h, ['handback', id, '--force', '--json']);
    expect(r.code, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout) as { ok: boolean; grants: { released: unknown[]; held: Array<{ resourceId: string }> } };
    expect(doc.ok).toBe(true);
    expect(doc.grants.released).toEqual([]);
    expect(doc.grants.held.map((g) => g.resourceId)).toEqual(['m1']);
    expect((JSON.parse((await kim(h, ['grant', 'list', '--json'])).stdout) as Array<{ state: string }>)[0]).toMatchObject({ state: 'granted' });
  });

  it('claim --grant asks for the task needs in the same call; with --json one document holds the claim and the grant', async () => {
    const h = makeHome();
    homes.push(h);
    const pluginsFile = join(h.home, 'config', 'plugins.json');
    const plugins = JSON.parse(readFileSync(pluginsFile, 'utf8')) as { plugins: unknown[] };
    plugins.plugins.push({ id: 'fake-res', slot: 'resource', package: '@kimbiseo/resource-fake', options: { world: { m1: { present: true, available: true } } } });
    writeFileSync(pluginsFile, JSON.stringify(plugins));
    const dir = join(h.home, 'config', 'resources.d');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'm1.json'), JSON.stringify({ schemaVersion: 1, id: 'm1', plugin: 'fake', capacity: 1, readCapacity: 1, startWithinMin: null }));
    const id = await seedTask(h, 'needs m1', { state: 'ready', needs: [{ resource: 'm1', mode: 'exclusive' }] });
    expect((await kim(h, ['task', 'executor', id, 'external'])).code).toBe(0);
    h.env.KIM_SESSION_ID = '3f8fad5b-d9cb-469f-a165-70867728950e';
    const c = await kim(h, ['claim', id, '--grant', '--json']);
    expect(c.code, c.stderr).toBe(0);
    const doc = JSON.parse(c.stdout) as { ok: boolean; grant: unknown };
    expect(doc.ok).toBe(true);
    expect(doc.grant).toBeTruthy();
    const leases = JSON.parse((await kim(h, ['grant', 'list', '--json'])).stdout) as Array<{ holder: string; taskId: string | null }>;
    expect(leases[0]).toMatchObject({ holder: '3f8fad5b-d9cb-469f-a165-70867728950e', taskId: id });
  });
});

describe('a refused claim says what to do next', () => {
  it('names the way out for a dispatcher task and for a claimer that is not a session', async () => {
    const h = makeHome();
    homes.push(h);
    const kimTask = await seedTask(h, 'for the dispatcher', { state: 'ready' });
    const ext = await externalReady(h, 'outside work');
    h.env.KIM_SESSION_ID = '2f8fad5b-d9cb-469f-a165-70867728950e';
    const a = await kim(h, ['claim', kimTask]);
    expect(a.code).toBe(2);
    expect(a.stderr).toMatch(/refused: autonomous-task \(.*kim task executor <id> external/);
    // The owner (no KIM_SESSION_ID) is not a session.
    delete h.env.KIM_SESSION_ID;
    const b = await kim(h, ['claim', ext]);
    expect(b.code).toBe(2);
    expect(b.stderr).toMatch(/refused: claimer-must-be-a-session \(.*KIM_TOKEN unset and KIM_SESSION_ID set/);
    h.env.KIM_SESSION_ID = '2f8fad5b-d9cb-469f-a165-70867728950e';
    const c = await kim(h, ['submit', ext, '--next', 'x']);
    expect(c.stderr).toMatch(/refused: no-claim \(.*identity that claimed/);
  });
});
