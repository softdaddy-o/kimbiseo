import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { MappedTaskState, RemoteIssue, TrackerPlugin } from '@kimbiseo/contracts';
import { RemoteViewSchema } from '@kimbiseo/contracts';
import { FakeJiraWorld, createTestRegistry, jiraDoc, runConformance, startFakeJira } from '@kimbiseo/sdk/testing';
import type { FakeJira } from '@kimbiseo/sdk/testing';

const open: FakeJira[] = [];
afterEach(async () => {
  for (const s of open.splice(0)) await s.close();
});

async function boot(options: Record<string, unknown> = {}, world = new FakeJiraWorld()) {
  const jira = await startFakeJira(world);
  open.push(jira);
  const registry = await createTestRegistry({ plugins: [{ id: 'jira', package: '@kimbiseo/tracker-jira', options: { baseUrl: jira.url, write: true, testProject: 'PROJ', ...options } }] });
  return { jira, world: jira.world, registry, plugin: registry.trackers.get('jira') as TrackerPlugin };
}

const view = async (p: TrackerPlugin, id: string) => {
  const [raw] = await p.fetch([id]);
  if (!raw) throw new Error(`not found ${id}`);
  return RemoteViewSchema.parse(p.mapRemote(raw));
};

describe('tracker-jira through the registry', () => {
  it('loads as a tracker plugin with the capabilities of its manifest', async () => {
    const { registry } = await boot();
    expect(registry.failures).toEqual([]);
    expect(registry.list()).toEqual([expect.objectContaining({ id: 'jira', slot: 'tracker', status: 'loaded' })]);
    expect(registry.trackers.list()).toEqual([{ id: 'jira', capabilities: { mark: true, conditionalMark: false, versioned: true } }]);
  });

  it('passes the whole tracker contract suite against the fake Jira, with nothing skipped', async () => {
    const { registry } = await boot();
    const results = await runConformance(registry, 'jira');
    expect(results.length).toBeGreaterThanOrEqual(8);
    expect(results.filter((r) => r.status !== 'pass')).toEqual([]);
    expect(new Set(results.map((r) => r.name)).size).toBe(results.length);
  });

  it('declares the priority levels of its table', async () => {
    const { plugin } = await boot();
    expect(plugin.priorityLevels).toEqual([100, 300, 500, 700, 900]);
  });
});

describe('settings', () => {
  const failures = async (options: Record<string, unknown>) => (await createTestRegistry({ plugins: [{ id: 'jira', package: '@kimbiseo/tracker-jira', options }] })).failures;

  it('refuses to load without an address', async () => {
    expect((await failures({})).length).toBe(1);
  });
  it('refuses an address that carries credentials, and one that is not http(s)', async () => {
    expect((await failures({ baseUrl: `https://user:pw${'@'}jira.example.com` })).length).toBe(1);
    expect((await failures({ baseUrl: 'ftp://jira.example.com' })).length).toBe(1);
  });
  it('refuses a mapping from a newer format and one without a version', async () => {
    expect((await failures({ baseUrl: 'http://127.0.0.1:1', mapping: { schemaVersion: 2 } })).length).toBe(1);
    expect((await failures({ baseUrl: 'http://127.0.0.1:1', mapping: { states: {} } })).length).toBe(1);
    expect((await failures({ baseUrl: 'http://127.0.0.1:1', mapping: { schemaVersion: 0 } })).length).toBe(1);
  });
  it('merges a mapping overlay key by key over the built-in table', async () => {
    const { plugin } = await boot({ mapping: { schemaVersion: 1, states: { waiting: 'Blocked' }, priorities: { Critical: 1000 } } });
    expect(plugin.mapState('waiting', {})).toBe('Blocked');
    expect(plugin.mapState('running', {})).toBe('In Progress');
    expect(plugin.priorityLevels).toContain(1000);
  });
  it('does not write unless it is told to: nothing but reads reaches Jira and the mark is refused', async () => {
    const { plugin, world } = await boot({ write: false });
    const key = world.addIssue().key;
    const ref = { tracker: 'jira', externalId: key };
    const a = await plugin.pushStatus(ref, { mapped: 'In Progress', summary: 's' });
    expect(a).toEqual({ version: (await view(plugin, key)).version, skipped: true });
    expect(await plugin.pushComment(ref, { localRef: 'r1', text: 'hello' })).toEqual({ externalCommentId: 'skipped:r1', skipped: true });
    expect(await plugin.mark!(key, 'cmd')).toEqual({ refused: expect.stringMatching(/turned off/) });
    expect(world.writes()).toEqual([]);
    expect(world.get(key).status).toBe('To Do');
  });
});

