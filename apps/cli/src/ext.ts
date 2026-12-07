import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { FORMAT_VERSIONS, SCHEMA_VERSIONS, client, healthContract, npmCommand, pidExists, serverContract, sleep, splitCommandLine } from '@kimbiseo/contracts';
import { addPack, initValues, listPacks, removePack, rollbackPack, testPack, upgradePack } from '@kimbiseo/packs';
import type { PackOps } from '@kimbiseo/packs';
import { appVersion, backupHome, installService, loadConfig, migrateConfigFiles, probeServer, readServerInfo, serviceStatus, startService, uninstallService, upgradeService } from '@kimbiseo/host';

interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

export interface ExtDeps {
  reportFailure: (io: Io, e: unknown) => number;
  emit: (io: Io, json: boolean | undefined, value: unknown, human: () => void) => void;
}

const newId = (p: string): string => `${p}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;

function packOps(): PackOps {
  const c = loadConfig();
  return { paths: { home: c.home, configDir: c.configDir }, coreVersion: appVersion() };
}

/** The `kim-server` entry file that sits in the installed server package. */
export function serverEntryFile(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, '..', '..', 'server', 'dist', 'bin.js'), join(here, '..', '..', '..', '@kimbiseo', 'server', 'dist', 'bin.js'), join(here, '..', 'node_modules', '@kimbiseo', 'server', 'dist', 'bin.js')];
  return candidates.find((c) => existsSync(c)) ?? candidates[0]!;
}

async function serverClient(): Promise<{ remote: { close(): Promise<void> }; srv: ReturnType<typeof client<typeof serverContract>> } | null> {
  const probe = await probeServer({});
  if (probe.state !== 'up') return null;
  return { remote: probe.remote, srv: client(serverContract, probe.remote) };
}

/** Runs the user's install command without a shell; the text is split into a program and arguments (double quotes group words). */
function runInstallCommand(command: string): Promise<void> {
  const argv = splitCommandLine(command);
  if (argv.length === 0) return Promise.reject(new Error('the install command is empty'));
  let file = argv[0] as string;
  let args = argv.slice(1);
  if (file === 'npm') {
    const npm = npmCommand();
    if (!npm) return Promise.reject(new Error('npm was not found next to node; give the full path of the program to run'));
    file = npm.file;
    args = [...npm.prefix, ...args];
  }
  return new Promise((done, fail) => {
    const child = spawn(file, args, { shell: false, stdio: 'inherit', windowsHide: true });
    child.on('error', fail);
    child.on('exit', (code) => (code === 0 ? done() : fail(new Error('the install command exited with ' + code))));
  });
}

export function registerOps(program: Command, io: Io, d: ExtDeps): void {
  program.version(appVersion(), '-V, --version', 'print the version');
  program
    .command('version')
    .description('print the version of this program and of the data formats it reads and writes')
    .option('--json', 'print one JSON document')
    .action((o: { json?: boolean }) => {
      d.emit(io, o.json, { version: appVersion(), formats: FORMAT_VERSIONS, schemas: SCHEMA_VERSIONS }, () => io.out(appVersion()));
    });

  // ---- config migrate ------------------------------------------------------------------------------------------------
  const configCmd = program.commands.find((c) => c.name() === 'config');
  configCmd
    ?.command('migrate')
    .description('bring every configuration file to the current schemaVersion (a copy of each file is kept first)')
    .option('--dry-run', 'list what would change; change nothing')
    .option('--json', 'print one JSON document')
    .action((o: { dryRun?: boolean; json?: boolean }) => {
      try {
        const r = migrateConfigFiles({ ...(o.dryRun ? { dryRun: true } : {}) });
        d.emit(io, o.json, r, () => {
          for (const p of r.problems) io.err(`error: ${p.file}: ${p.reason}`);
          if (r.problems.length > 0) io.err('nothing was changed');
          else if (r.migrated.length === 0) io.out(`all ${r.current} files are at schemaVersion ${r.schemaVersion}`);
          else {
            io.out(`${o.dryRun ? 'would migrate' : 'migrated'} ${r.migrated.length} files to schemaVersion ${r.schemaVersion}:`);
            for (const f of r.migrated) io.out(`  ${f}`);
            if (r.backupDir) io.out(`copies of the old files: ${r.backupDir}`);
          }
        });
        if (r.problems.length > 0) process.exitCode = 2;
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });

  // ---- pack ----------------------------------------------------------------------------------------------------------
  const pack = program.command('pack').description('add, remove, upgrade and test packs (changes apply at the next server start)');
  pack
    .command('add')
    .argument('<source>', 'a git address (default), a folder, a tarball or an npm name')
    .option('--values <file>', 'a values file to use instead of an empty one')
    .option('--json', 'print one JSON document')
    .description('fetch a pack, check it and add it')
    .action(async (source: string, o: { values?: string; json?: boolean }) => {
      try {
        const r = await addPack(packOps(), source, { ...(o.values ? { valuesFile: o.values } : {}) });
        d.emit(io, o.json, r, () => {
          io.out(`added ${r.id} ${r.version}`);
          io.out(`  permissions: exec ${r.permissions.exec.join(', ') || '-'}; network ${r.permissions.network.join(', ') || '-'}; files ${r.permissions.files.join(', ') || '-'}`);
          for (const a of r.alsoInstalled) io.out(`  also installed: ${a}`);
          for (const t of r.tests) io.out(`  ${t.status.padEnd(4)}  ${t.name}${t.detail ? ` (${t.detail})` : ''}`);
          if (r.pendingValues.length > 0) io.out(`  fill in these values first: ${r.pendingValues.join(', ')} (kim pack init-values ${r.id})`);
          io.out(`  ${r.note}`);
        });
        if (r.tests.some((t) => t.status === 'fail')) process.exitCode = 1;
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });
  pack
    .command('remove')
    .argument('<id>')
    .description('remove a pack; your own files and values stay as they are')
    .action((id: string) => {
      try {
        const r = removePack(packOps(), id);
        io.out(`${r.id}: ${r.detail}`);
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });
  pack
    .command('upgrade')
    .argument('<id>')
    .option('--to <ref>', 'a tag, branch or version')
    .description('fetch a new version; the previous one stays in the history so that rollback works')
    .action(async (id: string, o: { to?: string }) => {
      try {
        const r = await upgradePack(packOps(), id, { ...(o.to ? { to: o.to } : {}) });
        io.out(`${r.id}: ${r.from} -> ${r.to}`);
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });
  pack
    .command('rollback')
    .argument('<id>')
    .description('return to the previous version of a pack')
    .action(async (id: string) => {
      try {
        const r = await rollbackPack(packOps(), id);
        io.out(`${r.id}: ${r.from} -> ${r.to}`);
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });
  pack
    .command('list')
    .option('--json', 'print one JSON document')
    .description('show the installed packs, their values state and what they shadow')
    .action((o: { json?: boolean }) => {
      try {
        const rows = listPacks(packOps());
        d.emit(io, o.json, { packs: rows }, () => {
          if (rows.length === 0) io.out('no packs installed');
          for (const r of rows) {
            io.out(`${r.id}  ${r.version}  ${r.enabled ? 'enabled' : 'disabled'}  values: ${r.values}  ${r.applied ? 'applied' : 'not applied'}`);
            for (const p of r.problems) io.out(`    ${p.field}: ${p.reason}`);
            for (const s of r.shadowed) io.out(`    profile ${s} is also defined elsewhere`);
          }
        });
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });
  pack
    .command('test')
    .argument('<id>')
    .option('--public', 'also run the public-release gate (no private names, paths or secrets)')
    .option('--structure-only', 'check only the structure')
    .option('--json', 'print one JSON document')
    .description('run the pack tests')
    .action((id: string, o: { public?: boolean; structureOnly?: boolean; json?: boolean }) => {
      try {
        const rows = testPack(packOps(), id, { ...(o.public ? { public: true } : {}), ...(o.structureOnly ? { structureOnly: true } : {}) });
        d.emit(io, o.json, { tests: rows }, () => {
          for (const t of rows) io.out(`${t.status.padEnd(4)}  ${t.name}${t.detail ? ` (${t.detail})` : ''}`);
        });
        if (rows.some((t) => t.status === 'fail')) process.exitCode = 1;
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });
  pack
    .command('init-values')
    .argument('<id>')
    .description('write a values file with the defaults and a description of each key (the old file is kept as a copy)')
    .action((id: string) => {
      try {
        const r = initValues(packOps(), id);
        io.out(`wrote ${r.file}${r.backup ? ` (old file kept as ${r.backup})` : ''}`);
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });

  // ---- server control ------------------------------------------------------------------------------------------------
  const server = program.command('server').description('control the resident server');
  for (const [name, text] of [
    ['drain', 'stop starting new runs; running runs keep going'],
    ['stop', 'stop the server after the current round; running runs are not killed'],
  ] as const) {
    server
      .command(name)
      .description(text)
      .action(async () => {
        try {
          const c = await serverClient();
          if (!c) {
            io.err('no server is running');
            process.exitCode = 3;
            return;
          }
          try {
            await c.srv[name]({ commandId: newId(`server-${name}`) });
            io.out(`server: ${name} accepted`);
          } finally {
            await c.remote.close();
          }
        } catch (e) {
          process.exitCode = d.reportFailure(io, e);
        }
      });
  }

  server
    .command('start')
    .description('start kim-server in the background with no console window, and wait until it answers')
    .action(async () => {
      try {
        const first = await probeServer({});
        if (first.state === 'up') {
          await first.remote.close();
          io.out('server: already running');
          return;
        }
        const entry = serverEntryFile();
        if (!existsSync(entry)) {
          io.err('error: server entry not found: ' + entry);
          process.exitCode = 1;
          return;
        }
        const child = spawn(process.execPath, [entry, '--home', loadConfig().home], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
        for (let i = 0; i < 300; i++) {
          await sleep(200);
          const p = await probeServer({});
          if (p.state === 'up') {
            await p.remote.close();
            io.out('server: started (pid ' + child.pid + ')');
            return;
          }
        }
        io.err('error: the server did not answer in 60 seconds; see the log in the state folder');
        process.exitCode = 3;
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });

  // ---- health ---------------------------------------------------------------------------------------------------------
  program
    .command('health')
    .description('show the health score per module; --why <signal> shows what crossed the threshold')
    .option('--why <signal>', 'one signal with the tasks, runs and notes that crossed its threshold')
    .option('--json', 'print one JSON document')
    .action(async (o: { why?: string; json?: boolean }) => {
      try {
        const probe = await probeServer({});
        if (probe.state !== 'up') {
          io.err('error: no server is running, so there is nothing to measure (start it with kim server start)');
          process.exitCode = 3;
          return;
        }
        try {
          const h = client(healthContract, probe.remote);
          if (o.why) {
            const s = await h.signal({ id: o.why });
            if (!s) {
              io.err('error: no such signal: ' + o.why);
              process.exitCode = 2;
              return;
            }
            d.emit(io, o.json, s, () => {
              io.out(s.id + ': ' + s.level + (s.value === null ? '' : ' (' + Math.round(s.value * 100) / 100 + ' ' + s.unit + ')') + '  yellow ' + s.thresholds.yellow + ', red ' + s.thresholds.red + ', window ' + s.window);
              if (s.note) io.out('  ' + s.note);
              for (const r of s.reasons) io.out('  ' + [r.taskId ? 'task ' + r.taskId + ' (kim trace --task ' + r.taskId + ')' : '', r.runId ? 'run ' + r.runId + ' (kim trace --run ' + r.runId + ')' : '', r.note ?? ''].filter(Boolean).join('  '));
            });
            return;
          }
          const r = await h.report({});
          d.emit(io, o.json, r, () => {
            io.out('overall: ' + r.overall.level + (r.overall.score === null ? '' : ' (score ' + Math.round(r.overall.score) + ')'));
            for (const [name, m] of Object.entries(r.modules)) {
              io.out(name.padEnd(11) + m.level.padEnd(8) + (m.score === null ? '' : 'score ' + Math.round(m.score)));
              for (const s of m.signals) io.out('  ' + s.id.padEnd(32) + s.level.padEnd(8) + (s.value === null ? (s.note ?? '') : Math.round(s.value * 100) / 100 + ' ' + s.unit));
            }
          });
          if (r.overall.level === 'red') process.exitCode = 1;
        } finally {
          await probe.remote.close();
        }
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });

  // ---- service -------------------------------------------------------------------------------------------------------
  const svc = program.command('service').description('run the server at logon without a console window (Windows)');
  svc
    .command('install')
    .option('--dry-run', 'list the steps; register nothing')
    .option('--no-start', 'do not start the server now')
    .description('register a logon task that starts kim-server hidden and restarts it after a crash')
    .action(async (o: { dryRun?: boolean; start: boolean }) => {
      try {
        const home = loadConfig().home;
        const plan = await installService({ home, serverEntry: serverEntryFile(), ...(o.dryRun ? { dryRun: true } : {}) });
        for (const s of plan.steps) io.out(`${o.dryRun ? 'would run' : 'ran'}: ${s}`);
        if (!o.dryRun && o.start) {
          await startService({ home });
          io.out('started');
        }
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });
  svc
    .command('uninstall')
    .description('remove the logon task and the wrapper (a running server is not stopped; use kim server stop)')
    .action(async () => {
      try {
        const r = await uninstallService({ home: loadConfig().home });
        io.out(`task removed: ${r.removedTask}; wrapper removed: ${r.removedWrapper}`);
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });
  svc
    .command('status')
    .option('--json', 'print one JSON document')
    .description('show whether the task is registered and whether a server answers')
    .action(async (o: { json?: boolean }) => {
      try {
        const home = loadConfig().home;
        const s = await serviceStatus({ home });
        const probe = await probeServer({ home });
        const running = probe.state === 'up';
        if (probe.state === 'up') await probe.remote.close();
        d.emit(io, o.json, { ...s, serverRunning: running }, () => {
          io.out(`task ${s.name}: ${s.registered ? 'registered' : 'not registered'}; wrapper: ${s.wrapperExists ? 'present' : 'missing'}; server: ${running ? 'running' : probe.state}`);
        });
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });
  svc
    .command('upgrade')
    .requiredOption('--install-cmd <command>', 'the command that installs the new version; it runs without a shell, so pipes and && are not interpreted (for example: npm install -g @kimbiseo/cli@latest)')
    .requiredOption('--expect <version>', 'the version the server must report after the upgrade')
    .option('--json', 'print one JSON document')
    .description('drain, stop, back up, install, start, and check the version; on a failure stop and say how to go back')
    .action(async (o: { installCmd: string; expect: string; json?: boolean }) => {
      try {
        const home = loadConfig().home;
        const version = async (): Promise<string | null> => {
          const c = await serverClient();
          if (!c) return null;
          try {
            return (await c.srv.info({})).version;
          } finally {
            await c.remote.close();
          }
        };
        const control = (name: 'drain' | 'stop') => async () => {
          const c = await serverClient();
          if (!c) return;
          try {
            await c.srv[name]({ commandId: newId(`upgrade-${name}`) });
          } finally {
            await c.remote.close();
          }
        };
        const r = await upgradeService(
          {
            runningVersion: version,
            drain: control('drain'),
            stop: async () => {
              // The listener closes first and the database lock is released at the very end of a stop, so wait for the process itself.
              const found = readServerInfo(home);
              const pid = found.status === 'ok' ? found.info.pid : null;
              await control('stop')();
              for (let i = 0; i < 100 && (await version()) !== null; i++) await sleep(200);
              if ((await version()) !== null) throw new Error('the server did not stop in 20 seconds');
              for (let i = 0; i < 150 && pid !== null && pidExists(pid); i++) await sleep(200);
              if (pid !== null && pidExists(pid)) throw new Error('the server process ' + pid + ' is still running after 30 seconds, so the database is not free for the backup');
            },
            backup: async () => (await backupHome({ home })).dir,
            install: () => runInstallCommand(o.installCmd),
            start: async () => {
              await startService({ home });
              for (let i = 0; i < 150 && (await version()) === null; i++) await sleep(200);
            },
          },
          o.expect,
        );
        d.emit(io, o.json, r, () => {
          io.out(`steps done: ${r.done.join(', ')}`);
          if (r.ok) io.out(`upgraded ${r.from ?? '(none)'} -> ${r.to}; backup: ${r.backup}`);
          else {
            io.err(`upgrade failed at ${r.failed?.step}: ${r.failed?.reason}`);
            if (r.rollback) io.err(`to go back: ${r.rollback}`);
          }
        });
        if (!r.ok) process.exitCode = 1;
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });
}
