import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Command } from 'commander';
import { formatTaskId } from '@kimbiseo/contracts';
import { loadConfig } from '@kimbiseo/host';
import type { Backend } from './backend.js';

export interface AuditCommandDeps {
  io: { out: (line: string) => void; err: (line: string) => void };
  emit: (json: boolean | undefined, value: unknown, human: () => void) => void;
  withBackend: (fn: (b: Backend) => Promise<void>, o: { json?: boolean; serverOnly?: boolean }) => Promise<void>;
  commandId: (prefix: string) => string;
}

const RANK = { critical: 0, warning: 1, info: 2 } as const;

/** Says what the last judgment did not read, so that no finding on it is not taken for a good word. */
export function leftOutLine(keys: readonly string[]): string {
  const by = new Map<string, string[]>();
  for (const k of keys) {
    const [kind, id] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
    by.set(kind, [...(by.get(kind) ?? []), kind === 'task' ? formatTaskId(id) : id]);
  }
  return `NOT looked at in that judgment, because the facts were too many: ${[...by].map(([kind, ids]) => `${ids.length} ${kind}${ids.length === 1 ? '' : 's'} (${ids.join(', ')})`).join(', ')}. No finding on them does not mean that they are fine; the next judgment reads them first`;
}

/** `kim audit`: what the audit found, the text it works by, and a judgment on request (docs/architecture/audit-persona.md). */
export function registerAuditCommands(program: Command, d: AuditCommandDeps): void {
  const { io, emit } = d;
  const cmd = program.command('audit').description('the audit: what it found, the checks it works by (a text you can edit), and a run on request');
  cmd
    .command('list')
    .option('--all', 'also the findings that are resolved')
    .option('--json', 'print one JSON document')
    .description('show the open findings, the most serious first, and the last judgment')
    .action((o: { all?: boolean; json?: boolean }) =>
      d.withBackend(async (b) => {
        const a = await b.dispatcher.audit({});
        const rows = a.findings.filter((f) => o.all || f.state !== 'resolved').sort((x, y) => RANK[x.severity] - RANK[y.severity] || x.check.localeCompare(y.check) || x.firstSeenAt.localeCompare(y.firstSeenAt));
        emit(o.json, { ...a, findings: rows }, () => {
          if (!a.enabled) return io.out('the audit is off: this server runs no background work');
          for (const f of rows) {
            io.out(`${f.severity.padEnd(8)}  ${f.check}  ${f.subject.kind} ${f.subject.id}${f.taskId && f.subject.kind !== 'task' ? ` (task ${formatTaskId(f.taskId)})` : ''}  [${f.state === 'open' ? f.who : f.state}]`);
            io.out(`          ${f.reason}`);
            io.out(`          next: ${f.next}`);
            io.out(`          id: ${f.id}`);
          }
          if (rows.length === 0) io.out('no open findings');
          const r = a.lastRound;
          io.out(r ? `last judgment ${r.at}: ${r.reported} reported, ${r.opened} new, ${r.resolved} resolved${r.tokens ? `; tokens ${r.tokens.input} in (${r.tokens.cachedInput} cached), ${r.tokens.output} out` : ''}` : 'no judgment yet');
          const leftOut = r?.leftOut ?? []; // a server from before the cap does not send it
          if (leftOut.length > 0) io.out(leftOutLine(leftOut));
          if (a.lastFailure) io.out(`a later judgment failed ${a.lastFailure.at}: ${a.lastFailure.why.slice(0, 300)}`);
        });
      }, { ...(o.json ? { json: true } : {}) }),
    );
  cmd
    .command('run')
    .option('--json', 'print one JSON document')
    .description('ask for a judgment now, whatever changed since the last one (owner or coordinator); see `kim audit list` a few minutes later')
    .action((o: { json?: boolean }) =>
      d.withBackend(async (b) => {
        const r = await b.dispatcher.auditRun({ commandId: d.commandId('audit'), actor: 'user' });
        emit(o.json, r, () => (r.ok ? io.out('asked: the audit runs in the background') : io.err(`refused: ${r.reason}`)));
        if (!r.ok) process.exitCode = 2;
      }, { serverOnly: true, ...(o.json ? { json: true } : {}) }),
    );
  cmd
    .command('ack')
    .argument('<id>', 'the id of the finding, as `kim audit list` shows it')
    .option('--json', 'print one JSON document')
    .description('say that an open finding is known (owner or coordinator); it still closes by itself when it is gone')
    .action((id: string, o: { json?: boolean }) =>
      d.withBackend(async (b) => {
        const r = await b.dispatcher.auditAck({ commandId: d.commandId('audit-ack'), actor: 'user', id });
        emit(o.json, r, () => (r.ok ? io.out(`acknowledged ${id}`) : io.err(`refused: ${r.reason}`)));
        if (!r.ok) process.exitCode = 2;
      }, { ...(o.json ? { json: true } : {}) }),
    );
  cmd
    .command('checks')
    .option('--write', 'put the text into the settings folder as audit.md, to edit it there (refused when the file exists)')
    .description('print the text the audit works by: your audit.md, or the built-in checks')
    .action((o: { write?: boolean }) =>
      d.withBackend(async (b) => {
        const { instruction } = await b.dispatcher.audit({});
        if (!instruction) return io.out('the audit is off: this server runs no background work');
        const file = join(loadConfig().configDir, 'audit.md');
        if (!o.write) {
          io.out(instruction.text);
          return io.err(`source: ${instruction.source === 'file' ? file : `built-in (${existsSync(file) ? `${file} has no "## " heading` : `no ${file}`})`}; ${instruction.checks.length} checks`);
        }
        if (existsSync(file)) {
          io.err(`refused: ${file} exists; edit it there`);
          process.exitCode = 2;
          return;
        }
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, `${instruction.text}\n`, { encoding: 'utf8', flag: 'wx' });
        io.out(`written: ${file}. The next audit works by this text.`);
      }, {}),
    );
}
