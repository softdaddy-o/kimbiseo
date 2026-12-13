import { describe, expect, it } from 'vitest';
import { LandRefused, land } from '../land.mjs';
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
    expect(r.steps).toEqual(['clean-tree', 'fast-forward', 'receipt', 'receipt-file', 'fast-forward again', 'push']);
    expect(w.calls.indexOf('receipt')).toBeLessThan(w.calls.indexOf('push origin HEAD:main'));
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
    await refused({ head: [HEAD, 'z'.repeat(40)] }, 'fast-forward again', /HEAD moved/);
  });
  it('reports a failed push as an error', async () => {
    const w = world({ pushFails: true });
    await expect(land(w.args)).rejects.toThrow(/rejected/);
  });
});
