import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { ConfigError, FORMAT_VERSIONS, monotonicClock } from '@kimbiseo/contracts';
import type { Topology } from '@kimbiseo/host';
import { checkTopologyPlugins, importModule, loadConfig, loadTopologyFile, startTopologyHost, topologyBaseDir } from '@kimbiseo/host';
import type { Registry } from '@kimbiseo/registry';
import { loadRegistry } from '@kimbiseo/registry';
import { createLogger } from './logger.js';

interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const stdio: Io = { out: (l) => process.stdout.write(l + '\n'), err: (l) => process.stderr.write(l + '\n') };

const here = dirname(fileURLToPath(import.meta.url));
const binPath = join(here, 'bin.js');
const PATH_LIKE = /^[./\\]|^[A-Za-z]:/;

function report(io: Io, e: unknown): number {
  if (e instanceof ConfigError) {
    io.err('error: the layout cannot be used, nothing was started:');
    for (const p of e.problems) io.err(`  ${p.file}${p.field ? `: ${p.field}` : ''}: ${p.reason}`);
    return 2;
  }
  io.err(`error: ${(e as Error).message}`);
  return 1;
}

/** Loads the plugins the state folder declares, the same way `kim` does. */
async function openRegistry(env: NodeJS.ProcessEnv): Promise<{ registry: Registry; home: string }> {
  const loaded = loadConfig({ env });
  const logger = createLogger(join(loaded.home, 'logs', 'kim-tools.log'));
  const registry = await loadRegistry({
    explicit: loaded.plugins.plugins,
    pluginDirs: loaded.plugins.pluginDirs,
    dropInDir: join(loaded.home, 'plugins'),
    clock: monotonicClock(),
    logger,
    resolveFrom: here,
  });
  return { registry, home: loaded.home };
}

/**
 * Starts one host of a layout and serves it on stdin and stdout, until stdin closes.
 * Other hosts of the layout are started as child processes of this one.
 */
async function serve(topologyFile: string, hostName: string, topology: Topology, env: NodeJS.ProcessEnv, leaf: boolean): Promise<void> {
  const { registry, home } = await openRegistry(env);
  const host = await startTopologyHost({
    topology,
    baseDir: topologyBaseDir(topologyFile),
    host: hostName,
    registry,
    clock: monotonicClock(),
    logger: createLogger(join(home, 'logs', 'kim-tools.log')),
    resolveFrom: here,
    startOthers: !leaf,
    launch: (name) => ({ file: process.execPath, args: [binPath, 'serve', '--topology', topologyFile, '--host', name, '--leaf'] }),
    storageOptions: (storageId, h) => {
      const dir = join(home, 'data', `${h}-${storageId}`);
      mkdirSync(dirname(dir), { recursive: true });
      return { dataDir: dir };
    },
  });
  try {
    await host.serve({ input: process.stdin, output: process.stdout });
  } finally {
    await host.close();
  }
}

export async function main(argv: string[], io: Io = stdio, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const program = new Command();
  program.name('kim-tools').description('Run and check module layouts without the full kim command').exitOverride();
  program.configureOutput({ writeOut: (s) => process.stdout.write(s), writeErr: (s) => process.stderr.write(s) });

  program
    .command('serve')
    .description('start one host of a layout and serve its modules as JSON lines on stdin and stdout')
    .requiredOption('--topology <file>', 'layout file (kimbiseo.topology.json)')
    .requiredOption('--host <name>', 'which host of the layout this process is')
    .option('--leaf', 'serve only the modules of this host and do not start the other hosts (used for child hosts)')
    .action(async (o: { topology: string; host: string; leaf?: boolean }) => {
      try {
        const file = resolve(o.topology);
        await serve(file, o.host, loadTopologyFile(file), env, o.leaf === true);
      } catch (e) {
        process.exitCode = report(io, e);
      }
    });

  program
    .command('module')
    .description('run one module alone and serve it as JSON lines on stdin and stdout')
    .argument('<module>', 'folder or file of the module (a path) or an npm package name')
    .option('--storage <id>', 'storage plugin id', 'memory-db')
    .action(async (spec: string, o: { storage: string }) => {
      try {
        const entry = PATH_LIKE.test(spec) ? { path: resolve(spec), storage: o.storage, options: {} } : { package: spec, storage: o.storage, options: {} };
        const plugin = await importModule(entry, process.cwd(), here);
        const name = plugin.contract.module;
        const topology: Topology = {
          schemaVersion: FORMAT_VERSIONS.config,
          hosts: { main: { modules: [name] } },
          modules: { [name]: entry },
          transport: { sameProcess: 'inproc', crossProcess: 'stdio' },
        };
        const { registry, home } = await openRegistry(env);
        const host = await startTopologyHost({
          topology,
          baseDir: process.cwd(),
          host: 'main',
          registry,
          clock: monotonicClock(),
          logger: createLogger(join(home, 'logs', 'kim-tools.log')),
          resolveFrom: here,
          launch: () => {
            throw new Error('a single module has no other host');
          },
          storageOptions: (id) => ({ dataDir: join(home, 'data', `module-${name}-${id}`) }),
        });
        try {
          await host.serve({ input: process.stdin, output: process.stdout });
        } finally {
          await host.close();
        }
      } catch (e) {
        process.exitCode = report(io, e);
      }
    });

  program
    .command('check')
    .description('validate a layout file and the plugins it needs, and print who runs what')
    .argument('<topology>', 'layout file')
    .action(async (file: string) => {
      try {
        const path = resolve(file);
        const t = loadTopologyFile(path);
        const { registry } = await openRegistry(env);
        checkTopologyPlugins(t, registry, path);
        io.out(`layout ok (${path})`);
        for (const [name, h] of Object.entries(t.hosts)) io.out(`  host ${name}: ${h.modules.join(', ')}`);
        io.out(`  transport: ${t.transport.sameProcess} inside a host, ${t.transport.crossProcess} between hosts`);
      } catch (e) {
        process.exitCode = report(io, e);
      }
    });

  await program.parseAsync(argv, { from: 'user' });
}
