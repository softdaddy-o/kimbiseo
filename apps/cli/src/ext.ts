import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Command } from 'commander';
import { FORMAT_VERSIONS, SCHEMA_VERSIONS, client, healthContract, npmCommand, pidExists, serverContract, sleep, splitCommandLine } from '@kimbiseo/contracts';
import { addPack, initValues, listPacks, removePack, rollbackPack, testPack, upgradePack } from '@kimbiseo/packs';
import type { PackOps } from '@kimbiseo/packs';
import { appVersion, backupHome, readSecrets, storeSecrets, installService, loadConfig, migrateConfigFiles, probeServer, readServerInfo, readStarting, serviceStatus, loadingSignOf, serviceTaskRunning, startService, uninstallService, upgradeService, waitForServing } from '@kimbiseo/host';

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
function runInstallCommand(command: string, env?: Record<string, string>): Promise<void> {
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
    const child = spawn(file, args, { shell: false, stdio: 'inherit', windowsHide: true, env: { ...process.env, ...env } });
    child.on('error', fail);
    child.on('exit', (code) => (code === 0 ? done() : fail(new Error('the install command exited with ' + code))));
  });
}

/** The checkout this program runs from (the deploy checkout when the global `kim` links to it), or KIMBISEO_DEPLOY_DIR. */
export function deployDir(): string {
  const env = process.env.KIMBISEO_DEPLOY_DIR;
  if (env) return env;
  return join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
}

/**
 * What `kim service upgrade` runs when --install-cmd is not given: the deploy script of the checkout (fast-forward to origin/main,
 * install on a lock change, build, point the global kim at the checkout). A checkout that predates the script uses the copy in the
 * service folder of the home.
 */
export function defaultInstallScript(dir: string, home: string): string {
  const own = join(dir, 'tools', 'deploy-run.mjs');
  return existsSync(own) ? own : join(home, 'service', 'deploy-run.mjs');
}

export function defaultInstallCommand(dir: string, home: string): string {
  return `"${process.execPath}" "${defaultInstallScript(dir, home)}"`;
}

/** Why the defaults of `kim service upgrade` cannot be used from this place, or null when they can. */
export function defaultsRefusal(dir: string): string | null {
  if (!existsSync(join(dir, '.git')) || !existsSync(join(dir, 'apps', 'cli', 'package.json'))) {
    return 'this program is not run from a deploy checkout (' + dir + '), so there is no default install step: give --install-cmd and --expect, or set KIMBISEO_DEPLOY_DIR';
  }
  return null;
}