// ---- the mapping table, one test per row -------------------------------------------------------------

describe('state table (local state to Jira status)', () => {
  const rows: Array<[MappedTaskState, string | null]> = [
    ['backlog', 'To Do'],
    ['ready', 'To Do'],
    ['running', 'In Progress'],
    ['waiting', null],
    ['held', null],
    ['done', 'Done'],
  ];
  for (const [state, status] of rows) {
    it(`${state} maps to ${status === null ? 'no status change' : status}`, async () => {
      const { plugin } = await boot();
      expect(plugin.mapState(state, {})).toBe(status);
      expect(plugin.mapState(state, { waitLabel: 'ci', askId: 'a1' })).toBe(status);
    });
  }
});

describe('priority table', () => {
  const rows: Array<[string | undefined, number]> = [
    ['Highest', 900],
    ['High', 700],
    ['Medium', 500],
    ['Low', 300],
    ['Lowest', 100],
    ['high', 700],
    ['Unheard Of', 500],
    [undefined, 500],
  ];
  for (const [name, value] of rows) {
    it(`${name ?? '(no priority)'} reads as ${value}`, async () => {
      const { plugin, world } = await boot();
      const row = world.addIssue({ priority: name ?? 'Medium' });
      if (name === undefined) (row as { priority: unknown }).priority = null;
      expect((await view(plugin, row.key)).priority).toBe(value);
    });
  }
});

describe('closure table', () => {
  const rows: Array<[string, string | undefined, 'done' | 'cancelled' | null]> = [
    ['To Do', undefined, null],
    ['In Progress', undefined, null],
    ['Done', 'Done', 'done'],
    ['Done', 'Fixed', 'done'],
    ['Done', "Won't Do", 'cancelled'],
    ['Done', 'duplicate', 'cancelled'],
    ['Done', 'Declined', 'cancelled'],
  ];
  for (const [status, resolution, closed] of rows) {
    it(`status ${status}${resolution ? ` with resolution ${resolution}` : ''} is ${closed ?? 'open'}`, async () => {
      const { plugin, world } = await boot();
      const key = world.addIssue().key;
      world.setStatus(key, status, resolution);
      expect((await view(plugin, key)).closed).toBe(closed);
    });
  }
});

describe('assignable statuses', () => {
  const rows: Array<[string, boolean]> = [
    ['To Do', true],
    ['Backlog', true],
    ['open', true],
    ['In Progress', false],
    ['In Review', false],
  ];
  for (const [status, ok] of rows) {
    it(`${status} ${ok ? 'can' : 'cannot'} be handed over`, async () => {
      const { plugin, world } = await boot();
      const key = world.addIssue({ status }).key;
      const v = await view(plugin, key);
      if (ok) expect(v.assignBlock).toBeNull();
      else expect(v.assignBlock).toMatch(new RegExp(status));
    });
  }
  it('a closed issue carries no assignBlock (the core refuses it as closed first)', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    world.setStatus(key, 'Done');
    expect((await view(plugin, key)).assignBlock).toBeNull();
  });
});

// ---- reading -------------------------------------------------------------------------------------------

