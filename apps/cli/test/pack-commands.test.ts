import { describe, expect, it } from 'vitest';
import { Command } from 'commander';
import { registerPackCommands } from '../src/pack-commands.js';
import type { PackSpawn } from '../src/pack-commands.js';
import type { LayerCommand, PackLayer } from '@kimbiseo/packs';

const layerOf = (commands: LayerCommand[], warnings: string[] = []): PackLayer =>
  ({ schedules: [], persona: [], judgmentPrompts: [], roles: [], invalid: [], profiles: [], templates: [], messages: {}, commands, pluginDirs: [], applied: [], failures: [], warnings }) as PackLayer;

const hello = (over: Partial<LayerCommand> = {}): LayerCommand => ({
  packId: 'demo',
  name: 'hello',
  description: 'says hello',
  entry: '/packs/demo/scripts/hello.mjs',
  packDir: '/packs/demo',
  args: [{ name: 'who', required: true, description: '' }],
  options: [
    { flag: '--json', description: '' },
    { flag: '--check', value: 'command', description: '', default: 'a; b && c "d"' },
    { flag: '--empty', value: 'x', description: '', default: '' },
  ],
  file: '/packs/demo/commands/hello.json',
  ...over,
});

function setup(commands: LayerCommand[], loadLayer?: () => PackLayer, verify: (c: LayerCommand) => string | null = () => null) {
  const calls: Array<{ file: string; args: string[]; opts: unknown }> = [];
  let code = 0;
  const spawn: PackSpawn = async (file, args, opts) => {
    calls.push({ file, args, opts });
    return code;
  };
  const program = new Command().exitOverride();
  let builtinRan = 0;
  program.command('task').argument('[x]').action(() => void builtinRan++);
  const warnings = registerPackCommands(program, { loadLayer: loadLayer ?? (() => layerOf(commands)), spawn, verifyEntry: verify });
  const run = (argv: string[]) => program.parseAsync(argv, { from: 'user' });
  return { calls, run, warnings, setCode: (c: number) => (code = c), builtin: () => builtinRan, program };
}

