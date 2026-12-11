import { existsSync, rmSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LINK_RESULT_BEGIN, LINK_RESULT_END, nullLogger, systemClock } from '@kimbiseo/contracts';
import type { MachineLink } from '@kimbiseo/contracts';
import { createFakeLink, createLocalLink } from '@kimbiseo/sdk/testing';
import { create, manifest } from '@kimbiseo/workspace-none';

// Integration level: link-local is the "machine", so the script really runs under a separate node, with this machine's folders standing in for the target's.

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'kb-wsnone-'));
  dirs.push(d);
  return d;
};
const open = (options: Record<string, unknown>, link?: MachineLink) => create({ id: 'ws', options, clock: systemClock, logger: nullLogger, ...(link ? { link } : {}) });

describe('workspace-none on a linked machine', () => {
  it('declares that it can work through a link', () => {
    expect(manifest.capabilities.remote).toBe(true);
  });

  it('prepares the shared folder under the machine work folder by default, and answers like the local plugin', async () => {
    const work = scratch();
    const ws = open({}, await createLocalLink(work));
    const p = await ws.prepare({ id: 't1', project: null }, { id: 'r1' });
    expect(realpathSync(p.cwd)).toBe(realpathSync(join(work, 'workspace')));
    expect(existsSync(p.cwd)).toBe(true);
    expect(p.ref).toEqual({ dir: p.cwd });
    expect(await ws.finalize(p.ref, 'done')).toEqual({ kept: true });
    expect(await ws.classify()).toEqual([]);
  });

  it('takes the folder the machine entry names (an absolute path on the machine, or one under the work folder)', async () => {
    const work = scratch();
    const abs = join(scratch(), 'elsewhere');
    const link = await createLocalLink(work);
    const a = await open({ dir: abs }, link).prepare({ id: null, project: null }, { id: 'r1' });
    expect(a.cwd).toBe(abs);
    expect(existsSync(abs)).toBe(true);
    const b = await open({ dir: 'mine' }, link).prepare({ id: null, project: null }, { id: 'r2' });
    expect(realpathSync(b.cwd)).toBe(realpathSync(join(work, 'mine')));
  });

  it('never uses a server folder: the options of the local plugin are not read from this process', async () => {
    const work = scratch();
    const p = await open({}, await createLocalLink(work)).prepare({ id: null, project: null }, { id: 'r1' });
    expect(p.cwd.startsWith(realpathSync(work)) || p.cwd.startsWith(work)).toBe(true);
  });

  it('a link that does not answer is the link error, not a prepared folder', async () => {
    const link = await createFakeLink();
    link.world.reachable = false;
    await expect(open({}, link).prepare({ id: null, project: null }, { id: 'r1' })).rejects.toMatchObject({ kind: 'unreachable' });
  });

  it('the script prints the same sentinel lines the contracts name', () => {
    const text = readFileSync(new URL('../dist/bundle/remote-main.cjs', import.meta.url), 'utf8');
    expect(text).toContain(LINK_RESULT_BEGIN);
    expect(text).toContain(LINK_RESULT_END);
  });
});
