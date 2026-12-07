import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { ConfigError, StorageLockedError } from '@kimbiseo/contracts';
import { BackupError, PluginCommandError, addPlugin, backupHome, createHost, listPlugins, loadConfig, makeLogger, removePlugin, resolveStorage, restoreBackup, testPlugin } from '@kimbiseo/host';
import type { Host } from '@kimbiseo/host';

interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const stdio: Io = { out: (l) => process.stdout.write(l + '\n'), err: (l) => process.stderr.write(l + '\n') };

/** Prints a failure the user can act on. Returns the exit code to use. */
function reportFailure(io: Io, e: unknown): number {
  if (e instanceof ConfigError) {
    io.err('error: the configuration cannot be used, nothing was started:');
    for (const p of e.problems) io.err(`  ${p.file}${p.field ? `: ${p.field}` : ''}: ${p.reason}`);
    if (e.problems.some((p) => /profiles\.default\.json$/.test(p.file))) {
      io.err('  hint: the built-in defaults were rejected, not your own files. The installed build is older than its data; run npm run build.');
    }
    return 2;
  }
  if (e instanceof Error && e.name === 'ZodError' && Array.isArray((e as { issues?: unknown }).issues)) {
    io.err('error: a configuration value was rejected (source file unknown):');
    for (const i of (e as unknown as { issues: Array<{ path: Array<string | number>; message: string }> }).issues) io.err(`  ${i.path.join('.') || '(root)'}: ${i.message}`);
    return 2;
  }
  if (e instanceof StorageLockedError) {
    io.err(`error: ${e.message}. Another kim process is using this database; try again when it has finished.`);
    return 3;
  }
  if (e instanceof BackupError || e instanceof PluginCommandError) {
    io.err(`error: ${e.message}`);
    return 1;
  }
  io.err(`error: ${(e as Error).message}`);
  return 3;
}

async function withHost<T>(io: Io, fn: (host: Host) => Promise<T>, quiet = false): Promise<T | undefined> {
  let host: Host;
  try {
    host = await createHost({ ...(quiet ? {} : { onProgress: (l: string) => io.err(l) }) });
  } catch (e) {
    process.exitCode = reportFailure(io, e);
    return undefined;
  }
  try {
    return await fn(host);
  } finally {
    await host.close();
  }
}

async function formatTask(host: Host, id: string, io: Io): Promise<boolean> {
  const task = await host.ledger.get({ id });
  if (!task) {
    io.out(`no such task: ${id}`);
    return false;
  }
  io.out(`task ${task.id}`);
  io.out(`  title:  ${task.title}`);
  io.out(`  state:  ${task.state} (rev ${task.rev}, lane ${task.lane})`);
  if (task.nextRunAt) io.out(`  next run at: ${task.nextRunAt}`);
  if (task.heldFrom) io.out(`  held from ${task.heldFrom} at ${task.heldAt}`);
  const runs = await host.sessions.byTask({ taskId: id });
  for (const r of runs) {
    io.out(`  run ${r.id}: ${r.status}${r.outcome ? ` / ${r.outcome}` : ''} (attempt ${r.attempt}, ${r.provider} ${r.model})`);
    if (r.result && 'summary' in r.result) io.out(`    result: ${r.result.summary}`);
    if (r.result && 'detail' in r.result) io.out(`    failure: ${r.result.reason}: ${r.result.detail}`);
  }
  const usage = await host.tokens.usage({ taskId: id });
  for (const u of usage) {
    io.out(`  usage run ${u.runId}: input ${u.input}, cached ${u.cachedInput}, output ${u.output}${u.costUsd !== null ? `, cost $${u.costUsd}` : ''} (${u.model})`);
  }
  return true;
}

