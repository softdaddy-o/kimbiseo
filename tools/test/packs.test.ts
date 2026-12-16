import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ResourceDefSchema, redact } from '@kimbiseo/contracts';

// Checks the public pack drafts under packs/. The pack format is fixed by the installer later (M4); until then these
// tests hold each draft to what docs/architecture/packs.md says: manifest fields, values that are all declared, and
// resource files that the real resource schema accepts once the values are filled in.

const root = fileURLToPath(new URL('../../packs/', import.meta.url));
// Only the packs of this test's own format (other packs have their own tests).
const M7_PACKS = ['ci-routing', 'desktop-editor', 'desktop-presence', 'machine-health', 'p4'];
const packIds = readdirSync(root).filter((n) => statSync(join(root, n)).isDirectory() && M7_PACKS.includes(n));

const ManifestSchema = z.object({
  name: z.string().startsWith('@kimbiseo-packs/'),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  kimbiseo: z.object({
    kind: z.literal('pack'),
    id: z.string(),
    apiVersion: z.string().regex(/^\d+\.\d+$/),
    requires: z.object({ core: z.string(), slots: z.array(z.string()), packs: z.record(z.string(), z.object({ source: z.string(), range: z.string() })).optional() }),
    provides: z.record(z.string(), z.array(z.string())),
    configSchema: z.string(),
    permissions: z.object({ exec: z.array(z.string()), network: z.array(z.string()), files: z.array(z.string()) }),
    secrets: z.array(z.string()),
  }),
});

function* walk(dir: string): Generator<string> {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) yield* walk(p);
    else yield p;
  }
}

const read = (p: string) => readFileSync(p, 'utf8');
const json = (p: string): unknown => JSON.parse(read(p));
const PLACEHOLDER = /\$\{values\.([A-Za-z0-9_]+)\}/g;

/** The generic values each pack is rendered with. None of them is a real name or address. */
const SAMPLE: Record<string, Record<string, unknown>> = {
  'desktop-presence': { machine: 'example-pc', idleSeconds: 300, plugin: 'presence' },
  'desktop-editor': { machine: 'example-pc', processName: 'EditorApp.exe', projectPath: '/example/project', toolPortMin: 4100, toolPortMax: 4199 },
  p4: { machine: 'example-pc', server: 'p4.example.com:1666', client: 'example-client', pathClasses: [{ pattern: '//depot/tools/...', class: 'tools' }], submitClasses: ['tools'], unclassified: 'deny', checkCommand: '' },
  'machine-health': { machine: 'example-pc', paths: '/', cron: '*/15 * * * *' },
  'ci-routing': { resultDir: '/example/results', jobs: 'example-job', project: 'example-project', ciAddress: 'https://ci.example.com', stateFile: 'ci-routing.state.json', cron: '*/10 * * * *', priority: 2 },
};

function render(v: unknown, values: Record<string, unknown>): unknown {
  if (typeof v === 'string') {
    const whole = /^\$\{values\.([A-Za-z0-9_]+)\}$/.exec(v);
    if (whole) return values[whole[1]!];
    return v.replace(PLACEHOLDER, (_m, k: string) => String(values[k]));
  }
  if (Array.isArray(v)) return v.map((x) => render(x, values));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [render(k, values) as string, render(x, values)]));
  return v;
}

it('the five drafts of M7 are there', () => {
  expect(packIds.sort()).toEqual(['ci-routing', 'desktop-editor', 'desktop-presence', 'machine-health', 'p4']);
});