describe('reading an issue', () => {
  it('maps title, description, state, link and the comments (text only)', async () => {
    const { plugin, world, jira } = await boot();
    const row = world.addIssue({ summary: 'Fix it', description: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'line one' }, { type: 'hardBreak' }, { type: 'text', text: 'line two' }] }, { type: 'bulletList', content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a' }] }] }] }] } });
    world.comment(row.key, 'first', 'Ann');
    world.comment(row.key, '/answer yes', 'Bob');
    const v = await view(plugin, row.key);
    expect(v).toMatchObject({ id: row.key, title: 'Fix it', body: 'line one\nline two\n- a', state: 'To Do', url: `${jira.url}/browse/${row.key}`, linkMark: null, closed: null, reopened: false });
    expect(v.comments.map((c) => [c.text, c.by])).toEqual([['first', 'Ann'], ['/answer yes', 'Bob']]);
  });

  it('leaves out an issue that does not exist and never sends a key that is not shaped like one', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    const before = world.requests.length;
    expect(await plugin.fetch(['NOPE-1', '../../x', 'a b', key])).toHaveLength(1);
    expect(world.requests.slice(before).every((r) => !r.path.includes('..'))).toBe(true);
    expect(world.requests.slice(before).filter((r) => r.path.endsWith('/NOPE-1'))).toHaveLength(1);
  });

  it('reads every page of comments', async () => {
    const world = new FakeJiraWorld();
    world.pageLimit = 2;
    const { plugin } = await boot({ pageSize: 2 }, world);
    const key = world.addIssue().key;
    for (let i = 0; i < 5; i++) world.comment(key, `c${i}`);
    expect((await view(plugin, key)).comments.map((c) => c.text)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4']);
  });

  it('keeps the id it was asked for, whatever case Jira answers with', async () => {
    const { plugin, world } = await boot();
    const row = world.addIssue({ key: 'PROJ-77' });
    const [raw] = await plugin.fetch([row.key]);
    expect((raw as RemoteIssue).id).toBe('PROJ-77');
  });

  it('a person editing title, description or priority changes the content part of the version, and a comment does not', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    const content = (v: string): string => v.slice(v.indexOf('~') + 1);
    const v0 = content((await view(plugin, key)).version);
    world.comment(key, 'hello');
    expect(content((await view(plugin, key)).version)).toBe(v0);
    world.edit(key, { summary: 'changed' });
    const v1 = content((await view(plugin, key)).version);
    expect(v1).not.toBe(v0);
    world.edit(key, { descriptionText: 'new text' });
    const v2 = content((await view(plugin, key)).version);
    expect(v2).not.toBe(v1);
    world.edit(key, { priority: 'High' });
    expect(content((await view(plugin, key)).version)).not.toBe(v2);
    world.setStatus(key, 'In Progress');
    expect((await view(plugin, key)).state).toBe('In Progress');
  });

  it('a version never repeats after a change, also when the content returns to an earlier value', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    const seen: string[] = [(await view(plugin, key)).version];
    for (const [status, summary] of [['Done', 'A'], ['To Do', 'B'], ['Done', 'A'], ['To Do', 'B']] as const) {
      world.setStatus(key, status);
      world.edit(key, { summary });
      seen.push((await view(plugin, key)).version);
    }
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('turns a comment of the older plain-string form into text as well', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    world.get(key).comments.push({ id: '9', body: 'plain old text', author: { displayName: 'X', accountId: 'x' }, created: '2030-01-01T00:00:00.000+0000' });
    expect((await view(plugin, key)).comments[0]?.text).toBe('plain old text');
  });
});

// ---- writing -------------------------------------------------------------------------------------------

describe('writing status and summary', () => {
  it('moves the issue by the transition that leads to the mapped status, and keeps one summary comment', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    const ref = { tracker: 'jira', externalId: key };
    await plugin.pushStatus(ref, { mapped: 'In Progress', summary: 'state: running' });
    expect(world.get(key).status).toBe('In Progress');
    expect(world.commentTexts(key)).toEqual(['[kimbiseo-status]\nstate: running']);
    await plugin.pushStatus(ref, { mapped: 'In Progress', summary: 'state: running; waiting for: ci' });
    expect(world.commentTexts(key)).toEqual(['[kimbiseo-status]\nstate: running; waiting for: ci']);
    expect((await view(plugin, key)).comments).toEqual([]);
  });

  it('a null mapped state writes the summary only', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    await plugin.pushStatus({ tracker: 'jira', externalId: key }, { mapped: null, summary: 'state: held' });
    expect(world.get(key).status).toBe('To Do');
    expect(world.commentTexts(key)).toHaveLength(1);
  });

  it('writes nothing when the status and the summary are already right', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    const ref = { tracker: 'jira', externalId: key };
    await plugin.pushStatus(ref, { mapped: 'In Progress', summary: 's' });
    const writes = world.writes().length;
    await plugin.pushStatus(ref, { mapped: 'In Progress', summary: 's' });
    expect(world.writes()).toHaveLength(writes);
  });

  it('says so when the workflow has no transition to the mapped status, and changes nothing', async () => {
    const world = new FakeJiraWorld();
    world.workflow = ['In Progress'];
    const { plugin } = await boot({}, world);
    const key = world.addIssue().key;
    await expect(plugin.pushStatus({ tracker: 'jira', externalId: key }, { mapped: 'Done', summary: 's' })).rejects.toThrow(/no transition from "To Do" to "Done"/);
    expect(world.get(key).status).toBe('To Do');
    expect(world.commentTexts(key)).toEqual([]);
  });

  it('refuses a stale expected version, also after a person edited the issue', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    const ref = { tracker: 'jira', externalId: key };
    const a = await plugin.pushStatus(ref, { mapped: 'In Progress', summary: 's' });
    world.edit(key, { summary: 'a person changed the title' });
    await expect(plugin.pushStatus(ref, { mapped: 'Done', summary: 's2', expectVersion: a.version })).rejects.toThrow(/stale/);
    expect(world.get(key).status).toBe('In Progress');
  });

  it('a comment pushed in between does not make the next state write stale', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    const ref = { tracker: 'jira', externalId: key };
    const a = await plugin.pushStatus(ref, { mapped: 'In Progress', summary: 's' });
    await plugin.pushComment(ref, { localRef: '1', text: 'hello' });
    await expect(plugin.pushStatus(ref, { mapped: 'Done', summary: 's2', expectVersion: a.version })).resolves.toBeDefined();
  });

  it('fails clearly for an issue that does not exist', async () => {
    const { plugin } = await boot();
    await expect(plugin.pushStatus({ tracker: 'jira', externalId: 'PROJ-404' }, { mapped: 'Done', summary: 's' })).rejects.toThrow(/not found/);
  });
});

