import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { killTree, newId, pidExists, sleep } from '@kimbiseo/contracts';
import { createTestRegistry, removeDirPatiently } from '@kimbiseo/sdk/testing';

// Integration level, Windows only: the WMI detach of layout `runs` (machine-transport.md, 4.4) starts a real process.

const dirs: string[] = [];
const pids: number[] = [];
afterEach(async () => {
  for (const pid of pids.splice(0)) killTree(pid);
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});

const registry = createTestRegistry({ plugins: [{ id: 'local', package: '@kimbiseo/link-local' }] });

describe.skipIf(process.platform !== 'win32')('link-local with layout runs and detach wmi', () => {
  it('writes the launch script with a byte order mark, calls CIM, quotes every argument, answers the pid, and the process stops by pid', async () => {
    const root = mkdtempSync(join(tmpdir(), 'kb-link-wmi-'));
    dirs.push(root);
    const link = await (await registry).links.open('local', { workRoot: root, layout: 'runs', detach: 'wmi' });
    if (!link) throw new Error('link-local did not load');
    const runId = newId();
    const dir = join(root, link.runRel(runId));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'spec.json'), JSON.stringify({ formatVersion: 1, timeoutSec: 600 }));
    const out = join(root, 'argv.json');
    const program = "require('fs').writeFileSync(process.argv[1], JSON.stringify(process.argv.slice(2))); setInterval(function(){}, 1000)";
    const odd = ['two words', 'say "hi"', 'ends with a slash\\', ''];
    const r = await link.spawnDetached({ runId, file: process.execPath, args: ['-e', program, out, ...odd] });
    expect(r.state).toBe('created');
    if (r.state !== 'created') return;
    pids.push(r.pid);
    expect(r.pid).toBeGreaterThan(0);

    const scripts = readdirSync(join(root, 'ops')).filter((f) => /^launch-wmi-.*\.ps1$/.test(f));
    expect(scripts).toHaveLength(1);
    const bytes = readFileSync(join(root, 'ops', scripts[0]!));
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = bytes.toString('utf8');
    expect(text).toContain('Invoke-CimMethod');
    expect(text).toContain('ShowWindow');
    expect(readdirSync(join(root, 'ops')).filter((f) => f.startsWith('v-'))).toEqual([]);

    for (let i = 0; i < 100 && !existsSync(out); i++) await sleep(100);
    expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual(odd);
    expect(pidExists(r.pid)).toBe(true);
    killTree(r.pid);
    for (let i = 0; i < 50 && pidExists(r.pid); i++) await sleep(100);
    expect(pidExists(r.pid)).toBe(false);
  });
});