describe('pack commands in the command line', () => {
  it('builds [entry, args, options] with cwd = pack folder and no shell; a default with shell characters is one element', async () => {
    const t = setup([hello()]);
    await t.run(['demo', 'hello', 'x', '--json']);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.file).toBe(process.execPath);
    expect(t.calls[0]!.args).toEqual(['/packs/demo/scripts/hello.mjs', 'x', '--json', '--check', 'a; b && c "d"']);
    expect(t.calls[0]!.opts).toEqual({ cwd: '/packs/demo', stdio: 'inherit', shell: false, windowsHide: true, env: expect.objectContaining({ KIM_CLI: expect.any(String) }) });
  });

  it('a command-line value wins over the default; an empty default is not passed', async () => {
    const t = setup([hello()]);
    await t.run(['demo', 'hello', 'x', '--check', 'mine']);
    expect(t.calls[0]!.args).toEqual(['/packs/demo/scripts/hello.mjs', 'x', '--check', 'mine']);
    const u = setup([hello()]);
    await u.run(['demo', 'hello', 'x', '--empty', 'v']);
    expect(u.calls[0]!.args).toContain('--empty');
  });

  it('passes the exit code through', async () => {
    const t = setup([hello()]);
    t.setCode(7);
    const before = process.exitCode;
    try {
      await t.run(['demo', 'hello', 'x']);
      expect(process.exitCode).toBe(7);
    } finally {
      process.exitCode = before;
    }
  });

  it('registers nothing for a pack whose id is a built-in command; the built-in still works', async () => {
    const t = setup([hello({ packId: 'task' })]);
    expect(t.warnings.join('\n')).toMatch(/built-in/);
    await t.run(['task', 'hello']);
    expect(t.builtin()).toBe(1);
    expect(t.calls).toEqual([]);
  });

  it('two packs with the same command name under different pack ids both work', async () => {
    const t = setup([hello({ packId: 'alpha', entry: '/packs/alpha/a.mjs', packDir: '/packs/alpha' }), hello({ packId: 'beta', entry: '/packs/beta/b.mjs', packDir: '/packs/beta' })]);
    await t.run(['alpha', 'hello', 'x']);
    await t.run(['beta', 'hello', 'y']);
    expect(t.calls.map((c) => c.args[0])).toEqual(['/packs/alpha/a.mjs', '/packs/beta/b.mjs']);
  });

  it('a layer that cannot be loaded leaves the built-in commands working', async () => {
    const t = setup([], () => {
      throw new Error('broken packs.json');
    });
    expect(t.warnings.join('\n')).toMatch(/broken packs.json/);
    await t.run(['task']);
    expect(t.builtin()).toBe(1);
  });

  it('a real broken packs.json is not fatal', async () => {
    const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { loadPackLayer } = await import('@kimbiseo/packs');
    const home = mkdtempSync(join(tmpdir(), 'kb-pcmd-'));
    mkdirSync(join(home, 'config'));
    writeFileSync(join(home, 'config', 'packs.json'), '{ not json');
    const t = setup([], () => loadPackLayer({ home, configDir: join(home, 'config') }));
    await t.run(['task']);
    expect(t.builtin()).toBe(1);
  });

  it('a pack with the id help does not replace help; a command named help is refused', () => {
    const t = setup([hello({ packId: 'help' }), hello({ name: 'help' }), hello({ name: 'fine' })]);
    expect(t.warnings.join('\n')).toMatch(/pack help: its id is a built-in/);
    expect(t.warnings.join('\n')).toMatch(/pack demo: a command named help/);
    expect(t.program.commands.map((c) => c.name())).not.toContain('help');
    expect(t.program.commands.find((c) => c.name() === 'demo')!.commands.map((c) => c.name())).toEqual(['fine']);
  });

  it('one pack that cannot be registered does not stop the packs after it', async () => {
    const bad = hello({ packId: 'alpha', args: [{ name: 'x', required: true, description: '' }], options: [{ flag: '--a', description: '' }, { flag: '--a', description: '' }] });
    Object.defineProperty(bad, 'options', { get() { throw new Error('boom'); } });
    const t = setup([bad, hello({ packId: 'beta', entry: '/packs/beta/b.mjs', packDir: '/packs/beta' })]);
    expect(t.warnings.join('\n')).toMatch(/pack alpha: its commands were not registered: boom/);
    await t.run(['beta', 'hello', 'x']);
    expect(t.calls.map((c) => c.args[0])).toEqual(['/packs/beta/b.mjs']);
  });

  it('does not start when the entry check just before the start fails', async () => {
    const t = setup([hello()], undefined, () => 'moved outside');
    const before = process.exitCode;
    try {
      await t.run(['demo', 'hello', 'x']);
      expect(t.calls).toEqual([]);
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = before;
    }
  });

  it('entryProblem: a real file inside the pack passes, a missing file does not', async () => {
    const { mkdtempSync, writeFileSync, realpathSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { entryProblem } = await import('../src/pack-commands.js');
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'kb-pcmd-entry-')));
    writeFileSync(join(dir, 'a.mjs'), 'x');
    expect(entryProblem(hello({ packDir: dir, entry: join(dir, 'a.mjs') }))).toBeNull();
    expect(entryProblem(hello({ packDir: dir, entry: join(dir, 'gone.mjs') }))).toMatch(/cannot be used/);
  });

  it('main says why a pack is refused when the user names that pack', async () => {
    const { main } = await import('../src/main.js');
    const err: string[] = [];
    const before = process.exitCode;
    try {
      await main(['task', 'x'], { out: () => undefined, err: (l) => err.push(l) }, {
        packCommands: { loadLayer: () => layerOf([hello({ packId: 'task' })]), verifyEntry: () => null },
      }).catch(() => undefined);
    } finally {
      process.exitCode = before;
    }
    expect(err.join('\n')).toMatch(/pack task: its id is a built-in command/);
  });
});
