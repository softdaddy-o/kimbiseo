import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError } from '@kimbiseo/contracts';
import { createHost, findPlainSecrets, loadConfig, readDefaultProfiles } from '@kimbiseo/host';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function home(files: Record<string, unknown | string> = {}): string {
  const h = mkdtempSync(join(tmpdir(), 'kb-cfg-'));
  dirs.push(h);
  for (const [rel, body] of Object.entries(files)) {
    const file = join(h, 'config', rel);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body));
  }
  return h;
}

const problemsOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
  throw new Error('expected a ConfigError');
};

describe('configuration files', () => {
  it('warns about a gatedBy that names no registered resource', () => {
    const c = loadConfig({ home: home({ 'resources.d/e.json': { schemaVersion: 1, id: 'editor', plugin: 'process', match: { name: 'x' }, gatedBy: ['presence-x'] } }) });
    expect(c.warnings).toHaveLength(1);
    expect(c.warnings[0]).toMatchObject({ field: 'editor.gatedBy' });
    expect(c.warnings[0]!.reason).toContain('presence-x');
    const ok = loadConfig({ home: home({ 'resources.d/e.json': { schemaVersion: 1, id: 'editor', plugin: 'process', match: { name: 'x' }, gatedBy: ['p'] }, 'resources.d/p.json': { schemaVersion: 1, id: 'p', plugin: 'presence' } }) });
    expect(ok.warnings).toEqual([]);
  });


  it('uses defaults when there is no configuration folder', () => {
    const c = loadConfig({ home: home() });
    expect(c.config.retry.maxAttempts).toBe(3);
    expect(Object.keys(c.profiles).sort()).toEqual(['judgment', 'worker-large', 'worker-small']);
    expect(c.resources).toEqual([]);
  });

  it('loads kimbiseo.json, profiles/*.json (file name is the profile name) and resources.d/*.json', () => {
    const c = loadConfig({
      home: home({
        'kimbiseo.json': { retry: { baseSec: 1, capSec: 2, maxAttempts: 5 }, backup: { target: 'backups/off-site' }, server: { address: 'http://127.0.0.1:7420', bind: '127.0.0.1' } },
        'profiles/review.json': { model: 'm', timeoutSec: 60, prefer: ['p'] },
        'resources.d/editor.json': { id: 'editor', plugin: 'process', options: { name: 'editor.exe' } },
      }),
    });
    expect(c.config.retry.maxAttempts).toBe(5);
    expect(c.config.backup?.target).toBe('backups/off-site');
    expect(Object.keys(c.profiles).sort()).toEqual(['judgment', 'review', 'worker-large', 'worker-small']);
    expect(c.resources).toEqual([{ id: 'editor', plugin: 'process', enabled: true, capacity: 1, userProtected: false, exclusiveWith: [], gatedBy: [], options: { name: 'editor.exe' } }]);
  });

  it('reports a file that is not JSON with its path and the position', () => {
    const h = home({ 'kimbiseo.json': '{ "retry": { "baseSec": 1, }' });
    const [p, ...rest] = problemsOf(() => loadConfig({ home: h }));
    expect(rest).toEqual([]);
    expect(p?.file).toBe(join(h, 'config', 'kimbiseo.json'));
    expect(p?.reason).toMatch(/not valid JSON/);
    expect(p?.reason).toMatch(/line \d+ column \d+|position \d+/);
  });

  it('reports every problem at once, each with file, field and reason', () => {
    const h = home({
      'kimbiseo.json': { retry: { baseSec: 'soon' }, pollIntervalMs: 1, typo: true },
      'profiles/bad.json': { model: 'm', timeoutSec: 60 },
      'resources.d/a.json': { id: 'same', plugin: 'p' },
      'resources.d/b.json': { id: 'same', plugin: 'p' },
      'plugins.json': { plugins: [{ id: 'x', path: './a' }, { id: 'x', path: './b' }] },
    });
    const problems = problemsOf(() => loadConfig({ home: h }));
    const where = (file: string, field: string) => problems.find((p) => p.file.endsWith(file) && p.field === field);
    expect(where('kimbiseo.json', 'retry.baseSec')?.reason).toMatch(/expected number/);
    expect(where('kimbiseo.json', 'pollIntervalMs')).toBeDefined();
    expect(problems.some((p) => p.file.endsWith('kimbiseo.json') && /typo/.test(p.reason))).toBe(true);
    expect(where('bad.json', 'prefer')).toBeDefined();
    expect(where('b.json', 'id')?.reason).toMatch(/already defined/);
    expect(where('plugins.json', 'plugins.1.id')?.reason).toMatch(/declared twice/);
    expect(new Set(problems.map((p) => p.file)).size).toBe(4);
  });

  it('refuses a secret written into a file and accepts a reference to the environment', () => {
    const h = home({
      'plugins.json': { plugins: [{ id: 'x', path: './a', options: { apiToken: 'abc123', nested: { password: 'p' }, fine: { token: { env: 'MY_TOKEN' } } } }] },
      'resources.d/r.json': { id: 'r', plugin: 'p', options: { secret: 'shh', estimateTokens: 5 } },
    });
    const problems = problemsOf(() => loadConfig({ home: h }));
    expect(problems.map((p) => p.field).sort()).toEqual(['options.secret', 'plugins.0.options.apiToken', 'plugins.0.options.nested.password']);
    expect(problems.every((p) => /reference such as \{"env": "NAME"\}/.test(p.reason))).toBe(true);
    expect(findPlainSecrets('f', { token: { env: 'X' }, tokens: 3 })).toEqual([]);
  });

  it('refuses to start a host on a bad configuration, before it creates or locks anything', async () => {
    const h = home({ 'kimbiseo.json': { pollIntervalMs: 'fast' } });
    await expect(createHost({ home: h })).rejects.toBeInstanceOf(ConfigError);
    expect(existsSync(join(h, 'data'))).toBe(false);
    expect(existsSync(join(h, 'runs'))).toBe(false);
  });
});

describe('built-in default profiles', () => {
  it('reports a rejected defaults file with its path and field, as a ConfigError', () => {
    const h = home({ 'bad.json': { schemaVersion: 1, profiles: { x: { model: 5 } } } });
    const file = join(h, 'config', 'bad.json');
    const problems = problemsOf(() => readDefaultProfiles(file));
    expect(problems.length).toBeGreaterThan(0);
    expect(problems[0]?.file).toBe(file);
    expect(problems[0]?.field).toContain('profiles');
  });
});
