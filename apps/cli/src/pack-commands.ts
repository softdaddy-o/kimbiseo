import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { Command, Option } from 'commander';
import { loadPackLayer } from '@kimbiseo/packs';
import type { LayerCommand, PackLayer } from '@kimbiseo/packs';
import { defaultConfigDir, defaultHome } from '@kimbiseo/host';

/** Starts the entry script and resolves with its exit code. Injected so tests start no process. */
export type PackSpawn = (file: string, args: string[], opts: { cwd: string; stdio: 'inherit'; shell: false; windowsHide: true; env: NodeJS.ProcessEnv }) => Promise<number>;

export const spawnPackProcess: PackSpawn = (file, args, opts) =>
  new Promise((resolve) => {
    const child = spawn(file, args, opts);
    child.on('error', (e) => {
      process.stderr.write(`error: cannot start ${file}: ${e.message}\n`);
      resolve(1);
    });
    child.on('close', (code) => resolve(code ?? 1));
  });

/**
 * The argument array for one pack command: `[entry, ...args, ...options]`. An option with a value is two elements; a switch is one.
 * An option given on the command line wins over its default; an empty default with no command-line value is not passed.
 * `given` is keyed by the flag (`--json`).
 */
export function buildPackArgv(cmd: LayerCommand, args: Array<string | undefined>, given: Record<string, string | boolean | undefined>): string[] {
  const out: string[] = [cmd.entry];
  for (const a of args) if (a !== undefined) out.push(a);
  for (const o of cmd.options) {
    const g = given[o.flag];
    if (o.value === undefined) {
      if (g === true) out.push(o.flag);
      continue;
    }
    const v = typeof g === 'string' ? g : o.default;
    if (v !== undefined && v !== '') out.push(o.flag, v);
  }
  return out;
}

/** Why the entry of a command may not be started now (checked again just before the start), or null. */
export function entryProblem(c: LayerCommand): string | null {
  try {
    const real = realpathSync(c.entry);
    const rel = relative(realpathSync(c.packDir), real);
    if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return `${c.entry} is outside the pack folder`;
    return statSync(real).isFile() ? null : `${c.entry} is not a file`;
  } catch (e) {
    return `${c.entry} cannot be used: ${(e as Error).message}`;
  }
}

export interface PackCommandDeps {
  /** Reads the pack layer. Default: the packs of the configuration folder, as the server reads them. */
  loadLayer?: () => PackLayer;
  spawn?: PackSpawn;
  /** The check just before a start. Default: `entryProblem`. */
  verifyEntry?: (c: LayerCommand) => string | null;
}

const defaultLoad = (): PackLayer => {
  const home = defaultHome();
  return loadPackLayer({ home, configDir: defaultConfigDir(home) }, { hostId: process.env.KIMBISEO_HOST_ID ?? 'main' });
};

/**
 * Registers `kim <pack id> <name>` for every command the pack layer provides. Call it after all built-in commands exist.
 * A pack id equal to a built-in command registers nothing. Nothing here throws: a failure leaves the built-in commands as they are.
 * Returns the warnings (the layer's lines about commands and the name clashes); the caller may show them.
 */
export function registerPackCommands(program: Command, deps: PackCommandDeps = {}): string[] {
  const warnings: string[] = [];
  let layer: PackLayer;
  try {
    layer = (deps.loadLayer ?? defaultLoad)();
  } catch (e) {
    warnings.push(`pack commands were not loaded: ${(e as Error).message}`);
    return warnings;
  }
  warnings.push(...layer.warnings.filter((w) => /command/.test(w)));
  const run = deps.spawn ?? spawnPackProcess;
  const verify = deps.verifyEntry ?? entryProblem;
  // `help` is not in program.commands (commander adds it on its own) but it is a built-in name.
  const builtin = new Set([...program.commands.flatMap((c) => [c.name(), ...c.aliases()]), 'help']);
  const groups = new Map<string, LayerCommand[]>();
  for (const c of layer.commands) groups.set(c.packId, [...(groups.get(c.packId) ?? []), c]);
  for (const [packId, cmds] of groups) {
    // One pack that cannot be registered never stops the packs after it.
    try {
      if (builtin.has(packId)) {
        warnings.push(`pack ${packId}: its id is a built-in command, so its commands are not registered`);
        continue;
      }
      const group = program.command(packId).description(`commands of the pack ${packId}`);
      for (const c of cmds) {
        if (c.name === 'help') {
          warnings.push(`pack ${packId}: a command named help is not registered (help is reserved)`);
          continue;
        }
        const sub = group.command(c.name).description(c.description);
        for (const a of c.args) sub.argument(a.required ? `<${a.name}>` : `[${a.name}]`, a.description);
        const keys: Array<{ flag: string; key: string }> = [];
        for (const o of c.options) {
          const opt = new Option(o.value === undefined ? o.flag : `${o.flag} <${o.value}>`, o.description + (o.default ? ` (default: ${o.default})` : ''));
          keys.push({ flag: o.flag, key: opt.attributeName() });
          sub.addOption(opt);
        }
        sub.action(async (...parts: unknown[]) => {
          const opts = (parts[c.args.length] ?? {}) as Record<string, string | boolean | undefined>;
          const positional = parts.slice(0, c.args.length) as Array<string | undefined>;
          const given: Record<string, string | boolean | undefined> = {};
          for (const k of keys) given[k.flag] = opts[k.key];
          const problem = verify(c);
          if (problem) {
            process.stderr.write(`error: ${packId} ${c.name} was not started: ${problem}\n`);
            process.exitCode = 1;
            return;
          }
          const [file, ...rest] = buildPackArgv(c, positional, given);
          process.exitCode = await run(process.execPath, [file as string, ...rest], { cwd: c.packDir, stdio: 'inherit', shell: false, windowsHide: true, env: { ...process.env, KIM_CLI: process.argv[1] ?? '' } });
        });
      }
    } catch (e) {
      warnings.push(`pack ${packId}: its commands were not registered: ${(e as Error).message}`);
    }
  }
  return warnings;
}
