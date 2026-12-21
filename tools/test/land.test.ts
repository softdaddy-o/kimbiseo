import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LandRefused, acquireLock, land, lockDir } from '../land.mjs';
import { planSteps } from '../receipt.mjs';

const HEAD = 'h'.repeat(40);
const MAIN = 'm'.repeat(40);
const TREE = 't'.repeat(40);
const BASE = 'b'.repeat(40);

const goodReceipt = () => ({
  formatVersion: 1, commit: HEAD, tree: TREE, base: { ref: 'origin/main', sha: BASE }, clean: true, ok: true,
  steps: [...planSteps({ baseSha: BASE, tests: ['npm test'] })].map((s) => ({ name: s.name, command: s.command, exitCode: 0, ok: true, durationMs: 1, outputTail: [] })),
});

/** A scripted git and receipt. Every call is recorded; `over` changes one answer. */
function world(over: { dirty?: string; ancestor?: boolean[]; head?: string[]; main?: string; exit?: number; receipt?: unknown; pushFails?: boolean } = {}) {
  const calls: string[] = [];
  const ancestor = [...(over.ancestor ?? [true, true])];
  const heads = [...(over.head ?? [HEAD, HEAD])];
  const git = (args: string[]) => {
    calls.push(args.join(' '));
    if (args[0] === 'status') return over.dirty ?? '';
    if (args[0] === 'fetch') return '';
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return heads.length > 1 ? heads.shift()! : heads[0]!;
    if (args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}') return TREE;
    if (args[0] === 'rev-parse' && args[1] === 'origin/main') return over.main ?? MAIN;
    if (args[0] === 'push') { if (over.pushFails) throw new Error('rejected'); return ''; }
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  const gitOk = (args: string[]) => { calls.push(args.join(' ')); return ancestor.length > 1 ? ancestor.shift()! : ancestor[0]!; };
  const runReceipt = async () => { calls.push('receipt'); return over.exit ?? 0; };
  const readReceipt = () => ('receipt' in over ? (over.receipt as never) : goodReceipt());
  return { calls, args: { git, gitOk, runReceipt, readReceipt } };
}
const pushed = (c: string[]) => c.includes('push origin HEAD:main');

describe('tools/land.mjs', () => {
  it('lands a clean fast-forward with a good receipt, in order', async () => {
    const w = world();
    const r = await land(w.args);
    expect(r.sha).toBe(HEAD);
    expect(r.steps).toEqual(['clean-tree', 'lock', 'fast-forward', 'receipt', 'receipt-file', 'fast-forward again', 'push']);
    expect(w.calls.indexOf('receipt')).toBeLessThan(w.calls.indexOf('push origin HEAD:main'));
  });

  it('does not run receipt or push when lock acquisition fails', async () => {
    const w = world();
    const lock = async () => { throw new Error('cannot take the land lock at fixed path'); };
    await expect(land({ ...w.args, lock })).rejects.toThrow(/cannot take the land lock/);
    expect(w.calls).not.toContain('receipt');
    expect(pushed(w.calls)).toBe(false);
  });

  const refused = async (over: Parameters<typeof world>[0], step: string, text?: RegExp) => {
    const w = world(over);
    const e = await land(w.args).then(() => null, (x) => x);
    expect(e).toBeInstanceOf(LandRefused);
    expect(e.step).toBe(step);
    if (text) expect(e.message).toMatch(text);
    expect(pushed(w.calls)).toBe(false);
    return w;
  };

  it('refuses a dirty tree before anything runs', async () => {
    const w = await refused({ dirty: ' M a.ts' }, 'clean-tree', /a\.ts/);
    expect(w.calls).not.toContain('receipt');
  });
  it('refuses a HEAD that is not a fast-forward of origin/main, without running the receipt', async () => {
    const w = await refused({ ancestor: [false] }, 'fast-forward', /rebase/);
    expect(w.calls).not.toContain('receipt');
  });
  it('refuses a HEAD equal to origin/main', async () => {
    await refused({ main: HEAD }, 'fast-forward', /nothing to land/);
  });
  it('refuses when the receipt run exits non-zero', async () => {
    await refused({ exit: 1 }, 'receipt');
  });
  it('refuses a missing receipt file, a receipt of another commit, one not ok, and one not clean', async () => {
    await refused({ receipt: null }, 'receipt-file', /no receipt file/);
    await refused({ receipt: { ...goodReceipt(), commit: 'x'.repeat(40) } }, 'receipt-file', /not/);
    await refused({ receipt: { ...goodReceipt(), ok: false } }, 'receipt-file', /not ok/);
    await refused({ receipt: { ...goodReceipt(), clean: false } }, 'receipt-file', /not clean/);
  });
  it('refuses a receipt whose steps failed even if it claims ok', async () => {
    const r = goodReceipt();
    r.steps[5] = { ...r.steps[5]!, exitCode: 1, ok: false };
    await refused({ receipt: r }, 'receipt-file', /failed/);
  });
  it('refuses when origin/main moved during the receipt run', async () => {
    await refused({ ancestor: [true, false] }, 'fast-forward again');
  });
  it('refuses when HEAD moved during the receipt run', async () => {
    await refused({ head: [HEAD, HEAD, 'z'.repeat(40)] }, 'fast-forward again', /HEAD moved/);
  });
  it('reports a failed push as an error', async () => {
    const w = world({ pushFails: true });
    await expect(land(w.args)).rejects.toThrow(/rejected/);
  });
});

describe('the machine-wide land lock', () => {
  const dir = () => mkdtempSync(join(tmpdir(), 'land-lock-'));
  const info = (sha: string) => ({ sha, worktree: `wt-${sha}` });
  const lockFile = (d: string) => join(d, 'land.lock.json');
  const fast = { pollMs: 5 };

  it('two concurrent lands run one after the other, and the waiter says who holds the lock', async () => {
    const d = dir();
    const order: string[] = [];
    const logs: string[] = [];
    const run = async (name: string, holdMs: number, log: (l: string) => void = () => {}) => {
      const release = await acquireLock({ dir: d, info: info(name), log, ...fast });
      order.push(`${name} start`);
      await new Promise((r) => setTimeout(r, holdMs));
      order.push(`${name} end`);
      release();
    };
    const a = run('aaaaaaaa', 60);
    await new Promise((r) => setTimeout(r, 10));
    const b = run('bbbbbbbb', 10, (l) => logs.push(l));
    await Promise.all([a, b]);
    expect(order).toEqual(['aaaaaaaa start', 'aaaaaaaa end', 'bbbbbbbb start', 'bbbbbbbb end']);
    expect(logs.join('\n')).toMatch(new RegExp(`waiting for the land lock: held by pid ${process.pid} \\(sha aaaaaaaa, wt-aaaaaaaa`));
    expect(existsSync(lockFile(d))).toBe(false);
  });

  it('a lock held by a dead pid is taken over', async () => {
    const d = dir();
    writeFileSync(lockFile(d), JSON.stringify({ pid: 999999, sha: 'dead', worktree: 'old', startedAt: '2000-01-01T00:00:00.000Z' }));
    const logs: string[] = [];
    const release = await acquireLock({ dir: d, info: info('cccccccc'), isAlive: () => false, log: (l) => logs.push(l), ...fast });
    expect(logs.join('\n')).toMatch(/pid 999999, which is gone: taking it over/);
    expect(JSON.parse(readFileSync(lockFile(d), 'utf8')).sha).toBe('cccccccc');
    release();
    expect(existsSync(lockFile(d))).toBe(false);
  });

  it('a lock file that cannot be read refuses the land', async () => {
    const d = dir();
    writeFileSync(lockFile(d), '{ not json');
    const logs: string[] = [];
    await expect(acquireLock({ dir: d, info: info('dddddddd'), log: (l) => logs.push(l), ...fast })).rejects.toThrow(/cannot read the land lock/);
    expect(readFileSync(lockFile(d), 'utf8')).toBe('{ not json');
  });

  it('a folder that cannot be written refuses the land', async () => {
    const d = dir();
    const blocker = join(d, 'file');
    writeFileSync(blocker, 'x');
    const logs: string[] = [];
    await expect(acquireLock({ dir: join(blocker, 'sub'), info: info('eeeeeeee'), log: (l) => logs.push(l), ...fast })).rejects.toThrow(/cannot take the land lock/);
  });

  it('release gives back only its own lock', async () => {
    const d = dir();
    const release = await acquireLock({ dir: d, info: info('ffffffff'), ...fast });
    writeFileSync(lockFile(d), JSON.stringify({ pid: process.pid, sha: 'other', worktree: 'x', startedAt: 'another' }));
    release();
    expect(existsSync(lockFile(d))).toBe(true);
  });

  it('land takes the lock after the clean-tree check and gives it back when it refuses', async () => {
    const events: string[] = [];
    const w = world({ exit: 1 });
    const lock = async () => { events.push('lock'); return () => events.push('release'); };
    await expect(land({ ...w.args, lock })).rejects.toThrow(/receipt/);
    expect(events).toEqual(['lock', 'release']);
    const dirty = world({ dirty: ' M a.ts' });
    const ev2: string[] = [];
    await expect(land({ ...dirty.args, lock: async () => { ev2.push('lock'); return () => {}; } })).rejects.toThrow(/clean-tree/);
    expect(ev2).toEqual([]);
  });
});

describe('land lock location', () => {
  it('uses a fixed locks folder under the state home and never OS TEMP', () => {
    expect(lockDir({ KIMBISEO_HOME: 'kim-home' } as NodeJS.ProcessEnv)).toBe(join('kim-home', 'locks'));
    expect(lockDir({} as NodeJS.ProcessEnv).toLowerCase()).toMatch(/\.kimbiseo[\\/]locks$/);
  });
});
