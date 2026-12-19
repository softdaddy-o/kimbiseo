import { constants } from 'node:os';
import { describe, expect, it } from 'vitest';
import { GATE_STEPS, compareInstalled, lowerPriority, makeReceipt, parseArgs, planSteps, toArgv, verifyReceipt } from '../receipt.mjs';

const COMMIT = 'c'.repeat(40);
const TREE = 't'.repeat(40);
const BASE = 'b'.repeat(40);

/** A scripted git: fixed commit, tree and base; `status` answers from the list (one answer per call). */
function fakeGit(status: string[] = ['', ''], { badBase = false, movedTo = '' } = {}) {
  const calls: string[][] = [];
  let heads = 0;
  const git = (args: string[]) => {
    calls.push(args);
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') return heads++ > 0 && movedTo ? movedTo : COMMIT;
    if (args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}') return TREE;
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      if (badBase) throw new Error('unknown revision');
      return BASE;
    }
    if (args[0] === 'status') return status.shift() ?? '';
    throw new Error(`unexpected git ${args.join(' ')}`);
  };
  return { git, calls };
}

/** A scripted runner: every step passes unless named in `fail`. */
function fakeRun(fail: string[] = []) {
  const ran: string[] = [];
  const run = async (step: { name: string; command: string }) => {
    ran.push(step.command);
    return { exitCode: fail.includes(step.name) ? 1 : 0, output: `out of ${step.name}\nlast line\n`, durationMs: 5 };
  };
  return { run, ran };
}

