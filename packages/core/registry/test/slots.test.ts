import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PolicyManifestSchema, TrackerManifestSchema, nullLogger, systemClock } from '@kimbiseo/contracts';
import { loadRegistry, runConformance } from '@kimbiseo/registry';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function folder(slot: string, manifest: string, body: string, name = slot): string {
  const root = mkdtempSync(join(tmpdir(), 'kb-slot-'));
  dirs.push(root);
  const dir = join(root, name);
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '0.1.0', type: 'module', kimbiseo: { slot, apiVersion: '1.0.0', entry: './index.mjs' } }));
  writeFileSync(join(dir, 'index.mjs'), `export const manifest = { slot: '${slot}', apiVersion: '1.0.0', capabilities: ${manifest} };\nexport function create(ctx) { ${body} }\n`);
  return root;
}

const load = (root: string) => loadRegistry({ builtin: [], dropInDir: root, clock: systemClock, logger: nullLogger });

const TRACKER_BODY = `return { id: ctx.id, fetch: async () => [], mapRemote: (r) => r, mapState: () => null, pushStatus: async () => ({ version: '1' }), pushComment: async () => ({ externalCommentId: 'c' }) };`;
const POLICY_BODY = `return { actions: ['command', 'tracker.write'], irreversible: ['command'], check: async () => ({ verdict: 'allow', reason: 'ok' }) };`;

describe('the tracker slot', () => {
  it('loads a plugin whose capabilities match its manifest', async () => {
    const r = await load(folder('tracker', `{ mark: false, conditionalMark: false, versioned: false }`, TRACKER_BODY));
    expect(r.failures).toEqual([]);
    expect(r.trackers.get('tracker')).toBeDefined();
    expect(r.trackers.list()).toEqual([{ id: 'tracker', capabilities: { mark: false, conditionalMark: false, versioned: false } }]);
  });
  it('refuses a plugin that declares mark without having it', async () => {
    const r = await load(folder('tracker', `{ mark: true, conditionalMark: false, versioned: false }`, TRACKER_BODY));
    expect(r.failures[0]?.message).toMatch(/mark/);
    expect(r.trackers.get('tracker')).toBeUndefined();
  });
  it('refuses conditionalMark without mark', async () => {
    const body = `${TRACKER_BODY.replace('return {', 'return { mark: async () => {},')}`;
    const r = await load(folder('tracker', `{ mark: true, conditionalMark: true, versioned: false }`, body));
    expect(r.failures).toEqual([]);
    const bad = await load(folder('tracker', `{ mark: false, conditionalMark: true, versioned: false }`, TRACKER_BODY));
    expect(bad.failures[0]?.message).toMatch(/conditionalMark/);
  });
  it('refuses a plugin that lacks a method of the interface', async () => {
    const r = await load(folder('tracker', `{ mark: false, conditionalMark: false, versioned: false }`, `return { id: ctx.id, fetch: async () => [] };`));
    expect(r.failures[0]?.message).toMatch(/interface/);
  });
  it('without testSeed the contract suite is skipped, never passed', async () => {
    const r = await load(folder('tracker', `{ mark: false, conditionalMark: false, versioned: false }`, TRACKER_BODY));
    const res = await runConformance(r, 'tracker');
    expect(res).toEqual([expect.objectContaining({ status: 'skip' })]);
  });
  it('the manifest schema rejects a missing capability', () => {
    expect(TrackerManifestSchema.safeParse({ slot: 'tracker', apiVersion: '1', capabilities: { mark: true } }).success).toBe(false);
  });
});

describe('the policy slot', () => {
  it('loads a plugin and runs its suite, which needs no external system', async () => {
    const r = await load(folder('policy', `{ actions: ['command', 'tracker.write'], irreversible: ['command'] }`, POLICY_BODY));
    expect(r.failures).toEqual([]);
    expect(r.policies.plugins()).toHaveLength(1);
    const res = await runConformance(r, 'policy');
    expect(res.length).toBeGreaterThanOrEqual(4);
    expect(res.filter((x) => x.status !== 'pass')).toEqual([]);
  });
  it('refuses a plugin whose actions differ from its manifest', async () => {
    const r = await load(folder('policy', `{ actions: ['command'], irreversible: [] }`, POLICY_BODY));
    expect(r.failures[0]?.message).toMatch(/differ/);
  });
  it('refuses irreversible actions that are not among the actions', async () => {
    const body = `return { actions: ['command'], irreversible: ['artifact.publish'], check: async () => ({ verdict: 'allow', reason: 'ok' }) };`;
    const r = await load(folder('policy', `{ actions: ['command'], irreversible: ['artifact.publish'] }`, body));
    expect(r.failures[0]?.message).toMatch(/irreversible/);
  });
  it('a plugin that breaks the result shape fails the suite', async () => {
    const body = `return { actions: ['command'], irreversible: [], check: async () => ({ verdict: 'deny', reason: 'x', rewrite: 1 }) };`;
    const r = await load(folder('policy', `{ actions: ['command'], irreversible: [] }`, body));
    const res = await runConformance(r, 'policy');
    expect(res.some((x) => x.status === 'fail')).toBe(true);
  });
  it('the manifest schema rejects a missing field', () => {
    expect(PolicyManifestSchema.safeParse({ slot: 'policy', apiVersion: '1', capabilities: { actions: [] } }).success).toBe(false);
  });
});
