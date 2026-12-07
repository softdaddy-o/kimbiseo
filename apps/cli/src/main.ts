import { join } from 'node:path';
import { Command } from 'commander';
import { ConfigError, StorageLockedError, sleep } from '@kimbiseo/contracts';
import type { TransitionEvent } from '@kimbiseo/contracts';
import { BackupError, PluginCommandError, addPlugin, backupHome, enqueue, listOutbox, listPlugins, loadConfig, makeLogger, removePlugin, resolveStorage, restoreBackup, testPlugin } from '@kimbiseo/host';
import { openBackend } from './backend.js';
import { registerOps } from './ext.js';
import type { Backend, OpenOptions } from './backend.js';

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

interface BackendOpts extends Pick<OpenOptions, 'serverOnly'> {
  quiet?: boolean;
  json?: boolean;
}

/** Opens the server or an in-process host, sends what was queued while the server was down, then runs `fn`. */
async function withBackend<T>(io: Io, fn: (b: Backend) => Promise<T>, o: BackendOpts = {}): Promise<T | undefined> {
  let opened;
  try {
    opened = await openBackend({ ...(o.quiet || o.json ? {} : { onProgress: (l: string) => io.err(l) }), ...(o.serverOnly ? { serverOnly: true } : {}) });
  } catch (e) {
    process.exitCode = reportFailure(io, e);
    return undefined;
  }
  if (!opened.ok) {
    io.err(`error: ${opened.reason}`);
    process.exitCode = opened.kind === 'down' ? 3 : 2;
    return undefined;
  }
  const b = opened.backend;
  try {
    try {
      const sent = await b.flushOutbox();
      if (sent.sent > 0) io.err(`sent ${sent.sent} command(s) that were queued while the server was down`);
      for (const r of sent.refused) io.err(`queued command ${r.commandId} was refused: ${r.reason}`);
      for (const w of sent.warnings) io.err(`warning: ${w}`);
    } catch {
      // The queue is retried at the next command.
    }
    return await fn(b);
  } finally {
    await b.close();
  }
}

/** One answer for humans and `--json` alike. */
function emit(io: Io, json: boolean | undefined, value: unknown, human: () => void): void {
  if (json) io.out(JSON.stringify(value));
  else human();
}

async function taskSnapshot(b: Backend, id: string) {
  const task = await b.ledger.get({ id });
  if (!task) return null;
  const [runs, usage, asks] = await Promise.all([b.sessions.byTask({ taskId: id }), b.tokens.usage({ taskId: id }), b.ledger.asks({ taskId: id, status: 'open' })]);
  return { task, runs, usage, openAsks: asks };
}

type Snapshot = NonNullable<Awaited<ReturnType<typeof taskSnapshot>>>;

function renderTask(s: Snapshot, io: Io): void {
  const { task, runs, usage } = s;
  io.out(`task ${task.id}`);
  io.out(`  title:  ${task.title}`);
  io.out(`  state:  ${task.state} (rev ${task.rev}, lane ${task.lane})`);
  if (task.nextRunAt) io.out(`  next run at: ${task.nextRunAt}`);
  if (task.heldFrom) io.out(`  held from ${task.heldFrom} at ${task.heldAt}`);
  for (const a of s.openAsks) io.out(`  open question ${a.id}: ${a.question}`);
  for (const r of runs) {
    io.out(`  run ${r.id}: ${r.status}${r.outcome ? ` / ${r.outcome}` : ''} (attempt ${r.attempt}, ${r.provider} ${r.model})`);
    if (r.result && 'summary' in r.result) io.out(`    result: ${r.result.summary}`);
    if (r.result && 'detail' in r.result) io.out(`    failure: ${r.result.reason}: ${r.result.detail}`);
  }
  for (const u of usage) {
    io.out(`  usage run ${u.runId}: input ${u.input}, cached ${u.cachedInput}, output ${u.output}${u.costUsd !== null ? `, cost $${u.costUsd}` : ''} (${u.model})`);
  }
}

async function showTask(b: Backend, id: string, io: Io, json?: boolean): Promise<boolean> {
  const s = await taskSnapshot(b, id);
  if (!s) {
    if (json) io.out(JSON.stringify({ ok: false, reason: 'no-such-task', taskId: id }));
    else io.out(`no such task: ${id}`);
    return false;
  }
  emit(io, json, { ok: true, ...s }, () => renderTask(s, io));
  return true;
}