/** The version the deploy checkout builds (read after the install step, because this process still runs the old build). */
export function builtVersion(dir: string): string {
  return (JSON.parse(readFileSync(join(dir, 'packages', 'core', 'host', 'package.json'), 'utf8')) as { version: string }).version;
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
        // The started server sets its own priority; a test-only opt-out in this environment must not reach it.
        const env = { ...process.env };
        delete env.KIM_SERVER_PRIORITY;
        const child = spawn(process.execPath, [entry, '--home', loadConfig().home], { detached: true, stdio: 'ignore', windowsHide: true, env });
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
  const healthCmd = program
    .command('health')
    .description('show the health score per module; --why <signal> shows what crossed the threshold; `kim health signal` puts an external measurement')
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

  healthCmd
    .command('signal')
    .description('put the latest value of an external metric (for a collector): --id <id> --value <n>, or --from-json <file|-> with the document of a collector')
    .option('--id <id>', 'the metric id, e.g. machine.disk_free_gib:<machine>:<drive>')
    .option('--value <n>', 'the value (a number of at least 0; GiB for the disk family)')
    .option('--at <iso>', 'when it was measured (an ISO time with a zone); default now')
    .option('--source <s>', 'who measured it', 'kim-cli')
    .option('--from-json <file>', 'a JSON document { signals: [{ id, value, at, source }] } (a file, or - for the standard input), as the machine-health pack prints it')
    .option('--json', 'print one JSON document')
    .action(async (o: { id?: string; value?: string; at?: string; source: string; fromJson?: string; json?: boolean }) => {
      try {
        let items: Array<{ id: string; value: number; at?: string; source: string }>;
        if (o.fromJson !== undefined) {
          const text = o.fromJson === '-' ? readFileSync(0, 'utf8') : readFileSync(o.fromJson, 'utf8');
          const doc = JSON.parse(text.replace(/^\uFEFF/, '')) as { signals?: unknown };
          if (!doc || !Array.isArray(doc.signals)) {
            io.err('error: the document has no "signals" list');
            process.exitCode = 2;
            return;
          }
          items = (doc.signals as Array<Record<string, unknown>>).map((x) => ({ id: String(x.id), value: x.value as number, ...(typeof x.at === 'string' ? { at: x.at } : {}), source: typeof x.source === 'string' ? x.source : o.source }));
        } else {
          const value = o.value !== undefined && /^\s*\d+(\.\d+)?\s*$/.test(o.value) ? Number(o.value) : NaN;
          if (!o.id || !Number.isFinite(value)) {
            io.err('error: give --id and --value (a number of at least 0), or --from-json');
            process.exitCode = 2;
            return;
          }
          items = [{ id: o.id, value, ...(o.at ? { at: o.at } : {}), source: o.source }];
        }
        const probe = await probeServer({});
        if (probe.state !== 'up') {
          io.err('error: no server is running, so the value cannot be kept (start it with kim server start)');
          process.exitCode = 3;
          return;
        }
        try {
          const h = client(healthContract, probe.remote);
          const results: Array<{ id: string; stored?: boolean; error?: string }> = [];
          for (const it of items) {
            try {
              results.push({ id: it.id, ...(await h.observe(it)) });
            } catch (e) {
              results.push({ id: it.id, error: (e as Error).message.slice(0, 200) });
            }
          }
          // `--json` is also an option of `kim health`, which takes it wherever it stands on the line.
          d.emit(io, o.json ?? healthCmd.opts<{ json?: boolean }>().json, { results }, () => {
            for (const r of results) io.out(r.error ? 'refused ' + r.id + ': ' + r.error : r.stored ? 'stored ' + r.id : 'not stored (a value measured later is already there) ' + r.id);
          });
          if (results.some((r) => r.error)) process.exitCode = 1;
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
    .option('--install-cmd <command>', 'the command that installs the new version; it runs without a shell, so pipes and && are not interpreted (default: the deploy script of this checkout, tools/deploy-run.mjs; for a package install: npm install -g @kimbiseo/cli@latest)')
    .option('--expect <version>', 'the version the server must report after the upgrade (default: the version the checkout builds)')
    .option('--json', 'print one JSON document')
    .description('drain, stop, back up, install, start, and check the version; on a failure stop and say how to go back')
    .action(async (o: { installCmd?: string; expect?: string; json?: boolean }) => {
      try {
        const home = loadConfig().home;
        const dir = deployDir();
        // The defaults are checked before anything is stopped: a refusal here changes nothing.
        let before: string | null = null;
        if (o.installCmd === undefined || o.expect === undefined) {
          const why = defaultsRefusal(dir);
          if (why !== null) throw new Error(why);
        }
        if (o.installCmd === undefined) {
          const script = defaultInstallScript(dir, home);
          // Only the script of the repo knows --check; the older copy in the home would deploy on it.
          if (script === join(dir, 'tools', 'deploy-run.mjs')) {
            try {
              execFileSync(process.execPath, [script, '--check'], { stdio: 'inherit', windowsHide: true, env: { ...process.env, KIMBISEO_DEPLOY_DIR: dir } });
            } catch {
              throw new Error('the deploy check refused (nothing was stopped or changed); fix what it printed, or give --install-cmd');
            }
          }
          before = execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8', windowsHide: true }).trim();
        }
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
            install: () => runInstallCommand(o.installCmd ?? defaultInstallCommand(dir, home), { KIMBISEO_DEPLOY_DIR: dir }),
            start: async () => {
              await startService({ home });
              // A slow but healthy boot is not a failure: wait while a server process of this folder is starting or running.
              const w = await waitForServing({
                version,
                // Before the server writes anything, node is still loading the program (2 minutes after a build on a busy machine): the
                // running service task counts then, for the load window only.
                alive: loadingSignOf({
                  taskRunning: () => serviceTaskRunning({ home }),
                  seenOwnSign: () => {
                    if (readStarting(home) !== null) return true;
                    const f = readServerInfo(home);
                    return f.status === 'ok' && pidExists(f.info.pid);
                  },
                  now: Date.now,
                }),
                sleep,
                now: Date.now,
              });
              if (!w.ok) io.err('the server did not answer after the start: ' + (w.reason ?? '') + ' (what the server process said when it ended: ' + join(home, 'logs', 'server-exit.log') + ')');
            },
          },
          () => o.expect ?? builtVersion(dir),
        );
        d.emit(io, o.json, r, () => {
          io.out(`steps done: ${r.done.join(', ')}`);
          if (r.ok) io.out(`upgraded ${r.from ?? '(none)'} -> ${r.to}; backup: ${r.backup}`);
          else {
            io.err(`upgrade failed at ${r.failed?.step}: ${r.failed?.reason}`);
            if (r.rollback) io.err(`to go back: ${r.rollback}`);
            if (before !== null) io.err(`default install: if it failed before the fast-forward, nothing changed and the server only needs: kim service start; otherwise return the checkout: git -C ${dir} reset --hard ${before}, then npm ci and npm run build in that folder, then kim service start`);
          }
        });
        if (!r.ok) process.exitCode = 1;
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });

  // ---- auth (caller identity, docs/architecture/caller-identity.md) ---------------------------------------------------
  // The socket names the caller from KIM_TOKEN (a credential) or KIM_SESSION_ID (declared). --http calls the web entrance with
  // the owner's bearer token instead (KIM_HTTP_TOKEN), which is how the owner gets the first user credential.
  const authCmd = program.command('auth').description('caller identity: who am I, and issue, revoke and list credentials');
  type Srv = ReturnType<typeof client<typeof serverContract>>;
  const viaHttp = (base: string): Srv => {
    const token = process.env.KIM_HTTP_TOKEN ?? '';
    if (token === '') throw new Error('--http needs the owner token in KIM_HTTP_TOKEN');
    const call = async (op: string, req: unknown): Promise<unknown> => {
      const r = await fetch(new URL('/api/server/v1/' + op, base), { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify(req ?? {}) });
      const body = (await r.json()) as { ok: boolean; res?: unknown; error?: { message?: string } };
      if (!body.ok) throw new Error(body.error?.message ?? 'the call failed with HTTP ' + r.status);
      return body.res;
    };
    return client(serverContract, { call: (_m, op, req) => call(op, req) });
  };
  const withSrv = async (o: { http?: string }, fn: (srv: Srv) => Promise<void>): Promise<void> => {
    try {
      if (o.http) return await fn(viaHttp(o.http));
      const c = await serverClient();
      if (!c) throw new Error('no server answers; start it first (kim server start)');
      try {
        await fn(c.srv);
      } finally {
        await c.remote.close();
      }
    } catch (e) {
      process.exitCode = d.reportFailure(io, e);
    }
  };
  const authId = (): string => 'auth:' + Date.now().toString(36) + ':' + Math.random().toString(36).slice(2, 8);
  authCmd
    .command('whoami')
    .option('--http <url>', 'ask the web entrance (http://<address>:<port>) with KIM_HTTP_TOKEN')
    .option('--json', 'print one JSON document')
    .description('the caller this process is, as the server records it')
    .action(async (o: { http?: string; json?: boolean }) =>
      withSrv(o, async (srv) => {
        const r = await srv.whoami({});
        d.emit(io, o.json, r, () => io.out(r.principal + (r.proven ? '' : ' (not proven)')));
      }),
    );
  authCmd
    .command('issue')
    .requiredOption('--kind <kind>', 'user, coordinator, session or runner')
    .option('--session <guid>', 'the session the credential is for (coordinator and session)')
    .option('--machine <id>', 'the machine id the credential is for (runner): the key of its entry in machines.json')
    .option('--ttl <minutes>', 'expire after this many minutes')
    .option('--http <url>', 'call the web entrance with KIM_HTTP_TOKEN (the owner)')
    .option('--json', 'print one JSON document')
    .description('issue a credential; the token is printed once: give it to the caller as KIM_TOKEN')
    .action(async (o: { kind: string; session?: string; machine?: string; ttl?: string; http?: string; json?: boolean }) => {
      if (!['user', 'coordinator', 'session', 'runner'].includes(o.kind)) {
        io.err('error: --kind is user, coordinator, session or runner');
        process.exitCode = 2;
        return;
      }
      if (o.kind === 'runner' && !o.machine) {
        io.err('error: --kind runner needs --machine <id>');
        process.exitCode = 2;
        return;
      }
      const ttl = o.ttl === undefined ? null : Number(o.ttl);
      if (ttl !== null && !(Number.isInteger(ttl) && ttl >= 1)) {
        io.err('error: --ttl is a whole number of minutes');
        process.exitCode = 2;
        return;
      }
      await withSrv(o, async (srv) => {
        const r = await srv.issueCredential({ commandId: authId(), kind: o.kind as 'user', ...(o.kind === 'runner' ? { subject: o.machine as string } : o.session ? { subject: o.session } : {}), ttlMin: ttl });
        if (!r.ok) process.exitCode = 1;
        d.emit(io, o.json, r, () => {
          if (!r.ok) io.err('refused: ' + r.refusal);
          else {
            io.out('credential ' + r.id + ' for ' + r.principal + (r.expiresAt ? ' (expires ' + r.expiresAt + ')' : ''));
            io.out('KIM_TOKEN=' + r.token);
          }
        });
      });
    });
  authCmd
    .command('revoke')
    .argument('<id>', 'the credential id')
    .option('--http <url>', 'call the web entrance with KIM_HTTP_TOKEN (the owner)')
    .option('--json', 'print one JSON document')
    .description('revoke a credential (the owner any, an issuer its own)')
    .action(async (id: string, o: { http?: string; json?: boolean }) =>
      withSrv(o, async (srv) => {
        const r = await srv.revokeCredential({ commandId: authId(), id });
        if (!r.ok) process.exitCode = 1;
        d.emit(io, o.json, r, () => (r.ok ? io.out('revoked ' + id) : io.err('refused: ' + r.refusal)));
      }),
    );
  authCmd
    .command('list')
    .option('--http <url>', 'call the web entrance with KIM_HTTP_TOKEN (the owner sees all)')
    .option('--json', 'print one JSON document')
    .description('the credentials (the owner sees all, others those they issued); hashes are never shown')
    .action(async (o: { http?: string; json?: boolean }) =>
      withSrv(o, async (srv) => {
        const rows = await srv.credentials({});
        d.emit(io, o.json, rows, () => {
          if (rows.length === 0) io.out('no credentials');
          for (const r of rows) io.out(r.id + ' ' + r.kind + ':' + r.subject + ' by ' + r.issuedBy + (r.revokedAt ? ' revoked' : r.expiresAt ? ' expires ' + r.expiresAt : ''));
        });
      }),
    );

  // ---- secrets (the server's own, state/secrets.env; values are never printed) ---------------------------------------
  const secretsCmd = program.command('secrets').description("the server's secrets file (state/secrets.env): only the server reads it; names are shown, values never");
  secretsCmd
    .command('store')
    .argument('<names...>', 'environment variable names to copy from this shell into the file')
    .option('--json', 'print one JSON document')
    .description('copy the named variables from this environment into the secrets file (user-only); the server reads it at its next start')
    .action((names: string[], o: { json?: boolean }) => {
      try {
        const home = loadConfig().home;
        const r = storeSecrets(home, names);
        if (r.missing.length > 0 || r.rejected.length > 0 || !r.protection.ok) process.exitCode = 1;
        d.emit(io, o.json, { written: r.written, missing: r.missing, rejected: r.rejected, protected: r.protection.ok, ...(r.protection.ok ? {} : { reason: r.protection.reason }) }, () => {
          if (r.written.length > 0) io.out('stored: ' + r.written.join(', ') + ' (restart the server to use them)');
          if (r.missing.length > 0) io.err('not in this environment, not stored: ' + r.missing.join(', '));
          if (r.rejected.length > 0) io.err('the value has a line break, not stored: ' + r.rejected.join(', '));
          if (!r.protection.ok) io.err('the file could not be restricted to the current user: ' + r.protection.reason);
        });
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });
  secretsCmd
    .command('list')
    .option('--json', 'print one JSON document')
    .description('the names the secrets file holds')
    .action((o: { json?: boolean }) => {
      try {
        const r = readSecrets(loadConfig().home, {});
        if (r.problem) process.exitCode = 1;
        d.emit(io, o.json, { names: r.names, ...(r.problem ? { problem: r.problem } : {}) }, () => {
          if (r.problem) io.err(r.problem);
          else io.out(r.names.length > 0 ? r.names.join('\n') : 'the secrets file holds nothing');
        });
      } catch (e) {
        process.exitCode = d.reportFailure(io, e);
      }
    });
}