describe('receipt writer', () => {
  it('lowers each step below normal priority so a gate cannot starve the live server, and a refusal is not fatal', () => {
    const calls: Array<[number, number]> = [];
    expect(lowerPriority(1234, (pid: number, p: number) => void calls.push([pid, p]))).toBe(true);
    expect(calls).toEqual([[1234, constants.priority.PRIORITY_BELOW_NORMAL]]);
    expect(lowerPriority(1234, () => { throw new Error('denied'); })).toBe(false);
    expect(lowerPriority(undefined)).toBe(false);
  });

  it('plans the gate in its three public modes over base..HEAD, then the changed tests by default', () => {
    const steps = planSteps({ baseSha: BASE, tests: [] });
    expect(steps.map((s) => s.name)).toEqual([...GATE_STEPS, 'test-1', 'test-2']);
    expect(steps.find((s) => s.name === 'gate-commits')?.command).toBe(`node tools/public-gate.mjs --commits ${BASE}..HEAD`);
    expect(steps.find((s) => s.name === 'gate-history')?.command).toBe(`node tools/public-gate.mjs --history ${BASE}..HEAD`);
    // integration runs by default too: whatever package changed, its integration files run (a level with no file passes at once)
    expect(steps.slice(-2).map((s) => s.command)).toEqual([`node tools/changed-tests.mjs --base ${BASE}`, `node tools/changed-tests.mjs --base ${BASE} --level integration`]);
  });

  it('a receipt of the default unit run without the integration run does not verify', async () => {
    const r = await makeReceipt({ base: 'origin/main', tests: [], allowDirty: false, git: fakeGit().git, run: fakeRun().run });
    expect(verifyReceipt(r, { commit: COMMIT, tree: TREE })).toEqual([]);
    const unitOnly = { ...r, steps: r.steps.filter((s: { name: string }) => s.name !== 'test-2') };
    expect(verifyReceipt(unitOnly, { commit: COMMIT, tree: TREE })[0]).toMatch(/without the changed integration tests/);
    // a full run counts as integration
    const full = { ...r, steps: [...r.steps.slice(0, GATE_STEPS.length), { ...r.steps[GATE_STEPS.length], command: 'npm run test' }] };
    expect(verifyReceipt(full, { commit: COMMIT, tree: TREE })).toEqual([]);
  });

  it('runs the test commands it is told to run, in order', () => {
    const steps = planSteps({ baseSha: BASE, tests: ['npm run test:unit', 'node tools/changed-tests.mjs --level integration'] });
    expect(steps.slice(-2)).toEqual([
      { name: 'test-1', command: 'npm run test:unit' },
      { name: 'test-2', command: 'node tools/changed-tests.mjs --level integration' },
    ]);
  });

  it('starts commands without a shell: node and npm on the current Node', () => {
    expect(toArgv('node tools/x.mjs --a b', { execPath: '/n/node' })).toEqual(['/n/node', ['tools/x.mjs', '--a', 'b']]);
    expect(toArgv('npm run test:unit', { execPath: '/n/node', npmCli: '/n/npm-cli.js' })).toEqual(['/n/node', ['/n/npm-cli.js', 'run', 'test:unit']]);
    expect(toArgv('npm run x', { execPath: '/n/node', npmCli: undefined })[1][0].replace(/\\/g, '/')).toBe('/n/node_modules/npm/bin/npm-cli.js');
    expect(toArgv('git status', { execPath: '/n/node' })).toEqual(['git', ['status']]);
  });

  it('parses arguments and refuses unknown ones', () => {
    expect(parseArgs(['--base', 'x', '--test', 'npm test', '--test', 'node a.mjs', '--out', 'r.json'])).toMatchObject({ base: 'x', tests: ['npm test', 'node a.mjs'], out: 'r.json', allowDirty: false });
    expect(parseArgs(['--verify', 'r.json', '--commit', 'abc'])).toMatchObject({ verify: 'r.json', commit: 'abc' });
    expect(() => parseArgs(['--bogus'])).toThrow(/unknown argument/);
    expect(() => parseArgs(['--base'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--test', 'node a.mjs "two words"'])).toThrow(/quotes are not supported/);
  });

  it('writes a receipt that names the commit, the tree, the base, the commands and their results', async () => {
    const { git } = fakeGit();
    const { run, ran } = fakeRun();
    const r = await makeReceipt({ base: 'origin/main', tests: [], allowDirty: false, git, run });
    expect(r).toMatchObject({ formatVersion: 1, commit: COMMIT, tree: TREE, base: { ref: 'origin/main', sha: BASE }, clean: true, ok: true });
    expect(r.steps).toHaveLength(GATE_STEPS.length + 2);
    expect(r.steps[0]).toMatchObject({ name: 'typecheck', exitCode: 0, ok: true, durationMs: 5, outputTail: ['out of typecheck', 'last line'] });
    expect(ran).toHaveLength(GATE_STEPS.length + 2);
    expect(verifyReceipt(r, { commit: COMMIT, tree: TREE })).toEqual([]);
  });

  it('runs every step after a failure and marks the receipt failed', async () => {
    const { git } = fakeGit();
    const { run, ran } = fakeRun(['boundaries']);
    const r = await makeReceipt({ base: 'origin/main', tests: [], allowDirty: false, git, run });
    expect(ran).toHaveLength(GATE_STEPS.length + 2);
    expect(r.ok).toBe(false);
    expect(verifyReceipt(r, { commit: COMMIT, tree: TREE })).toEqual(['step boundaries (node tools/check-boundaries.mjs) failed with exit code 1']);
  });

  it('refuses a working tree with changes unless allowed, and such a receipt is not bound to the commit', async () => {
    await expect(makeReceipt({ base: 'origin/main', tests: [], allowDirty: false, git: fakeGit([' M a.ts']).git, run: fakeRun().run })).rejects.toThrow(/working tree has changes/);
    const r = await makeReceipt({ base: 'origin/main', tests: [], allowDirty: true, git: fakeGit([' M a.ts', ' M a.ts']).git, run: fakeRun().run });
    expect(r).toMatchObject({ clean: false, ok: false, changes: [' M a.ts'] });
    expect(verifyReceipt(r, { commit: COMMIT, tree: TREE })).toContain('the receipt was written on a working tree with changes, so it is not bound to the commit');
  });

  it('fails a receipt when a step changed the working tree', async () => {
    const r = await makeReceipt({ base: 'origin/main', tests: [], allowDirty: false, git: fakeGit(['', '?? leftover.txt']).git, run: fakeRun().run });
    expect(r).toMatchObject({ clean: false, ok: false, changes: ['?? leftover.txt'] });
  });

  it('fails a receipt when HEAD moved during the run', async () => {
    const r = await makeReceipt({ base: 'origin/main', tests: [], allowDirty: false, git: fakeGit(undefined, { movedTo: 'f'.repeat(40) }).git, run: fakeRun().run });
    expect(r).toMatchObject({ commit: COMMIT, clean: false, ok: false, changes: ['HEAD moved during the run'] });
    expect(verifyReceipt(r, { commit: COMMIT, tree: TREE })).toContain('the receipt was written on a working tree with changes, so it is not bound to the commit');
  });

  it('fails clearly when the base names no commit', async () => {
    await expect(makeReceipt({ base: 'nope', tests: [], allowDirty: false, git: fakeGit(undefined, { badBase: true }).git, run: fakeRun().run })).rejects.toThrow(/base nope does not name a commit/);
  });

  it('verify refuses another commit or tree, a missing gate step and a receipt without tests', async () => {
    const r = await makeReceipt({ base: 'origin/main', tests: [], allowDirty: false, git: fakeGit().git, run: fakeRun().run });
    expect(verifyReceipt(r, { commit: 'd'.repeat(40), tree: TREE })[0]).toMatch(/is for commit cccccccc, not dddddddd/);
    expect(verifyReceipt(r, { commit: COMMIT, tree: 'e'.repeat(40) })[0]).toMatch(/tree tttttttt is not the tree eeeeeeee/);
    const noGate = { ...r, steps: r.steps.filter((s: { name: string }) => s.name !== 'gate-history' && !/^test-\d+$/.test(s.name)) };
    expect(verifyReceipt(noGate, { commit: COMMIT, tree: TREE })).toEqual([`the gate step gate-history is missing or is not \`node tools/public-gate.mjs --history ${BASE}..HEAD\``, 'no test command was run']);
    // a gate command replaced by another command that exits 0 does not verify
    const swapped = { ...r, steps: r.steps.map((s: { name: string }) => (s.name === 'gate-commits' ? { ...s, command: 'node -e 0' } : s)) };
    expect(verifyReceipt(swapped, { commit: COMMIT, tree: TREE })[0]).toMatch(/gate step gate-commits is missing or is not `node tools\/public-gate.mjs --commits/);
    // a receipt whose base was edited no longer matches its own gate commands
    expect(verifyReceipt({ ...r, base: { ref: 'x', sha: 'a'.repeat(40) } }, { commit: COMMIT, tree: TREE }).length).toBe(2);
    const misnamed = { ...r, steps: r.steps.map((s: { name: string }) => (s.name === 'test-1' ? { ...s, name: 'test-7' } : s)) };
    expect(verifyReceipt(misnamed, { commit: COMMIT, tree: TREE })).toEqual([`step ${GATE_STEPS.length + 1} is not test-1 with a command`]);
    expect(verifyReceipt({ formatVersion: 99 }, { commit: COMMIT, tree: TREE })).toEqual(['unknown receipt format 99']);
  });
});

describe('receipt writer: ignored files', () => {
  it('rebuilds every build output from the commit (tsc -b --force), so a stale ignored dist is never tested', () => {
    expect(planSteps({ baseSha: BASE, tests: [] })[0]).toEqual({ name: 'typecheck', command: 'node node_modules/typescript/bin/tsc -b --force' });
  });

  it('installed packages that differ from the lock file make the tree dirty: refused, or written with clean false', async () => {
    const drift = () => ['node_modules/zod is 4.0.0, the lock file says 4.6.7'];
    await expect(makeReceipt({ base: 'origin/main', tests: [], allowDirty: false, git: fakeGit().git, run: fakeRun().run, deps: drift })).rejects.toThrow(/node_modules\/zod/);
    const r = await makeReceipt({ base: 'origin/main', tests: [], allowDirty: true, git: fakeGit().git, run: fakeRun().run, deps: drift });
    expect(r).toMatchObject({ clean: false, ok: false });
    expect(r.changes).toContain('node_modules: node_modules/zod is 4.0.0, the lock file says 4.6.7');
  });

  it('compares each locked package with what is installed: version, integrity, link target, missing and extra; optional ones may be missing', () => {
    const lock = {
      packages: {
        '': { name: 'root' },
        'node_modules/a': { version: '1.0.0', integrity: 'sha512-a' },
        'node_modules/b': { version: '2.0.0', integrity: 'sha512-b' },
        'node_modules/@k/x': { resolved: 'packages/x', link: true },
        'node_modules/opt': { version: '1.0.0', optional: true },
        'node_modules/gone': { version: '1.0.0' },
      },
    };
    const same = { packages: { 'node_modules/a': { version: '1.0.0', integrity: 'sha512-a' }, 'node_modules/b': { version: '2.0.0', integrity: 'sha512-b' }, 'node_modules/@k/x': { resolved: 'packages/x', link: true }, 'node_modules/gone': { version: '1.0.0' } } };
    expect(compareInstalled(lock, same)).toEqual([]);
    const changed = {
      packages: {
        'node_modules/a': { version: '1.0.1', integrity: 'sha512-a2' },
        'node_modules/b': { version: '2.0.0', integrity: 'sha512-other' },
        'node_modules/@k/x': { resolved: 'elsewhere/x', link: true },
        'node_modules/extra': { version: '9.9.9' },
      },
    };
    expect(compareInstalled(lock, changed)).toEqual([
      'node_modules/a is 1.0.1, the lock file says 1.0.0',
      'node_modules/b 2.0.0 has another integrity than the lock file',
      'node_modules/@k/x is elsewhere/x, the lock file says packages/x',
      'node_modules/gone is not installed',
      'node_modules/extra is installed but not in the lock file',
    ]);
  });
});