async function traceEvents(b: Backend, filter: { taskId?: string; runId?: string }) {
  await b.flushTrace();
  return b.trace.query({ ...filter, limit: 1000 });
}

function renderTrace(events: Awaited<ReturnType<typeof traceEvents>>, io: Io): void {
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

/** Waits until the task is `done`, `held`, or has an open question (09 4.1). */
async function waitForTask(b: Backend, id: string, pollMs = 200): Promise<void> {
  for (;;) {
    const t = await b.ledger.get({ id });
    if (!t || t.state === 'done' || t.state === 'held') return;
    if (t.state === 'running' || t.state === 'waiting') {
      if ((await b.ledger.asks({ taskId: id, status: 'open', limit: 1 })).length > 0) return;
    }
    await sleep(pollMs);
  }
}

const newCommandId = (prefix: string) => `${prefix}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;

export async function main(argv: string[], io: Io = stdio): Promise<void> {
  const program = new Command();
  program.name('kim').description('KimBiseo: run supervised agent CLI sessions from a task ledger').exitOverride();
  program.configureOutput({ writeOut: (s) => process.stdout.write(s), writeErr: (s) => process.stderr.write(s) });

  program
    .command('do')
    .argument('<task>', 'what to do')
    .description('create a task and print its id at once; --wait blocks until it is done, held or has a question')
    .option('--wait', 'block until the task is done, held or has an open question; exit non-zero unless done')
    .option('--json', 'print one JSON document')
    .action(async (text: string, o: { wait?: boolean; json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const create = () =>
            b.ledger.create({
              commandId: newCommandId('do'),
              title: text.length > 120 ? text.slice(0, 117) + '...' : text,
              body: { prompt: text },
              lane: 'fast',
              actor: 'user',
              ack: 'auto',
            });
          if (b.mode === 'local') {
            // No server holds the database: run the task to the end here, in the foreground (09 4.1).
            io.err('warning: no server is running; running the task in this process until it finishes (--wait has no extra effect)');
            const before = await b.drain();
            if (before.stalled) io.err(`note: earlier work is stalled (${before.stalled})`);
            const created = await create();
            if (!created.ok) {
              io.err(`could not create the task: ${created.reason}`);
              process.exitCode = 1;
              return;
            }
            if (!o.json) io.out(`created task ${created.id}`);
            const after = await b.drain();
            await b.flushTrace();
            const s = (await taskSnapshot(b, created.id)) as Snapshot;
            if (o.json) {
              io.out(JSON.stringify({ ok: s.task.state === 'done', taskId: created.id, mode: 'foreground', ...s, trace: await traceEvents(b, { taskId: created.id }) }));
            } else {
              renderTask(s, io);
              io.out('trace:');
              renderTrace(await traceEvents(b, { taskId: created.id }), io);
            }
            if (after.stalled) io.err(`stalled: ${after.stalled}`);
            if (s.task.state !== 'done') process.exitCode = 1;
            return;
          }
          const created = await create();
          if (!created.ok) {
            io.err(`could not create the task: ${created.reason}`);
            process.exitCode = 1;
            return;
          }
          if (!o.wait) {
            emit(io, o.json, { ok: true, taskId: created.id, state: created.state }, () => io.out(`created task ${created.id}`));
            return;
          }
          if (!o.json) io.out(`created task ${created.id}`);
          await waitForTask(b, created.id);
          const s = (await taskSnapshot(b, created.id)) as Snapshot;
          const events = await traceEvents(b, { taskId: created.id });
          if (o.json) io.out(JSON.stringify({ ok: s.task.state === 'done', taskId: created.id, ...s, trace: events }));
          else {
            renderTask(s, io);
            io.out('trace:');
            renderTrace(events, io);
          }
          if (s.task.state !== 'done') process.exitCode = 1;
        },
        { json: o.json ?? false },
      );
    });

  program
    .command('run')
    .description('work through all ready tasks, then exit (with a server: ask it for a round and report)')
    .option('--json', 'print one JSON document')
    .action(async (o: { json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const r = await b.drain();
          await b.flushTrace();
          const left = await b.ledger.find({ states: ['ready', 'running', 'held'], limit: 100 });
          const held = left.filter((t) => t.state === 'held').length;
          const unfinished = left.filter((t) => t.state !== 'held').length;
          emit(io, o.json, { ok: !r.stalled, mode: b.mode, held, unfinished, stalled: r.stalled }, () => io.out(b.mode === 'server' ? `asked the server for a round. ${held} held, ${unfinished} unfinished` : `done. ${held} held, ${unfinished} unfinished`));
          if (r.stalled) {
            io.err(`stalled: ${r.stalled}`);
            process.exitCode = 1;
          }
        },
        { json: o.json ?? false },
      );
    });

  program
    .command('show')
    .argument('<id>', 'task id')
    .description('show a task, its runs and token usage')
    .option('--json', 'print one JSON document')
    .action(async (id: string, o: { json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          if (!(await showTask(b, id, io, o.json))) process.exitCode = 1;
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  program
    .command('status')
    .description('show the server, the number of tasks per state and the queued commands')
    .option('--json', 'print one JSON document')
    .option('--server', 'fail unless a server answers (never starts a host in this process)')
    .action(async (o: { json?: boolean; server?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const counts: Record<string, number> = {};
          for (const state of ['backlog', 'ready', 'running', 'waiting', 'held'] as const) counts[state] = (await b.ledger.find({ states: [state], limit: 1000 })).length;
          const server = b.server ? await b.server.info({}) : null;
          const queued = listOutbox(b.home).length;
          const ds = await b.dispatcher.status({});
          emit(io, o.json, { mode: b.mode, server, tasks: counts, queued, inconsistencies: ds.inconsistencies, oldestInconsistencyAgeSec: ds.oldestInconsistencyAgeSec }, () => {
            if (server) {
              io.out(`server: up (pid ${server.pid}, version ${server.version}, started ${server.startedAt})${server.draining ? ' DRAINING: no new runs' : ''}`);
              io.out(`  rounds: ${server.rounds} (${server.roundErrors} failed), last ${server.lastRoundMs ?? '-'} ms, p95 ${server.roundP95Ms ?? '-'} ms`);
              if (server.lastRoundError) io.out(`  last round error: ${server.lastRoundError}`);
            } else io.out('server: not running (commands run in this process)');
            io.out(`tasks: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}`);
            if (queued > 0) io.out(`queued commands: ${queued}`);
            for (const i of ds.inconsistencies) io.out(`inconsistency ${i.row}: ${i.taskId ? `task ${i.taskId}` : `assignment ${i.assignmentId ?? '-'}`} run ${i.runId ?? '-'} for ${i.ageSec}s`);
          });
        },
        { quiet: true, json: o.json ?? false, ...(o.server ? { serverOnly: true } : {}) },
      );
    });

  program
    .command('events')
    .description('print ledger events in order; --follow keeps streaming (resume with --after <seq>)')
    .option('--task <id>', 'only this task')
    .option('--after <seq>', 'only events after this sequence number', '0')
    .option('--follow', 'keep streaming new events (needs a running server)')
    .option('--max-events <n>', 'stop after this many events')
    .option('--json', 'one JSON object per line')
    .action(async (o: { task?: string; after: string; follow?: boolean; maxEvents?: string; json?: boolean }) => {
      const after = Number.parseInt(o.after, 10);
      if (!Number.isInteger(after) || after < 0) {
        io.err('error: --after needs a sequence number (0 or more)');
        process.exitCode = 2;
        return;
      }
      const max = o.maxEvents ? Number.parseInt(o.maxEvents, 10) : Infinity;
      await withBackend(
        io,
        async (b) => {
          if (o.follow && b.mode === 'local') io.err('note: no server is running, so nothing new can happen; showing the existing events only');
          let seq = after;
          let printed = 0;
          let stop = false;
          const onSig = () => {
            stop = true;
          };
          process.once('SIGINT', onSig);
          try {
            while (!stop && printed < max) {
              const rows = await b.ledger.events({ afterSeq: seq, limit: 200 });
              for (const e of rows) {
                seq = e.seq;
                if (o.task && e.taskId !== o.task) continue;
                io.out(o.json ? JSON.stringify(e) : `#${e.seq}  ${e.at}  ${e.type}  task=${e.taskId}  by ${e.actor}`);
                if (++printed >= max) break;
              }
              if (rows.length === 0) {
                if (!o.follow || b.mode === 'local') break;
                await sleep(300);
              }
            }
          } finally {
            process.removeListener('SIGINT', onSig);
          }
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  program
    .command('trace')
    .description('show what was decided and done, in time order')
    .option('--task <id>', 'task id')
    .option('--run <id>', 'run id')
    .option('--json', 'print one JSON document')
    .action(async (o: { task?: string; run?: string; json?: boolean }) => {
      if (!o.task && !o.run) {
        io.err('error: give --task <id> or --run <id>');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const events = await traceEvents(b, { ...(o.task ? { taskId: o.task } : {}), ...(o.run ? { runId: o.run } : {}) });
          emit(io, o.json, { ok: true, events }, () => renderTrace(events, io));
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  // take and release are the chat-assignment entrance before M6 (core 4.10). They read the external issue first, so they are not queued.
  /** The tracker plugin to use: the named one, or the only one that is loaded. A message when that cannot be decided. */
  async function chooseTracker(b: Backend, named: string | undefined): Promise<{ id: string } | { error: string }> {
    const loaded = (await b.tracker.plugins({})).map((p) => p.id);
    if (named) return loaded.includes(named) ? { id: named } : { error: `no tracker plugin "${named}" is loaded${loaded.length ? ` (loaded: ${loaded.join(', ')})` : ''}` };
    if (loaded.length === 1) return { id: loaded[0] as string };
    return { error: loaded.length === 0 ? 'no tracker plugin is loaded; install one with "kim plugin add"' : `several tracker plugins are loaded; choose one with --tracker (${loaded.join(', ')})` };
  }

  program
    .command('take')
    .argument('<externalId>', 'the issue in the external tracker')
    .description('hand an external issue over to KimBiseo: link it and create a task that runs here')
    .option('--tracker <id>', 'the tracker plugin (needed only when several are loaded)')
    .option('--json', 'print one JSON document')
    .action(async (externalId: string, o: { tracker?: string; json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const tracker = await chooseTracker(b, o.tracker);
          if ('error' in tracker) {
            emit(io, o.json, { ok: false, reason: tracker.error }, () => io.err(`error: ${tracker.error}`));
            process.exitCode = 1;
            return;
          }
          // The command is the user's entry (there is no chat before M6), so `via` names it.
          const commandId = newCommandId('take');
          const r = await b.tracker.assign({ commandId, tracker: tracker.id, externalId, via: `cli:${commandId}` });
          emit(io, o.json, { ...r, tracker: tracker.id, externalId, commandId }, () => {
            if (r.ok) io.out(`took ${externalId} from ${tracker.id} as task ${r.taskId}`);
            else io.err(`take refused: ${r.reason}`);
          });
          if (!r.ok) process.exitCode = 1;
          else if (b.mode === 'local' && !o.json) io.err('note: no server is running, so the task waits; "kim run" works on it');
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  program
    .command('release')
    .argument('<externalId>', 'the issue in the external tracker')
    .description('send an issue back to the external tracker: remove the link mark, unlink it and hold its task')
    .option('--tracker <id>', 'the tracker plugin (needed only when several are loaded)')
    .option('--json', 'print one JSON document')
    .action(async (externalId: string, o: { tracker?: string; json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          // A named tracker is used as given: a plugin that was turned off can still be released (the link is dropped at once; the mark is removed when the plugin is back, core 4.10 R5, R6).
          const tracker = o.tracker ? { id: o.tracker } : await chooseTracker(b, undefined);
          if ('error' in tracker) {
            emit(io, o.json, { ok: false, reason: tracker.error }, () => io.err(`error: ${tracker.error}`));
            process.exitCode = 1;
            return;
          }
          const r = await b.tracker.release({ commandId: newCommandId('release'), tracker: tracker.id, externalId });
          emit(io, o.json, { ...r, tracker: tracker.id, externalId }, () => (r.ok ? io.out(`released ${externalId} to ${tracker.id}; its task is held`) : io.err(`release refused: ${r.reason}`)));
          if (!r.ok) process.exitCode = 1;
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  // hold, resume and close are the commands that can wait in the retry queue while the server is down.
  const queued: Array<[string, TransitionEvent, string]> = [
    ['hold', 'hold', 'stop a task for now (a running run is cancelled)'],
    ['resume', 'resume', 'let a held task continue'],
    ['close', 'close', 'end a task without finishing it'],
  ];
  for (const [name, event, description] of queued) {
    program
      .command(name)
      .argument('<id>', 'task id')
      .description(description)
      .option('--json', 'print one JSON document')
      .action(async (id: string, o: { json?: boolean }) => {
        const commandId = newCommandId(name);
        const opened = await openBackend({}).catch((e: unknown) => {
          process.exitCode = reportFailure(io, e);
          return undefined;
        });
        if (!opened) return;
        if (!opened.ok) {
          if (opened.kind === 'down') {
            const file = enqueue(loadConfig().home, { commandId, kind: 'transition', taskId: id, event, actor: 'user', evidence: event === 'hold' ? { reason: 'user' } : {} });
            emit(io, o.json, { ok: false, queued: true, commandId, reason: opened.reason }, () => io.err(`error: ${opened.reason}. The command was queued (${file}) and is sent when the server is back.`));
          } else io.err(`error: ${opened.reason}`);
          process.exitCode = opened.kind === 'down' ? 3 : 2;
          return;
        }
        const b = opened.backend;
        try {
          const task = await b.ledger.get({ id });
          if (!task) {
            emit(io, o.json, { ok: false, reason: 'no-such-task' }, () => io.err(`no such task: ${id}`));
            process.exitCode = 1;
            return;
          }
          const r = await b.ledger.transition({ commandId, taskId: id, event, rev: task.rev, actor: 'user', evidence: event === 'hold' ? { reason: 'user' } : {} });
          emit(io, o.json, r, () => (r.ok ? io.out(`${name}: task ${id} is now ${r.state}`) : io.err(`${name} refused: ${r.reason}`)));
          if (!r.ok) process.exitCode = 1;
        } finally {
          await b.close();
        }
      });
  }

  program
    .command('outbox')
    .description('list commands that wait for the server to come back')
    .option('--json', 'print one JSON document')
    .action((o: { json?: boolean }) => {
      try {
        const items = listOutbox(loadConfig().home).map((e) => ({ file: e.file, status: e.status, ...(e.item ? { item: e.item } : {}), ...(e.reason ? { reason: e.reason } : {}) }));
        emit(io, o.json, { items }, () => {
          if (items.length === 0) io.out('no queued commands');
          for (const i of items) io.out(i.status === 'ready' && i.item ? `${i.item.event} ${i.item.taskId} (${i.item.commandId}, queued ${i.item.queuedAt})` : `${i.file}: not sent (${i.reason})`);
        });
      } catch (e) {
        process.exitCode = reportFailure(io, e);
      }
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
      await withBackend(
        io,
        async (host) => {
          const r = await host.tokens.observe({ account: o.account, kind: o.kind, usedPct: used, resetAt: o.reset ?? null, source: o.source, ...(o.at ? { at: o.at } : {}) });
          io.out(r.applied ? `applied: ${o.account} ${o.kind} ${used}%` : `not applied: ${r.reason}`);
          if (!r.applied) process.exitCode = 1;
        },
        { quiet: true },
      );
    });
  tokensCmd
    .command('refresh')
    .argument('<account>', 'account id')
    .description('read the account windows through the usage reader now')
    .action(async (account: string) => {
      await withBackend(
        io,
        async (host) => {
          const r = await host.tokens.refresh({ account });
          io.out(r.ok ? `read ${r.read} windows from ${r.reader}, ${r.applied} applied` : `not read: ${r.reason}`);
          if (!r.ok) process.exitCode = 1;
        },
        { quiet: true },
      );
    });
  tokensCmd
    .command('status')
    .option('--account <id>', 'only this account')
    .description('show each account window: used, held by reservations, headroom and when it resets')
    .action(async (o: { account?: string }) => {
      await withBackend(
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
        { quiet: true },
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

  registerOps(program, io, { reportFailure, emit });

  await program.parseAsync(argv, { from: 'user' });
}