async function printTrace(host: Host, filter: { taskId?: string; runId?: string }, io: Io): Promise<void> {
  await host.flushTrace();
  const events = await host.trace.query({ ...filter, limit: 1000 });
  if (events.length === 0) {
    io.out('no trace events');
    return;
  }
  for (const e of events) {
    const bits = [e.reason ? `reason=${e.reason}` : '', e.outcome ? `outcome=${e.outcome}` : '', e.transitionSeq !== null ? `transition#${e.transitionSeq}` : '']
      .filter(Boolean)
      .join(' ');
    io.out(`${e.at}  ${e.component}.${e.name.split('.').slice(1).join('.')}  [${e.kind}] by ${e.actor}${e.runId ? ` run=${e.runId}` : ''}  ${bits}`);
  }
}

/** The version of this package, read from its package.json (one directory above dist/ and src/). */
export function cliVersion(): string {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: string }).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function main(argv: string[], io: Io = stdio): Promise<void> {
  const program = new Command();
  program.name('kim').description('KimBiseo: run supervised agent CLI sessions from a task ledger').version(cliVersion(), '--version', 'print the version').exitOverride();
  program.configureOutput({ writeOut: (s) => process.stdout.write(s), writeErr: (s) => process.stderr.write(s) });

  program
    .command('do')
    .argument('<task>', 'what to do')
    .description('create a task, run it, and print the result and its trace chain')
    .action(async (text: string) => {
      await withHost(io, async (host) => {
        // Finish anything already waiting or in flight before adding new work.
        const before = await host.drain();
        if (before.stalled) io.err(`note: earlier work is stalled (${before.stalled})`);
        const created = await host.ledger.create({
          commandId: `do:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`,
          title: text.length > 120 ? text.slice(0, 117) + '...' : text,
          body: { prompt: text },
          lane: 'fast',
          actor: 'user',
          ack: 'auto',
        });
        if (!created.ok) {
          io.err(`could not create the task: ${created.reason}`);
          process.exitCode = 1;
          return;
        }
        io.out(`created task ${created.id}`);
        const after = await host.drain();
        await host.flushTrace();
        await formatTask(host, created.id, io);
        io.out('trace:');
        await printTrace(host, { taskId: created.id }, io);
        const task = await host.ledger.get({ id: created.id });
        if (after.stalled) io.err(`stalled: ${after.stalled}`);
        if (task?.state !== 'done') process.exitCode = 1;
      });
    });

  program
    .command('run')
    .description('re-attach to unfinished runs and work through all ready tasks, then exit')
    .action(async () => {
      await withHost(io, async (host) => {
        const r = await host.drain();
        await host.flushTrace();
        const left = await host.ledger.find({ states: ['ready', 'running', 'held'], limit: 100 });
        io.out(`done. ${left.filter((t) => t.state === 'held').length} held, ${left.filter((t) => t.state !== 'held').length} unfinished`);
        if (r.stalled) {
          io.err(`stalled: ${r.stalled}`);
          process.exitCode = 1;
        }
      });
    });

  program
    .command('show')
    .argument('<id>', 'task id')
    .description('show a task, its runs and token usage')
    .action(async (id: string) => {
      await withHost(
        io,
        async (host) => {
          if (!(await formatTask(host, id, io))) process.exitCode = 1;
        },
        true,
      );
    });

  program
    .command('trace')
    .description('show what was decided and done, in time order')
    .option('--task <id>', 'task id')
    .option('--run <id>', 'run id')
    .action(async (o: { task?: string; run?: string }) => {
      if (!o.task && !o.run) {
        io.err('error: give --task <id> or --run <id>');
        process.exitCode = 2;
        return;
      }
      await withHost(
        io,
        async (host) => {
          await printTrace(host, { ...(o.task ? { taskId: o.task } : {}), ...(o.run ? { runId: o.run } : {}) }, io);
        },
        true,
      );
    });

  program
    .command('backup')
    .description('write a backup (database dump and configuration folder) into a folder')
    .option('--to <dir>', 'folder to write into (default: backup.target of the configuration, then <home>/backups)')
    .action(async (o: { to?: string }) => {
      try {
        const r = await backupHome({ ...(o.to ? { to: o.to } : {}) });
        for (const w of r.warnings) io.err(`warning: ${w}`);
        io.out(`backup written: ${r.dir}`);
        io.out(`  database: ${r.dbBytes} bytes, configuration: ${r.configFiles} files`);
      } catch (e) {
        process.exitCode = reportFailure(io, e);
      }
    });

  program
    .command('restore')
    .description('restore a backup into an empty state folder')
    .requiredOption('--from <dir>', 'backup folder written by kim backup')
    .action(async (o: { from: string }) => {
      try {
        const r = await restoreBackup({ from: o.from });
        io.out(`restored into ${r.home}`);
        io.out(`  configuration: ${r.configFiles} files, data: ${r.dataDir}`);
      } catch (e) {
        process.exitCode = reportFailure(io, e);
      }
    });

  const tokensCmd = program.command('tokens').description('account windows and the token budget');
  tokensCmd
    .command('observe')
    .description('put a usage measurement of an account window in by hand (the same merge rule as a usage reader)')
    .requiredOption('--account <id>', 'account id (accounts/*.json)')
    .requiredOption('--kind <kind>', 'window kind, for example 5h')
    .requiredOption('--used <pct>', 'percent of the window used, 0 to 100')
    .option('--reset <time>', 'when the window resets (a time such as 2030-01-01T05:00:00Z)')
    .option('--source <name>', 'who measured it', 'manual')
    .option('--at <time>', 'when it was measured (default: now)')
    .action(async (o: { account: string; kind: string; used: string; reset?: string; source: string; at?: string }) => {
      const used = Number(o.used);
      if (!Number.isFinite(used) || used < 0 || used > 100) {
        io.err('error: --used must be a number from 0 to 100');
        process.exitCode = 2;
        return;
      }
      await withHost(
        io,
        async (host) => {
          const r = await host.tokens.observe({ account: o.account, kind: o.kind, usedPct: used, resetAt: o.reset ?? null, source: o.source, ...(o.at ? { at: o.at } : {}) });
          io.out(r.applied ? `applied: ${o.account} ${o.kind} ${used}%` : `not applied: ${r.reason}`);
          if (!r.applied) process.exitCode = 1;
        },
        true,
      );
    });
  tokensCmd
    .command('refresh')
    .argument('<account>', 'account id')
    .description('read the account windows through the usage reader now')
    .action(async (account: string) => {
      await withHost(
        io,
        async (host) => {
          const r = await host.tokens.refresh({ account });
          io.out(r.ok ? `read ${r.read} windows from ${r.reader}, ${r.applied} applied` : `not read: ${r.reason}`);
          if (!r.ok) process.exitCode = 1;
        },
        true,
      );
    });
  tokensCmd
    .command('status')
    .option('--account <id>', 'only this account')
    .description('show each account window: used, held by reservations, headroom and when it resets')
    .action(async (o: { account?: string }) => {
      await withHost(
        io,
        async (host) => {
          const list = await host.tokens.status({ ...(o.account ? { account: o.account } : {}) });
          if (list.length === 0) io.out('no accounts in the settings (accounts/*.json); every reservation is an unmeasured permit');
          for (const a of list) {
            io.out(`${a.account} (${a.provider}, ${a.status}, ceiling ${a.ceilingPct}%)`);
            for (const w of a.windows) {
              const num = (x: number | null) => (x === null ? '-' : `${Math.round(x * 10) / 10}%`);
              io.out(`  ${w.kind.padEnd(8)} ${w.state.padEnd(9)} used ${num(w.usedPct)}  held ${num(w.heldPct)}  headroom ${num(w.headroomPct)}  resets ${w.resetAt ?? '-'}  source ${w.source ?? '-'}  at ${w.observedAt ?? '-'}`);
            }
          }
        },
        true,
      );
    });

  const configCmd = program.command('config').description('inspect the configuration');
  configCmd
    .command('check')
    .description('validate every configuration file and report each problem with its file and field')
    .action(() => {
      try {
        const c = loadConfig();
        resolveStorage(c);
        io.out(`configuration ok (${c.configDir})`);
        io.out(`  profiles: ${Object.keys(c.profiles).join(', ') || '(none)'}; resources: ${c.resources.length}; plugin declarations: ${c.plugins.plugins.length}; accounts: ${c.accounts.length}`);
      } catch (e) {
        process.exitCode = reportFailure(io, e);
      }
    });

  const pluginCmd = program.command('plugin').description('list, add, remove and test plugins (changes apply at the next start)');
  const pluginLogger = () => {
    const home = loadConfig().home;
    return makeLogger(join(home, 'logs', 'kim.log')).logger;
  };
  pluginCmd
    .command('list')
    .option('--all', 'also show the plugins of this repository that are not on by default (available)')
    .description('show every plugin with its slot, source, whether it is on by default, version, API version and load state')
    .action(async (opts: { all?: boolean }) => {
      try {
        const rows = await listPlugins({ ...(opts.all ? { all: true } : {}) });
        const cols = ['id', 'slot', 'source', 'default', 'status', 'version', 'api', 'location'];
        const table = rows.map((r) => [r.id, r.slot ?? '?', r.origin, r.defaultOn ? 'on' : 'off', r.status, r.version ?? '-', r.apiVersion ?? '-', r.location]);
        const widths = cols.map((c, i) => Math.max(c.length, ...table.map((t) => (t[i] as string).length)));
        const fmt = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i] as number)).join('  ').trimEnd();
        io.out(fmt(cols));
        for (const [i, t] of table.entries()) {
          io.out(fmt(t as string[]));
          const r = rows[i];
          if (r?.message) io.out(`    ${r.status}: ${r.message}`);
          for (const s of r?.shadowed ?? []) io.out(`    hides the ${s.origin} plugin of the same id at ${s.location}`);
        }
        if (rows.some((r) => r.status === 'failed')) process.exitCode = 1;
      } catch (e) {
        process.exitCode = reportFailure(io, e);
      }
    });
  pluginCmd
    .command('add')
    .argument('<source>', 'the id of an available plugin, a plugin folder, or an npm package name or tarball')
    .description('check a plugin (manifest, API version, contract tests) and register it')
    .action(async (source: string) => {
      try {
        const r = await addPlugin(source, { logger: pluginLogger() });
        io.out(`added ${r.id} (${r.slot}) ${r.version ?? ''}`.trimEnd());
        io.out(`  source: ${r.source}`);
        io.out(`  integrity: ${r.integrity}`);
        const pass = r.conformance.filter((c) => c.status === 'pass').length;
        io.out(`  contract tests: ${pass} passed, ${r.conformance.filter((c) => c.status === 'skip').length} skipped`);
        io.out('  takes effect at the next start');
      } catch (e) {
        process.exitCode = reportFailure(io, e);
      }
    });
  pluginCmd
    .command('remove')
    .argument('<id>', 'plugin id')
    .description('remove a declaration from plugins.json, or move a drop-in folder to the trash')
    .action(async (id: string) => {
      try {
        const r = await removePlugin(id, { logger: pluginLogger() });
        io.out(`${r.id}: ${r.detail}`);
        io.out('  takes effect at the next start');
      } catch (e) {
        process.exitCode = reportFailure(io, e);
      }
    });
  pluginCmd
    .command('test')
    .argument('<id>', 'plugin id')
    .description('run the contract tests of the plugin slot against a plugin')
    .action(async (id: string) => {
      try {
        const results = await testPlugin(id);
        for (const r of results) io.out(`${r.status.padEnd(4)}  ${r.suite}: ${r.name}${r.message ? ` (${r.message})` : ''}`);
        const failed = results.filter((r) => r.status === 'fail').length;
        io.out(`${results.filter((r) => r.status === 'pass').length} passed, ${failed} failed, ${results.filter((r) => r.status === 'skip').length} skipped`);
        if (failed > 0) process.exitCode = 1;
      } catch (e) {
        process.exitCode = reportFailure(io, e);
      }
    });

  await program.parseAsync(argv, { from: 'user' });
}
