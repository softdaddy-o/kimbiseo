import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { builtVersion, defaultInstallCommand, defaultsRefusal, deployDir } from '../src/ext.js';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'kb-upg-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  delete process.env.KIMBISEO_DEPLOY_DIR;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('kim service upgrade defaults', () => {
  it('the install step defaults to the deploy script of the checkout', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'tools'));
    writeFileSync(join(dir, 'tools', 'deploy-run.mjs'), '');
    expect(defaultInstallCommand(dir, '/home')).toContain(join(dir, 'tools', 'deploy-run.mjs'));
  });

  it('a checkout without the script falls back to the copy in the service folder of the home', () => {
    expect(defaultInstallCommand(tmp(), '/h')).toContain(join('/h', 'service', 'deploy-run.mjs'));
  });

  it('KIMBISEO_DEPLOY_DIR names the deploy checkout, otherwise it is the checkout the program runs from', () => {
    expect(existsSync(join(deployDir(), 'apps', 'cli', 'package.json'))).toBe(true);
    const d = tmp();
    process.env.KIMBISEO_DEPLOY_DIR = d;
    expect(deployDir()).toBe(d);
  });

  it('the defaults are refused outside a deploy checkout, before anything is stopped', () => {
    const d = tmp();
    expect(defaultsRefusal(d)).toMatch(/--install-cmd and --expect/);
    mkdirSync(join(d, '.git'));
    mkdirSync(join(d, 'apps', 'cli'), { recursive: true });
    writeFileSync(join(d, 'apps', 'cli', 'package.json'), '{}');
    expect(defaultsRefusal(d)).toBeNull();
  });

  it('the expected version is the version the checkout builds', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'packages', 'core', 'host'), { recursive: true });
    writeFileSync(join(dir, 'packages', 'core', 'host', 'package.json'), JSON.stringify({ version: '3.4.5' }));
    expect(builtVersion(dir)).toBe('3.4.5');
  });
});