describe('writing comments', () => {
  it('is idempotent by the local reference and hides the marker from the reader', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    const ref = { tracker: 'jira', externalId: key };
    const a = await plugin.pushComment(ref, { localRef: 'r/1 ]x', text: 'line1\nline2' });
    const b = await plugin.pushComment(ref, { localRef: 'r/1 ]x', text: 'line1\nline2' });
    expect(b).toEqual(a);
    expect(world.get(key).comments).toHaveLength(1);
    expect((await view(plugin, key)).comments).toEqual([expect.objectContaining({ id: a.externalCommentId, text: 'line1\nline2' })]);
  });

  it('different references make different comments, also when one reference starts with the other', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    const ref = { tracker: 'jira', externalId: key };
    const a = await plugin.pushComment(ref, { localRef: 'r1', text: 'x' });
    const b = await plugin.pushComment(ref, { localRef: 'r10', text: 'x' });
    expect(a.externalCommentId).not.toBe(b.externalCommentId);
  });
});

describe('link mark (chat assignment)', () => {
  it('writes, reads back, refuses another command and removes', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    expect(await plugin.mark!(key, 'cmd-1')).toBeUndefined();
    expect((await view(plugin, key)).linkMark).toBe('cmd-1');
    expect(await plugin.mark!(key, 'cmd-1')).toBeUndefined();
    expect(await plugin.mark!(key, 'cmd-2')).toEqual({ refused: expect.stringMatching(/already carries/) });
    expect((await view(plugin, key)).linkMark).toBe('cmd-1');
    await plugin.mark!(key, null);
    expect((await view(plugin, key)).linkMark).toBeNull();
    await expect(plugin.mark!(key, null)).resolves.toBeUndefined();
  });
  it('a person removing the mark by hand shows as no mark', async () => {
    const { plugin, world } = await boot();
    const key = world.addIssue().key;
    await plugin.mark!(key, 'cmd-1');
    delete world.get(key).props['kimbiseo.link'];
    expect((await view(plugin, key)).linkMark).toBeNull();
  });
});

// ---- accounts and failures --------------------------------------------------------------------------------

