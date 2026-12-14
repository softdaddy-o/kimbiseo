import { afterEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { loadPackLayer, testPack } from '@kimbiseo/packs';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { tmp, write } from './helpers.js';

// Layer 3 of the built-in persona and pack roles (core-extensions 4.17.3, 4.17.4): what a pack provides is read into the layer;
// a role whose ops leave its site's set is not loaded and is reported, and the rest of the pack still applies.

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

function pack(root: string, id: string, provides: Record<string, unknown>, files: Record<string, unknown>): string {
  const dir = join(root, 'packs-src', id);
  write(dir, { 'package.json': { name: `@p/${id}`, version: '1.0.0', kimbiseo: { kind: 'pack', id, apiVersion: '1.0', provides } }, ...files });
  return dir;
}

function setup(packs: Array<{ id: string; dir: string }>) {
  const home = tmp('persona-layer');
  dirs.push(home);
  const configDir = join(home, 'config');
  write(configDir, { 'packs.json': { schemaVersion: 1, packs: packs.map((p) => ({ id: p.id, enabled: true, source: { path: p.dir } })) } });
  return { home, configDir };
}

describe('pack layer: persona, site prompts and roles', () => {
  it('reads site prompts, persona defaults with instructions, and valid roles; refuses roles outside their site', () => {
    const root = tmp('persona-src');
    dirs.push(root);
    const a = pack(
      root,
      'secretary',
      { judgmentPrompts: { inbox: 'prompts/inbox.md' }, persona: { name: 'Jeeves', tone: 'polite', instructions: ['persona/*.md'] }, roles: ['roles/*.json'] },
      {
        'prompts/inbox.md': 'PACK INBOX PROMPT\n',
        'persona/a.md': 'PACK RULE A',
        'persona/b.md': 'PACK RULE B',
        'roles/supervisor.json': { id: 'supervisor', prompt: 'roles/supervisor.md', site: 'inbox', ops: ['create', 'drop'], wake: { kind: 'event', event: 'health.level_changed' } },
        'roles/supervisor.md': 'You watch the health score.',
        'roles/greedy.json': { id: 'greedy', prompt: 'roles/supervisor.md', site: 'wait', ops: ['resolve-judgment', 'create'], wake: { kind: 'schedule', schedule: 'daily' } },
        'roles/chat.json': { id: 'chat', prompt: 'roles/supervisor.md', site: 'thread', ops: ['note'], wake: { kind: 'channel' } },
        'roles/noprompt.json': { id: 'noprompt', prompt: 'roles/missing.md', site: 'inbox', ops: ['drop'], wake: { kind: 'channel' } },
      },
    );
    const { home, configDir } = setup([{ id: 'secretary', dir: a }]);
    const layer = loadPackLayer({ home, configDir });
    expect(layer.failures).toEqual([]);
    expect(layer.judgmentPrompts).toEqual([expect.objectContaining({ packId: 'secretary', site: 'inbox', text: 'PACK INBOX PROMPT' })]);
    expect(layer.persona).toEqual([{ packId: 'secretary', name: 'Jeeves', tone: 'polite', instructions: ['PACK RULE A', 'PACK RULE B'] }]);
    expect(layer.roles.map((r) => r.id)).toEqual(['supervisor']);
    expect(layer.roles[0]).toMatchObject({ promptText: 'You watch the health score.', profile: 'judgment' });
    const invalid = Object.fromEntries(layer.invalid.map((x) => [x.what, x.reason]));
    expect(invalid['role greedy']).toMatch(/create are not allowed at site wait/);
    expect(invalid['role chat']).toMatch(/bound to a channel handles the inbox site/);
    expect(invalid['role noprompt']).toMatch(/must name exactly one file/);
    expect(layer.applied.map((p) => p.id)).toEqual(['secretary']);
  });

  it('a role prompt outside the pack or a broken role file refuses only that role; kim pack test reports refused roles', () => {
    const root = tmp('persona-src');
    dirs.push(root);
    const a = pack(
      root,
      'mixed',
      { roles: ['roles/*.json'], persona: { instructions: ['persona/none-*.md'] } },
      {
        'roles/escape.json': { id: 'escape', prompt: '../../outside.md', site: 'inbox', ops: ['drop'], wake: { kind: 'channel' } },
        'roles/ok.json': { id: 'ok', prompt: 'ok.md', site: 'thread', ops: ['note'], wake: { kind: 'event', event: 'x' } },
        'ok.md': 'fine',
        'roles/zz-dup.json': { id: 'ok', prompt: 'ok.md', site: 'thread', ops: ['note'], wake: { kind: 'event', event: 'x' } },
      },
    );
    const { home, configDir } = setup([{ id: 'mixed', dir: a }]);
    const layer = loadPackLayer({ home, configDir });
    expect(layer.failures).toEqual([]);
    expect(layer.roles.map((r) => r.id)).toEqual(['ok']);
    expect(layer.invalid.map((x) => x.what).sort()).toEqual(['role escape', 'role ok']);
    expect(layer.invalid.find((x) => x.what === 'role escape')?.reason).toMatch(/outside the pack folder/);
    expect(layer.warnings.join(' ')).toMatch(/persona instructions "persona\/none-\*\.md" match no file/);
    const results = testPack({ paths: { home, configDir }, coreVersion: '0.0.0' }, 'mixed');
    expect(results.find((r) => r.name === 'roles')).toMatchObject({ status: 'fail', detail: expect.stringMatching(/role escape/) });
  });

  it('a site prompt that names no file in the pack leaves the pack out', () => {
    const root = tmp('persona-src');
    dirs.push(root);
    const a = pack(root, 'broken', { judgmentPrompts: { thread: 'prompts/none.md' } }, {});
    const { home, configDir } = setup([{ id: 'broken', dir: a }]);
    const layer = loadPackLayer({ home, configDir });
    expect(layer.failures[0]).toMatchObject({ packId: 'broken' });
    expect(layer.judgmentPrompts).toEqual([]);
  });
});
