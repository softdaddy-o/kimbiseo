import { Command } from 'commander';
import { StorageLockedError } from '@kimbiseo/contracts';
import { createHost } from '@kimbiseo/host';
import type { Host } from '@kimbiseo/host';

interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
}

const stdio: Io = { out: (l) => process.stdout.write(l + '\n'), err: (l) => process.stderr.write(l + '\n') };

async function withHost<T>(io: Io, fn: (host: Host) => Promise<T>, quiet = false): Promise<T | undefined> {
  let host: Host;
  try {
    host = await createHost({ ...(quiet ? {} : { onProgress: (l: string) => io.err(l) }) });
  } catch (e) {
    if (e instanceof StorageLockedError) {
      io.err(`error: ${e.message}. Another kim process is using this database; try again when it has finished.`);
    } else io.err(`error: ${(e as Error).message}`);
    process.exitCode = 3;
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

export async function main(argv: string[], io: Io = stdio): Promise<void> {
  const program = new Command();
  program.name('kim').description('KimBiseo: run supervised agent CLI sessions from a task ledger').exitOverride();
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

  await program.parseAsync(argv, { from: 'user' });
}