describe('account and failures', () => {
  it('sends the basic credentials from the named environment variables and never puts them in an error', async () => {
    process.env.KB_TEST_JIRA_USER = 'robot@example.com';
    process.env.KB_TEST_JIRA_TOKEN = 'tok-123';
    const world = new FakeJiraWorld();
    world.requireAuth = `Basic ${Buffer.from('robot@example.com:tok-123').toString('base64')}`;
    const { plugin } = await boot({ auth: { type: 'basic', userEnv: 'KB_TEST_JIRA_USER', tokenEnv: 'KB_TEST_JIRA_TOKEN' } }, world);
    world.addIssue();
    expect(await plugin.fetch(['PROJ-1'])).toHaveLength(1);
    process.env.KB_TEST_JIRA_TOKEN = 'wrong-secret';
    const err = await plugin.fetch(['PROJ-1']).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/401/);
    expect((err as Error).message).not.toContain('wrong-secret');
    expect((err as Error).message).not.toContain('robot@example.com');
    delete process.env.KB_TEST_JIRA_TOKEN;
    const missing = await plugin.fetch(['PROJ-1']).catch((e: Error) => e);
    expect((missing as Error).message).toBe('the environment variable KB_TEST_JIRA_TOKEN is not set');
  });

  it('sends a bearer token', async () => {
    process.env.KB_TEST_JIRA_PAT = 'pat-1';
    const world = new FakeJiraWorld();
    world.requireAuth = 'Bearer pat-1';
    const { plugin } = await boot({ auth: { type: 'bearer', tokenEnv: 'KB_TEST_JIRA_PAT' } }, world);
    world.addIssue();
    expect(await plugin.fetch(['PROJ-1'])).toHaveLength(1);
  });

  it('a rate limit and a server error are errors the core backs off on, with the retry hint', async () => {
    const { plugin, world } = await boot();
    world.addIssue();
    world.failNext = { status: 429, count: 1 };
    await expect(plugin.fetch(['PROJ-1'])).rejects.toThrow(/429.*retry after 30/);
    world.failNext = { status: 500, count: 1 };
    await expect(plugin.fetch(['PROJ-1'])).rejects.toThrow(/500/);
    expect(await plugin.fetch(['PROJ-1'])).toHaveLength(1);
  });

  it('times out instead of waiting for ever', async () => {
    const { plugin } = await boot({ timeoutMs: 150, baseUrl: 'http://127.0.0.1:9' });
    await expect(plugin.fetch(['PROJ-1'])).rejects.toThrow();
  });

  it('the contract test seed refuses to run against an address that is not loopback', async () => {
    const { plugin } = await boot({ baseUrl: 'http://jira.example.com' });
    await expect(plugin.testSeed!({ title: 't', body: 'b', priority: 1 })).rejects.toThrow(/loopback/);
  });

  it('the contract test seed needs its own option', async () => {
    const { plugin } = await boot({ testProject: undefined });
    await expect(plugin.testSeed!({ title: 't', body: 'b', priority: 1 })).rejects.toThrow(/testProject/);
  });
});

describe('ADF text', () => {
  it('writes one paragraph per line and reads it back', async () => {
    const { adfToText, textToAdf } = await import('@kimbiseo/tracker-jira');
    expect(adfToText(textToAdf('a\n\nb'))).toBe('a\n\nb'.replace('\n\n', '\n'));
    expect(adfToText(jiraDoc('x'))).toBe('x');
    expect(adfToText(null)).toBe('');
    expect(adfToText({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { text: '@Ann' } }, { type: 'text', text: ' hi ' }, { type: 'inlineCard', attrs: { url: 'https://example.com/x' } }] }] })).toBe('@Ann hi https://example.com/x');
  });
});

describe('the jira pack draft', () => {
  const pack = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../../../../packs/jira/${name}`, import.meta.url), 'utf8'));

  it('its mapping preset is the table the plugin ships with (one table, two places, pinned together)', async () => {
    const { DEFAULT_MAPPING, resolveMapping } = await import('@kimbiseo/tracker-jira');
    expect(pack('mapping.json')).toEqual(DEFAULT_MAPPING);
    expect(resolveMapping(pack('mapping.json'))).toEqual(DEFAULT_MAPPING);
  });

  it('its values example builds settings the plugin accepts, with the account as variable names only', async () => {
    const { OptionsSchema } = await import('@kimbiseo/tracker-jira');
    const v = pack('values.example.json') as { schemaVersion: number; baseUrl: string; userEnv: string; tokenEnv: string; write: boolean };
    expect(v.schemaVersion).toBe(1);
    const options = OptionsSchema.parse({ baseUrl: v.baseUrl, auth: { type: 'basic', userEnv: v.userEnv, tokenEnv: v.tokenEnv }, write: v.write, mapping: pack('mapping.json') });
    expect(options.write).toBe(false);
    expect(JSON.stringify(v)).not.toMatch(/token["']?\s*:\s*["'][^"']{20,}/i);
  });

  it('declares itself as a pack with the plugin it needs, and every file it names exists in the folder', () => {
    const pkg = pack('package.json') as { kimbiseo: { kind: string; id: string; apiVersion: string; requires: { slots: string[] }; provides: { plugins: string[]; settings: string[] }; configSchema: string } };
    expect(pkg.kimbiseo).toMatchObject({ kind: 'pack', id: 'jira', apiVersion: '1.0', requires: { slots: ['tracker'] } });
    expect(pkg.kimbiseo.provides.plugins).toEqual(['@kimbiseo/tracker-jira']);
    for (const f of [pkg.kimbiseo.configSchema, ...pkg.kimbiseo.provides.settings, 'values.example.json']) expect(() => pack(f)).not.toThrow();
  });
});