describe.each(packIds)('pack %s', (id) => {
  const dir = join(root, id);
  const manifest = ManifestSchema.parse(json(join(dir, 'package.json')));
  const schema = json(join(dir, manifest.kimbiseo.configSchema)) as { type: string; required?: string[]; properties: Record<string, { type: string; default?: unknown }> };

  it('has a manifest as in packs.md 1.2 whose id is the folder name', () => {
    expect(manifest.kimbiseo.id).toBe(id);
    expect(manifest.name).toBe(`@kimbiseo-packs/${id}`);
  });

  it('every path under provides matches at least one file', () => {
    for (const [what, patterns] of Object.entries(manifest.kimbiseo.provides)) {
      for (const pat of patterns) {
        if (what === 'plugins') continue; // plugin ids, not paths
        const [folder, file] = pat.split('/');
        const hits = file === '*.json' || file === '*.md' ? readdirSync(join(dir, folder!)).filter((n) => n.endsWith(file!.slice(1))) : [file];
        expect(hits.length, `${what}: ${pat}`).toBeGreaterThan(0);
      }
    }
  });

  it('the values schema is an object, every required value is declared, and defaults have the declared type', () => {
    expect(schema.type).toBe('object');
    for (const r of schema.required ?? []) expect(Object.keys(schema.properties)).toContain(r);
    for (const [k, p] of Object.entries(schema.properties)) {
      if (p.default === undefined) continue;
      const t = Array.isArray(p.default) ? 'array' : typeof p.default === 'number' && Number.isInteger(p.default) && p.type === 'integer' ? 'integer' : typeof p.default;
      expect([t, t === 'integer' ? 'number' : t], k).toContain(p.type === 'integer' ? 'integer' : p.type);
    }
  });

  it('every ${values.x} in the pack is declared in the values schema, and the sample values cover the schema', () => {
    for (const file of walk(dir)) {
      if (!/\.(json|mjs|md)$/.test(file) || file.endsWith('config.schema.json')) continue;
      for (const m of read(file).matchAll(PLACEHOLDER)) {
        if (file.endsWith('.md')) continue;
        expect(Object.keys(schema.properties), `${relative(dir, file)} uses ${m[0]}`).toContain(m[1]);
      }
    }
    const sample = SAMPLE[id]!;
    for (const r of schema.required ?? []) expect(Object.keys(sample), `sample lacks ${r}`).toContain(r);
    for (const k of Object.keys(sample)) expect(Object.keys(schema.properties), `sample has unknown ${k}`).toContain(k);
  });

  it('declares no secret value and carries no personal or product name', () => {
    expect(redact(manifest)).toEqual(manifest);
    const text = [...walk(dir)].map(read).join('\n').toLowerCase();
    // the word is built from two parts so this file does not hold it itself
    expect(text).not.toContain(['per', 'force'].join(''));
    expect(text).not.toMatch(/password\s*[:=]\s*["'][^$"']/);
  });

  it('resource files render into files the resource schema accepts', () => {
    const resDir = join(dir, 'resources.d');
    let files: string[] = [];
    try {
      files = readdirSync(resDir);
    } catch {
      return;
    }
    for (const f of files) {
      const rendered = render(json(join(resDir, f)), SAMPLE[id]!);
      const parsed = ResourceDefSchema.safeParse(rendered);
      expect(parsed.success, `${f}: ${parsed.success ? '' : parsed.error.message}`).toBe(true);
    }
  });
});

describe('packs fit together', () => {
  const resourcesOf = (id: string, values: Record<string, unknown>) =>
    readdirSync(join(root, id, 'resources.d')).map((f) => ResourceDefSchema.parse(render(json(join(root, id, 'resources.d', f)), values)));

  it('the editor is gated by the presence resource of the same machine, and that resource exists', () => {
    const machine = 'example-pc';
    const editor = resourcesOf('desktop-editor', { ...SAMPLE['desktop-editor'], machine })[0]!;
    const presence = resourcesOf('desktop-presence', { ...SAMPLE['desktop-presence'], machine })[0]!;
    expect(editor.gatedBy).toEqual([presence.id]);
    expect(editor).toMatchObject({ userProtected: true, plugin: 'process', capacity: 1, machine });
    expect(presence.machine).toBe(machine);
  });

  it('the editor pack asks for the presence pack, and that pack is one of ours', () => {
    const m = ManifestSchema.parse(json(join(root, 'desktop-editor', 'package.json')));
    expect(Object.keys(m.kimbiseo.requires.packs ?? {})).toEqual(['desktop-presence']);
    expect(packIds).toContain('desktop-presence');
  });

  it('p4 keeps the path table out of the public files: only the shape is there', () => {
    const policy = json(join(root, 'p4', 'policies', 'submission-scope.json')) as { classify: { table: string }; allow: { classes: string } };
    expect(policy.classify.table).toBe('${values.pathClasses}');
    expect(policy.allow.classes).toBe('${values.submitClasses}');
    const rendered = render(policy, SAMPLE.p4!) as { allow: { classes: string[]; ownChangeListOnly: boolean; requireIndependentReview: boolean }; otherwise: string };
    expect(rendered.allow).toMatchObject({ classes: ['tools'], ownChangeListOnly: true, requireIndependentReview: true });
    expect(rendered.otherwise).toBe('deny');
  });
});

const tmp: string[] = [];
afterAll(() => {
  for (const d of tmp) rmSync(d, { recursive: true, force: true });
});

describe('machine-health collector', () => {
  type Out = { formatVersion: number; machine: string; signals: Array<{ id: string; value: number; at: string; source: string }>; notes: Array<{ path: string; error: string }> };
  const mod = () => import(pathToFileURL(join(root, 'machine-health', 'scripts', 'collect.mjs')).href) as Promise<{ collect: (o: unknown) => Out; driveOf: (p: string, mounts: string[] | null) => string | null }>;

  it.each([['C:\\games', 'C'], ['d:' + '/x', 'D'], ['E:', 'E']])('the drive of %s is %s', async (path, want) => {
    expect((await mod()).driveOf(path, null)).toBe(want);
  });

  it('names a mount as the disk-free op does (same literals): root for /, else <last part>_<tag>, never tagging /, whatever other mounts exist', async () => {
    const { driveOf } = await mod();
    const mounts = ['/', '/mnt/data', '/srv/data', '/root', '/mnt/data disk'];
    expect(driveOf('/x/y', mounts)).toBe('root');
    expect(driveOf('/mnt/data/sub/dir', mounts)).toBe('data_7c83');
    expect(driveOf('/srv/data', mounts)).toBe('data_1b6d');
    expect(driveOf('/root/work', mounts)).toBe('root_bd81');
    expect(driveOf('/mnt/data disk/q', mounts)).toBe('data_disk_44de');
    expect(driveOf('/mnt/datax', mounts)).toBe('root');
    expect(driveOf('/x', null)).toBeNull();
  });

  it('with no readable mount list a path gives a note and no signal, never a guessed name', async () => {
    const { collect } = await mod();
    const out = collect({ machine: 'm', paths: ['/data'], read: { statfs: () => ({ blocks: 10, bsize: 1024, bavail: 5, bfree: 5 }), mounts: () => null } });
    expect(out.signals).toEqual([]);
    expect(out.notes).toEqual([{ path: '/data', error: 'mount point unknown' }]);
  });

  it('reads the mount list once for all paths and names each by its mount', async () => {
    const { collect } = await mod();
    let reads = 0;
    const out = collect({
      machine: 'm',
      paths: ['/mnt/data/a', '/srv/data/bb'],
      read: { statfs: (p: string) => ({ blocks: p.length * 100, bsize: 1024, bavail: 5, bfree: 5 }), mounts: () => (reads++, ['/', '/mnt/data', '/srv/data']) },
    });
    expect(reads).toBe(1);
    expect(out.signals.map((x) => x.id)).toEqual(['machine.disk_free_gib:m:data_7c83', 'machine.disk_free_gib:m:data_1b6d']);
  });

  it('prints GiB free under machine.disk_free_gib:<machine>:<drive>, one figure per distinct disk, and notes a disk it cannot read', async () => {
    const { collect } = await mod();
    const out = collect({
      machine: 'example-pc',
      paths: ['C:\\a', 'C:\\b', 'D:\\x', 'F:\\gone'],
      at: '2030-01-01T00:00:00.000Z',
      read: {
        statfs: (p: string) => {
          if (p.startsWith('F:')) throw Object.assign(new Error('no such folder'), { code: 'ENOENT' });
          return p.startsWith('D:') ? { blocks: 2000, bsize: 1024 ** 2, bfree: 10, bavail: 1024 } : { blocks: 1000, bsize: 1024 ** 2, bfree: 100, bavail: 2560 };
        },
      },
    });
    expect(out.formatVersion).toBe(2);
    expect(out.signals).toEqual([
      { id: 'machine.disk_free_gib:example-pc:C', value: 2.5, at: '2030-01-01T00:00:00.000Z', source: 'machine-health' },
      { id: 'machine.disk_free_gib:example-pc:D', value: 1, at: '2030-01-01T00:00:00.000Z', source: 'machine-health' },
    ]);
    expect(out.notes).toEqual([{ path: 'F:\\gone', error: 'ENOENT' }]);
  });

  it('the figures pass the intake schema of health.observe (the same ids and values the server accepts)', async () => {
    const { collect } = await mod();
    const { healthContract } = await import('@kimbiseo/contracts');
    const out = collect({ machine: 'example-pc', paths: ['C:\\a'], read: { statfs: () => ({ blocks: 10, bsize: 4096, bfree: 5, bavail: 5 }) } });
    for (const sig of out.signals) expect(healthContract.commands.observe.req.safeParse(sig).success).toBe(true);
  });

  it('the script runs on this machine and prints one JSON document', () => {
    const script = join(root, 'machine-health', 'scripts', 'collect.mjs');
    const out = JSON.parse(execFileSync(process.execPath, [script, '--machine', 'example-pc', '--paths', tmpdir()], { encoding: 'utf8', windowsHide: true })) as Out;
    expect(out).toMatchObject({ formatVersion: 2, machine: 'example-pc' });
    expect(out.signals[0]?.id).toMatch(/^machine\.disk_free_gib:example-pc:[A-Za-z0-9_-]+$/);
    expect(out.signals[0]?.value).toBeGreaterThan(0);
  });
});

describe('ci-routing router', () => {
  const mod = () => import(pathToFileURL(join(root, 'ci-routing', 'scripts', 'route.mjs')).href) as Promise<{ route: (o: unknown) => { tasks: Array<{ key: string; title: string; body: string; project: string }>; skipped: unknown[]; state: { routed: string[] } }; readState: (f: string) => { routed: string[] } }>;
  const f = (name: string, doc: unknown) => ({ name, text: typeof doc === 'string' ? doc : JSON.stringify(doc) });
  const state = { formatVersion: 1, routed: [] as string[] };

  it('routes failed runs of named jobs once, with the failed tests and a link', async () => {
    const { route } = await mod();
    const files = [
      f('a.json', { job: 'build-main', build: 41, status: 'failed', summary: 'compile error', tests: [{ name: 't1', status: 'failed' }, { name: 't2', status: 'passed' }] }),
      f('b.json', { job: 'build-main', build: 42, status: 'passed' }),
      f('c.json', { job: 'other-job', build: 7, status: 'failed' }),
    ];
    const out = route({ files, jobs: ['build-main'], project: 'p1', ci: 'https://ci.example.com/', priority: 3, state });
    expect(out.tasks).toHaveLength(1);
    expect(out.tasks[0]).toMatchObject({ key: 'build-main#41', title: 'CI failed: build-main #41', project: 'p1' });
    expect(out.tasks[0]!.body).toContain('Failed tests (1): t1');
    expect(out.tasks[0]!.body).toContain('Link: https://ci.example.com/build-main/41');
    const again = route({ files, jobs: ['build-main'], project: 'p1', state: out.state });
    expect(again.tasks).toEqual([]);
  });

  it('skips files it cannot read and says so', async () => {
    const { route } = await mod();
    const out = route({ files: [f('bad.json', '{nope'), f('nojob.json', { build: 1 })], jobs: ['x'], project: 'p', state });
    expect(out.tasks).toEqual([]);
    expect(out.skipped).toEqual([{ file: 'bad.json', reason: 'not valid JSON' }, { file: 'nojob.json', reason: 'no job or build' }]);
  });

  it('refuses a state file of a newer version and leaves it alone', async () => {
    const { readState } = await mod();
    const dir = mkdtempSync(join(tmpdir(), 'kb-ci-'));
    tmp.push(dir);
    const file = join(dir, 's.json');
    writeFileSync(file, JSON.stringify({ formatVersion: 9, routed: ['x'] }));
    expect(() => readState(file)).toThrow(/version 9/);
    expect(JSON.parse(readFileSync(file, 'utf8')).formatVersion).toBe(9);
    writeFileSync(file, JSON.stringify({ routed: ['old#1'] }));
    expect(readState(file).routed).toEqual(['old#1']);
  });

  it('the script reads a folder, prints the tasks and remembers them', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kb-ci-'));
    tmp.push(dir);
    writeFileSync(join(dir, 'r1.json'), JSON.stringify({ job: 'j', build: 1, status: 'failed' }));
    const script = join(root, 'ci-routing', 'scripts', 'route.mjs');
    const stateFile = join(dir, 'state', 's.json');
    const run = () => JSON.parse(execFileSync(process.execPath, [script, '--results', dir, '--jobs', 'j', '--project', 'p', '--state', stateFile], { encoding: 'utf8', windowsHide: true })) as { tasks: unknown[] };
    expect(run().tasks).toHaveLength(1);
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toEqual({ formatVersion: 1, routed: ['j#1'] });
    expect(run().tasks).toHaveLength(0);
    void sep;
  });
});

describe('pack schedules fit the pack format of the installer', () => {
  it.each(['ci-routing', 'machine-health'])('%s: every schedule file, rendered with sample values, is a valid schedule that creates a task', async (id) => {
    const { ScheduleDefSchema } = await import('@kimbiseo/packs');
    const files = [...walk(join(root, id, 'schedules'))].filter((f) => f.endsWith('.json'));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const { schemaVersion: _v, ...doc } = render(json(f), SAMPLE[id]!) as Record<string, unknown>;
      const parsed = ScheduleDefSchema.safeParse(doc);
      expect(parsed.success, f + ' ' + JSON.stringify(parsed.error?.issues)).toBe(true);
      const body = (parsed.data as { template: { body: { command?: { file?: string } } } }).template.body;
      expect(body.command?.file).toBe('node');
    }
  });
});
