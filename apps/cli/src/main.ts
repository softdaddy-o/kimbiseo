import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { transitionNext } from './refusal-hints.js';
import { migrateWakes } from './migrate-wakes.js';
import { grantRunArgv } from './grant-run-argv.js';
import { describeWake, formatEvery, formatLocal, parseDuration, parseWhen } from './wake.js';
import { join } from 'node:path';
import { Command, Option } from 'commander';
import { localTime, ALL_ACTORS, ANY_PERSON, DEFAULT_OWNERS, COORDINATOR_ACTOR, askIdOfItem, principalString, reportSlots, ownerCardOfItem, renderOwnerCard, landingLine, ABILITIES, AbilitySchema, abilitiesOf, DecisionState, FeedbackState, OverviewSort, RequestOp, RequestState, tagsOfProject, ActorRef, kindOf, actorOfRun, runMatchesBy, ACTION_KIND_NAMES, actionKindOfAsk, editableOfProject, milestoneTextOf, actorOfCaller, CREDENTIAL_REFUSED, CREDENTIAL_SESSION, assigneesFlaw, UnitType, workerOf, ConfigError, PortableGrantsV1, StorageLockedError, client, formatTaskId, healthContract, ledgerContract, parseTaskId, processStartTime, sleep, stateLabel } from '@kimbiseo/contracts';
import { parseUsageFlag, readTranscript } from './session-usage.js';
import type { Ability, AnswerStands, HealthScoreSignal, ReleaseNext, RequestStatus, RunView, TransitionEvent } from '@kimbiseo/contracts';
import { BackupError, PluginCommandError, addPlugin, backupHome, enqueue, listOutbox, listPlugins, loadConfig, makeLogger, probeServer, queuedBy, readOverviewSettings, removePlugin, resolveStorage, restoreBackup, testPlugin } from '@kimbiseo/host';
import { callerOf, openBackend } from './backend.js';
import { waitForGrant } from './grant-wait.js';
import { CLI_ENTRY, jobStateReader, runKeepalive, spawnKeepalive } from './keepalive.js';
import { runGrant } from './grant-run.js';
import { osSignals, sleepOrWake, spawnJob } from './grant-run-process.js';
import { KEEPALIVE_START_CAP_MS, acquireKeepalive, awaitKeepaliveOwner, liveKeepalive, releaseKeepalive } from './keepalive-lock.js';
import { reclaimGate } from './reclaim-gate.js';
import { MigrationRefused, migrateTaskIds } from './migrate-task-ids.js';
import { dryRunFile, importPrepared, isUnmapped, listTaskFiles, prepareFile } from './import.js';
import type { FileProblem, ImportOutcome, PreparedFile } from './import.js';
import { importBatch } from './import-batch.js';
import { exportSince, outFolderProblem, parseSince } from './export-since.js';
import { verifyFiles } from './import-verify.js';
import { countPlan, missingProjects, parseProjectsFile, planProjects } from './import-projects.js';
import { parseRoadmap, parseTaskMap, releaseProjects, renderResult, runRoadmapImport } from './import-roadmap.js';
import { importedKeys, keptFiles, loadSelectOptions, readItems, selectFinished } from './import-select.js';
import { isOverdue, parseValues, renderItem, renderTodo } from './todo.js';
import { renderRequest, requestLine, requestRefusedText } from './request-view.js';
import { FILE_HELP, addTextFileOptions, textFrom } from './text-input.js';
import { feedbackAnswers, feedbackLine, feedbackLink, feedbackRefusedText, renderAnswers, renderFeedback } from './feedback-view.js';
import { webBaseOf, decisionLine, decisionLink, decisionRefusedText, renderDecision } from './decision-view.js';
import { bareChatArgv, registerChat, unknownWord } from './chat.js';
import { registerOps } from './ext.js';
import { registerAuditCommands } from './audit-commands.js';
import { registerPackCommands } from './pack-commands.js';
import type { PackCommandDeps } from './pack-commands.js';
import { lacksOperation, threadHeading, threadTail } from './thread-tail.js';
import { overviewDocument, renderOneView, readOwnerCards, awayDocument, machineLinesOf, parseReportSince, progressDocument, renderAway, renderProgress, reportExitCode } from '@kimbiseo/reports';
import type { ReportSource } from '@kimbiseo/reports';
import { sourceFromBackend, sourceFromHttp } from './report.js';
import { attachFiles } from './report-docs.js';
import { attachMedia, deleteMedia, listMedia, mediaRefusalText, mediaUsage, pinMedia, unreadableMedia } from './media-docs.js';
import { GROUP_BY_KEYS, LIST_SORT_KEYS, OPEN_TASK_STATES, arrangeList, buildList, buildRoadmap, FIND_LIMIT, listLines, roadmapLines, TASK_STATES } from './roadmap.js';
import type { GroupBy, ListOptions, ListSort } from './roadmap.js';
import { PlacementEditError, editMachinesFile, mapWorkspace, parseOptions, placementLines, placementSummary, setMachineMax, setMachineQuiet, setProviderMax, unmapWorkspace } from './placement.js';
import type { Backend, OpenOptions } from './backend.js';

interface Io {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Where `kim chat` reads typed lines from (tests give a stream). Default: standard input. */
  input?: NodeJS.ReadableStream;
}

const stdio: Io = { out: (l) => process.stdout.write(l + '\n'), err: (l) => process.stderr.write(l + '\n') };

/** Prints a failure the user can act on. Returns the exit code to use. */
function reportFailure(io: Io, e: unknown): number {
  if (e instanceof ConfigError) {
    io.err('error: the configuration cannot be used, nothing was started:');
    for (const p of e.problems) io.err(`  ${p.file}${p.field ? `: ${p.field}` : ''}: ${p.reason}`);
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

interface BackendOpts extends Pick<OpenOptions, 'serverOnly' | 'readOnly'> {
  quiet?: boolean;
  json?: boolean;
}

/** The function that opens the backend: the real one, or the one a test passes to `main`. */
let openImpl: typeof openBackend = openBackend;

/** Opens the server or an in-process host, sends what was queued while the server was down, then runs `fn`. */
async function withBackend<T>(io: Io, fn: (b: Backend) => Promise<T>, o: BackendOpts = {}): Promise<T | undefined> {
  let opened;
  try {
    opened = await openImpl({ ...(o.quiet || o.json ? {} : { onProgress: (l: string) => io.err(l) }), ...(o.serverOnly ? { serverOnly: true } : {}), ...(o.readOnly ? { readOnly: true } : {}) });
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
    // A read-only command sends nothing: a queued transition would become an event of this very export.
    if (!o.readOnly) await sendQueued(io, b);
    return await fn(b);
  } finally {
    await b.close();
  }
}

/** Sends what the caller queued while the server was down, before the command that is run now: an older `hold` that is sent after a newer `resume` would undo it. */
async function sendQueued(io: Io, b: Backend): Promise<void> {
  try {
    const sent = await b.flushOutbox();
    if (sent.sent > 0) io.err(`sent ${sent.sent} command(s) that were queued while the server was down`);
    for (const r of sent.refused) io.err(`queued command ${r.commandId} was refused: ${r.reason}`);
    for (const w of sent.warnings) io.err(`warning: ${w}`);
  } catch {
    // The queue is retried at the next command.
  }
}

/** One answer for humans and `--json` alike. */
function emit(io: Io, json: boolean | undefined, value: unknown, human: () => void): void {
  if (json) io.out(JSON.stringify(value));
  else human();
}

/** The files that `import dir` or `import verify` work on: all of them, or with --select only the open ones and the kept finished ones. A string is an error. */
async function selectedFiles(io: Io, b: Backend | undefined, files: string[], o: { select?: boolean | undefined; exceptions?: string | undefined; references?: string | undefined }): Promise<string[] | string> {
  if (!o.select) return o.exceptions !== undefined || o.references !== undefined ? '--exceptions and --references need --select' : files;
  const opts = loadSelectOptions(o);
  if (!opts.ok) return opts.error;
  if (!b) return 'the selection needs the ledger';
  const items = readItems(files);
  const sel = selectFinished(items, opts.exceptions, opts.references, await importedKeys(b, items));
  for (const w of sel.warnings) io.err(`warning: ${w}`);
  return keptFiles(files, sel);
}

/** The most thread entries `kim show` reads at once (the ledger's own query limit): the newest ones, or with `--before` the ones before an entry. */
const THREAD_SHOWN = 1000;

async function taskSnapshot(b: Backend, id: string, before?: number) {
  const task = await b.ledger.get({ id });
  if (!task) return null;
  const [runs, landings, usage, asks, thread, artifacts, waits, holds, attention] = await Promise.all([
    b.sessions.byTask({ taskId: id }),
    b.sessions.pendingLandings({ taskId: id }),
    b.tokens.usage({ taskId: id }),
    b.ledger.asks({ taskId: id, status: 'open' }),
    threadTail(b.ledger, { taskId: id, limit: THREAD_SHOWN, ...(before !== undefined ? { beforeSeq: before } : {}) }),
    b.ledger.artifactsList({ taskId: id }),
    b.ledger.waits({ taskId: id, open: true }),
    task.state === 'held' ? b.ledger.holds({ limit: 1, taskId: id }) : Promise.resolve({ total: 0, rows: [] }),
    b.ledger.attention({ taskId: id }).catch((e: unknown) => (lacksOperation(e) || /unknown|no such|not found/i.test(String((e as Error)?.message ?? e)) ? { items: [] } : Promise.reject(e))),
  ]);
  const status = stateLabel({ task, openWait: waits[0] ?? null, hold: holds.rows[0] ?? null });
  const { rows, cut } = thread;
  return { task, runs, landings, usage, openAsks: asks, thread: rows, threadCut: cut, artifacts, status, attention: attention.items };
}

type Snapshot = NonNullable<Awaited<ReturnType<typeof taskSnapshot>>>;

function renderTask(s: Snapshot, io: Io): void {
  const { task, runs, usage } = s;
  io.out(`task ${formatTaskId(task.id)}`);
  io.out(`  title:  ${task.title}`);
  io.out(`  state:  ${task.state} (rev ${task.rev}, lane ${task.lane})`);
  if (s.status.text !== task.state) io.out(`  status: ${s.status.text}`);
  if (task.nextRunAt) io.out(`  next run at: ${task.nextRunAt}`);
  const wake = describeWake(task);
  if (wake) io.out(`  wake:   ${wake}`);
  if (task.heldFrom) io.out(`  held from ${task.heldFrom} at ${task.heldAt}`);
  // What the owner must do is derived (workflow-config.md 5): the lines are rendered from the question's properties and the workflow definition.
  for (const it of s.attention) {
    if (it.need === 'none') continue;
    if (it.heldBack !== null) { io.out(`  question ${it.askId} is with the coordinator, not put to the owner: ${it.heldBack}`); continue; }
    io.out(`  ${it.need === 'decide' ? 'your decision' : it.need === 'read' ? 'for you to read' : 'to do'}${it.askId ? ` (question ${it.askId})` : ''}:`);
    // The owner card (owner-card.md): the same rows as `kim todo show` and the web; the derived lines stay for a question that has no card.
    const ask = s.openAsks.find((a) => a.id === it.askId);
    const card = ask && it.need !== 'read' ? ownerCardOfItem({ id: `ask:${ask.id}`, taskId: task.id, title: task.title, since: ask.createdAt, origin: { source: 'ask', askId: ask.id, askKind: ask.kind, question: ask.question, options: ask.options } }, { optionTexts: it.options.map((x) => ({ id: x.id, label: x.label, consequence: x.consequence })), ask: { id: ask.id, kind: ask.kind, question: ask.question, options: ask.options, recommend: ask.recommend, createdAt: ask.createdAt, items: ask.items }, resultText: ((): string | null => { const run = runs.find((r) => ask.subject === `result-review:${r.id}`); return run?.result && 'text' in run.result && typeof run.result.text === 'string' ? run.result.text : null; })(), landings: s.landings }) : null;
    if (card) for (const l of renderOwnerCard(card, '    ')) io.out(l);
    else for (const l of it.lines) io.out(`    ${l}`);
  }
  for (const a of s.openAsks) if (!s.attention.some((it) => it.askId === a.id)) io.out(`  open question ${a.id} (${a.kind}): ${a.question}${a.options.length > 0 ? ` [${a.options.join(' / ')}]` : ''}`);
  for (const r of runs) {
    io.out(`  run ${r.id}: ${r.status}${r.outcome ? ` / ${r.outcome}` : ''} (attempt ${r.attempt}, ${r.provider} ${r.model}) ${workerText(r)}`);
    if (r.result && 'summary' in r.result) io.out(`    result: ${r.result.summary}`);
    if (r.result && 'detail' in r.result) io.out(`    failure: ${r.result.reason}: ${r.result.detail}`);
  }
  for (const l of s.landings) io.out(`  ${landingLine(l)} (run ${l.runId})`);
  for (const u of usage) {
    io.out(`  usage run ${u.runId}: input ${u.input}, cached ${u.cachedInput}, output ${u.output}${u.costUsd !== null ? `, cost $${u.costUsd}` : ''} (${u.model})`);
  }
  const heading = threadHeading(task.id, s.thread, s.threadCut);
  if (heading !== null) {
    io.out(`  ${heading}`);
    for (const e of s.thread) io.out(`    ${e.at}  ${e.by} [${e.kind}]  ${oneLine(e.text)}`);
  }
  if (s.artifacts.length > 0) {
    io.out(`  artifacts (${s.artifacts.length}):`);
    for (const a of s.artifacts) io.out(`    ${a.kind}  ${a.path}${a.hash ? `  ${a.hash}` : ''}`);
  }
}

/** What stands on an item that was closed before the answer came, for the line of the refusal. */
function standsLine(stands: AnswerStands | undefined): string {
  if (stands === undefined) return '';
  const a = stands.answer as { choice?: string; text?: string; acked?: boolean } | null;
  const words = [a?.choice, a?.text].filter((x) => typeof x === 'string' && x.trim() !== '').join(': ');
  const stored = a === null ? 'it was closed without an answer' : a.acked === true ? 'it was acknowledged before' : `stored answer: ${words !== '' ? words : JSON.stringify(a)}`;
  return `; your answer was not stored; ${stored}${stands.by !== null ? ` (by ${stands.by})` : ''}`;
}

/** The first line of a text, cut to a length that fits one screen line. */
function oneLine(text: string, max = 100): string {
  const first = text.split(/\r?\n/, 1)[0] ?? '';
  return first.length > max ? `${first.slice(0, max - 3)}...` : first;
}

const OPEN_STATES = ['backlog', 'ready', 'running', 'waiting', 'held'] as const;
const LIST_STATES = [...OPEN_STATES, 'done'] as const;

/**
 * A task as a person typed it: `123` or `#123`, parsed exactly (docs/architecture/task-ids.md 4). Anything else is returned as it was
 * typed, and the ledger answers "no such task". The one place that turns typed text into a task id, so a way to resolve another
 * form can be added here.
 */
async function resolveTaskId(_b: Backend | null, given: string): Promise<string> {
  return parseTaskId(given.trim()) ?? given;
}


export const LIST_SORTS = ['updated', 'priority', 'id', 'title'] as const;

/** Every word must be in `#<id> <id> <title> <project>` (case ignored). The same rule as the search box of the web board. */
function matchesSearch(t: { id: string; title: string; project: string | null }, search: string): boolean {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const hay = `#${t.id} ${t.id} ${t.title} ${t.project ?? ''}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** The tasks `kim list` prints: by state (default the open ones), optionally one project, with the number of open questions each. A running task that only waits for the user's word on its result shows as `review`. */
export async function listTasks(b: Backend, o: { state?: string; project?: string; limit: number; search?: string; minPriority?: number; sort?: (typeof LIST_SORTS)[number]; asc?: boolean; asked?: boolean; unasked?: boolean; withoutProject?: boolean; recent?: number }) {
  const wanted = o.state === undefined ? [...OPEN_STATES] : o.state === 'all' ? [...LIST_STATES] : o.state.split(',').map((x) => x.trim()).filter(Boolean);
  const bad = wanted.filter((x) => !(LIST_STATES as readonly string[]).includes(x));
  if (bad.length > 0) return { error: `unknown state: ${bad.join(', ')} (use ${LIST_STATES.join(', ')}, or all)` };
  // One query per state, the most recently changed first, so a state with many tasks never hides the newest of another one (and the
  // list never reads "the oldest 1000"). A project filter is applied by the ledger, so the limit counts matching tasks only.
  // A filter or an order that the ledger does not apply needs every task of the state (the ledger cuts by last change), so it reads the full page then.
  const wide = o.search !== undefined || o.minPriority !== undefined || o.asked === true || o.unasked === true || o.withoutProject === true || (o.sort !== undefined && o.sort !== 'updated');
  const [found, asks] = await Promise.all([
    Promise.all(wanted.map((state) => b.ledger.find({ states: [state as (typeof LIST_STATES)[number]], summary: true, order: 'updated_desc', limit: o.recent ?? (wide ? 1000 : Math.min(1000, o.limit)), ...(o.project !== undefined && o.recent === undefined ? { project: o.project } : {}) }))),
    // The questions that wait for the owner (`ledger.todo`): the one list `--asked`, the `review` label and the board count, not a second classification here.
    b.ledger.todo({ limit: 1000 }),
  ]);
  const tasks = found.flat();
  // a state that returned a full page may hold more tasks than were read: the caller says so
  const capped = wide && o.recent === undefined ? wanted.filter((_, i) => found[i]!.length >= 1000) : [];
  const open = new Map<string, { count: number; review: boolean }>();
  for (const i of asks) {
    if (i.origin.source !== 'ask' || i.taskId === null) continue;
    const cur = open.get(i.taskId) ?? { count: 0, review: false };
    open.set(i.taskId, { count: cur.count + 1, review: cur.review || i.kind === 'review' });
  }
  const sort = o.sort ?? 'updated';
  const sign = o.asc ? 1 : -1;
  const idNum = (id: string): number | null => (/^[0-9]+$/.test(id) ? Number(id) : null);
  const byId = (x: { id: string }, y: { id: string }): number => {
    const a = idNum(x.id);
    const c = idNum(y.id);
    return a !== null && c !== null ? a - c : x.id.localeCompare(y.id);
  };
  const compare = (x: (typeof tasks)[number], y: (typeof tasks)[number]): number => {
    const c =
      sort === 'updated' ? (Date.parse(x.updatedAt) || 0) - (Date.parse(y.updatedAt) || 0)
      : sort === 'priority' ? x.priority - y.priority
      : sort === 'title' ? x.title.localeCompare(y.title, undefined, { sensitivity: 'base', numeric: true })
      : byId(x, y);
    return c !== 0 ? c * sign : byId(x, y); // equal: the oldest number first, whatever the direction
  };
  const rows = tasks
    .filter((t) => o.project === undefined || t.project === o.project)
    .filter((t) => o.minPriority === undefined || t.priority >= o.minPriority)
    .filter((t) => o.search === undefined || matchesSearch(t, o.search))
    .filter((t) => !o.asked || (open.get(t.id)?.count ?? 0) > 0)
    .filter((t) => !o.unasked || (open.get(t.id)?.count ?? 0) === 0)
    .filter((t) => !o.withoutProject || t.project === null)
    .sort(compare)
    .slice(0, o.limit)
    .map((t) => {
      const q = open.get(t.id) ?? { count: 0, review: false };
      return { id: t.id, state: t.state, shown: t.state === 'running' && q.review ? 'review' : t.state, project: t.project, title: t.title, priority: t.priority, openQuestions: q.count, updatedAt: t.updatedAt, wakeAt: t.wakeAt, wakeEverySec: t.wakeEverySec, wakeNote: t.wakeNote };
    });
  return { rows, capped };
}

/** Who works a run, for the text views: a run outside the dispatcher names its worker and says when it is expected back (the lease, or the due time, marked when past). */
function workerText(r: RunView, now: Date = new Date()): string {
  if (r.kind !== 'external') return 'by KimBiseo';
  const w = workerOf(r);
  const when = r.due ? `${r.due < now.toISOString() ? 'overdue since' : 'due'} ${r.due}` : r.leaseTtlSec === null ? 'no lease' : `lease ${Math.round(r.leaseTtlSec / 60)} min`;
  return `by ${actorOfRun(r)} (${w.kind}, ${when})`;
}

async function showTask(b: Backend, id: string, io: Io, json?: boolean, before?: number): Promise<boolean> {
  id = await resolveTaskId(b, id);
  const s = await taskSnapshot(b, id, before);
  if (!s) {
    if (json) io.out(JSON.stringify({ ok: false, reason: 'no-such-task', taskId: id }));
    else io.out(`no such task: ${formatTaskId(id)}`);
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

const newCommandId = (prefix: string) => `${prefix}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;

export async function main(argv: string[], io: Io = stdio, deps: { openBackend?: typeof openBackend; packCommands?: PackCommandDeps; spawnKeepalive?: (args: string[]) => number | null } = {}): Promise<void> {
  openImpl = deps.openBackend ?? openBackend;
  const program = new Command();
  program.name('kim').description('KimBiseo: run supervised agent CLI sessions from a task ledger').exitOverride();
  // An option named on a command and on its subcommand (kim roadmap and goal set: --group, --json) belongs to the one it is written after. Set before the commands are made: they inherit it.
  program.enablePositionalOptions();
  program.configureOutput({ writeOut: (s) => process.stdout.write(s), writeErr: (s) => process.stderr.write(s) });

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
    .argument('<id>', 'task number (123 or #123)')
    .description('show a task, its runs and token usage')
    .option('--json', 'print one JSON document (`threadCut`: how many entries of the thread there are in all, and older and newer than the shown ones)')
    .option('--before <seq>', 'the thread entries before this one (a long thread shows its newest 1000; each entry has its `seq` in --json)')
    .action(async (id: string, o: { json?: boolean; before?: string }) => {
      if (o.before !== undefined && !/^[1-9][0-9]{0,14}$/.test(o.before)) {
        io.err('--before needs the number of an entry (its `seq`)');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          if (!(await showTask(b, id, io, o.json, o.before === undefined ? undefined : Number(o.before)))) process.exitCode = 1;
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  const defineList = (c: Command): Command =>
    c
    .description('list tasks, newest change first (default: the open ones); a task that waits for your word on its result shows as "review"')
    .option('--state <states>', 'comma list of backlog, ready, running, waiting, held, done, or all (the newest 1000 tasks of a state are read when a filter or a sort needs them; a note says when a state had more)')
    .option('--project <id>', 'only this project')
    .option('--without-project', 'only tasks that belong to no project')
    .option('--search <text>', 'only tasks whose number, title or project holds every word (case ignored)')
    .option('--min-priority <n>', 'only tasks with this priority number or a higher one (a higher number is more urgent)')
    .option('--asked', 'only tasks that wait for your word: an open question or a result to check')
    .option('--unasked', 'only tasks that do not wait for your word (no open question, no result to check)')
    .option('--sort <key>', `order by ${LIST_SORTS.join(', ')} (default updated; highest or newest first, --asc turns it round)`)
    .option('--asc', 'with --sort: the other way round')
    .option('--recent <n>', 'read only the n most recently changed tasks of each state, then filter and sort them (the web board reads 20 done tasks this way)')
    .option('--by <worker>', 'only running tasks of this actor: kim (the dispatcher), elsewhere (every other actor), a kind (session:*, llm:*, person:*) or one actor (person:<name>, llm:<label>, session:<id>)')
    .option('--limit <n>', 'at most this many tasks', '100')
    .option('--json', 'print one JSON document')
    .action(async (o: { state?: string; project?: string; limit: string; json?: boolean; search?: string; minPriority?: string; asked?: boolean; unasked?: boolean; withoutProject?: boolean; recent?: string; sort?: string; asc?: boolean; by?: string }) => {
      if ((o.asked && o.unasked) || (o.project !== undefined && o.withoutProject)) {
        io.err('error: --asked and --unasked, or --project and --without-project, exclude each other');
        process.exitCode = 2;
        return;
      }
      const recent = o.recent === undefined ? undefined : Number(o.recent);
      if (recent !== undefined && (!Number.isInteger(recent) || recent < 1 || recent > 1000)) {
        io.err('error: --recent needs a whole number from 1 to 1000');
        process.exitCode = 2;
        return;
      }
      const limit = Number.parseInt(o.limit, 10);
      const minPriority = o.minPriority === undefined ? undefined : Number(o.minPriority);
      if (minPriority !== undefined && !Number.isInteger(minPriority)) {
        io.err('error: --min-priority needs a whole number');
        process.exitCode = 2;
        return;
      }
      if (o.sort !== undefined && !(LIST_SORTS as readonly string[]).includes(o.sort)) {
        io.err(`error: --sort is one of ${LIST_SORTS.join(', ')}`);
        process.exitCode = 2;
        return;
      }
      if (!Number.isInteger(limit) || limit < 1) {
        io.err('error: --limit needs a number of 1 or more');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const r = await listTasks(b, { ...(o.state !== undefined ? { state: o.state } : o.by !== undefined ? { state: 'running' } : {}), ...(o.project !== undefined ? { project: o.project } : {}), limit: o.by !== undefined ? 1000 : limit, ...(o.search !== undefined ? { search: o.search } : {}), ...(minPriority !== undefined ? { minPriority } : {}), ...(o.sort !== undefined ? { sort: o.sort as (typeof LIST_SORTS)[number] } : {}), ...(o.asc ? { asc: true } : {}), ...(o.asked ? { asked: true } : {}), ...(o.unasked ? { unasked: true } : {}), ...(o.withoutProject ? { withoutProject: true } : {}), ...(recent !== undefined ? { recent } : {}) });
          if ('error' in r) {
            io.err(`error: ${r.error}`);
            process.exitCode = 2;
            return;
          }
          // Running tasks show who works them (read from the live runs, nothing is stored on the task). With --by the run query decides the set.
          let workers = new Map<string, { kind: string; id: string; actor: string }>();
          let rows = r.rows;
          if (o.by !== undefined || rows.some((t) => t.shown === 'running')) {
            const runs = (await b.sessions.active({})).filter((x) => o.by === undefined || runMatchesBy(x, o.by));
            workers = new Map(runs.filter((x) => x.taskId !== null).map((x) => [x.taskId as string, { ...workerOf(x), actor: actorOfRun(x) }]));
            if (o.by !== undefined) rows = rows.filter((t) => workers.has(t.id)).slice(0, limit);
          }
          if (r.capped.length > 0) io.err(`note: ${r.capped.join(', ')} hold${r.capped.length === 1 ? 's' : ''} more than 1000 tasks; only the 1000 most recently changed were searched`);
          // A waiting or held task says what it waits for or who decides (the ledger's one wording, held-and-waiting.md 5).
          const pausedIds = rows.filter((t) => t.state === 'waiting' || t.state === 'held').map((t) => t.id);
          const status = new Map(pausedIds.length === 0 ? [] : (await b.ledger.stateLabels({ taskIds: pausedIds })).map((l) => [l.taskId, l.text] as const));
          emit(io, o.json, { ok: true, tasks: rows.map((t) => ({ ...t, worker: workers.get(t.id) ?? null, ...(status.has(t.id) ? { status: status.get(t.id) } : {}) })) }, () => {
            if (rows.length === 0) io.out('no tasks');
            // The wake column is there only when a listed task has a wake, so a list without wakes reads as before.
            const wakes = rows.some((t) => t.wakeAt !== null);
            for (const t of rows) io.out(`${formatTaskId(t.id).padEnd(6)}  ${t.shown.padEnd(8)}  ${(t.project ?? '-').padEnd(12)}  ${t.openQuestions > 0 ? `?${t.openQuestions}` : '  '}  ${wakes ? `${t.wakeAt !== null ? `wake ${formatLocal(t.wakeAt)}${t.wakeEverySec !== null ? ` /${formatEvery(t.wakeEverySec)}` : ''}` : ''}`.padEnd(26) + '  ' : ''}${oneLine(t.title, 80)}${workers.has(t.id) ? `  [by ${workers.get(t.id)!.kind === 'kimbiseo' ? 'kimbiseo' : workers.get(t.id)!.actor}]` : ''}${status.has(t.id) ? `  [${oneLine(status.get(t.id)!, 100)}]` : ''}`);
            if (rows.length > 0) io.out('(kim show <n> shows one task; the number is the one printed here)');
          });
        },
        { quiet: true, json: o.json ?? false, readOnly: true },
      );
    });

  // A pending change list registered as a `change` artifact of a task, so it shows in `kim report progress` and, once ready, in the owner's list (ledger rules: docs/architecture/core-schema.md, `registerArtifact`).
  const changeCmd = program.command('change').description('change lists of tasks');
  changeCmd
    .command('register')
    .argument('<change>', 'the change list number')
    .requiredOption('--task <taskId>', 'the task the change list belongs to')
    .requiredOption('--state <state>', 'opened, shelved, submit_ready, submitted or withdrawn')
    .option('--description <text>', 'the description of the change list (shown in the report)')
    .option('--deliverable', 'the change list is meant to be handed in (a prototype is the default); needs --basis, and a registered prototype becomes a deliverable only by the owner or a coordinator')
    .option('--basis <text>', 'the record that says it is a deliverable (a task or a decision)')
    .option('--built', 'the change was built (for submit_ready)')
    .option('--tested', 'the change was tested (for submit_ready)')
    .option('--shelved', 'the change list is shelved (for submit_ready)')
    .option('--reviewed-by <actor>', 'who reviewed it, as an actor reference (session:<id>, llm:<name>, person:<name>): not the one who made the change list (for submit_ready)')
    .option('--run <runId>', 'the run that did the work (for opened and shelved); default: the live run of the task')
    .option('--author <name>', 'who made the change list, when the owner or a coordinator registers it for a worker (default: the caller); the reviewer must be someone else')
    .option('--json', 'print one JSON document')
    .description('register a change list as a change of a task; the ledger refuses a submit_ready one that is not a deliverable, not shelved, not built and tested, or reviewed by its own author')
    .action(async (change: string, o: { task: string; state: string; description?: string; deliverable?: boolean; basis?: string; built?: boolean; tested?: boolean; shelved?: boolean; reviewedBy?: string; author?: string; run?: string; json?: boolean }) => {
      if (o.reviewedBy !== undefined && (!ActorRef.safeParse(o.reviewedBy).success || kindOf(o.reviewedBy) === undefined)) {
        io.err(`error: --reviewed-by is an actor reference such as session:<id>, llm:<name> or person:<name>, not "${o.reviewedBy}"`);
        process.exitCode = 2;
        return;
      }
      if (!/^[1-9][0-9]*$/.test(change)) {
        io.err('error: the change list must be a number');
        process.exitCode = 2;
        return;
      }
      if (!['opened', 'shelved', 'submit_ready', 'submitted', 'withdrawn'].includes(o.state)) {
        io.err('error: the state must be opened, shelved, submit_ready, submitted or withdrawn');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const taskId = await resolveTaskId(b, o.task);
          const checks = o.state === 'submit_ready' ? { shelved: o.shelved === true, built: o.built === true, tested: o.tested === true, reviewedBy: o.reviewedBy ?? '' } : undefined;
          const meta = { vcs: 'p4', ref: change, state: o.state, ...(o.description !== undefined ? { description: o.description } : {}), ...(o.deliverable ? { intent: 'deliverable' } : {}), ...(o.basis !== undefined ? { basis: o.basis } : {}), ...(o.author !== undefined ? { author: o.author } : {}), ...(checks ? { checks } : {}) };
          // The run that did the work: given, or the live run of the task (the task row names it while a run holds the task). Only an opened or shelved registration carries one.
          const runId = o.state === 'opened' || o.state === 'shelved' ? o.run ?? ((await b.ledger.get({ id: taskId }))?.runId ?? undefined) : undefined;
          const r = await b.ledger.registerArtifact({ commandId: newCommandId('chg'), taskId, kind: 'change', path: `change:${change}`, by: callerName(), ...(runId !== undefined ? { runId } : {}), meta });
          emit(io, o.json, r, () => {
            if (r.ok) io.out(`change list ${change} registered for ${formatTaskId(taskId)}: ${o.state}`);
            else io.err(`refused: ${r.reason}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  changeCmd
    .command('authorship')
    .option('--since-hours <n>', 'the window to count, in hours', '168')
    .option('--json', 'print one JSON document')
    .description('the rollout of the authorship rules: the mode, the registrations and the records of what the rules would have refused in the window, and whether the switch to `on` is due (mode warn, a registration seen, none would be refused)')
    .action(async (o: { sinceHours: string; json?: boolean }) => {
      const hours = Number(o.sinceHours);
      if (!Number.isInteger(hours) || hours < 1 || hours > 24 * 90) {
        io.err('error: --since-hours is a whole number of hours from 1 to 2160');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const r = await b.ledger.changeAuthorship({ sinceHours: hours });
          emit(io, o.json, r, () => {
            io.out(`change authorship: mode ${r.mode}; since ${r.since}: ${r.registrations} registrations, ${r.wouldRefuse} would have been refused${Object.entries(r.byReason).map(([k, n]) => `, ${k} ${n}`).join('')}`);
            io.out(r.readyToSwitch ? 'ready to switch to on: set {"mode":"on"} in change-authorship.json of the config folder, and record this output' : r.mode === 'warn' ? 'not ready: needs at least one registration and none would be refused' : `mode is ${r.mode}: nothing to switch`);
          });
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  const taskCmd = program.command('task').description('tasks of the ledger');
  defineList(taskCmd.command('list'));

  // V24: the owner (or a coordinator) sets a task's priority with a reason. The caller named here is `user`; the server replaces it with the bound principal.
  taskCmd
    .command('priority')
    .argument('<taskId>', 'task number (123 or #123)')
    .argument('<priority>', 'a whole number from 0 to 1000')
    .requiredOption('--reason <text>', 'why (kept on the task thread; at most 500 characters)')
    .option('--http <url>', 'call the web entrance (http://<address>:<port>) with KIM_HTTP_TOKEN')
    .option('--json', 'print one JSON document')
    .description('set the priority of a task (owner or coordinator); the ledger keeps it until the tracker changes its own value')
    .action(async (taskId: string, priorityText: string, o: { reason: string; http?: string; json?: boolean }) => {
      const priority = /^\d{1,4}$/.test(priorityText) ? Number(priorityText) : -1;
      const reason = o.reason.trim();
      if (priority < 0 || priority > 1000) {
        io.err('error: the priority must be a whole number from 0 to 1000');
        process.exitCode = 2;
        return;
      }
      if (reason === '' || reason.length > 500) {
        io.err('error: --reason must be 1 to 500 characters');
        process.exitCode = 2;
        return;
      }
      type Out = Awaited<ReturnType<Backend['ledger']['setPriority']>>;
      const show = (id: string, r: Out): void => {
        emit(io, o.json, r, () => {
          if (r.ok) io.out(`priority of ${formatTaskId(id)}: ${r.priority?.from ?? priority} -> ${r.priority?.to ?? priority}`);
          else io.err(`refused: ${r.reason}`);
        });
        if (!r.ok) process.exitCode = 2;
      };
      const req = { commandId: newCommandId('prio'), actor: 'user', priority, reason };
      taskId = await resolveTaskId(null, taskId);
      if (o.http) {
        try {
          const token = process.env.KIM_HTTP_TOKEN ?? '';
          if (token === '') throw new Error('--http needs the owner token in KIM_HTTP_TOKEN');
          const major = Number.parseInt(ledgerContract.version.split('.')[0] ?? '', 10);
          const res = await fetch(new URL(`/api/ledger/v${major}/setPriority`, o.http), { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...req, taskId }) });
          const body = (await res.json()) as { ok: boolean; res?: Out; error?: { message?: string } };
          if (!body.ok || !body.res) throw new Error(body.error?.message ?? `the call failed with HTTP ${res.status}`);
          show(taskId, body.res);
        } catch (e) {
          process.exitCode = reportFailure(io, e);
        }
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          show(id, await b.ledger.setPriority({ ...req, taskId: id }));
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  // V36: the owner (or a coordinator) renames a task. The caller named here is `user`; the server replaces it with the bound principal.
  taskCmd
    .command('title')
    .argument('<taskId>', 'task number (123 or #123)')
    .argument('<title...>', 'the new title (one line, 1 to 200 characters; the words are joined with spaces)')
    .option('--reason <text>', 'why (kept on the task thread; at most 500 characters)')
    .option('--http <url>', 'call the web entrance (http://<address>:<port>) with KIM_HTTP_TOKEN')
    .option('--json', 'print one JSON document')
    .description('rename a task (owner or coordinator); the thread keeps the old and the new title, and a linked task keeps it until the tracker changes its own title')
    .action(async (taskId: string, words: string[], o: { reason?: string; http?: string; json?: boolean }) => {
      const title = words.join(' ').trim();
      const reason = o.reason?.trim();
      if (title === '' || title.length > 200 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(title)) {
        io.err('error: the title must be one line of 1 to 200 characters');
        process.exitCode = 2;
        return;
      }
      if (reason !== undefined && reason.length > 500) {
        io.err('error: --reason must be at most 500 characters');
        process.exitCode = 2;
        return;
      }
      type Out = Awaited<ReturnType<Backend['ledger']['setTitle']>>;
      const show = (id: string, r: Out): void => {
        emit(io, o.json, r, () => {
          if (r.ok) io.out(r.title && r.title.from === r.title.to ? `title of ${formatTaskId(id)} unchanged: "${title}"` : `title of ${formatTaskId(id)}: "${r.title?.from ?? ''}" -> "${r.title?.to ?? title}"`);
          else io.err(`refused: ${r.reason}`);
        });
        if (!r.ok) process.exitCode = 2;
      };
      const req = { commandId: newCommandId('title'), actor: 'user', title, ...(reason ? { reason } : {}) };
      taskId = await resolveTaskId(null, taskId);
      if (o.http) {
        try {
          const token = process.env.KIM_HTTP_TOKEN ?? '';
          if (token === '') throw new Error('--http needs the owner token in KIM_HTTP_TOKEN');
          const major = Number.parseInt(ledgerContract.version.split('.')[0] ?? '', 10);
          const res = await fetch(new URL(`/api/ledger/v${major}/setTitle`, o.http), { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...req, taskId }) });
          const body = (await res.json()) as { ok: boolean; res?: Out; error?: { message?: string } };
          if (!body.ok || !body.res) throw new Error(body.error?.message ?? `the call failed with HTTP ${res.status}`);
          show(taskId, body.res);
        } catch (e) {
          process.exitCode = reportFailure(io, e);
        }
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          show(id, await b.ledger.setTitle({ ...req, taskId: id }));
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  // V2, V3 (coordinator-intake.md 2): the owner or a coordinator moves a request between `backlog` and `ready`. The caller named here is `user`; the server replaces it with the bound principal.
  for (const [name, event, description] of [
    ['promote', 'promote', 'start a task that waits in backlog: it becomes ready when the specification gate of its tier passes (owner or coordinator); a refusal prints the gate reason'],
    ['demote', 'demote', 'put a ready task that is not running back to backlog (owner or coordinator)'],
  ] as const) {
    taskCmd
      .command(name)
      .argument('<taskId>', 'task number (123 or #123)')
      .requiredOption('--reason <text>', 'why (kept in the transition evidence; at most 500 characters)')
      .option('--json', 'print one JSON document')
      .description(description)
      .action(async (taskId: string, o: { reason: string; json?: boolean }) => {
        const reason = o.reason.trim();
        if (reason === '' || reason.length > 500) {
          io.err('error: --reason must be 1 to 500 characters');
          process.exitCode = 2;
          return;
        }
        await withBackend(
          io,
          async (b) => {
            const id = await resolveTaskId(b, taskId);
            const task = await b.ledger.get({ id });
            if (!task) {
              emit(io, o.json, { ok: false, reason: 'no-such-task' }, () => io.err(`no such task: ${formatTaskId(id)}`));
              process.exitCode = 1;
              return;
            }
            const r = await b.ledger.transition({ commandId: newCommandId(name), taskId: id, event, rev: task.rev, actor: 'user', evidence: { reason } });
            emit(io, o.json, r, () => (r.ok ? io.out(`${name}: task ${formatTaskId(id)} is now ${r.state}`) : io.err(`${name} refused: ${r.reason}`)));
            if (!r.ok) process.exitCode = 2;
          },
          { quiet: true, json: o.json ?? false },
        );
      });
  }
  const WAKE_HINTS: Record<string, string> = {
    'wake-for-required': 'say who the note is for: --for owner when the owner has to act, --for task when it is for whoever the task is assigned to',
    'wait-note-too-long': 'the note of a wait is at most 500 characters',
    'wake-not-owner': 'only the owner or a coordinator puts a task on the list of the owner. Tell the coordinator what the owner has to do and when, with kim chat --task <n>; do not use --for task for it, the owner would not see it',
  };
  /** One argument in single quotes: they hold for sh and, but for a quote inside, for PowerShell. */
  const q = (t: string): string => `'${t.replace(/'/g, `'\\''`)}'`;
  /** The commands to type instead of a refused wait with a note, ready to copy; empty when the reason has no such form. `rest` is the command without its note. */
  const waitInstead = (reason: string | null, id: string, at: string | undefined, note: string, rest: string): string[] => {
    const n = note.trim();
    if (reason === 'wake-for-required') return ['owner', 'task'].map((who) => `${rest} --note ${q(n)} --for ${who}`);
    // Who may not name the owner tells the coordinator, and may still let the task wait.
    if (reason === 'wake-not-owner') return [`kim chat --task ${id} ${q(`For the owner${at ? `, at ${formatLocal(at)}` : ''}: ${n}`)}`, rest];
    return [];
  };
  const flags = (o: Record<string, unknown>, names: Array<[key: string, flag: string]>): string => names.map(([k, flag]) => (o[k] === true ? ` ${flag}` : typeof o[k] === 'string' ? ` ${flag} ${q(o[k])}` : '')).join('');
  const sayInstead = (lines: string[]): void => lines.forEach((l, i) => io.err(`${i === 0 ? 'type instead: ' : '              '}${l}`));
  // V26 (held-and-waiting.md, W2): a wake is a `time` wait. `kim task wait` sets it (and clears any wait); `kim wake` is its old name.
  type WaitOpts = { until?: string; in?: string; every?: string; note?: string; for?: string; clear?: boolean; reason?: string; json?: boolean };
  const fail = (msg: string): void => {
    io.err(`error: ${msg}`);
    process.exitCode = 2;
  };
  /** The wake time from --until/--at or --in, undefined when neither is given, or null after an error was printed. */
  const wakeTime = (o: WaitOpts): string | undefined | null => {
    if (o.until !== undefined && o.in !== undefined) return (fail('give one time, not both a time and --in'), null);
    if (o.until !== undefined) {
      const parsed = parseWhen(o.until, new Date());
      if (parsed === null) return (fail(`cannot read the time "${o.until}" (use 2030-01-31T09:00, tomorrow 09:00, 18:30 or a full ISO time)`), null);
      return parsed;
    }
    if (o.in !== undefined) {
      const sec = parseDuration(o.in);
      if (sec === null) return (fail(`cannot read "${o.in}" (use 30m, 2h, 1d or 1w)`), null);
      if (sec < 60) return (fail('--in must be at least 1m'), null);
      return new Date(Date.now() + sec * 1000).toISOString();
    }
    return undefined;
  };
  /** One line for the open time wait of a task, else its wake written before wakes were waits, else null. */
  const wakeLine = async (b: Backend, id: string): Promise<{ at: string; note: string | null; legacy: boolean } | null> => {
    const w = (await b.ledger.waits({ taskId: id, open: true })).find((x) => x.kind === 'time');
    if (w) return { at: String(w.on.at), note: typeof w.on.note === 'string' ? w.on.note : null, legacy: false };
    const t = await b.ledger.get({ id });
    return t && t.wakeAt !== null ? { at: t.wakeAt, note: t.wakeNote, legacy: true } : null;
  };
  const describeLine = (l: { at: string; note: string | null; legacy: boolean }): string => `${formatLocal(l.at)}${l.note ? ` - ${l.note}` : ''}${l.legacy ? ' (old wake: it does not fire; clear it and set it again)' : ''}`;
  const runWait = async (taskId: string, o: WaitOpts, name: 'wake' | 'task wait'): Promise<void> => {
    if (o.every !== undefined) return fail('repeating wakes were removed: set one wake, and set the next one when the task is worked');
    if (o.clear && (o.until !== undefined || o.in !== undefined || o.note !== undefined)) return fail('--clear cannot be combined with a time or --note');
    if (o.note !== undefined && o.until === undefined && o.in === undefined) return fail('--note goes with a time');
    if (o.note !== undefined && o.note.trim().length > 500) return fail('--note must be at most 500 characters');
    if (o.for !== undefined && o.for !== 'owner' && o.for !== 'task') return fail('--for is owner or task');
    if (o.for !== undefined && o.until === undefined && o.in === undefined) return fail('--for goes with a time');
    if (o.reason !== undefined && !o.clear) return fail('--reason goes with --clear');
    if (o.reason !== undefined && (o.reason.trim() === '' || o.reason.trim().length > 500)) return fail('--reason must be 1 to 500 characters');
    const at = wakeTime(o);
    if (at === null) return;
    const instead = (reason: string): string[] => waitInstead(reason, taskId.replace(/^#/, ''), at, o.note ?? '', `kim task wait ${taskId.replace(/^#/, '')}${flags(o, [['until', '--until'], ['in', '--in']])}`);
    if (o.note !== undefined && o.note.trim() !== '' && o.for === undefined) {
      const lines = instead('wake-for-required');
      process.exitCode = 2;
      return emit(io, o.json, { ok: false, reason: 'wake-for-required', typeInstead: lines }, () => {
        io.err('error: --note needs --for: owner when the owner has to act (the task is then assigned to the owner), task when it is for whoever the task is assigned to');
        sayInstead(lines);
      });
    }
    await withBackend(
      io,
      async (b) => {
        const id = await resolveTaskId(b, taskId);
        if (at === undefined && !o.clear) {
          if (!(await b.ledger.get({ id }))) {
            emit(io, o.json, { ok: false, reason: 'no-such-task', taskId: id }, () => io.err('refused: no-such-task'));
            process.exitCode = 2;
            return;
          }
          const l = await wakeLine(b, id);
          emit(io, o.json, { ok: true, taskId: id, wake: l }, () => io.out(`wake of ${formatTaskId(id)}: ${l ? describeLine(l) : 'none'}`));
          return;
        }
        // --clear with a reason cancels whatever wait is open (V35: a judgment wait too, #1993); without one it clears the wake only (V26c, or the old fields)
        if (o.clear) {
          const open = (await b.ledger.waits({ taskId: id, open: true }))[0];
          const task = open ? await b.ledger.get({ id }) : null;
          // a held task keeps its wait (V15): V35 ends a wait of a waiting task only
          const oldWake = !!task && (task.wakeAt !== null || task.wakeEverySec !== null);
          const refuse = !open || !task ? null
            : task.state === 'held' && (o.reason !== undefined || (open.kind !== 'time' && !oldWake)) ? { reason: 'held', text: `the task is held with an open ${open.kind} wait; resume it first (kim resume ${formatTaskId(id)}), then clear the wait` }
            : o.reason === undefined && open.kind !== 'time' && !oldWake ? { reason: 'reason-required', text: `the open wait is a ${open.kind} wait; end it with --clear --reason <text>` }
            : null;
          if (refuse) {
            emit(io, o.json, { ok: false, reason: refuse.reason, taskId: id, waitKind: open!.kind }, () => io.err(`refused: ${refuse.text}`));
            process.exitCode = 2;
            return;
          }
        }
        const r = o.clear && o.reason !== undefined
          ? await b.ledger.clearWait({ commandId: newCommandId('wait'), taskId: id, actor: 'user', reason: o.reason.trim() })
          : await b.ledger.setWake({ commandId: newCommandId('wake'), taskId: id, actor: 'user', ...(at !== undefined ? { at } : {}), ...(o.note !== undefined && o.note.trim() !== '' ? { note: o.note.trim() } : {}), ...(o.for !== undefined ? { for: o.for as 'owner' | 'task' } : {}), ...(o.clear ? { clear: true } : {}) });
        if (!r.ok) {
          const reason = o.for === 'owner' && r.reason === 'not-owner' ? 'wake-not-owner' : r.reason;
          const lines = instead(reason);
          emit(io, o.json, { ...r, ...(lines.length > 0 ? { typeInstead: lines } : {}) }, () => {
            io.err(`refused: ${r.reason}${WAKE_HINTS[reason] ? ` (${WAKE_HINTS[reason]})` : ''}`);
            sayInstead(lines);
          });
          process.exitCode = 2;
          return;
        }
        const l = o.clear ? null : await wakeLine(b, id);
        // a bare --clear next to another wait clears only an old wake in the task fields (V26l): say what stays open
        const still = o.clear ? (await b.ledger.waits({ taskId: id, open: true }))[0] : undefined;
        emit(io, o.json, { ...r, wake: l, ...(still ? { openWait: still.kind } : {}) }, () => io.out(l ? `wake of ${formatTaskId(id)}: ${describeLine(l)} (${r.state})` : still ? `old wake of ${formatTaskId(id)} cleared; the ${still.kind} wait is still open (${r.state})` : `${name === 'wake' ? 'wake' : 'wait'} of ${formatTaskId(id)} cleared (${r.state})`));
      },
      { quiet: true, json: o.json ?? false },
    );
  };
  const waitOptions = (c: Command, timeFlag: string): Command =>
    c
      .argument('<taskId>', 'task number (123 or #123)')
      .option(`${timeFlag} <time>`, 'wake at this time: 2030-01-31T09:00 (local), 2030-01-31 (09:00), tomorrow [HH:MM], HH:MM, or a full ISO time')
      .option('--in <duration>', 'wake after this long: 30m, 2h, 1d, 1w')
      .option('--note <text>', 'why: it becomes the next step of the task when it wakes (at most 500 characters); needs --for')
      .option('--for <who>', 'who the reminder is for: owner (assigns the task to the owner), or task (whoever the task is assigned to)')
      .option('--every <duration>', 'removed: repeating wakes are refused')
      .option('--clear', 'end the wait: with --reason any open wait, a judgment wait included (V35); without it only the wake')
      .option('--reason <text>', 'why the wait is cleared (kept on the task thread)')
      .option('--json', 'print one JSON document');
  waitOptions(taskCmd.command('wait'), '--until')
    .description('the task waits until a time and is then worked again (V26); without options it shows the wake')
    .action(async (taskId: string, o: WaitOpts) => runWait(taskId, o, 'task wait'));
  waitOptions(program.command('wake'), '--at')
    .description('old name of `kim task wait`')
    .action(async (taskId: string, o: WaitOpts & { at?: string }) => runWait(taskId, { ...o, until: o.at }, 'wake'));

  // `kim task after` (held-and-waiting.md): blockedBy (V21) and the task wait (V34) in one transition; --clear drops the precedence (V35u, or V21).
  // V37 (abilities): what a task needs from the profile of its runs. The dispatcher starts it only on a profile that gives these (abilities.md).
  taskCmd
    .command('abilities')
    .argument('<taskId>', 'task number (123 or #123)')
    .argument('[list]', `what the task needs, comma separated: ${ABILITIES.join(', ')}; \`none\` clears it; without a list the current need is shown`)
    .option('--reason <text>', 'why (kept on the task thread; at most 500 characters)')
    .option('--json', 'print one JSON document')
    .description('show or set what a task needs from its profile (owner or coordinator): read, edit, shell, or a program that runs through the shell (kim, jk, p4). A task that needs a program the profiles of its tier cannot give does not start, and the health signal dispatcher.unplaced names it.')
    .action(async (taskId: string, list: string | undefined, o: { reason?: string; json?: boolean }) => {
      taskId = await resolveTaskId(null, taskId);
      let want: Ability[] | undefined;
      if (list !== undefined) {
        const parts = list.trim() === 'none' ? [] : list.split(',').map((x) => x.trim()).filter(Boolean);
        const bad = parts.filter((x) => !AbilitySchema.safeParse(x).success);
        if (bad.length > 0) {
          io.err(`error: unknown ability ${bad.join(', ')}; one of ${ABILITIES.join(', ')}`);
          process.exitCode = 2;
          return;
        }
        want = parts as Ability[];
      }
      await withBackend(
        io,
        async (b) => {
          const t = await b.ledger.get({ id: taskId });
          if (!t) {
            io.err(`refused: no task ${taskId}`);
            process.exitCode = 2;
            return;
          }
          const have = abilitiesOf(t.body);
          if (want === undefined) {
            emit(io, o.json, { taskId, abilities: have }, () => io.out(`${formatTaskId(taskId)} needs: ${have.length > 0 ? have.join(', ') : 'nothing special (the profile of its tier)'}`));
            return;
          }
          const r = await b.ledger.setBody({ commandId: newCommandId('abilities'), taskId, actor: 'user', abilities: want, ...(o.reason?.trim() ? { reason: o.reason.trim() } : {}) });
          emit(io, o.json, r, () => (r.ok ? io.out(`${formatTaskId(taskId)} needs: ${want!.length > 0 ? want!.join(', ') : 'nothing special'}`) : io.err(`refused: ${r.reason}`)));
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  // V37: the owner (or a coordinator) sets the description of a local task. The text is read here as the value the write compares with (`expect`).
  taskCmd
    .command('body')
    .argument('<taskId>', 'task number (123 or #123)')
    .argument('[text...]', 'the new description (the words are joined with spaces; at most 20000 characters; `-` reads standard input)')
    .option('--file <path>', 'the description from this file (`-`: standard input)')
    .option('--reason <text>', 'why (kept on the task thread; at most 500 characters)')
    .option('--json', 'print one JSON document')
    .description('set the description of a task (owner or coordinator); refused for a tracker-owned task and while a run holds the task. ' + FILE_HELP)
    .action(async (taskId: string, words: string[], o: { reason?: string; json?: boolean; file?: string }) => {
      const got = textFrom(words.length > 0 ? words.join(' ') : undefined, o.file);
      if (!got.ok || got.text === undefined) {
        io.err(`error: ${got.ok ? 'give the description as words, with --file, or - for standard input' : got.reason}`);
        process.exitCode = 2;
        return;
      }
      const description = got.text;
      if (description.length > 20000) {
        io.err('error: the description must be at most 20000 characters');
        process.exitCode = 2;
        return;
      }
      taskId = await resolveTaskId(null, taskId);
      await withBackend(
        io,
        async (b) => {
          const t = await b.ledger.get({ id: taskId });
          if (!t) {
            io.err(`refused: no task ${taskId}`);
            process.exitCode = 2;
            return;
          }
          const have = (t.body !== null && typeof t.body === 'object' && !Array.isArray(t.body) && typeof (t.body as { description?: unknown }).description === 'string' ? (t.body as { description: string }).description : '');
          const r = await b.ledger.setBody({ commandId: newCommandId('body'), taskId, actor: 'user', description, expect: have, ...(o.reason?.trim() ? { reason: o.reason.trim() } : {}) });
          emit(io, o.json, r, () => (r.ok ? io.out(`description of ${formatTaskId(taskId)} ${have === description ? 'unchanged' : 'set'} (${description.length} characters)`) : io.err(`refused: ${r.reason}`)));
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  taskCmd
    .command('after')
    .argument('<taskId>', 'task number (123 or #123)')
    .argument('[others...]', 'the tasks it waits for')
    .option('--any', 'ready when one of them is done (default: all of them)')
    .option('--clear', 'drop the precedence: blockedBy is emptied and the task part of the wait goes')
    .requiredOption('--reason <text>', 'why (kept on the task thread; at most 500 characters)')
    .option('--json', 'print one JSON document')
    .description('the task waits until other tasks are done')
    .action(async (taskId: string, others: string[], o: { any?: boolean; clear?: boolean; reason: string; json?: boolean }) => {
      const reason = o.reason.trim();
      if (reason === '' || reason.length > 500) return fail('--reason must be 1 to 500 characters');
      if (o.clear && (others.length > 0 || o.any)) return fail('--clear takes no other tasks and no --any');
      if (!o.clear && others.length === 0) return fail('name the tasks it waits for, or give --clear');
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          const after: string[] = [];
          for (const x of others) after.push(await resolveTaskId(b, x));
          const r = await b.ledger.waitFor({ commandId: newCommandId('after'), taskId: id, actor: 'user', after, mode: o.any ? 'any' : 'all', reason, clear: o.clear ?? false });
          if (!r.ok) {
            emit(io, o.json, r, () => io.err(`refused: ${r.reason}`));
            process.exitCode = 2;
            return;
          }
          const t = await b.ledger.get({ id });
          emit(io, o.json, { ...r, blockedBy: t?.blockedBy ?? [] }, () => io.out(o.clear ? `${formatTaskId(id)} no longer waits for other tasks (${r.state})` : `${formatTaskId(id)} waits for ${(t?.blockedBy ?? after).map((x) => formatTaskId(x)).join(', ')} (${r.state})`));
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  // W2 deploy step: see migrate-wakes.ts.
  taskCmd
    .command('migrate-wakes')
    .option('--apply', 'write the changes (default: only report them)')
    .option('--json', 'print one JSON document')
    .description('turn wakes kept in the old task fields into time waits')
    .action(async (o: { apply?: boolean; json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const base = newCommandId('migrate-wake');
          const rows = await migrateWakes(b.ledger, { apply: o.apply ?? false, nowMs: Date.now(), commandId: (n) => `${base}:${n}` });
          emit(io, o.json, { ok: true, applied: o.apply ?? false, rows }, () => {
            if (rows.length === 0) io.out('no wakes in the old task fields');
            for (const r of rows) io.out(`${formatTaskId(r.taskId).padEnd(6)}  ${r.state.padEnd(8)}  wake ${formatLocal(r.wakeAt)}  ${r.action}${r.at ? ` ${formatLocal(r.at)}` : ''}${r.reason ? ` (${r.reason})` : ''}`);
            if (!o.apply && rows.some((r) => r.action === 'would-wait')) io.out('dry run: add --apply to write');
          });
          if (rows.some((r) => r.action === 'refused')) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  // V25: the owner (or a coordinator) sets who works a task. `inherit` clears the task's own value, so its project's value (else `kim`) applies.
  taskCmd
    .command('executor')
    .argument('<taskId>', 'task number (123 or #123)')
    .argument('<executor>', 'kim (the dispatcher runs it), external (a local session, a person or the owner works it; `session` is accepted as the old name) or inherit (the project value, else kim)')
    .option('--reason <text>', 'why (kept on the task thread; at most 500 characters)', '')
    .option('--json', 'print one JSON document')
    .description('set who works a task: KimBiseo\'s dispatcher or an external worker (a local session, a person, the owner) (owner or coordinator; refused while a run holds the task)')
    .action(async (taskId: string, executorText: string, o: { reason: string; json?: boolean }) => {
      if (executorText !== 'kim' && executorText !== 'external' && executorText !== 'session' && executorText !== 'inherit') {
        io.err('error: the executor must be kim, external or inherit');
        process.exitCode = 2;
        return;
      }
      if (o.reason.trim().length > 500) {
        io.err('error: --reason must be at most 500 characters');
        process.exitCode = 2;
        return;
      }
      const executor = executorText === 'inherit' ? null : executorText === 'session' ? 'external' : executorText;
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          // Through the dispatcher: it also refuses while any run of the task is live, which the ledger cannot see.
          const r = await b.dispatcher.setExecutor({ commandId: newCommandId('exec'), actor: 'user', taskId: id, executor, reason: o.reason.trim() });
          emit(io, o.json, r, () => {
            if (r.ok) io.out(`executor of ${formatTaskId(id)}: ${executorText}`);
            else io.err(`refused: ${r.reason}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  // A1: the owner (or a coordinator) sets who is asked to perform a task, as a set of actor references. `inherit` clears the task's own value.
  taskCmd
    .command('assign')
    .argument('<taskId>', 'task number (123 or #123)')
    .argument('<actors...>', 'actor references (kimbiseo:auto, kimbiseo:<profile>, session:*, session:<id>, llm:*, llm:<label>, person:*, person:<name>) or the single word inherit (the project value, else kimbiseo:auto)')
    .option('--reason <text>', 'why (kept on the task thread; at most 500 characters)', '')
    .option('--json', 'print one JSON document')
    .description('set who is asked to perform a task (owner or coordinator; refused while a run holds the task)')
    .action(async (taskId: string, actors: string[], o: { reason: string; json?: boolean }) => {
      const inherit = actors.length === 1 && actors[0] === 'inherit';
      const flaw = inherit ? null : assigneesFlaw(actors);
      if (flaw) {
        io.err(`error: the actors are not valid (${flaw})`);
        process.exitCode = 2;
        return;
      }
      if (o.reason.trim().length > 500) {
        io.err('error: --reason must be at most 500 characters');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          // Through the dispatcher: it also refuses while any run of the task is live, which the ledger cannot see.
          const r = await b.dispatcher.setAssignees({ commandId: newCommandId('assign'), actor: 'user', taskId: id, assignees: inherit ? null : actors, reason: o.reason.trim() });
          emit(io, o.json, r, () => {
            if (r.ok) io.out(`assignees of ${formatTaskId(id)}: ${inherit ? 'inherit' : actors.join(' ')}`);
            else io.err(`refused: ${r.reason}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  // V31 (vcs-conflicts.md): a task owns a unit of the version-control system (a pending change), so its runs work in it legally and a collision with it is a typed conflict.
  taskCmd
    .command('own')
    .argument('<taskId>', 'task number (123 or #123)')
    .option('--unit <ref>', 'an existing unit of this machine and project (for p4: the pending change number); the owner or a coordinator only')
    .option('--type <type>', 'the unit type of --unit', 'change')
    .option('--new', 'a new empty unit that the workspace plugin makes for the task (a session may ask for this while it holds the task)')
    .option('--machine <id>', 'the machine of the unit (default this machine; another machine is not supported yet)')
    .option('--json', 'print one JSON document')
    .description('make a task own a version-control unit (a pending change)')
    .action(async (taskId: string, o: { unit?: string; type: string; new?: boolean; machine?: string; json?: boolean }) => {
      if (!o.unit === !o.new) {
        io.err('error: give exactly one of --unit <ref> and --new');
        process.exitCode = 2;
        return;
      }
      if (!UnitType.safeParse(o.type).success) {
        io.err(`error: --type must be one of ${UnitType.options.join(', ')}`);
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          const r = await b.dispatcher.claimUnit({ commandId: newCommandId('own'), actor: 'user', taskId: id, unit: o.unit ? { type: o.type as never, ref: o.unit } : null, machine: o.machine ?? null });
          emit(io, o.json, r, () => {
            if (r.ok) io.out(`${formatTaskId(id)} owns ${r.ref}`);
            else io.err(`refused: ${r.reason}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  taskCmd
    .command('disown')
    .argument('<taskId>', 'task number (123 or #123)')
    .requiredOption('--unit <ref>', 'the unit to give up (the ref it was claimed with, or its unit key)')
    .option('--json', 'print one JSON document')
    .description('give a version-control unit up (owner or coordinator); the unit itself is not touched')
    .action(async (taskId: string, o: { unit: string; json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          // The owner names the ref it knows; the ledger names each unit the task owns now with its ref and key (one query, no page of registrations to read).
          const unitKey = (await b.ledger.unitOwners({ taskId: id })).owners.find((u) => u.ref === o.unit || u.unitKey === o.unit)?.unitKey;
          if (!unitKey) {
            io.err('refused: not-owned');
            process.exitCode = 2;
            return;
          }
          const r = await b.dispatcher.releaseUnit({ commandId: newCommandId('disown'), actor: 'user', taskId: id, unitKey });
          emit(io, o.json, r, () => {
            if (r.ok) io.out(`${formatTaskId(id)} no longer owns ${o.unit}`);
            else io.err(`refused: ${r.reason}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  // V33: the tasks that the Song import held and nobody handled since go to backlog (they were never held by a person).
  taskCmd
    .command('release-imported')
    .option('--dry-run', 'only count and list a sample; change nothing')
    .option('--sample <n>', 'how many tasks the dry run lists', '10')
    .option('--reason <text>', 'why (kept on each task thread)', 'held by the import, never handled: released to backlog')
    .option('--json', 'print one JSON document')
    .description('move every held task that only the import touched to backlog (owner or coordinator; reversible with `kim hold`)')
    .action(async (o: { dryRun?: boolean; sample: string; reason: string; json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const all = await b.ledger.holds({ limit: 100000 });
          const target = all.rows.filter((r) => r.heldBy === 'import' && r.untouched);
          const sample = target.slice(0, Math.max(0, Number.parseInt(o.sample, 10) || 10)).map((r) => ({ id: r.taskId, title: r.title, project: r.project }));
          let released = 0;
          const refused: Array<{ id: string; reason: string | null }> = [];
          if (!o.dryRun) {
            for (const r of target) {
              const res = await b.ledger.releaseImportHold({ commandId: `release-imported:${r.taskId}`, actor: 'user', taskId: r.taskId, reason: o.reason.trim() });
              if (res.ok) released += 1;
              else refused.push({ id: r.taskId, reason: res.reason });
            }
          }
          const doc = { dryRun: o.dryRun === true, heldBefore: all.total, target: target.length, released, refused, sample };
          emit(io, o.json, doc, () => {
            io.out(`held: ${all.total}; held by the import and never handled: ${target.length}`);
            if (o.dryRun) for (const s of sample) io.out(`  ${formatTaskId(s.id)} ${s.title}${s.project ? ` (${s.project})` : ''}`);
            else io.out(`released to backlog: ${released}${refused.length ? `; refused: ${refused.length} (${refused.slice(0, 3).map((x) => `${formatTaskId(x.id)} ${x.reason}`).join(', ')})` : ''}`);
          });
          if (refused.length > 0) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  // V32: the owner (or a coordinator) sets the tier of a task: which profile (model class and time limit) its runs get.
  taskCmd
    .command('tier')
    .argument('<taskId>', 'task number (123 or #123)')
    .argument('<tier>', 'small (a short job, the small worker) or large (the large worker, a longer time limit)')
    .option('--reason <text>', 'why (kept on the task thread; at most 500 characters)', '')
    .option('--json', 'print one JSON document')
    .description('set the tier of a task: small or large (owner or coordinator; refused while a run holds the task)')
    .action(async (taskId: string, tierText: string, o: { reason: string; json?: boolean }) => {
      if (tierText !== 'small' && tierText !== 'large') {
        io.err('error: the tier must be small or large');
        process.exitCode = 2;
        return;
      }
      if (o.reason.trim().length > 500) {
        io.err('error: --reason must be at most 500 characters');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          // Through the dispatcher: it also refuses while any run of the task is live, which the ledger cannot see.
          const r = await b.dispatcher.setTier({ commandId: newCommandId('tier'), actor: 'user', taskId: id, tier: tierText, reason: o.reason.trim() });
          emit(io, o.json, r, () => {
            if (r.ok) io.out(`tier of ${formatTaskId(id)}: ${tierText}`);
            else io.err(`refused: ${r.reason}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  taskCmd
    .command('project')
    .argument('<taskId>', 'task number (123 or #123)')
    .argument('<project>', 'the project id, or none')
    .option('--reason <text>', 'why (kept on the task thread; at most 500 characters)', '')
    .option('--json', 'print one JSON document')
    .description('move a task to another project, or to none (owner or coordinator; refused while a run holds the task, and for a task with a milestone)')
    .action(async (taskId: string, projectText: string, o: { reason: string; json?: boolean }) => {
      if (o.reason.trim().length > 500) {
        io.err('error: --reason must be at most 500 characters');
        process.exitCode = 2;
        return;
      }
      const project = projectText === 'none' ? null : projectText;
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          const r = await b.dispatcher.setProject({ commandId: newCommandId('proj'), actor: 'user', taskId: id, project, reason: o.reason.trim() });
          emit(io, o.json, r, () => {
            if (r.ok) io.out(`project of ${formatTaskId(id)}: ${project ?? 'none'}`);
            else io.err(`refused: ${r.reason}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  taskCmd
    .command('milestone')
    .argument('<taskId>', 'task number (123 or #123)')
    .argument('<milestone>', 'the milestone id (kim roadmap show lists them), or none')
    .option('--json', 'print one JSON document')
    .description('link a task to a milestone of its project, or unlink it with none (owner or a judgment run; refused while the task is running). A milestone id without the project prefix is read in the project of the task')
    .action(async (taskId: string, milestoneText: string, o: { json?: boolean }) => {
      const milestone = milestoneText === 'none' ? null : milestoneText;
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          const task = await b.ledger.get({ id });
          if (!task) {
            emit(io, o.json, { ok: false, reason: 'no-such-task' }, () => io.err('refused: no-such-task'));
            process.exitCode = 2;
            return;
          }
          let target = milestone;
          if (target !== null && task.project !== null && !target.includes('/') && (await b.ledger.milestones({ projectId: task.project })).some((x) => x.id === `${task.project}/${target}`)) target = `${task.project}/${target}`;
          const r = await b.ledger.setMilestone({ commandId: newCommandId('tms'), taskId: id, rev: task.rev, actor: 'user', milestone: target });
          emit(io, o.json, r, () => {
            if (r.ok) io.out(`milestone of ${formatTaskId(id)}: ${target ?? 'none'}`);
            else io.err(`refused: ${r.reason}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  const decisionCmd = program.command('decision').description('ask the owner to choose between options, and answer such requests (docs/architecture/decision-requests.md)');
  const webBase = (): string | undefined => webBaseOf(loadConfig().configDir);
  decisionCmd
    .command('file')
    .requiredOption('--task <taskId>', 'the task the decision belongs to (123 or #123)')
    .requiredOption('--from <file>', 'a JSON file with question, context, options (label, pros, cons, effect), recommend, recommendWhy, reversible, whyNow, waitCost, undo (when reversible) and evidence [{label, ref, images}] with a report link, plus noImages when no evidence has comparison images (- reads standard input)')
    .option('--json', 'print one JSON document')
    .description('file a decision for the owner; prints its id and the link to give the owner. Nothing is stored when refused')
    .action(async (o: { task: string; from: string; json?: boolean }) => {
      let decision: Record<string, unknown>;
      try {
        decision = JSON.parse(o.from === '-' ? readFileSync(0, 'utf8') : readFileSync(o.from, 'utf8'));
      } catch (e) {
        io.err(`error: --from is not a readable JSON file: ${(e as Error).message}`);
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const taskId = await resolveTaskId(b, o.task);
          const r = await b.ledger.fileDecision({ commandId: newCommandId('dcf'), taskId, by: 'user', decision: decision as never });
          emit(io, o.json, r, () => {
            if (!r.ok) return io.err(decisionRefusedText(r.reason) + ('existing' in r && r.existing ? ` existing: ${String(r.existing)}` : ''));
            io.out(`filed decision ${r.id}`);
            io.out(`link for the owner: ${decisionLink(r.id, webBase())}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  decisionCmd
    .command('show')
    .argument('<id>', 'the decision id')
    .option('--json', 'print one JSON document')
    .description('one decision: the question, the options with pros and cons, the recommendation and how it ended')
    .action(async (id: string, o: { json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const row = await b.ledger.artifactsGet({ id });
          if (!row || row.kind !== 'decision') {
            emit(io, o.json, { ok: false, reason: 'unknown' }, () => io.err(decisionRefusedText('unknown')));
            process.exitCode = 2;
            return;
          }
          emit(io, o.json, row, () => renderDecision(row as never, webBase()).forEach((l) => io.out(l)));
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  decisionCmd
    .command('list')
    .option('--state <state>', 'open, decided, withdrawn or all (the default)')
    .option('--task <taskId>', 'only the decisions of this task')
    .option('--server', 'read only through the running server; without one, fail instead of opening the ledger here')
    .option('--json', 'print one JSON document')
    .description('the decisions, oldest first')
    .action(async (o: { state?: string; task?: string; json?: boolean; server?: boolean }) => {
      if (o.state !== undefined && o.state !== 'all' && !DecisionState.safeParse(o.state).success) {
        io.err(`error: --state is one of ${[...DecisionState.options, 'all'].join(', ')}`);
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const taskId = o.task === undefined ? undefined : await resolveTaskId(b, o.task);
          const rows = (await b.ledger.artifactsList({ kind: 'decision', ...(taskId !== undefined ? { taskId } : {}), limit: 1000 })).filter((r) => o.state === undefined || o.state === 'all' || (r.meta as { state?: string }).state === o.state);
          emit(io, o.json, rows, () => (rows.length === 0 ? io.out('no decisions') : rows.forEach((r) => io.out(decisionLine(r as never)))));
        },
        { quiet: true, readOnly: true, json: o.json ?? false, ...(o.server ? { serverOnly: true } : {}) },
      );
    });
  decisionCmd
    .command('decide')
    .argument('<id>', 'the decision id')
    .argument('[option]', 'the option letter (A to F)')
    .option('--accept-recommended', 'choose the recommended option')
    .option('--text <text>', 'answer in your own words instead of an option (at most 4000 characters, kept as typed)')
    .option('--note <text>', 'why, with an option (at most 400 characters)')
    .option('--json', 'print one JSON document')
    .description('decide an open decision with an option or in your own words (the owner only); the same path as kim todo answer decision:<id> and the web button')
    .action(async (id: string, option: string | undefined, o: { acceptRecommended?: boolean; text?: string; note?: string; json?: boolean }) => {
      if ([option !== undefined, o.acceptRecommended === true, o.text !== undefined].filter(Boolean).length !== 1 || (o.text !== undefined && o.note !== undefined)) {
        io.err(decisionRefusedText('answer-shape'));
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          // The one answer path (`answerTodo`), which also says what stands on a closed decision. An empty argument goes as a blank, so that the ledger judges the caller first, then the answer.
          const given = (s: string): string => (s === '' ? ' ' : s);
          const answer = option !== undefined ? { choice: given(option.toUpperCase()) } : o.text !== undefined ? { text: given(o.text) } : { acceptRecommended: true };
          const r = await b.ledger.answerTodo({ commandId: newCommandId('dcd'), itemId: `decision:${id}`, actor: 'user', ...answer, ...(o.note !== undefined ? { text: given(o.note) } : {}) });
          emit(io, o.json, r, () => (r.ok ? io.out(`decided ${id}`) : io.err(`${decisionRefusedText(r.reason)}${standsLine(r.stands)}`)));
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  decisionCmd
    .command('withdraw')
    .argument('<id>', 'the decision id')
    .option('--reason <text>', 'why (up to 200 characters); the owner dismissing a wrong request should say so')
    .option('--json', 'print one JSON document')
    .description('take back an open decision (the requester), or dismiss it (the owner)')
    .action(async (id: string, o: { json?: boolean; reason?: string }) => {
      await withBackend(
        io,
        async (b) => {
          const r = await b.ledger.withdrawDecision({ commandId: newCommandId('dcw'), id, by: 'user', ...(o.reason !== undefined ? { reason: o.reason } : {}) });
          emit(io, o.json, r, () => (r.ok ? io.out(`withdrew decision ${id}`) : io.err(decisionRefusedText(r.reason))));
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  const feedbackCmd = program.command('feedback').description('ask the owner to write about a list of documents, and read what was written (docs/architecture/feedback-requests.md)');
  feedbackCmd
    .command('file')
    .requiredOption('--task <taskId>', 'the task the request belongs to (123 or #123)')
    .requiredOption('--from <file>', 'a JSON file with title, intro and items [{title, summary, link (a full web address), questions}] (- reads standard input)')
    .option('--json', 'print one JSON document')
    .description('ask the owner for feedback; prints the id and the link to give the owner. Nothing is stored when refused')
    .action(async (o: { task: string; from: string; json?: boolean }) => {
      let feedback: Record<string, unknown>;
      try {
        feedback = JSON.parse((o.from === '-' ? readFileSync(0, 'utf8') : readFileSync(o.from, 'utf8')).replace(/^\uFEFF/, ''));
      } catch (e) {
        io.err(`error: --from is not a readable JSON file: ${(e as Error).message}`);
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const r = await b.ledger.fileFeedback({ commandId: newCommandId('fbf'), taskId: await resolveTaskId(b, o.task), by: 'user', feedback });
          emit(io, o.json, r, () => {
            if (!r.ok) return io.err(feedbackRefusedText(r));
            io.out(`filed feedback request ${r.id}`);
            io.out(`link for the owner: ${feedbackLink(r.id, webBase())}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  const readFeedback = (name: 'show' | 'answers', description: string) =>
    feedbackCmd
      .command(name)
      .argument('<id>', 'the id of the feedback request')
      .option('--json', 'print one JSON document')
      .description(description)
      .action(async (id: string, o: { json?: boolean }) => {
        await withBackend(
          io,
          async (b) => {
            const r = await b.ledger.feedback({ id });
            if (!r) {
              emit(io, o.json, { ok: false, reason: 'unknown' }, () => io.err(feedbackRefusedText({ reason: 'unknown' })));
              process.exitCode = 2;
              return;
            }
            const doc = name === 'show' ? r : feedbackAnswers(r);
            emit(io, o.json, doc, () => (name === 'show' ? renderFeedback(r, webBase()) : renderAnswers(feedbackAnswers(r))).forEach((l) => io.out(l)));
          },
          { quiet: true, json: o.json ?? false },
        );
      });
  readFeedback('show', 'one feedback request: its documents, what was sent about each, and whose turn it is');
  readFeedback('answers', 'only what the owner sent, by document, for the session that asked');
  feedbackCmd
    .command('list')
    .option('--state <state>', 'open, closed, withdrawn or all (the default)')
    .option('--task <taskId>', 'only the requests of this task')
    .option('--json', 'print one JSON document')
    .description('the feedback requests, oldest first')
    .action(async (o: { state?: string; task?: string; json?: boolean }) => {
      if (o.state !== undefined && o.state !== 'all' && !FeedbackState.safeParse(o.state).success) {
        io.err(`error: --state is one of ${[...FeedbackState.options, 'all'].join(', ')}`);
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const taskId = o.task === undefined ? undefined : await resolveTaskId(b, o.task);
          const rows = (await b.ledger.artifactsList({ kind: 'feedback', ...(taskId !== undefined ? { taskId } : {}), limit: 1000 })).filter((r) => o.state === undefined || o.state === 'all' || (r.meta as { state?: string }).state === o.state);
          emit(io, o.json, rows, () => (rows.length === 0 ? io.out('no feedback requests') : rows.forEach((r) => io.out(feedbackLine(r)))));
        },
        { quiet: true, readOnly: true, json: o.json ?? false },
      );
    });
  for (const [name, description] of [
    ['close', 'end a request: the owner says that this is all, or the requester has read everything'],
    ['withdraw', 'take back an open request (the requester), or dismiss it (the owner); what was written stays readable'],
  ] as const) {
    feedbackCmd
      .command(name)
      .argument('<id>', 'the id of the feedback request')
      .option('--reason <text>', 'why (up to 200 characters)')
      .option('--json', 'print one JSON document')
      .description(description)
      .action(async (id: string, o: { json?: boolean; reason?: string }) => {
        await withBackend(
          io,
          async (b) => {
            const req = { commandId: newCommandId('fbe'), id, by: 'user', ...(o.reason !== undefined ? { reason: o.reason } : {}) };
            const r = name === 'close' ? await b.ledger.closeFeedback(req) : await b.ledger.withdrawFeedback(req);
            emit(io, o.json, r, () => (r.ok ? io.out(`${name === 'close' ? 'closed' : 'withdrew'} feedback request ${id}`) : io.err(feedbackRefusedText(r))));
            if (!r.ok) process.exitCode = 2;
          },
          { quiet: true, json: o.json ?? false },
        );
      });
  }
  const requestCmd = program.command('request').description('ask for a roadmap write you may not make, and answer such requests (docs/architecture/write-requests.md)');
  requestCmd
    .command('file')
    .argument('<op>', 'milestone.add, milestone.set or project.goal.set')
    .requiredOption('--task <taskId>', 'the task the work belongs to (123 or #123)')
    .requiredOption('--args <file>', 'a JSON file with the arguments of the operation (- reads standard input)')
    .option('--json', 'print one JSON document')
    .description('file a request; prints what the write would change now and the request id. Refused, with nothing stored, when the write could not be applied as asked')
    .action(async (op: string, o: { task: string; args: string; json?: boolean }) => {
      const parsedOp = RequestOp.safeParse(op);
      if (!parsedOp.success) {
        io.err(`error: the operation is one of ${RequestOp.options.join(', ')}`);
        process.exitCode = 2;
        return;
      }
      let args: Record<string, unknown>;
      try {
        args = JSON.parse(o.args === '-' ? readFileSync(0, 'utf8') : readFileSync(o.args, 'utf8'));
      } catch (e) {
        io.err(`error: --args is not a readable JSON file: ${(e as Error).message}`);
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const taskId = await resolveTaskId(b, o.task);
          const r = await b.ledger.fileRequest({ commandId: newCommandId('rqf'), taskId, by: 'user', op: parsedOp.data, args });
          emit(io, o.json, r, () => {
            if (!r.ok) return io.err(requestRefusedText(r.reason));
            io.out(`filed request ${r.id}`);
            for (const [k, d] of Object.entries(r.diff)) io.out(`  would change ${k}: ${JSON.stringify(d.from)} -> ${JSON.stringify(d.to)}`);
            io.out('the owner or a coordinator decides; withdraw it with: kim request withdraw ' + r.id);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  requestCmd
    .command('show')
    .argument('<id>', 'the request id')
    .option('--json', 'print one JSON document')
    .description('one request: its arguments, what it would change when filed, and how it ended')
    .action(async (id: string, o: { json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const row = await b.ledger.artifactsGet({ id });
          if (!row || row.kind !== 'request') {
            emit(io, o.json, { ok: false, reason: 'unknown' }, () => io.err(requestRefusedText('unknown')));
            process.exitCode = 2;
            return;
          }
          emit(io, o.json, row, () => renderRequest(row as never).forEach((l) => io.out(l)));
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  requestCmd
    .command('list')
    .option('--state <state>', 'open, applied, rejected or withdrawn')
    .option('--task <taskId>', 'only the requests of this task')
    .option('--json', 'print one JSON document')
    .description('the requests, oldest first')
    .action(async (o: { state?: string; task?: string; json?: boolean }) => {
      if (o.state !== undefined && !RequestState.safeParse(o.state).success) {
        io.err(`error: --state is one of ${RequestState.options.join(', ')}`);
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const taskId = o.task === undefined ? undefined : await resolveTaskId(b, o.task);
          const rows = (await b.ledger.artifactsList({ kind: 'request', ...(taskId !== undefined ? { taskId } : {}), limit: 1000 })).filter((r) => o.state === undefined || (r.meta as { state?: string }).state === o.state);
          emit(io, o.json, rows, () => (rows.length === 0 ? io.out('no requests') : rows.forEach((r) => io.out(requestLine(r as never)))));
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  requestCmd
    .command('reject')
    .argument('<id>', 'the request id')
    .requiredOption('--reason <text>', 'why (1 to 500 characters); the requesting task gets it as a note')
    .option('--json', 'print one JSON document')
    .description('refuse an open request (owner or coordinator)')
    .action(async (id: string, o: { reason: string; json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const r = await b.ledger.rejectRequest({ commandId: newCommandId('rqr'), id, by: 'user', reason: o.reason });
          emit(io, o.json, r, () => (r.ok ? io.out(`rejected request ${id}`) : io.err(requestRefusedText(r.reason))));
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  requestCmd
    .command('apply')
    .argument('<id>', 'the request id')
    .option('--json', 'print one JSON document')
    .description('apply an open request (owner or coordinator): the write is planned again on the state stored now and refused with stale when the target changed after the requester looked')
    .action(async (id: string, o: { json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const r = await b.ledger.applyRequest({ commandId: newCommandId('rqa'), id, by: 'user' });
          emit(io, o.json, r, () => (r.ok ? io.out(r.changed.length === 0 ? `applied request ${id}: nothing to change` : `applied request ${id}: changed ${r.changed.join(', ')}`) : io.err(requestRefusedText(r.reason))));
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  requestCmd
    .command('withdraw')
    .argument('<id>', 'the request id')
    .option('--json', 'print one JSON document')
    .description('take back an open request (the requester, the owner or a coordinator)')
    .action(async (id: string, o: { json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const r = await b.ledger.withdrawRequest({ commandId: newCommandId('rqw'), id, by: 'user' });
          emit(io, o.json, r, () => (r.ok ? io.out(`withdrew request ${id}`) : io.err(requestRefusedText(r.reason))));
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  const projectCmd = program.command('project').description('projects of the ledger');
  projectCmd
    .command('add')
    .argument('<id>', 'the project id')
    .requiredOption('--title <text>', 'the title')
    .option('--executor <executor>', 'kim or external: who works the tasks of the project that have no executor of their own')
    .option('--json', 'print one JSON document')
    .description('create a project; refused when the id already exists')
    .action(async (id: string, o: { title: string; executor?: string; json?: boolean }) => {
      if (o.executor !== undefined && o.executor !== 'kim' && o.executor !== 'external' && o.executor !== 'session') {
        io.err('error: --executor must be kim or external');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          if ((await b.ledger.projects({ id })).length > 0) {
            io.err(`refused: project ${id} exists`);
            process.exitCode = 2;
            return;
          }
          const r = await b.ledger.putProject({ commandId: newCommandId('padd'), id, title: o.title, status: 'active', goal: {}, settings: o.executor === 'kim' ? { executor: 'kim' as const } : o.executor === 'external' || o.executor === 'session' ? { executor: 'external' as const } : {} });
          emit(io, o.json, r, () => (r.ok ? io.out(`project ${id} created`) : io.err(`refused: ${r.reason}`)));
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  /** The usage a worker reports with `--usage` or `--transcript` (13.9): numbers as given, or read once from the transcript since the claim; unreadable gives null and a warning. */
  const usageOf = async (b: Backend, taskId: string, o: { usage?: string; transcript?: string }): Promise<{ usage: { input: number; cachedInput: number; output: number } | null } | { error: string }> => {
    if (o.usage !== undefined && o.transcript !== undefined) return { error: 'give --usage or --transcript, not both' };
    if (o.usage !== undefined) {
      const u = parseUsageFlag(o.usage);
      return u ? { usage: u } : { error: '--usage is <input>,<cached>,<output> (whole numbers; a fourth number, the cost in dollars, is allowed)' };
    }
    if (o.transcript === undefined) return { usage: null };
    // The server drops the numbers when the caller does not hold the run, so which running run gives the start time is not an authority question.
    const run = (await b.sessions.byTask({ taskId })).filter((r) => r.kind === 'external' && r.status === 'running').pop();
    const since = Date.parse(run?.startedAt ?? run?.reservedAt ?? '');
    if (!Number.isFinite(since)) {
      io.err('warning: no live claim of this task to read the usage of; the usage stays unmeasured');
      return { usage: null };
    }
    const r = readTranscript(o.transcript, since);
    if (r.warning) io.err(`warning: ${r.warning}`);
    return { usage: r.usage };
  };
  /** After a claim ends the server says which session grants of the task it gave back and which are still held (keepGrants, a lapse, a forced release by someone else). */
  const sayClaimGrants = (g: { released: Array<{ resourceId: string }>; held: Array<{ resourceId: string; state: string }> } | undefined, json: boolean | undefined): void => {
    if (!g || json) return;
    for (const r of g.released) io.out(`released ${r.resourceId}`);
    if (g.held.length > 0) io.err(`note: still holding ${g.held.map((x) => `${x.resourceId} (${x.state})`).join(', ')}; give back with kim grant release <request>`);
  };
  // ---- workers outside the dispatcher (dual-execution.md section 13): claim, submit, handback -------------------------------------------
  // The name the call carries: a session that declares itself (KIM_SESSION_ID) is a session, anyone else is the owner. A server replaces it with the bound principal.
  const callerName = (): string => {
    const id = process.env.KIM_SESSION_ID;
    if (id === undefined || id === '') return 'user';
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw new Error('KIM_SESSION_ID must be a session GUID (or unset it to act as the owner)');
    return `declared:${id.toLowerCase()}`;
  };
  /**
   * What a refused claim, submit or handback tells the caller to do next (dual-execution.md section 6). The reasons name the rule, not the way out: a coordinator whose environment
   * holds KIM_TOKEN is the credential's principal whatever KIM_SESSION_ID says, so it can neither claim (a long-lived coordinator would renew the claim for ever) nor submit another identity's claim.
   */
  const CLAIM_HINTS: Record<string, string> = {
    ...WAKE_HINTS,
    'claimer-must-be-a-session': 'a claim is made by a session. A coordinator that does the work itself runs the claim and the submit with KIM_TOKEN unset and KIM_SESSION_ID set to its own session id; the owner claims with --as person:owner',
    'autonomous-task': 'the dispatcher runs this task. To work it yourself, first set kim task executor <id> external (owner or coordinator), then claim it',
    'not-assignee': 'the claimer is not among the assignees of the task (kim task assign shows and sets them)',
    'no-claim': 'no live claim of the task is held by this caller. Submit with the identity that claimed: with KIM_TOKEN set the caller is the credential, whatever KIM_SESSION_ID says',
    'not-claimer': 'another caller holds the claim. Submit with the identity that claimed it, or the owner or a coordinator ends it with kim unclaim <id> --force',
  };
  const refusedText = (reason: string | null): string => `refused: ${reason}${reason && CLAIM_HINTS[reason] ? ` (${CLAIM_HINTS[reason]})` : ''}`;

  program
    .command('claim')
    .argument('<taskId>', 'task number (123 or #123)')
    .option('--as <actor>', 'claim as an actor: person:<name>, person:owner, or llm:<label> (a local model that this session drives); without it the caller claims for itself, as a session')
    .option('--for <worker>', 'old name of --as: person:<name> or owner')
    .option('--ttl <duration>', 'lease of a session claim, renewed by every call of the session (30m, 2h; default 60m)')
    .option('--due <time>', 'when a person or owner claim is expected to be done (default 7 days after the claim); only reports read it')
    .option('--provider <name>', 'the provider of the session (claude, codex, other)', 'other')
    .option('--model <name>', 'the model of the session', 'unknown')
    .option('--grant', 'also ask for the machines and editors the task needs (all of them or none), and say whether they are granted or what place you have in the queue')
    .option('--json', 'print one JSON document')
    .description('take a ready task that is meant for an external worker (executor external) and work on it yourself: the task shows as running with you as the worker')
    .action(async (taskId: string, o: { as?: string; for?: string; ttl?: string; due?: string; provider: string; model: string; grant?: boolean; json?: boolean }) => {
      let workerKind: 'session' | 'person' | 'owner' | 'llm' = 'session';
      let workerId: string | null = null;
      const who = o.as ?? o.for;
      if (who !== undefined) {
        if (who === 'owner' || who === 'person:owner') workerKind = 'owner';
        else if (/^llm:\S{1,64}$/.test(who)) {
          workerKind = 'llm';
          workerId = who;
        } else if (/^person:\S{1,64}$/.test(who)) {
          workerKind = 'person';
          workerId = who;
        } else {
          io.err('error: --as must be person:<name> (no spaces), person:owner, or llm:<label>');
          process.exitCode = 2;
          return;
        }
      }
      let ttlSec: number | null = null;
      if (o.ttl !== undefined) {
        ttlSec = parseDuration(o.ttl);
        if (ttlSec === null || ttlSec < 300 || ttlSec > 86_400) {
          io.err('error: --ttl must be from 5m to 24h');
          process.exitCode = 2;
          return;
        }
      }
      let due: string | null = null;
      if (o.due !== undefined) {
        const at = parseWhen(o.due, new Date());
        if (at === null) {
          io.err(`error: cannot read "${o.due}" as a time`);
          process.exitCode = 2;
          return;
        }
        due = at;
      }
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          const r = await b.dispatcher.claim({ commandId: newCommandId('claim'), taskId: id, actor: callerName(), workerKind, workerId, ttlSec, due, provider: o.provider, model: o.model, account: null, host: process.env.COMPUTERNAME ?? '', cwd: process.cwd() });
          // With --json and --grant the one document is printed after the grant step: the claim answer plus `grant` (the status, or null) and `grantRefusal`.
          const deferred = o.json === true && o.grant === true && r.ok;
          const done = (grant: unknown = null, grantRefusal?: string): void => {
            if (deferred) io.out(JSON.stringify({ ...r, grant, ...(grantRefusal !== undefined ? { grantRefusal } : {}) }));
          };
          if (!deferred)
            emit(io, o.json, r, () => {
            if (!r.ok) return io.err(refusedText(r.reason));
            io.out(`claimed ${formatTaskId(id)} as ${workerKind === 'session' ? 'a session' : (workerId ?? 'owner')}: run ${r.run?.id ?? '-'}`);
          });
          if (!r.ok) {
            process.exitCode = 2;
            return;
          }
          try {
            // The task's machine and editor needs (13.9): asked for together with `--grant`, else shown as advice. A claim never takes a grant by itself.
            const needs = ((await b.ledger.get({ id }))?.needs ?? []) as Array<{ resource?: string; kind?: string; mode: 'exclusive' | 'shared' }>;
            if (needs.length === 0) return done();
            const label = needs.map((n) => `${n.resource ?? `any ${n.kind}`} (${n.mode})`).join(', ');
            if (!o.grant) {
              if (!o.json) io.out(`this task needs ${label}; ask with kim grant request or claim with --grant. A grant needs a sign of life: wait for it with kim grant wait <key> --session <id>, then kim grant heartbeat <key> while you work`);
              return;
            }
            const key = process.env.KIM_SESSION_ID?.toLowerCase();
            if (!key || workerKind !== 'session') {
              io.err('note: --grant is for a session claim with KIM_SESSION_ID set');
              return done(null, 'not-a-session-claim');
            }
            const requestKey = `${key}:claim-${r.run?.id ?? Date.now()}`;
            const g = await b.resources.request({ commandId: grantId(), requestKey, holder: { key, taskId: id, kind: 'external', runId: null }, needs, priority: 0, etaMin: 60, note: 'asked with the claim' });
            if (g.refusal || g.errors.length > 0 || g.rejected.length > 0) {
              io.err(`grant refused: ${g.refusal ?? JSON.stringify(g.errors[0] ?? g.rejected[0])}`);
              return done(null, g.refusal ?? JSON.stringify(g.errors[0] ?? g.rejected[0]));
            }
            const status = await beatGranted(b, requestKey, await b.resources.requestStatus({ requestKey }));
            if (o.json) done(status);
            else {
              showGrant(status);
              grantAdvice(requestKey, status);
            }
          } catch (e) {
            // The claim is done and its run is not lost: a JSON caller still gets the one document, with the reason.
            done(null, `error: ${(e as Error).message}`);
            if (!deferred) throw e;
            process.exitCode = 3;
          }
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  program
    .command('submit')
    .argument('<taskId>', 'task number (123 or #123)')
    .option('--result <file>', 'the result text (a file, or - for standard input)')
    .option('--next <text>', 'give the task back with this next step (the run ends, the task is ready again)')
    .option('--fail <text>', 'the work failed; the text says why (no automatic retry)')
    .option('--report <file>', 'attach this document to the task as a report before the result is submitted (repeat it for more files)', (v: string, prev: string[] = []) => [...prev, v])
    .option('--media <file>', 'attach this picture or clip to the task before the result is submitted (repeat it for more files)', (v: string, prev: string[] = []) => [...prev, v])
    .option('--summary <text>', 'a one-line summary (default: the first line of the result)')
    .option('--kind <kind>', 'what the result concludes, required with --result unless --verdict is given: done, progress (the task goes on and nobody is asked to accept it; --summary, else the first line of the result, is the next step) or blocked (the owner is asked, whatever the ack of the task is)')
    .option('--verdict <verdict>', 'approve or changes: required when the task is waiting for a review, refused otherwise')
    .option('--keep-grants', 'keep the machine and editor grants you hold for this task (the next step uses the same machine); by default they are given back when the claim ends')
    .option('--usage <in,cached,out>', 'the tokens your session used for this claim, as you report them')
    .option('--transcript <kind:file>', 'read the usage of this claim from your session transcript, once now (claude:<file> or codex:<file>)')
    .option('--json', 'print one JSON document')
    .description('end your claim with a result, a next step or a failure; the result is applied to the task at once')
    .action(async (taskId: string, o: { result?: string; next?: string; fail?: string; summary?: string; kind?: string; verdict?: string; report?: string[]; media?: string[]; keepGrants?: boolean; usage?: string; transcript?: string; json?: boolean }) => {
      const given = [o.result, o.next, o.fail].filter((x) => x !== undefined).length;
      if (given !== 1) {
        io.err('error: give exactly one of --result, --next and --fail');
        process.exitCode = 2;
        return;
      }
      if (o.verdict !== undefined && o.verdict !== 'approve' && o.verdict !== 'changes') {
        io.err('error: --verdict must be approve or changes');
        process.exitCode = 2;
        return;
      }
      // The kind is the worker's own statement (workflow-config.md 5.4): it is asked for, never guessed, and before anything is read, attached or stored.
      if (o.result !== undefined && o.kind === undefined && o.verdict === undefined) {
        const rest = [...(o.report ?? []).map((f) => ` --report ${q(f)}`), ...(o.media ?? []).map((f) => ` --media ${q(f)}`)].join('') + flags(o, [['summary', '--summary'], ['keepGrants', '--keep-grants'], ['usage', '--usage'], ['transcript', '--transcript'], ['json', '--json']]);
        io.err('refused: --kind is missing, so the result does not say whether the work is finished; nothing was submitted');
        sayInstead([['done', 'the work is finished'], ['progress', 'the task goes on, nobody is asked'], ['blocked', 'the work cannot go on, the owner is asked']].map(([k, what]) => `kim submit ${taskId.replace(/^#/, '')} --result ${q(o.result!)} --kind ${k}${rest}  # ${what}`));
        process.exitCode = 2;
        return;
      }
      let outcome: 'result' | 'next' | 'fail' = 'result';
      let text = '';
      if (o.result !== undefined) text = o.result === '-' ? readFileSync(0, 'utf8') : readFileSync(o.result, 'utf8');
      else if (o.next !== undefined) {
        outcome = 'next';
        text = o.next;
      } else {
        outcome = 'fail';
        text = o.fail ?? '';
      }
      await withBackend(
        io,
        async (b) => {
          if (o.kind !== undefined && !['done', 'progress', 'blocked'].includes(o.kind)) {
            io.err('error: --kind must be done, progress or blocked');
            process.exitCode = 2;
            return;
          }
          const id = await resolveTaskId(b, taskId);
          const u = await usageOf(b, id, o);
          if ('error' in u) {
            io.err(`error: ${u.error}`);
            process.exitCode = 2;
            return;
          }
          // A media file that cannot be read stops the submit before anything is attached.
          const unreadable = unreadableMedia(o.media ?? []);
          if (unreadable) {
            io.err(`refused: ${unreadable}; nothing was submitted`);
            process.exitCode = 2;
            return;
          }
          // The reports go first: a file that cannot be attached stops the submit, so a result never claims a document that is not there.
          if (o.report && o.report.length > 0) {
            const att = await attachFiles(b, id, o.report, { by: callerName(), commandId: newCommandId('report') });
            if (!att.ok) {
              io.err(`refused: ${att.error}; nothing was submitted`);
              process.exitCode = 2;
              return;
            }
          }
          if (o.media && o.media.length > 0) {
            const att = await attachMedia(b, id, o.media, { commandId: newCommandId('media') });
            if (!att.ok) {
              io.err(`refused: ${att.error}; nothing was submitted`);
              process.exitCode = 2;
              return;
            }
          }
          const r = await b.dispatcher.submit({ commandId: newCommandId('submit'), taskId: id, actor: callerName(), outcome, text, summary: o.summary ?? '', ack: 'auto', resultKind: (o.kind as 'done' | 'progress' | 'blocked' | undefined) ?? 'unstated', verdict: (o.verdict as 'approve' | 'changes' | undefined) ?? null, usage: u.usage, keepGrants: o.keepGrants ?? false });
          // a result that waits for the owner's word keeps the task running: say so, as kim ls shows it ("review")
          const review = r.ok && r.state === 'running' && !o.json && (await b.ledger.asks({ taskId: id, status: 'open', limit: 50 }).catch(() => [])).some((a) => actionKindOfAsk(a.kind) === 'review'); // any assignee: the kind of act comes from the one table // only the wording depends on it: a failed read must not fail an accepted submit
          emit(io, o.json, r, () => (r.ok ? io.out(review ? `submitted ${formatTaskId(id)}: the result waits for the owner's review` : `submitted ${formatTaskId(id)}: the task is now ${r.state}`) : io.err(refusedText(r.reason))));
          if (!r.ok) process.exitCode = 2;
          else sayClaimGrants(r.grants, o.json);
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  const handbackAction = async (taskId: string, o: { note?: string; to?: string; force?: boolean; waitFor?: string; for?: string; keepGrants?: boolean; usage?: string; transcript?: string; json?: boolean }): Promise<void> => {
    let waitFor: { kind: 'time' | 'task'; on: Record<string, unknown>; for?: 'owner' | 'task' } | null = null;
    if (o.for !== undefined && ((o.for !== 'owner' && o.for !== 'task') || o.waitFor === undefined || o.waitFor === 'task')) {
      io.err('error: --for is owner or task, and goes with --wait-for <time>');
      process.exitCode = 2;
      return;
    }
    if (o.waitFor !== undefined) {
      if (o.waitFor === 'task') waitFor = { kind: 'task', on: { mode: 'all' } };
      else {
        const sec = parseDuration(o.waitFor);
        const at = sec !== null ? new Date(Date.now() + sec * 1000).toISOString() : parseWhen(o.waitFor, new Date());
        if (at === null) {
          io.err(`error: --wait-for is task, or a time (2h, tomorrow 09:00, an ISO time); "${o.waitFor}" is not one`);
          process.exitCode = 2;
          return;
        }
        waitFor = { kind: 'time', on: { at }, ...(o.for !== undefined ? { for: o.for as 'owner' | 'task' } : {}) };
      }
    }
    // --to: `kim` (the old spelling of kimbiseo:auto), `inherit`, or a comma list of actors (A5).
    let assignTo: { assignees: string[] | null } | null = null;
    if (o.to !== undefined && o.to !== 'kim') {
      const list = o.to === 'inherit' ? null : o.to.split(',').map((x) => x.trim()).filter((x) => x !== '');
      const flaw = list === null ? null : assigneesFlaw(list);
      if (flaw) {
        io.err(`error: --to is kim, inherit, or actors separated by commas (${flaw})`);
        process.exitCode = 2;
        return;
      }
      assignTo = { assignees: list };
    }
    await withBackend(
      io,
      async (b) => {
        const id = await resolveTaskId(b, taskId);
        const u = await usageOf(b, id, o);
        if ('error' in u) {
          io.err(`error: ${u.error}`);
          process.exitCode = 2;
          return;
        }
        const r = await b.dispatcher.handback({ commandId: newCommandId('handback'), taskId: id, actor: callerName(), note: o.note ?? '', to: o.to === 'kim' ? 'kim' : null, assignTo, force: o.force ?? false, usage: u.usage, waitFor, keepGrants: o.keepGrants ?? false });
        // --to and --force do not go with --wait-for (`wait-excludes-to-and-force`), so they are not repeated.
        const lines = r.ok ? [] : waitInstead(r.reason, formatTaskId(id).replace(/^#/, ''), typeof waitFor?.on.at === 'string' ? waitFor.on.at : undefined, o.note ?? '', `kim handback ${formatTaskId(id).replace(/^#/, '')}${flags(o, [['waitFor', '--wait-for'], ['keepGrants', '--keep-grants'], ['usage', '--usage'], ['transcript', '--transcript']])}`);
        emit(io, o.json, { ...r, ...(lines.length > 0 ? { typeInstead: lines } : {}) }, () => {
          if (r.ok) return io.out(`${waitFor ? 'parked' : 'handed back'} ${formatTaskId(id)}: the task is now ${r.state}`);
          io.err(refusedText(r.reason));
          sayInstead(lines);
        });
        if (!r.ok) process.exitCode = 2;
        else sayClaimGrants(r.grants, o.json);
      },
      { quiet: true, json: o.json ?? false },
    );
  };
  program
    .command('handback')
    .argument('<taskId>', 'task number (123 or #123)')
    .option('--note <text>', 'the next step for whoever takes the task next (default: released by <you>)')
    .option('--to <actors>', 'who is asked next, set after the claim ends (owner or coordinator): kim, inherit, or actors separated by commas (kimbiseo:auto, session:*, llm:<label>, person:<name>)')
    .option('--force', 'release a claim someone else holds (owner or coordinator)')
    .option('--keep-grants', 'keep the machine and editor grants you hold for this task (the next step uses the same machine); by default they are given back when the claim ends')
    .option('--usage <in,cached,out>', 'the tokens your session used for this claim, as you report them')
    .option('--transcript <kind:file>', 'read the usage of this claim from your session transcript, once now (claude:<file> or codex:<file>)')
    .option('--wait-for <when>', 'park the task instead of giving it back: it waits until a time (2h, an ISO time) or, with task, until the tasks it is blocked by are done; a time with --note needs --for')
    .option('--for <who>', 'who the note is for when the time comes: owner (assigns the task to the owner; a session cannot say it), or task (whoever the task is assigned to)')
    .option('--json', 'print one JSON document')
    .description('give a claimed task back: it is ready again with your note as its next step')
    .action(handbackAction);
  program
    .command('handover')
    .argument('<taskId>', 'task number (123 or #123)')
    .requiredOption('--to <worker>', 'person:<name> or owner: who works the task from now on')
    .option('--note <text>', 'why, for the thread and for the new worker')
    .option('--due <time>', 'when the new worker is expected to be done (default 7 days)')
    .option('--keep-grants', 'keep the machine and editor grants you hold for this task (the next step uses the same machine); by default they are given back when the claim ends')
    .option('--usage <in,cached,out>', 'the tokens your session used for this claim, as you report them')
    .option('--transcript <kind:file>', 'read the usage of this claim from your session transcript, once now (claude:<file> or codex:<file>)')
    .option('--json', 'print one JSON document')
    .description('give a task you work on (or, as the owner, any claimed task) to a person or to the owner: the old claim ends and the new worker takes it')
    .action(async (taskId: string, o: { to: string; note?: string; due?: string; keepGrants?: boolean; usage?: string; transcript?: string; json?: boolean }) => {
      let due: string | null = null;
      if (o.due !== undefined) {
        due = parseWhen(o.due, new Date());
        if (due === null) {
          io.err(`error: cannot read "${o.due}" as a time`);
          process.exitCode = 2;
          return;
        }
      }
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          const u = await usageOf(b, id, o);
          if ('error' in u) {
            io.err(`error: ${u.error}`);
            process.exitCode = 2;
            return;
          }
          const r = await b.dispatcher.handover({ commandId: newCommandId('handover'), taskId: id, actor: callerName(), to: o.to, note: o.note ?? '', due, usage: u.usage, keepGrants: o.keepGrants ?? false });
          emit(io, o.json, r, () => (r.ok ? io.out(`handed over ${formatTaskId(id)} to ${o.to}: the task is ${r.state}`) : io.err(`refused: ${r.reason}`)));
          if (!r.ok) process.exitCode = 2;
          // The old claim may have ended before the new one was refused: what happened to its grants is said either way.
          sayClaimGrants(r.grants, o.json);
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  program
    .command('unclaim')
    .argument('<taskId>', 'task number (123 or #123)')
    .option('--note <text>', 'the next step for whoever takes the task next')
    .option('--keep-grants', 'keep the machine and editor grants you hold for this task (the next step uses the same machine); by default they are given back when the claim ends')
    .option('--usage <in,cached,out>', 'the tokens your session used for this claim, as you report them')
    .option('--transcript <kind:file>', 'read the usage of this claim from your session transcript, once now (claude:<file> or codex:<file>)')
    .option('--force', 'release a claim someone else holds (owner or coordinator)')
    .option('--json', 'print one JSON document')
    .description('give a claimed task back (the same as handback without --to)')
    .action(handbackAction);
  // ---- kim todo (action-items.md 5.1): what an actor must do, from the one read model `ledger.todo` --------------------------------------
  const todoCmd = program.command('todo').description('what an actor has to do: questions, results to check, change lists to submit (default: you)');
  /** `me` is the caller as an actor (the owner unless KIM_SESSION_ID names a session). */
  const todoActor = (a: string | undefined): string | null => (a === undefined || a === 'me' ? actorOfCaller(callerName(), { declared: true }) : a);
  /** The items of an actor. `me` of a coordinator is also what the owner is not asked yet (question-brief.md), listed first. */
  const todoItems = async (b: Backend, actor: string, asked?: string) => [
    ...((asked === undefined || asked === 'me') && callerName().startsWith('coordinator:') ? await b.ledger.todo({ actor: COORDINATOR_ACTOR, limit: 1000 }) : []),
    ...(await b.ledger.todo({ actor, limit: 1000 })),
  ];
  todoCmd
    .option('--actor <ref>', 'an actor reference (person:owner, session:<id>, or person:* for the ready tasks open to any person), me, or all (every actor: the owner and a coordinator only)', 'me')
    .option('--project <id>', 'only the items of one project')
    .option('--kind <list>', `only these kinds, comma separated (${ACTION_KIND_NAMES.join(', ')})`)
    .option('--task <n>', 'only the items of one task')
    .option('--overdue', 'only the items whose due time has passed')
    .option('--first', 'only the first item')
    .option('--full', 'print the owner card of every item under its line (what it is, why now, the options and what each does, the commands to answer)')
    .option('--json', 'print ActionItem[] as JSON and nothing else')
    .description('list the open items of an actor')
    .action(async (o: { actor: string; project?: string; kind?: string; task?: string; overdue?: boolean; first?: boolean; full?: boolean; json?: boolean }) => {
      const actor = todoActor(o.actor);
      const kinds = o.kind === undefined ? undefined : o.kind.split(',').map((x) => x.trim()).filter(Boolean);
      const badKind = kinds?.find((k) => !(ACTION_KIND_NAMES as readonly string[]).includes(k));
      if (actor === null || badKind !== undefined) {
        io.err(actor === null ? 'error: you are not an actor of any item' : `error: unknown kind ${badKind} (use ${ACTION_KIND_NAMES.join(', ')})`);
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const id = o.task === undefined ? undefined : await resolveTaskId(b, o.task);
          const now = Date.now();
          let items = (await todoItems(b, actor, o.actor)).filter((i) => (kinds === undefined || kinds.includes(i.kind)) && (id === undefined || i.taskId === id) && (o.project === undefined || i.projectId === o.project) && (!o.overdue || isOverdue(i, now)));
          if (o.first) items = items.slice(0, 1);
          const cards = o.full && !o.json ? await readOwnerCards(b.ledger, items, undefined, b.sessions) : undefined;
          // The owner's plain list leaves out the ready tasks open to any person; it says how many there are, as the page does. The list is shown also when they cannot be counted.
          const plain = DEFAULT_OWNERS.includes(actor) && !o.json && !o.first && !o.overdue && kinds === undefined && id === undefined && o.project === undefined;
          const anyone = plain ? await b.ledger.todo({ actor: ANY_PERSON, kinds: ['work'], limit: 1000 }).then((l) => l.length, () => 0) : 0;
          emit(io, o.json, items, () => {
            const held = actor === COORDINATOR_ACTOR ? [] : items.filter((i) => i.actors.includes(COORDINATOR_ACTOR) && actor !== ALL_ACTORS);
            if (held.length > 0) for (const line of [...renderTodo(held, COORDINATOR_ACTOR, now, cards), '']) io.out(line);
            for (const line of renderTodo(items.filter((i) => !held.includes(i)), actor, now, cards)) io.out(line);
            if (anyone > 0) io.out(`\nready for anyone: ${anyone} (kim todo --actor "${ANY_PERSON}")`);
          });
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  todoCmd
    .command('show')
    .argument('<itemId>', 'ask:<id> or change:<ref>')
    .option('--actor <ref>', 'an actor reference or me', 'me')
    .option('--json', 'print the item as JSON')
    .description('show one item')
    .action(async (itemId: string, o: { actor: string; json?: boolean }) => {
      const actor = todoActor(o.actor);
      if (actor === null) {
        io.err('error: you are not an actor of any item');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const item = (await todoItems(b, actor, o.actor)).find((i) => i.id === itemId);
          if (!item) {
            io.err(`no open item ${itemId} for ${actor}`);
            process.exitCode = 2;
            return;
          }
          // The owner card reads its sources fail-open: a source that cannot be read leaves the card with a `Missing` row, and the item still prints.
          const card = o.json ? null : (await readOwnerCards(b.ledger, [item], undefined, b.sessions)).get(item.id) ?? null;
          emit(io, o.json, item, () => {
            for (const line of renderItem(item, Date.now(), card)) io.out(line);
          });
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  todoCmd
    .command('brief')
    .argument('<itemId>', 'ask:<id>')
    .option('--file <file>', 'the brief as JSON: state (ready, answered, not-for-owner or unrecorded), searched, and the fields of the state; without it, print what there is to read')
    .option('--json', 'print one JSON document')
    .description('read for an open question before the owner is asked (owner or coordinator): without --file the threads to read, with it what the reading found')
    .action(async (itemId: string, o: { file?: string; json?: boolean }) => {
      const askId = askIdOfItem(itemId) ?? itemId;
      let brief: unknown;
      if (o.file !== undefined) {
        try {
          brief = JSON.parse(readFileSync(o.file, 'utf8').replace(/^\uFEFF/, ''));
        } catch (e) {
          io.err(`error: ${o.file} is not JSON: ${(e as Error).message}`);
          process.exitCode = 2;
          return;
        }
      }
      await withBackend(
        io,
        async (b) => {
          if (brief === undefined) {
            const r = await b.ledger.briefReading({ askId });
            if (!r) { io.err(`no open question ${askId}`); process.exitCode = 2; return; }
            emit(io, o.json, r, () => {
              io.out(`${r.title}: ${r.ask.question}`);
              io.out(`options: ${r.ask.options.join(', ') || '(none)'}`);
              for (const c of r.comments) io.out(`${formatTaskId(c.taskId)} entry ${c.seq} ${c.at} ${c.by}: ${c.text}`);
              if (r.cut > 0) io.out(`${r.cut} older comment(s) are not shown: kim show <task>`);
              io.out(`searched: ${JSON.stringify(r.searched)}`);
            });
            return;
          }
          const r = await b.ledger.briefQuestion({ commandId: `todo-brief:${askId}:${randomUUID()}`, askId, brief, actor: callerName() });
          emit(io, o.json, r, () => (r.ok ? io.out(`stored: ${r.state}`) : io.err(`refused: ${r.reason}${r.detail.length > 0 ? ` (${r.detail.join('; ')})` : ''}`)));
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  todoCmd
    .command('answer')
    .argument('<itemId>', 'ask:<id>')
    .argument('[option]', 'the option to choose')
    .option('--value <path=value...>', 'a value of a specification question (repeat for each path)', (v: string, prev: string[] = []) => [...prev, v])
    .option('--accept-recommended', 'choose the recommended option or accept the recommended values')
    .option('--text <text>', 'your words: without an option they are the answer itself (of any question), with an option the reason that goes with an option (feedback, or what to do next with the option continue); `-` reads standard input')
    .option('--command-id <id>', 'the id that makes a repeat of this call write nothing more (default: one per item)')
    .option('--json', 'print one JSON document')
    .description('answer an item that is a question')
    .action(async (itemId: string, option: string | undefined, o: { value?: string[]; acceptRecommended?: boolean; text?: string; commandId?: string; json?: boolean }) => {
      const parsed = o.value === undefined ? null : parseValues(o.value);
      if (parsed && !parsed.ok) {
        io.err(`error: ${parsed.reason}`);
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const r = await b.ledger.answerTodo({
            // One answer per question: a repeat (a retry, the same command typed twice) is the same command and writes nothing more.
            commandId: o.commandId ?? `todo-answer:${itemId}`,
            itemId,
            actor: callerName(),
            ...(option !== undefined ? { choice: option } : {}),
            ...(parsed && parsed.ok ? { values: parsed.values } : {}),
            ...(o.acceptRecommended ? { acceptRecommended: true } : {}),
            ...(o.text !== undefined ? { text: o.text } : {}),
          });
          emit(io, o.json, r, () => {
            if (r.ok) io.out(`answered ${itemId}${r.choice !== undefined ? ` with ${r.choice}` : ''}${r.taskId !== null ? `: task ${formatTaskId(r.taskId)} is now ${r.state}` : ` (${r.outcome})`}`);
            if (r.ok) for (const s of r.since ?? []) io.out(`  written after the question: ${formatTaskId(s.taskId)} entry ${s.seq}: ${s.text}`);
            else io.err(`refused: ${r.reason}${standsLine(r.stands)}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  todoCmd
    .command('assign')
    .argument('<itemId>', 'ask:<id>')
    .argument('<actor>', 'an actor reference (person:<name>, session:<id>, llm:<label>)')
    .option('--command-id <id>', 'the id that makes a repeat of this call write nothing more (default: one per item and actor)')
    .option('--json', 'print one JSON document')
    .description('hand a question to another actor (the owner, a coordinator or its current actor)')
    .action(async (itemId: string, to: string, o: { commandId?: string; json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const r = await b.ledger.assignTodo({ commandId: o.commandId ?? `todo-assign:${itemId}:${to}`, itemId, actor: callerName(), to });
          emit(io, o.json, r, () => {
            if (r.ok) io.out(`${itemId} is now for ${r.assignee}`);
            else io.err(`refused: ${r.reason}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  todoCmd
    .command('ack')
    .argument('<itemId>', 'ask:<id> of a `read` item')
    .option('--command-id <id>', 'the id that makes a repeat of this call write nothing more (default: one per item)')
    .option('--json', 'print one JSON document')
    .description('acknowledge an item to read (the `notice` kind arrives with AI-6; until then every question refuses it)')
    .action(async (itemId: string, o: { commandId?: string; json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const r = await b.ledger.answerTodo({ commandId: o.commandId ?? `todo-ack:${itemId}`, itemId, actor: callerName(), ack: true });
          emit(io, o.json, r, () => {
            if (r.ok) io.out(`acknowledged ${itemId}`);
            else io.err(`refused: ${r.reason}${standsLine(r.stands)}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  defineList(program.command('ls'));
  defineList(program.command('list', { hidden: true }));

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
          for (const state of ['backlog', 'ready', 'running', 'waiting', 'held'] as const) counts[state] = 0;
          try {
            for (const r of (await b.ledger.counts({ states: ['backlog', 'ready', 'running', 'waiting', 'held'] })).rows) if (r.state in counts) counts[r.state] = (counts[r.state] ?? 0) + r.n;
          } catch {
            // a server older than ledger 2.6 has no `counts`: `kim status` must still show that server, so it counts by listing (capped at 1000 a state)
            for (const state of ['backlog', 'ready', 'running', 'waiting', 'held'] as const) counts[state] = (await b.ledger.find({ states: [state], limit: 1000 })).length;
          }
          const server = b.server ? await b.server.info({}) : null;
          const queued = listOutbox(b.home).length;
          const ds = await b.dispatcher.status({});
          // A running server older than this command has no `placement` query: `kim status` must still work.
          const placement = await b.dispatcher.placement({}).catch(() => null);
          emit(io, o.json, { mode: b.mode, server, tasks: counts, queued, dispatcher: { activeRuns: ds.activeRuns, ready: ds.ready, running: ds.running }, placement, inconsistencies: ds.inconsistencies, oldestInconsistencyAgeSec: ds.oldestInconsistencyAgeSec }, () => {
            if (server) {
              io.out(`server: up (pid ${server.pid}, version ${server.version}, started ${server.startedAt})${server.draining ? ' DRAINING: no new runs' : ''}`);
              io.out(`  rounds: ${server.rounds} (${server.roundErrors} failed), last ${server.lastRoundMs ?? '-'} ms, p95 ${server.roundP95Ms ?? '-'} ms`);
              if (server.lastRoundError) io.out(`  last round error: ${server.lastRoundError}`);
            } else io.out('server: not running (commands run in this process)');
            io.out(`tasks: ${Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ')}`);
            io.out(`dispatcher: ${ds.activeRuns} active run(s), ${ds.ready} ready, ${ds.running} running`);
            io.out(placement ? placementSummary(placement) : 'placement: not available from this server');
            if (queued > 0) io.out(`queued commands: ${queued}`);
            for (const i of ds.inconsistencies) io.out(`inconsistency ${i.row}: ${i.taskId ? `task ${formatTaskId(i.taskId)}` : `assignment ${i.assignmentId ?? '-'}`} run ${i.runId ?? '-'} for ${i.ageSec}s`);
          });
        },
        { quiet: true, json: o.json ?? false, ...(o.server ? { serverOnly: true } : {}) },
      );
    });

  program
    .command('machines')
    .description('the resources, the grants held and the requests waiting, by machine (read-only): the grouping the report and the web show')
    .option('--json', 'print one JSON document')
    .action(async (o: { json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const machines = await b.resources.machines({});
          // The measured disks come from the health report of a running server; without one they are "not measured".
          let disks: HealthScoreSignal[] | undefined;
          if (b.mode === 'server') {
            try {
              const probe = await probeServer({ home: b.home });
              if (probe.state === 'up') {
                try {
                  disks = (await client(healthContract, probe.remote).report({})).modules.machines?.signals ?? [];
                } finally {
                  await probe.remote.close();
                }
              }
            } catch {
              // no measured disks: the lines say "not measured"
            }
          }
          // The live runs say whether a granted lease still has a run (occupancyOf, #2089 U2); a read that fails leaves the lines without that mark.
          const runs = await b.sessions.active({}).catch(() => undefined);
          emit(io, o.json, machines, () => {
            for (const line of machineLinesOf(machines, new Date().toISOString(), disks, runs ? { runs } : undefined)) io.out(line);
          });
        },
        { quiet: true, json: o.json ?? false, readOnly: true },
      );
    });

  const placementCmd = program
    .command('placement')
    .description('which machine runs what: sessions per provider and per machine, and the workspace of each project (read-only without a subcommand)')
    .option('--json', 'print one JSON document')
    .action(async (o: { json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const p = await b.dispatcher.placement({});
          emit(io, o.json, p, () => {
            for (const line of placementLines(p)) io.out(line);
          });
        },
        { quiet: true, json: o.json ?? false, readOnly: true },
      );
    });
  // The edits change machines.json only (placement.md 3): checked first, the old file kept, effective at the next server start.
  const placementEdit = (cmd: Command, change: (doc: Record<string, unknown>, ...a: any[]) => void): Command =>
    cmd.action(async (...args: any[]) => {
      try {
        const cmdObj = args[args.length - 1] as Command;
        const opts = cmdObj.opts() as { plugin?: string; option?: string[]; profile?: string };
        const positional = args.slice(0, -2) as string[];
        const { file, backup } = editMachinesFile(loadConfig().configDir, (doc) => change(doc, positional, opts));
        io.out(`written ${file}${backup ? ` (the old file is kept as ${backup})` : ''}`);
        io.out('takes effect at the next server start; kim placement shows what the running server uses');
      } catch (e) {
        if (e instanceof PlacementEditError) {
          io.err(`error: ${e.message}`);
          process.exitCode = 2;
        } else process.exitCode = reportFailure(io, e);
      }
    });
  const limitOf = (v: string): number | null => {
    if (v === 'none') return null;
    const n = Number(v);
    if (!Number.isInteger(n) || n < 1) throw new PlacementEditError(`"${v}" is not a whole number of 1 or more, or none`);
    return n;
  };
  placementEdit(placementCmd.command('provider-max').argument('<provider>', 'provider id, for example claude or codex (kim placement lists them)').argument('<n>', 'the most live runs of it on all machines together, or none').description('set or clear the session limit of one provider'), (doc, [provider, n]) => {
    setProviderMax(doc, provider as string, limitOf(n as string));
    // a provider limit lets several runs live at once; without a machine limit the providers that have none are then not capped at all (placement.md 2)
    const machines = Object.values(((doc.machines ?? {}) as Record<string, { link?: unknown; maxRuns?: unknown }>));
    const limited = Object.keys(((doc.providerLimits ?? {}) as Record<string, unknown>)).length > 0;
    if (limited && !machines.some((m) => m.link !== undefined || m.maxRuns !== undefined)) io.err('warning: no machine has a link or a maxRuns, so a provider without a limit has no cap now; set provider-max for each provider, or machine-max for this machine');
  });
  placementEdit(placementCmd.command('machine-max').argument('<machine>', 'a machine of machines.json').argument('<n>', 'the most live runs placed there, or none').description('set or clear the session limit of one machine'), (doc, [machine, n]) =>
    setMachineMax(doc, machine as string, limitOf(n as string)),
  );
  placementEdit(placementCmd.command('machine-quiet').argument('<machine>', 'a machine of machines.json').argument('<span>', 'from-to in the local time of the server, for example 23:00-04:30, or none').argument('[until]', 'the date on which they begin for the last time, YYYY-MM-DD (required with a span)').description('set or clear the time of day in which no run is alive on a machine: none starts in it, and none starts whose time limit reaches into it'), (doc, [machine, span, until]) =>
    setMachineQuiet(doc, machine as string, span as string, until as string | undefined),
  );
  placementEdit(
    placementCmd
      .command('map')
      .argument('<machine>', 'a machine id of machines.json (a new id adds a machine entry)')
      .argument('<project>', 'a project id, a prefix pattern such as P-acme-*, or * for tasks without a project')
      .requiredOption('--plugin <id>', 'the workspace plugin, for example workspace-p4 or workspace-git-clone')
      .option('--profile <name>', 'use the profile <tier>@<name> for these projects (a profile file cannot have a * in its name)')
      .option('--option <k=v>', 'a plugin option, repeatable (a value that is JSON is read as JSON)', (v: string, all: string[] = []) => [...all, v])
      .description('map a project (or a group of projects) to a workspace on a machine'),
    (doc, [machine, project], opts) => mapWorkspace(doc, machine as string, project as string, opts.plugin as string, parseOptions(opts.option ?? []), opts.profile),
  );
  placementEdit(placementCmd.command('unmap').argument('<machine>').argument('<project>', 'the key as shown by kim placement').description('remove a workspace mapping'), (doc, [machine, project]) => unmapWorkspace(doc, machine as string, project as string));

  projectCmd
    .command('set')
    .argument('<id>', 'the project id')
    .option('--title <text>', 'the project name (one line, 1 to 200 characters)')
    .option('--text <text>', 'the goal text of the project (at most 8000 characters; empty removes it)')
    .option('--group <name>', 'the category the roadmap list groups by, or none')
    .option('--tag <tag>', 'add a tag (repeatable)', (v: string, all: string[] = []) => [...all, v])
    .option('--untag <tag>', 'remove a tag (repeatable)', (v: string, all: string[] = []) => [...all, v])
    .option('--rank <n>', 'the position among the roadmaps, smaller first, or none')
    .option('--executor <executor>', 'default executor for tasks without an explicit executor: kim or external')
    .option('--json', 'print one JSON document')
    .description('set the name, the text, the grouping and the order of a project in the roadmap list (docs/architecture/roadmap-view.md, web-edit.md); only those keys change (owner)')
    .action(async (id: string, o: { title?: string; text?: string; group?: string; tag?: string[]; untag?: string[]; rank?: string; executor?: string; json?: boolean }) => {
      const set: { title?: string; text?: string; group?: string | null; addTags?: string[]; removeTags?: string[]; rank?: number | null } = {};
      if (o.executor !== undefined && o.executor !== 'kim' && o.executor !== 'external') {
        io.err('error: --executor must be kim or external');
        process.exitCode = 2;
        return;
      }
      if (o.title !== undefined) set.title = o.title;
      if (o.text !== undefined) set.text = o.text;
      if (o.group !== undefined) set.group = o.group === 'none' ? null : o.group;
      if (o.tag) set.addTags = o.tag;
      if (o.untag) set.removeTags = o.untag;
      if (o.rank !== undefined) {
        if (o.rank !== 'none' && !/^-?\d{1,9}$/.test(o.rank.trim())) {
          io.err('error: --rank needs a whole number (or none)');
          process.exitCode = 2;
          return;
        }
        set.rank = o.rank === 'none' ? null : Number(o.rank.trim());
      }
      if (o.executor !== undefined && Object.keys(set).length > 0) {
        io.err('error: --executor cannot be combined with other project edits');
        process.exitCode = 2;
        return;
      }
      if (Object.keys(set).length === 0 && o.executor === undefined) {
        io.err('error: give at least one of --title, --text, --group, --tag, --untag, --rank');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const [p] = await b.ledger.projects({ id });
          if (!p) {
            io.err(`refused: no project ${id}`);
            process.exitCode = 2;
            return;
          }
          // The values read here are the ones the write compares with: a change made between the read and the write is refused, never overwritten (web-edit.md 5).
          const have = editableOfProject(p);
          const expect = { ...(set.title !== undefined ? { title: have.title } : {}), ...(set.text !== undefined ? { text: have.text } : {}), ...(set.group !== undefined ? { group: have.group } : {}), ...(set.rank !== undefined ? { rank: have.rank } : {}) };
          const r = o.executor === undefined
            ? await b.ledger.editProject({ commandId: newCommandId('pset'), id, actor: 'user', expect, set })
            : await b.ledger.putProject({ commandId: newCommandId('pset'), id, title: p.title, status: p.status, goal: p.goal, settings: { ...p.settings, executor: o.executor as 'kim' | 'external' } });
          emit(io, o.json, r, () => (r.ok ? io.out(o.executor === undefined ? (((r as unknown as { ok: true; changed: string[] }).changed.length === 0) ? `project ${id}: unchanged` : `project ${id}: changed ${(r as unknown as { ok: true; changed: string[] }).changed.join(', ')}`) : `project ${id}: changed executor`) : io.err(`refused: ${r.reason}`)));
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  const roadmapCmd = program
    .command('roadmap')
    .description('the roadmap of the ledger (read-only except `status`): one line per project, grouped and ordered; "kim roadmap show <project>" opens one (docs/architecture/roadmap-view.md)')
    .option('--group-by <by>', `group by ${GROUP_BY_KEYS.join(', ')}`, 'group')
    .option('--sort <key>', `order inside a group: ${LIST_SORT_KEYS.join(', ')}`, 'rank')
    .option('--status <list>', 'comma list of planned, active, parked, retired, done (default: all but retired and done)')
    .option('--all', 'also the retired and done projects')
    .option('--group <name>', 'only this group')
    .option('--tag <tag>', 'only projects with this tag')
    .option('--search <text>', 'only projects whose id, title, group, tags or current milestone hold every word')
    .option('--json', 'print one JSON document')
    .action(async (o: { groupBy: string; sort: string; status?: string; all?: boolean; group?: string; tag?: string; search?: string; json?: boolean }) => {
      if (!(GROUP_BY_KEYS as readonly string[]).includes(o.groupBy) || !(LIST_SORT_KEYS as readonly string[]).includes(o.sort)) {
        io.err(`error: --group-by is one of ${GROUP_BY_KEYS.join(', ')}; --sort is one of ${LIST_SORT_KEYS.join(', ')}`);
        process.exitCode = 2;
        return;
      }
      const badStatus = (o.status ? o.status.split(',').map((x) => x.trim()).filter(Boolean) : []).filter((x) => !['planned', 'active', 'parked', 'retired', 'done'].includes(x));
      if (badStatus.length > 0) {
        io.err(`error: unknown status ${badStatus.join(', ')} (planned, active, parked, retired, done)`);
        process.exitCode = 2;
        return;
      }
      const opts: ListOptions = { groupBy: o.groupBy as GroupBy, sort: o.sort as ListSort, status: o.status ? o.status.split(',').map((x) => x.trim()).filter(Boolean) : [], all: o.all === true, ...(o.group !== undefined ? { group: o.group } : {}), ...(o.tag !== undefined ? { tag: o.tag } : {}), ...(o.search !== undefined ? { search: o.search } : {}) };
      await withBackend(
        io,
        async (b) => {
          const projects = await b.ledger.projects({});
          // three calls however many projects there are: the projects, all milestones, the task counts
          const [allMs, counted] = await Promise.all([b.ledger.milestones({ summary: true }), b.ledger.counts({ states: [...OPEN_TASK_STATES] })]);
          const milestones = new Map<string, typeof allMs>();
          for (const m of allMs) milestones.set(m.projectId, [...(milestones.get(m.projectId) ?? []), m]);
          const arranged = arrangeList(buildList(projects, milestones, counted.rows), opts);
          emit(io, o.json, { groupBy: opts.groupBy, sort: opts.sort, shown: arranged.shown, hidden: arranged.hidden, groups: arranged.groups }, () => {
            for (const line of listLines(arranged, opts)) io.out(line);
          });
        },
        { quiet: true, json: o.json ?? false, readOnly: true },
      );
    });
  roadmapCmd
    .command('status')
    .argument('<project>', 'the project id')
    .argument('<milestone>', 'the milestone id as kim roadmap show prints it')
    .argument('<status>', 'pending, active, done or dropped')
    .option('--json', 'print one JSON document')
    .description('set the status of one milestone as the owner correction of the roadmap (its goal, order, dependencies and specification stay; the import mark is cleared, as for every edit; a status change is recorded as a milestone.status_changed event; a done or dropped milestone has no open question; no rule about the specification or the tasks is checked)')
    .action(async (project: string, milestoneId: string, status: string, o: { json?: boolean }) => {
      if (status !== 'pending' && status !== 'active' && status !== 'done' && status !== 'dropped') {
        io.err('error: status must be pending, active, done or dropped');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const ms = await b.ledger.milestones({ projectId: project });
          const m = ms.find((x) => x.id === milestoneId) ?? ms.find((x) => x.id === `${project}/${milestoneId}`);
          if (!m) {
            emit(io, o.json, { ok: false, reason: 'no-such-milestone', project, milestone: milestoneId }, () => io.err(`refused: no milestone ${milestoneId} in ${project}`));
            process.exitCode = 2;
            return;
          }
          if (m.status === status) {
            emit(io, o.json, { ok: true, id: m.id, unchanged: true }, () => io.out(`milestone ${m.id}: already ${status}`));
            return;
          }
          const r = await b.ledger.putMilestone({ commandId: newCommandId('mst'), actor: 'user', id: m.id, projectId: m.projectId, order: m.order, status, goal: m.goal, dependsOn: m.dependsOn });
          emit(io, o.json, r, () => {
            if (r.ok) io.out(`milestone ${m.id}: ${m.status} -> ${status}`);
            else io.err(`refused: ${r.reason}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  roadmapCmd
    .command('edit')
    .argument('<project>', 'the project id')
    .argument('<milestone>', 'a milestone id (the project prefix may be left out)')
    .option('--title <text>', 'the milestone title (one line, 1 to 200 characters)')
    .option('--goal <text>', 'the goal text')
    .option('--deliverable <text>', 'the deliverable text')
    .option('--success <text>', 'the definition of success')
    .option('--json', 'print one JSON document')
    .description('change the title or the texts of one milestone (owner); status, order, dependencies and the specification stay; the values read here are compared when written (web-edit.md)')
    .action(async (project: string, milestoneId: string, o: { title?: string; goal?: string; deliverable?: string; success?: string; json?: boolean }) => {
      const set: Record<string, string> = {};
      for (const k of ['title', 'goal', 'deliverable', 'success'] as const) if (o[k] !== undefined) set[k] = o[k] as string;
      if (Object.keys(set).length === 0) {
        io.err('error: give at least one of --title, --goal, --deliverable, --success');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const ms = await b.ledger.milestones({ projectId: project });
          const m = ms.find((x) => x.id === milestoneId) ?? ms.find((x) => x.id === `${project}/${milestoneId}`);
          if (!m) {
            emit(io, o.json, { ok: false, reason: 'no-such-milestone', project, milestone: milestoneId }, () => io.err(`refused: no milestone ${milestoneId} in ${project}`));
            process.exitCode = 2;
            return;
          }
          const expect = Object.fromEntries(Object.keys(set).map((k) => [k, milestoneTextOf(m.goal, k as 'title')]));
          const r = await b.ledger.editMilestone({ commandId: newCommandId('medit'), id: m.id, actor: 'user', expect, set });
          emit(io, o.json, r, () => (r.ok ? io.out(r.changed.length === 0 ? `milestone ${m.id}: unchanged` : `milestone ${m.id}: changed ${r.changed.join(', ')}`) : io.err(`refused: ${r.reason}`)));
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  const planCmd = roadmapCmd.command('plan').description('the plans of milestones: which questions about them are open, take one back, or take back a plan that code took (question-brief.md)');
  const planJson = (own: { json?: boolean }, cmd: Command): boolean => own.json === true || (cmd.optsWithGlobals() as { json?: boolean }).json === true;
  planCmd
    .command('list')
    .option('--json', 'print one JSON document')
    .description('the open questions about a plan, each with what the rule says now: take (nobody needs to be asked) or ask, and why; changes nothing')
    .action(async (own: { json?: boolean }, cmd: Command) => {
      const json = planJson(own, cmd);
      await withBackend(
        io,
        async (b) => {
          const rows = await b.ledger.planQuestions({});
          emit(io, json, rows, () => {
            if (rows.length === 0) io.out('no open question about a plan');
            for (const r of rows) io.out(`${r.milestoneId}  ${r.verdict}${r.why.length > 0 ? ` (${r.why.join(', ')})` : ''}${r.taken.length > 0 ? `  takes: ${r.taken.join(', ')}` : ''}\n  ${r.title}\n  question ${r.askId} since ${r.since}`);
          });
        },
        { quiet: true, json, readOnly: true },
      );
    });
  planCmd
    .command('withdraw')
    .argument('<askId>', 'the question id (kim roadmap plan list)')
    .requiredOption('--reason <text>', 'why nobody has to answer it (up to 400 characters)')
    .option('--json', 'print one JSON document')
    .description('take back an open question about a plan (owner or coordinator): it stays in the ledger as cancelled and code takes the plan; refused while the rule would ask it again')
    .action(async (askId: string, own: { reason: string; json?: boolean }, cmd: Command) => {
      const json = planJson(own, cmd);
      await withBackend(
        io,
        async (b) => {
          const r = await b.ledger.withdrawPlanQuestion({ commandId: newCommandId('pqw'), askId: askId.replace(/^ask:/, ''), by: 'user', reason: own.reason });
          emit(io, json, r, () => (r.ok ? io.out(`withdrew the question; the plan of ${r.milestoneId} is ${r.specState}`) : io.err(`refused: ${r.reason}${r.why ? ` (${r.why.join(', ')})` : ''}`)));
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json },
      );
    });
  planCmd
    .command('undo')
    .argument('<milestoneId>', 'the full milestone id, <project>/<name>')
    .requiredOption('--reason <text>', 'what is wrong with the plan; the next draft reads these words')
    .option('--json', 'print one JSON document')
    .description('take back a plan that code took (owner or coordinator): it is a draft again, and from then on it is asked for')
    .action(async (milestoneId: string, own: { reason: string; json?: boolean }, cmd: Command) => {
      const json = planJson(own, cmd);
      await withBackend(
        io,
        async (b) => {
          const r = await b.ledger.undoPlan({ commandId: newCommandId('pun'), milestoneId, by: 'user', reason: own.reason });
          emit(io, json, r, () => (r.ok ? io.out(`the plan of ${r.milestoneId} is a draft again`) : io.err(`refused: ${r.reason}`)));
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json },
      );
    });
  roadmapCmd
    .command('add-milestone')
    .argument('<project>', 'the project id')
    .argument('<id>', 'the new milestone id, <project>/<name> (for example P-x/M26)')
    .requiredOption('--title <text>', 'the title')
    .requiredOption('--goal <text>', 'the goal lines (a new line per item)')
    .requiredOption('--deliverable <text>', 'the deliverable lines (a new line per item)')
    .requiredOption('--success <text>', 'the success criteria lines (a new line per item)')
    .option('--after <milestone>', 'place it right after this milestone (later ones move down by one place); the default is the end')
    .option('--depends-on <ids...>', 'milestones of the project that must finish first')
    .option('--state <state>', 'pending or active (not --status: the roadmap list command owns that name)', 'pending')
    .option('--json', 'print one JSON document')
    .description('add a milestone to a project of the roadmap (owner correction; refused when the id exists with other content, and a repeat with the same content changes nothing)')
    .action(async (project: string, id: string, o: { title: string; goal: string; deliverable: string; success: string; after?: string; dependsOn?: string[]; state: string; json?: boolean }, cmd: { optsWithGlobals: () => { json?: boolean } }) => {
      // `--json` is also an option of `kim roadmap` itself, which takes it first: read it from the merged options.
      o.json = cmd.optsWithGlobals().json === true;
      if (o.state !== 'pending' && o.state !== 'active') {
        io.err('error: --state is pending or active');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          // One ledger call does it all in one transaction: the place, the move of the later milestones and the new row (two writers cannot take the same place).
          const dependsOn = (o.dependsOn ?? []).map((d) => (d.includes('/') ? d : `${project}/${d}`));
          const r = await b.ledger.insertMilestone({ commandId: newCommandId('mad'), actor: 'user', id, projectId: project, after: o.after ?? null, status: o.state as 'pending' | 'active', dependsOn, goal: { title: o.title, goal: o.goal, deliverable: o.deliverable, success: o.success } });
          emit(io, o.json, r, () => {
            if (!r.ok) io.err(`refused: ${r.reason}`);
            else if (r.unchanged) io.out(`milestone ${id}: already as given`);
            else io.out(`milestone ${id} added at place ${r.order} (${r.moved} later milestone(s) moved down one place)`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  // R5 (write-requests.md 4): the owner or a coordinator writes directly; the ledger keeps the applied request on the named task. The values read here are the `expect` of the write.
  const directWrite = async (o: { task: string; json?: boolean }, op: RequestOp, build: (b: Backend) => Promise<{ args: Record<string, unknown> } | { error: string }>): Promise<void> => {
    await withBackend(
      io,
      async (b) => {
        const built = await build(b);
        if ('error' in built) {
          emit(io, o.json, { ok: false, reason: built.error }, () => io.err(requestRefusedText(built.error)));
          process.exitCode = 2;
          return;
        }
        const taskId = await resolveTaskId(b, o.task);
        const r = await b.ledger.applyDirect({ commandId: newCommandId('rqd'), taskId, by: 'user', op, args: built.args });
        emit(io, o.json, r, () => (r.ok ? io.out(r.changed.length === 0 ? 'unchanged' : `changed ${r.changed.join(', ')} (request ${r.id} on #${taskId})`) : io.err(requestRefusedText(r.reason))));
        if (!r.ok) process.exitCode = 2;
      },
      { quiet: true, json: o.json ?? false },
    );
  };
  const roadmapMilestoneCmd = roadmapCmd.command('milestone').description('write a milestone through a request that is applied at once (owner or coordinator; needs --task)');
  roadmapMilestoneCmd
    .command('add')
    .argument('<project>', 'the project id')
    .argument('<id>', 'the new milestone id, <project>/<name>')
    .requiredOption('--task <taskId>', 'the task the write belongs to (123 or #123)')
    .requiredOption('--title <text>', 'the title')
    .requiredOption('--goal <text>', 'the goal lines')
    .requiredOption('--deliverable <text>', 'the deliverable lines')
    .requiredOption('--success <text>', 'the success criteria lines')
    .option('--depends-on <ids...>', 'milestones of the project that must finish first')
    .option('--json', 'print one JSON document')
    .description('add a milestone at the end of the project (pending)')
    .action(async (project: string, id: string, o: { task: string; title: string; goal: string; deliverable: string; success: string; dependsOn?: string[]; json?: boolean }) => {
      await directWrite(o, 'milestone.add', async () => ({ args: { projectId: project, id, title: o.title, goal: o.goal, deliverable: o.deliverable, success: o.success, dependsOn: o.dependsOn ?? [] } }));
    });
  roadmapMilestoneCmd
    .command('set')
    .argument('<project>', 'the project id')
    .argument('<id>', 'a milestone id (the project prefix may be left out)')
    .requiredOption('--task <taskId>', 'the task the write belongs to (123 or #123)')
    .option('--title <text>', 'the milestone title')
    .option('--goal <text>', 'the goal text')
    .option('--deliverable <text>', 'the deliverable text')
    .option('--success <text>', 'the definition of success')
    .option('--json', 'print one JSON document')
    .description('change the title or the texts of one milestone; the values read here are the expect of the write')
    .action(async (project: string, milestoneId: string, o: { task: string; title?: string; goal?: string; deliverable?: string; success?: string; json?: boolean }) => {
      const set: Record<string, string> = {};
      for (const k of ['title', 'goal', 'deliverable', 'success'] as const) if (o[k] !== undefined) set[k] = o[k] as string;
      if (Object.keys(set).length === 0) {
        io.err('error: give at least one of --title, --goal, --deliverable, --success');
        process.exitCode = 2;
        return;
      }
      await directWrite(o, 'milestone.set', async (b) => {
        const ms = await b.ledger.milestones({ projectId: project });
        const m = ms.find((x) => x.id === milestoneId) ?? ms.find((x) => x.id === `${project}/${milestoneId}`);
        if (!m) return { error: 'unknown' };
        return { args: { id: m.id, set, expect: Object.fromEntries(Object.keys(set).map((k) => [k, milestoneTextOf(m.goal, k as 'title')])) } };
      });
    });
  roadmapCmd
    .command('goal')
    .description('write the goal of a project through a request that is applied at once')
    .command('set')
    .argument('<project>', 'the project id')
    .requiredOption('--task <taskId>', 'the task the write belongs to (123 or #123)')
    .option('--title <text>', 'the project name')
    .option('--text <text>', 'the goal text of the project (empty removes it)')
    .option('--group <name>', 'the category, or none')
    .option('--add-tag <tag>', 'add a tag (repeatable; not --tag: the roadmap list owns that name)', (v: string, all: string[] = []) => [...all, v])
    .option('--remove-tag <tag>', 'remove a tag (repeatable)', (v: string, all: string[] = []) => [...all, v])
    .option('--rank <n>', 'the position among the roadmaps, or none')
    .option('--json', 'print one JSON document')
    .description('set the goal text, the name, the grouping, the tags or the rank of a project; the values read here are the expect of the write')
    .action(async (project: string, o: { task: string; title?: string; text?: string; group?: string; addTag?: string[]; removeTag?: string[]; rank?: string; json?: boolean }) => {
      const set: Record<string, unknown> = {};
      if (o.title !== undefined) set.title = o.title;
      if (o.text !== undefined) set.text = o.text;
      if (o.group !== undefined) set.group = o.group === 'none' ? null : o.group;
      if (o.addTag) set.addTags = o.addTag;
      if (o.removeTag) set.removeTags = o.removeTag;
      if (o.rank !== undefined) {
        if (o.rank !== 'none' && !/^-?\d{1,9}$/.test(o.rank.trim())) {
          io.err('error: --rank needs a whole number (or none)');
          process.exitCode = 2;
          return;
        }
        set.rank = o.rank === 'none' ? null : Number(o.rank.trim());
      }
      if (Object.keys(set).length === 0) {
        io.err('error: give at least one of --title, --text, --group, --add-tag, --remove-tag, --rank');
        process.exitCode = 2;
        return;
      }
      await directWrite(o, 'project.goal.set', async (b) => {
        const p = (await b.ledger.projects({ id: project }))[0];
        if (!p) return { error: 'unknown-project' };
        const cur = editableOfProject(p as never);
        const expect: Record<string, unknown> = {};
        for (const k of Object.keys(set)) expect[k === 'addTags' || k === 'removeTags' ? 'tags' : k] = k === 'addTags' || k === 'removeTags' ? tagsOfProject((p as { goal: unknown }).goal) : cur[k as 'title'];
        return { args: { id: project, set, expect } };
      });
    });
  roadmapCmd
    .command('show')
    .argument('<project>', 'the project id (kim roadmap lists them)')
    .description('one project: its goal and status; per milestone: goal, deliverable, success criteria, state and the count of linked tasks by state')
    .option('--json', 'print one JSON document')
    .action(async (project: string, own: { json?: boolean }, cmd: Command) => {
      // `kim roadmap show x --json`: the parent command (the list) also has --json and takes it; either place means the same
      const o = { json: own.json === true || (cmd.optsWithGlobals() as { json?: boolean }).json === true };
      await withBackend(
        io,
        async (b) => {
          const projects = await b.ledger.projects({ id: project });
          if (projects.length === 0) {
            emit(io, o.json, { ok: false, reason: 'no-such-project', project }, () => io.err(`error: no project ${project}`));
            process.exitCode = 1;
            return;
          }
          const [ms, ts] = await Promise.all([b.ledger.milestones({ projectId: project }), b.ledger.find({ states: [...TASK_STATES], project, order: 'updated_desc', limit: FIND_LIMIT })]);
          const rows = buildRoadmap(projects, new Map([[project, ms]]), new Map([[project, ts]]));
          emit(io, o.json, rows[0], () => {
            for (const line of roadmapLines(rows)) io.out(line);
          });
        },
        { quiet: true, json: o.json ?? false, readOnly: true },
      );
    });

  program
    .command('sessions')
    .description('the runs that are active now (read-only): which task, who works it, which provider and account, where it runs, when it started and its last sign of life')
    .option('--by <worker>', 'only this actor: kim (the dispatcher), elsewhere (every other actor), a kind (session:*, llm:*, person:*) or one actor (person:<name>, llm:<label>, session:<id>)')
    .option('--json', 'print one JSON document')
    .action(async (o: { json?: boolean; by?: string }) => {
      await withBackend(
        io,
        async (b) => {
          const runs = (await b.sessions.active({})).filter((x) => o.by === undefined || runMatchesBy(x, o.by));
          emit(io, o.json, runs.map((x) => ({ ...x, worker: workerOf(x), actor: actorOfRun(x) })), () => {
            if (runs.length === 0) io.out('no run is active');
            for (const r of runs) io.out(`${r.id}  ${r.taskId ? formatTaskId(r.taskId).padEnd(6) : '-'.padEnd(6)}  ${r.status.padEnd(10)}  ${r.provider}/${r.model}${r.account ? ` (${r.account})` : ''}  ${r.kind === 'external' ? workerText(r) : r.machine ? `on ${r.machine}${r.step ? ` [${r.step}]` : ''}` : 'local'}  started ${r.startedAt ?? r.reservedAt}  heartbeat ${r.heartbeatAt ?? '-'}${r.pendingCancel ? '  cancel pending' : ''}${r.linkState === 'unreachable' ? '  machine unreachable' : ''}`);
          });
        },
        { quiet: true, json: o.json ?? false, readOnly: true },
      );
    });

  // ---- owner reports (docs/architecture/reports.md): read only. Nothing is written and no "last report" time is kept. -----------------
  const mediaCmd = program.command('media').description('pictures and clips of tasks: attach, list, pin, delete and how full the store is');
  mediaCmd
    .command('attach <task> <file...>')
    .description('attach pictures or clips (.png, .jpg, .webp, .gif, .mp4, .webm, .mov) to a task; an old unpinned one is removed when the store is full')
    .option('--title <text>', 'the title (one file only; default: the file name)')
    .option('--by <skill>', 'what captured it (default: person)')
    .option('--json', 'print one JSON document')
    .action(async (taskId: string, files: string[], o: { title?: string; by?: string; json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          const r = await attachMedia(b, id, files, { title: o.title, capturedBy: o.by, commandId: newCommandId('media') });
          emit(io, o.json, r, () => {
            for (const a of r.attached) {
              if (a.result.ok) io.out(`attached ${a.file} to ${formatTaskId(id)}: ${a.result.title} [${a.result.artifactId}]`);
              else if (a.result.reason === 'duplicate') io.out(`attached ${a.file} to ${formatTaskId(id)} (already attached) [${a.result.artifactId}]`);
            }
            if (!r.ok) io.err(`refused: ${r.error}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  mediaCmd
    .command('list <task>')
    .description('the pictures and clips of a task, removed ones included')
    .option('--json', 'print one JSON document')
    .action(async (taskId: string, o: { json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          const rows = await listMedia(b, id);
          emit(io, o.json, rows, () => {
            if (rows.length === 0) io.out(`no media on ${formatTaskId(id)}`);
            for (const m of rows) io.out(`${m.artifactId}  ${m.state}${m.lost ? ' (lost)' : ''}${m.pinned ? ' pinned' : ''}  ${m.mime}  ${m.bytes} bytes  ${m.capturedBy}  ${m.registeredAt}  ${m.title}`);
          });
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  const mediaChange = async (json: boolean | undefined, done: string, act: (b: Backend, o: { commandId: string }) => Promise<{ ok: boolean; reason?: string }>): Promise<void> => {
    await withBackend(
      io,
      async (b) => {
        const r = await act(b, { commandId: newCommandId('media') });
        emit(io, json, r, () => (r.ok ? io.out(done) : io.err(`refused: ${mediaRefusalText(r as { reason: string })}`)));
        if (!r.ok) process.exitCode = 2;
      },
      { quiet: true, json: json ?? false },
    );
  };
  for (const [name, pinned, description] of [['pin', true, 'keep this one: the cap and age rules never remove it'], ['unpin', false, 'let the cap and age rules remove this one again']] as const) {
    mediaCmd
      .command(`${name} <artifact>`)
      .description(description)
      .option('--json', 'print one JSON document')
      .action(async (artifactId: string, o: { json?: boolean }) => mediaChange(o.json, `${name}ned ${artifactId}`, (b, c) => pinMedia(b, artifactId, pinned, c)));
  }
  mediaCmd
    .command('delete <artifact>')
    .description('delete the object from the store; the task keeps a row that says it was deleted')
    .option('--json', 'print one JSON document')
    .action(async (artifactId: string, o: { json?: boolean }) => mediaChange(o.json, `deleted ${artifactId}`, (b, c) => deleteMedia(b, artifactId, c)));
  mediaCmd
    .command('usage')
    .description('how full the media store is, its five largest objects and how much could be removed')
    .option('--json', 'print one JSON document')
    .action(async (o: { json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const r = await mediaUsage(b);
          emit(io, o.json, r, () => {
            const u = r.usage;
            if (!u) return io.err(`refused: ${mediaRefusalText({ reason: 'store-unavailable', object: r.problem ?? undefined })}`);
            io.out(`used ${u.usedBytes} of ${u.capBytes} bytes, free ${u.freeBytes}, can be removed ${u.evictableBytes}`);
            if (!u.storeReachable) io.out('the store does not answer: the figures are what the ledger holds');
            if (u.outsideBytes > 0) io.out(`${u.outsideBytes} bytes in the store are not registered by KimBiseo`);
            for (const l of u.largest.slice(0, 5)) io.out(`  ${l.artifactId}  ${l.bytes} bytes  task ${l.taskId}  ${l.title}`);
          });
          if (!r.usage) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  program
    .command('overview')
    .description('one page: what the owner decides, the active roadmaps with their current step, and who uses which machine (read-only)')
    .option('--company', 'only company work: the roadmap groups that overview.json of the config folder names')
    .option('--json', 'print one JSON document (schema kim.overview/1)')
    .option('--tag <tag>', 'show only roadmaps with this tag')
    .option('--show-tags', 'show roadmap tags in text output')
    .addOption(new Option('--sort <order>', 'roadmap order').choices(OverviewSort.options))
    .action(async (o: { company?: boolean; json?: boolean; tag?: string; showTags?: boolean; sort?: OverviewSort }) => {
      const done = await withBackend(
        io,
        async (b) => {
          const now = new Date();
          const settings = readOverviewSettings(loadConfig({ home: b.home }).configDir, (error) => io.err(`warning: overview.json could not be read: ${error}`));
          const doc = await overviewDocument({ ledger: b.ledger, resources: b.resources }, { at: now.toISOString(), company: o.company === true, tag: o.tag, sort: o.sort, settings });
          emit(io, o.json, doc, () => {
            for (const l of renderOneView(doc, localTime(now.getTime()), o.showTags)) io.out(l);
          });
          process.exitCode = reportExitCode(doc);
          return true;
        },
        { quiet: true, json: o.json ?? false, readOnly: true },
      );
      if (done === undefined) process.exitCode = 1;
    });

  const reportCmd = program.command('report').description('reports: where the roadmaps stand (progress), what happened while away (away), and documents attached to a task (attach, list)');
  type ReportOpts = { json?: boolean; http?: string; limit?: string; projects?: string; since?: string };
  const runReport = async (kind: 'progress' | 'away', o: ReportOpts): Promise<void> => {
    const count = (text: string | undefined, name: string): number | undefined | null => {
      if (text === undefined) return undefined;
      if (/^[1-9]\d{0,3}$/.test(text)) return Number(text);
      io.err(`error: ${name} must be a whole number from 1 to 9999`);
      return null;
    };
    const limit = count(o.limit, '--limit');
    const projects = count(o.projects, '--projects');
    if (limit === null || projects === null) {
      process.exitCode = 1;
      return;
    }
    const now = new Date();
    const at = now.toISOString();
    let since: string | null = null;
    if (o.since !== undefined) {
      const p = parseReportSince(o.since, now);
      if (typeof p !== 'string') {
        io.err(`error: ${p.error}`);
        process.exitCode = 1;
        return;
      }
      since = p;
    }
    const run = async (src: ReportSource): Promise<void> => {
      let doc: { partial: boolean };
      let lines: string[];
      if (kind === 'progress') {
        const d = await progressDocument(src, { at, ...(limit ? { limit } : {}), ...(projects ? { projects } : {}) });
        doc = d;
        lines = renderProgress(d);
      } else {
        const d = await awayDocument(src, { at, since, ...(limit ? { limit } : {}) });
        doc = d;
        lines = renderAway(d);
      }
      emit(io, o.json, doc, () => {
        for (const l of lines) io.out(l);
      });
      process.exitCode = reportExitCode(doc);
    };
    if (o.http) {
      try {
        const token = process.env.KIM_HTTP_TOKEN ?? '';
        if (token === '') throw new Error('--http needs the owner token in KIM_HTTP_TOKEN');
        const src = sourceFromHttp(o.http, token);
        // One probe first: a refused connection or a non-2xx answer (401 included) is a failure of the command, not a partial report.
        await src.ledger.projects({});
        await run(src);
      } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        process.exitCode = 1;
      }
      return;
    }
    const done = await withBackend(
      io,
      async (b) => {
        // The health report is measured by a running server only; without one the report says so and stays complete.
        let health: ReportSource['health'];
        let closeProbe: () => Promise<void> = async () => {};
        if (b.mode === 'server') {
          try {
            const probe = await probeServer({ home: b.home });
            if (probe.state === 'up') {
              health = client(healthContract, probe.remote);
              closeProbe = () => probe.remote.close();
            }
          } catch {
            // No health report: the away report names it in a warning.
          }
        }
        try {
          await run(sourceFromBackend(b, health));
          return true;
        } catch (e) {
          io.err(`error: ${(e as Error).message}`);
          process.exitCode = 1;
          return false;
        } finally {
          await closeProbe();
        }
      },
      { quiet: true, json: o.json ?? false, readOnly: true },
    );
    // A backend that could not be opened is a failure of the report: exit code 1, whatever the open step used.
    if (done === undefined) process.exitCode = 1;
  };
  reportCmd
    .command('progress')
    .description('where each roadmap stands, what waits on the owner and what each machine is doing')
    .option('--json', 'print one JSON document (schema kim.report.progress/2)')
    .option('--http <url>', 'read through the web entrance (http://<address>:<port>) with KIM_HTTP_TOKEN')
    .option('--limit <n>', 'rows shown per list (default 2 for the lists of a project, 5 for the others)')
    .option('--projects <n>', 'projects shown (default 5)')
    .action(async (o: ReportOpts) => runReport('progress', o));
  reportCmd
    .command('away')
    .description('what happened since the owner last wrote: decisions, finished work, new questions, what runs, stalls, waits, machines and problems')
    .option('--since <time>', 'start of the window: an ISO time, a date, or a local time of day (7, 07:30); default: the last input of the owner')
    .option('--json', 'print one JSON document (schema kim.report.away/1)')
    .option('--http <url>', 'read through the web entrance (http://<address>:<port>) with KIM_HTTP_TOKEN')
    .option('--limit <n>', 'rows shown per list (default 5)')
    .action(async (o: ReportOpts) => runReport('away', o));
  reportCmd
    .command('words')
    .description('what the owner said since a time, over every task: their own comments and the words a coordinator recorded as theirs, newest first')
    .requiredOption('--since <time>', 'an ISO time')
    .option('--json', 'print one JSON document')
    .action(async (o: { since: string; json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const r = await b.ledger.ownerWords({ since: o.since, limit: 2000 });
          emit(io, o.json, r, () => {
            for (const e of r.entries) for (const w of e.words) io.out(`${e.at}  ${formatTaskId(e.taskId)}  ${w}`);
            if (r.cut > 0) io.out(`${r.cut} older entries did not fit`);
          });
        },
        { quiet: true, serverOnly: true, json: o.json ?? false },
      );
    });
  // Documents attached to a task (reports.md, section 7): the one write of this group, and it only adds a file and an artifact; no task state changes.
  reportCmd
    .command('attach <task> <file...>')
    .description('attach documents (.md, .txt, .html) to a task as reports; the task page opens them. Limits: 500000 bytes, 5000000 for an html report. An html report shows its pictures only when they are embedded in it (<img src="data:image/png;base64,...">); a file path or web address is not loaded')
    .option('--title <text>', 'the title of the report (one file only; default: its first heading or line)')
    .option('--json', 'print one JSON document')
    .action(async (taskId: string, files: string[], o: { title?: string; json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          const r = await attachFiles(b, id, files, { title: o.title, by: callerName(), commandId: newCommandId('report') });
          emit(io, o.json, r, () => {
            for (const a of r.attached) if (a.result.ok) io.out(`attached ${a.file} to ${formatTaskId(id)}${a.result.duplicate ? ' (already attached)' : ''}: ${a.result.title} [${a.result.artifactId}]`);
            if (!r.ok) io.err(`refused: ${r.error}`);
          });
          if (!r.ok) process.exitCode = 2;
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  reportCmd
    .command('list <task>')
    .description('the reports attached to a task, with the artifact id that the task page opens')
    .option('--json', 'print one JSON document')
    .action(async (taskId: string, o: { json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(b, taskId);
          const rows = reportSlots(await b.ledger.artifactsList({ taskId: id, kind: 'report', limit: 1000 })).flatMap((s) => [s.current, ...s.earlier].map((a) => ({ a, current: a === s.current }))).map(({ a, current }) => ({ current, artifactId: a.id, path: a.path, title: String((a.meta as { title?: unknown }).title ?? ''), format: (a.meta as { format?: unknown }).format ?? null, registeredAt: a.registeredAt, openable: /^report:[A-Za-z0-9_-]+\//.test(a.path) }));
          emit(io, o.json, rows, () => {
            if (rows.length === 0) io.out(`no reports on ${formatTaskId(id)}`);
            for (const r of rows) io.out(`${r.artifactId}  ${r.registeredAt}  ${r.title || r.path}${r.current ? '' : '  (earlier version)'}${r.openable ? '' : '  (not an attached file)'}`);
          });
        },
        { quiet: true, json: o.json ?? false, readOnly: true },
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
          const taskFilter = o.task === undefined ? undefined : await resolveTaskId(b, o.task);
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
                if (taskFilter !== undefined && e.taskId !== taskFilter) continue;
                io.out(o.json ? JSON.stringify(e) : `#${e.seq}  ${e.at}  ${e.type}  task=${formatTaskId(e.taskId)}  by ${e.actor}`);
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
          const events = await traceEvents(b, { ...(o.task ? { taskId: await resolveTaskId(b, o.task) } : {}), ...(o.run ? { runId: o.run } : {}) });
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

  /** The one hand-over path of `kim import issue` and its alias `kim take`: the same `tracker.assign` request, the same intent row and link. */
  async function handOver(io: Io, o: { tracker: string | undefined; externalId: string; json: boolean | undefined; verb: string; refusal: string }): Promise<void> {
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
        const r = await b.tracker.assign({ commandId, tracker: tracker.id, externalId: o.externalId, via: `cli:${commandId}` });
        emit(io, o.json, { ...r, tracker: tracker.id, externalId: o.externalId, commandId }, () => {
          if (r.ok) io.out(`${o.verb} ${o.externalId} from ${tracker.id} as task ${formatTaskId(r.taskId)}`);
          else io.err(`${o.refusal}: ${r.reason}`);
        });
        if (!r.ok) process.exitCode = 1;
        else if (b.mode === 'local' && !o.json) io.err('note: no server is running, so the task waits; "kim run" works on it');
      },
      { quiet: true, json: o.json ?? false },
    );
  }

  /** `<tracker>:<id>`: the tracker is everything before the first colon, the issue id everything after it. */
  function parseIssueRef(ref: string): { tracker: string; externalId: string } | null {
    const i = ref.indexOf(':');
    if (i <= 0 || i === ref.length - 1) return null;
    return { tracker: ref.slice(0, i), externalId: ref.slice(i + 1) };
  }

  const importCmd = program.command('import').description('import tasks with their history, or hand over an outside issue');

  importCmd
    .command('issue')
    .argument('<ref>', 'the issue as <tracker>:<id>')
    .description('hand an external issue over to KimBiseo: link it and create a task that runs here (replaces "kim take")')
    .option('--json', 'print one JSON document')
    .action(async (ref: string, o: { json?: boolean }) => {
      const parsed = parseIssueRef(ref);
      if (!parsed) {
        emit(io, o.json, { ok: false, reason: 'bad-reference' }, () => io.err(`error: "${ref}" is not <tracker>:<id>, for example fake-tracker:EXT-1`));
        process.exitCode = 1;
        return;
      }
      await handOver(io, { tracker: parsed.tracker, externalId: parsed.externalId, json: o.json, verb: 'imported', refusal: 'import refused' });
    });

  // The old name stays as a hidden alias; the hint goes to stderr so --json output is unchanged.
  program
    .command('take', { hidden: true })
    .argument('<externalId>', 'the issue in the external tracker')
    .description('alias of "kim import issue"')
    .option('--tracker <id>', 'the tracker plugin (needed only when several are loaded)')
    .option('--json', 'print one JSON document')
    .action(async (externalId: string, o: { tracker?: string; json?: boolean }) => {
      io.err('hint: "kim take" is now "kim import issue <tracker>:<id>"');
      await handOver(io, { tracker: o.tracker, externalId, json: o.json, verb: 'took', refusal: 'take refused' });
    });

  // A task file or a folder of them. Everything is checked before anything is written; --dry-run stops after the checks.
  const runImport = async (files: string[], o: { dryRun?: boolean; json?: boolean; resume?: boolean; folder?: string }): Promise<void> => {
    const prepared: PreparedFile[] = [];
    const problems: FileProblem[] = [];
    for (const f of files) {
      const r = prepareFile(f);
      if (r.ok) prepared.push(r.value);
      else problems.push(...r.problems);
    }
    const refused = new Set(problems.map((p) => p.file)).size;
    const line = (p: FileProblem): string => `refused ${p.file}${p.field ? `: ${p.field}` : ''}: ${p.message}`;
    if (o.dryRun) {
      const ok = prepared.map(dryRunFile);
      const unmapped = problems.filter(isUnmapped);
      const totals = { files: files.length, valid: ok.length, refused, thread: ok.reduce((n, x) => n + x.thread, 0), reports: ok.reduce((n, x) => n + x.reports, 0), bytes: ok.reduce((n, x) => n + x.bytes, 0) };
      const warnings = prepared.flatMap((p) => p.warnings);
      emit(io, o.json, { ok: problems.length === 0, dryRun: true, totals, files: ok, problems, unmapped, warnings }, () => {
        for (const w of warnings) io.err(`warning ${w.file}: ${w.field}: ${w.message}`);
        for (const x of ok) io.out(`would import ${x.file}: ${x.source}:${x.sourceId} state ${x.state}, ${x.thread} thread entries, ${x.reports} report files (${x.bytes} bytes)`);
        for (const p of problems) io.err(line(p));
        if (unmapped.length > 0) io.out(`unmapped fields (not imported; the file is refused): ${unmapped.map((p) => `${p.file}${p.field ? `: ${p.field}` : ''}`).join(', ')}`);
        io.out(`dry run: ${totals.valid} of ${totals.files} files would import, ${totals.thread} thread entries, ${totals.reports} report files; nothing was written`);
      });
      if (problems.length > 0) process.exitCode = 1;
      return;
    }
    if (problems.length > 0) {
      emit(io, o.json, { ok: false, dryRun: false, imported: 0, problems }, () => {
        for (const p of problems) io.err(line(p));
        io.err(`nothing was imported: ${refused} of ${files.length} files have problems`);
      });
      process.exitCode = 1;
      return;
    }
    await withBackend(
      io,
      async (b) => {
        const results: ImportOutcome[] = [];
        if (!o.json) for (const w of prepared.flatMap((p) => p.warnings)) io.err(`warning ${w.file}: ${w.field}: ${w.message}`);
        // The only refusal the ledger can give that the file checks cannot see is a project that does not exist here (title, times and
        // their order are already checked by the schema). Ask for it before anything is written, so a batch is all or nothing.
        const known = new Set((await b.ledger.projects({})).map((x) => x.id));
        const missing = prepared.filter((p) => p.task.project !== null && !known.has(p.task.project));
        if (missing.length > 0) {
          const problems = missing.map((p) => ({ file: p.file, field: 'project', message: `no such project here: ${p.task.project}` }));
          emit(io, o.json, { ok: false, dryRun: false, imported: 0, problems }, () => {
            for (const x of problems) io.err(line(x));
            io.err(`nothing was imported: ${missing.length} of ${files.length} files name a project that does not exist (kim import projects <projects file> creates them)`);
          });
          process.exitCode = 1;
          return;
        }
        let skipped: string[] = [];
        if (o.folder !== undefined) {
          // `import dir`: the progress is kept so that `--resume` skips the files that were finished (a cache; the ledger holds the truth).
          const batch = await importBatch(b, prepared, { folder: o.folder, resume: o.resume ?? false, newCommandId });
          results.push(...batch.results);
          skipped = batch.skipped;
        } else {
          for (const p of prepared) {
            const r = await importPrepared(b, p, newCommandId);
            results.push(r);
            if (!r.ok) break;
          }
        }
        const failed = results.some((r) => !r.ok);
        emit(io, o.json, { ok: !failed, dryRun: false, imported: results.filter((r) => r.ok).length, skipped: skipped.length, results, warnings: prepared.flatMap((p) => p.warnings) }, () => {
          if (skipped.length > 0) io.out(`resumed: ${skipped.length} file(s) were already imported and were skipped`);
          for (const r of results) {
            if (r.ok) io.out(`imported ${r.file}: task ${r.taskId ? formatTaskId(r.taskId) : '-'} ${r.created ? 'created' : 'known'}, state ${r.state}${r.stateApplied ? ' (moved)' : ''}, +${r.threadAdded} thread entries, +${r.artifactsAdded} artifacts`);
            else io.err(`import refused ${r.file}: ${r.reason}`);
          }
          if (failed) io.err('the import stopped at the first refusal; running it again is safe (a task already imported only gets what is new)');
        });
        if (failed) process.exitCode = 1;
      },
      { quiet: true, json: o.json ?? false },
    );
  };

  importCmd
    .command('task')
    .argument('<file>', 'a portable task file (JSON)')
    .description('import one task file with its thread and report files')
    .option('--dry-run', 'check the file and print counts and unmapped fields; write nothing')
    .option('--json', 'print one JSON document')
    .action(async (file: string, o: { dryRun?: boolean; json?: boolean }) => runImport([file], o));

  importCmd
    .command('dir')
    .argument('<folder>', 'a folder with portable task files (*.json, not searched recursively)')
    .description('import every task file of a folder')
    .option('--dry-run', 'check the files and print counts and unmapped fields; write nothing')
    .option('--resume', 'skip the files that an earlier run of this folder already imported (their content is unchanged)')
    .option('--select', 'import every open task and only the finished tasks that have history value (see "kim import select")')
    .option('--exceptions <file>', 'with --select: the force-include and force-exclude list')
    .option('--references <file>', 'with --select: the legacy ids that milestones refer to')
    .option('--json', 'print one JSON document')
    .action(async (folder: string, o: { dryRun?: boolean; json?: boolean; resume?: boolean; select?: boolean; exceptions?: string; references?: string }) => {
      const l = listTaskFiles(folder);
      if ('error' in l) {
        emit(io, o.json, { ok: false, reason: l.error }, () => io.err(`error: ${l.error}`));
        process.exitCode = 1;
        return;
      }
      // The ledger is asked once which finished tasks it already knows: such a task is imported again whatever the selection says.
      const kept = o.select ? await withBackend(io, (b) => selectedFiles(io, b, l.files, o), { quiet: true, json: o.json ?? false }) : await selectedFiles(io, undefined, l.files, o);
      if (kept === undefined) return;
      if (typeof kept === 'string') {
        emit(io, o.json, { ok: false, reason: kept }, () => io.err(`error: ${kept}`));
        process.exitCode = 1;
        return;
      }
      await runImport(kept, { ...o, folder });
    });

  importCmd
    .command('select')
    .argument('<folder>', 'a folder with portable task files')
    .description('dry run of the selection: list every task with import or skip and the reason, with counts; writes nothing')
    .option('--exceptions <file>', 'the force-include and force-exclude list (the one place a task is marked by hand)')
    .option('--references <file>', 'the legacy ids that milestones refer to')
    .option('--json', 'print one JSON document')
    .action(async (folder: string, o: { exceptions?: string; references?: string; json?: boolean }) => {
      const l = listTaskFiles(folder);
      const opts = loadSelectOptions(o);
      if ('error' in l || !opts.ok) {
        const reason = 'error' in l ? l.error : (opts as { error: string }).error;
        emit(io, o.json, { ok: false, reason }, () => io.err(`error: ${reason}`));
        process.exitCode = 1;
        return;
      }
      const items = readItems(l.files);
      // Read only: the ledger is asked which finished tasks it already knows (they are imported again whatever the selection says).
      const sel = await withBackend(io, async (b) => selectFinished(items, opts.exceptions, opts.references, await importedKeys(b, items)), { quiet: true, json: o.json ?? false });
      if (sel === undefined) return;
      const unread = l.files.length - sel.decisions.length;
      emit(io, o.json, { ok: true, dryRun: true, unread, ...sel }, () => {
        for (const w of sel.warnings) io.err(`warning: ${w}`);
        for (const d of sel.decisions) io.out(`${d.decision === 'import' ? 'import' : 'skip  '} ${d.file}: ${d.source}:${d.sourceId} ${d.group} (${d.reason}) "${d.title}"`);
        io.out(`${sel.counts.files} files: ${sel.counts.open} open (always imported), ${sel.counts.finished} finished; ${sel.counts.import} would be imported, ${sel.counts.skip} skipped`);
        io.out(`by reason: ${Object.entries(sel.counts.byReason).sort().map(([r, n]) => `${r} ${n}`).join(', ')}`);
        if (unread > 0) io.out(`${unread} file(s) did not pass the schema and are not listed (kim import dir --dry-run names them)`);
        io.out('nothing was written');
      });
    });

  importCmd
    .command('verify')
    .argument('<folder>', 'the folder of portable task files that was imported')
    .description('compare every task file of a folder with what was stored: open tasks in full, finished tasks on the reduced mapping; prints a spot-check list')
    .option('--sample <n>', 'how many tasks of each group (open, finished) the spot-check list names', '5')
    .option('--seed <text>', 'seed of the random spot-check sample (the same seed gives the same list); default: random, printed')
    .option('--select', 'verify only the open tasks and the finished tasks that the selection keeps (as in "kim import dir --select")')
    .option('--exceptions <file>', 'with --select: the force-include and force-exclude list')
    .option('--references <file>', 'with --select: the legacy ids that milestones refer to')
    .option('--json', 'print one JSON document')
    .action(async (folder: string, o: { sample: string; seed?: string; json?: boolean; select?: boolean; exceptions?: string; references?: string }) => {
      const l = listTaskFiles(folder);
      if ('error' in l) {
        emit(io, o.json, { ok: false, reason: l.error }, () => io.err(`error: ${l.error}`));
        process.exitCode = 1;
        return;
      }
      const sample = Math.max(0, Number.parseInt(o.sample, 10) || 0);
      const seed = o.seed ?? Math.random().toString(36).slice(2, 10);
      await withBackend(
        io,
        async (b) => {
          const kept = await selectedFiles(io, b, l.files, o);
          if (typeof kept === 'string') {
            emit(io, o.json, { ok: false, reason: kept }, () => io.err(`error: ${kept}`));
            process.exitCode = 1;
            return;
          }
          const r = await verifyFiles(b, kept, { sample, seed });
          emit(io, o.json, r, () => {
            for (const x of r.results) for (const d of x.differences) io.err(`difference ${x.file}${x.taskId ? ` (task ${formatTaskId(x.taskId)})` : ''}: ${d.code}${d.ref ? ` ${d.ref}` : ''}`);
            io.out(`verified ${r.totals.files} files (${r.totals.open} open, ${r.totals.history} finished): ${r.totals.withDifferences} with differences, ${r.totals.differences} differences in all`);
            const line = (s: { file: string; taskId: string | null; title: string }): string => `  ${s.file} -> task ${s.taskId ? formatTaskId(s.taskId) : '-'} "${s.title}"`;
            io.out(`spot-check list (seed ${r.spotCheck.seed}); open tasks:`);
            for (const s of r.spotCheck.open) io.out(line(s));
            io.out('finished tasks:');
            for (const s of r.spotCheck.history) io.out(line(s));
          });
          if (!r.ok) process.exitCode = 1;
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  importCmd
    .command('projects')
    .argument('<file>', 'the projects file the adapter wrote (schema kimbiseo.import-projects, version 1), usually meta/projects.json of the export folder')
    .description('create the projects that the task files name and this ledger lacks; run it before "kim import dir". A project that exists is never changed')
    .option('--tasks <folder>', 'also check that every project the task files of this folder name is in the file or already here; a gap refuses the whole run')
    .option('--dry-run', 'print what would be created; write nothing')
    .option('--json', 'print one JSON document')
    .action(async (file: string, o: { tasks?: string; dryRun?: boolean; json?: boolean }) => {
      let parsed: ReturnType<typeof parseProjectsFile>;
      try {
        parsed = parseProjectsFile(JSON.parse(readFileSync(file, 'utf8')));
      } catch (e) {
        parsed = { ok: false, error: `cannot read ${file}: ${(e as Error).message}` };
      }
      if (!parsed.ok) {
        const reason = parsed.error;
        emit(io, o.json, { ok: false, reason }, () => io.err(`refused ${file}: ${reason}`));
        process.exitCode = 1;
        return;
      }
      const projects = parsed.projects;
      let taskProjects: (string | null)[] = [];
      if (o.tasks !== undefined) {
        const l = listTaskFiles(o.tasks);
        if ('error' in l) {
          const reason = l.error;
          emit(io, o.json, { ok: false, reason }, () => io.err(`error: ${reason}`));
          process.exitCode = 1;
          return;
        }
        taskProjects = readItems(l.files).map((x) => x.task.project ?? null);
      }
      await withBackend(
        io,
        async (b) => {
          const here = await b.ledger.projects({});
          const missing = missingProjects(taskProjects, projects.map((p) => p.id), here.map((p) => p.id));
          if (missing.length > 0) {
            // Checked before any write: a gap found here would otherwise first show as a refusal of `import dir`.
            emit(io, o.json, { ok: false, reason: 'missing-projects', missing }, () => {
              io.err(`refused ${file}: the task files name project(s) that are neither in the file nor here: ${missing.join(', ')}`);
              io.err('nothing was written');
            });
            process.exitCode = 1;
            return;
          }
          const plan = planProjects(projects, here);
          const refused: { id: string; reason: string }[] = [];
          if (!o.dryRun) {
            for (const x of plan) {
              if (x.action !== 'create') continue;
              // The command id is the project id: a second run of the same file replays instead of writing again.
              const r = await b.ledger.putProject({ commandId: `import-projects:${x.id}`, id: x.id, title: x.title, status: x.status, goal: {}, settings: {} });
              if (!r.ok) refused.push({ id: x.id, reason: r.reason });
            }
          }
          const counts = countPlan(plan);
          if (refused.length > 0) process.exitCode = 1;
          emit(io, o.json, { ok: refused.length === 0, dryRun: o.dryRun ?? false, counts, plan, refused, missing }, () => {
            for (const x of plan) {
              if (x.action === 'create') io.out(`${o.dryRun ? 'would create' : 'created'} ${x.id} (${x.status}) "${x.title}"`);
              if (x.action === 'differs') io.err(`warning ${x.id}: exists here as ${x.here.status} "${x.here.title}", the file says ${x.file.status} "${x.file.title}"; left as it is`);
            }
            for (const x of refused) io.err(`refused ${x.id}: ${x.reason}`);
            io.out(`${projects.length} projects in the file: ${counts.create} ${o.dryRun ? 'would be created' : 'created'}, ${counts.unchanged} already here, ${counts.differs} differ (left as they are)${o.dryRun ? '; nothing was written' : ''}`);
          });
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  importCmd
    .command('roadmap')
    .argument('[file]', 'the roadmap export (format song-roadmap-export/1): projects, milestones and report pointers; not used with --release')
    .description('write the projects, milestones and report pointers of the frozen roadmap into the ledger; running it again changes nothing')
    .option('--task-map <file>', 'JSON { "<legacy task id>": { "taskId": <number> } }: the task a task-level report belongs to')
    .option('--allow-unresolved', 'skip the reports whose task the task map does not give (they are listed); without it such a file is refused')
    .option('--map-out <file>', 'write the table of legacy id -> KimBiseo id (projects, milestones, tasks, reports) to this JSON file')
    .option('--release <projectIds...>', 'instead of importing: clear the import mark of every milestone of these projects, so that specification drafting (J4) may start for them')
    .option('--dry-run', 'check the file and print what would change; write nothing')
    .option('--json', 'print one JSON document (with the id table)')
    .action(async (fileArg: string | undefined, o: { taskMap?: string; allowUnresolved?: boolean; mapOut?: string; release?: string[]; dryRun?: boolean; json?: boolean }) => {
      const refuse = (reason: string, problems: string[]): void => {
        emit(io, o.json, { ok: false, reason, problems }, () => {
          io.err(`refused ${file}: ${reason}`);
          for (const p of problems.slice(0, 20)) io.err(`  ${p}`);
          if (problems.length > 20) io.err(`  ... and ${problems.length - 20} more`);
          io.err('nothing was written');
        });
        process.exitCode = 1;
      };
      if (o.release !== undefined) {
        const ids = o.release;
        await withBackend(
          io,
          async (b) => {
            const r = await releaseProjects(b.ledger, ids, `import-roadmap:release:${[...new Set(ids)].sort().join(',')}:${Date.now().toString(36)}`);
            if (!r.ok || r.unknown.length > 0) process.exitCode = 1;
            emit(io, o.json, r, () => {
              if (!r.ok) {
                io.err(`refused: ${r.reason}`);
                return;
              }
              io.out(`released ${r.released} milestone(s) of ${ids.length - r.unknown.length} project(s)`);
              if (r.unknown.length > 0) io.err(`unknown project(s), nothing released for them: ${r.unknown.join(', ')}`);
            });
          },
          { quiet: true, json: o.json ?? false },
        );
        return;
      }
      if (fileArg === undefined) {
        process.exitCode = 1;
        io.err('error: a roadmap file is needed (or --release <projectId...>)');
        return;
      }
      const file = fileArg;
      let doc: unknown;
      try {
        doc = JSON.parse(readFileSync(file, 'utf8'));
      } catch (e) {
        refuse('the file cannot be read', [(e as Error).message]);
        return;
      }
      const parsed = parseRoadmap(doc);
      if (!parsed.ok) {
        refuse('the file is not a valid roadmap export', parsed.problems);
        return;
      }
      let taskMap = new Map<string, { taskId: number }>();
      if (o.taskMap !== undefined) {
        let mapDoc: unknown;
        try {
          mapDoc = JSON.parse(readFileSync(o.taskMap, 'utf8'));
        } catch (e) {
          refuse('the task map cannot be read', [(e as Error).message]);
          return;
        }
        const m = parseTaskMap(mapDoc);
        if (!m.ok) {
          refuse('the task map is not valid', m.problems);
          return;
        }
        taskMap = m.value;
      }
      await withBackend(
        io,
        async (b) => {
          const r = await runRoadmapImport(b.ledger, parsed.value, { dryRun: o.dryRun ?? false, taskMap, allowUnresolved: o.allowUnresolved ?? false });
          if (r.outcome === 'refused' || r.failed.length > 0) process.exitCode = 1;
          if (o.mapOut !== undefined) writeFileSync(o.mapOut, JSON.stringify(r.idMap, null, 2) + '\n');
          emit(io, o.json, { ok: r.outcome !== 'refused' && r.failed.length === 0, ...r }, () => {
            for (const l of renderResult(r, { dryRun: o.dryRun ?? false })) io.out(l);
            if (o.mapOut !== undefined) io.out(`id table written to ${o.mapOut}`);
          });
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  importCmd
    .command('grants')
    .argument('<file>', 'a portable grants file (JSON, schemaVersion 1) that the private adapter wrote')
    .description('write the grants and the queue of an earlier system as leases and waiting requests; a request id that exists is left as it is')
    .option('--dry-run', 'check the file against this home and print what would happen; write nothing')
    .option('--json', 'print one JSON document')
    .action(async (file: string, o: { dryRun?: boolean; json?: boolean }) => {
      let parsed;
      try {
        parsed = PortableGrantsV1.safeParse(JSON.parse(readFileSync(file, 'utf8')));
      } catch (e) {
        emit(io, o.json, { ok: false, reason: 'unreadable' }, () => io.err(`error: cannot read ${file}: ${(e as Error).message}`));
        process.exitCode = 1;
        return;
      }
      if (!parsed.success) {
        const problems = parsed.error.issues.map((i) => ({ field: i.path.join('.'), message: i.message }));
        emit(io, o.json, { ok: false, problems }, () => {
          for (const p of problems) io.err(`refused ${file}: ${p.field}: ${p.message}`);
        });
        process.exitCode = 1;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const r = await b.resources.importGrants({ commandId: `import-grants:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`, dryRun: o.dryRun ?? false, entries: parsed.data.entries });
          if (r.refused.length > 0) process.exitCode = 1;
          emit(io, o.json, { ok: r.refused.length === 0, ...r }, () => {
            io.out(`${r.dryRun ? 'dry run: would import' : 'imported'} ${r.imported.held} held and ${r.imported.waiting} waiting request(s); ${r.alreadyImported.length} already here${r.dryRun ? '; nothing was written' : ''}`);
            for (const x of r.refused) io.err(`refused ${x.requestKey}: ${x.reason}`);
            if (r.orderDiffers.length > 0) io.out(`queue order differs from the old order (priority first, then request time): ${r.orderDiffers.join(', ')}`);
          });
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

  program
    .command('fire')
    .argument('<id>', 'task number (123 or #123)')
    .argument('<route>', 'the id of a manual route of the active workflow definition')
    .description('take a manual step of the workflow definition: it keeps the status and sets the properties the route requires')
    .option('--set <name=value...>', 'a value the route requires (repeat for several)')
    .option('--json', 'print one JSON document')
    .action(async (given: string, route: string, o: { set?: string[]; json?: boolean }) => {
      const values: Record<string, string | number> = {};
      for (const kv of o.set ?? []) {
        const i = kv.indexOf('=');
        if (i < 1) {
          io.err(`error: --set wants name=value, got ${kv}`);
          process.exitCode = 2;
          return;
        }
        // The ledger reads the value by the declared type of the property (a number property takes a numeric string).
        values[kv.slice(0, i)] = kv.slice(i + 1);
      }
      await withBackend(
        io,
        async (b) => {
          const id = await resolveTaskId(null, given);
          const task = await b.ledger.get({ id });
          if (!task) {
            emit(io, o.json, { ok: false, reason: 'no-such-task' }, () => io.err(`no such task: ${formatTaskId(id)}`));
            process.exitCode = 1;
            return;
          }
          const r = await b.ledger.fire({ commandId: newCommandId('fire'), taskId: id, route, rev: task.rev, actor: 'user', values });
          emit(io, o.json, r, () => (r.ok ? io.out(`fire ${route}: task ${formatTaskId(id)} stays ${r.state}`) : io.err(`fire refused: ${r.reason}`)));
          if (!r.ok) process.exitCode = 1;
        },
        { quiet: true, json: o.json ?? false },
      );
    });

  // hold, resume and close are the commands that can wait in the retry queue while the server is down.
  const queued: Array<[string, TransitionEvent, string]> = [
    ['hold', 'hold', 'stop a task on purpose until its decider resumes it (a running run is cancelled); to stop until a time or another task, make it wait instead'],
    ['resume', 'resume', 'let a held task continue (the owner, a coordinator or the decider session)'],
    ['close', 'close', 'end a task without finishing it'],
  ];
  for (const [name, event, description] of queued) {
    const cmd = program
      .command(name)
      .argument('<id>', 'task number (123 or #123)')
      .description(description)
      .option('--json', 'print one JSON document');
    // hold and close require a reason in their evidence (ledger EVIDENCE); resume takes none.
    if (event === 'close') cmd.option('--reason <text>', 'why the task ends unfinished', 'closed by the owner');
    if (event === 'hold') {
      cmd.option('--reason <text>', 'why the task is stopped (shown on the board)', 'held by the owner');
      cmd.option('--decider <who>', 'who decides to resume it: owner, person:<name> or session:<principal>', 'owner');
    }
    cmd.action(async (given: string, o: { json?: boolean; reason?: string; decider?: string }) => {
        const evidence = event === 'hold' ? { reason: o.reason || 'held by the owner', decider: o.decider || 'owner' } : event === 'close' ? { reason: o.reason || 'closed by the owner' } : {};
        const commandId = newCommandId(name);
        const id = await resolveTaskId(null, given);
        const opened = await openBackend({}).catch((e: unknown) => {
          process.exitCode = reportFailure(io, e);
          return undefined;
        });
        if (!opened) return;
        if (!opened.ok) {
          // A refused credential is not a down server: queueing would only be refused again later.
          if (opened.kind === 'down' && !opened.reason.startsWith(CREDENTIAL_REFUSED)) {
            const home = loadConfig().home;
            const who = await callerOf(home, process.env);
            // A command is queued only under a name that is known to be the caller's: one that was queued for an unknown caller could be sent, and lost, by any other.
            if (!who.principal || who.warning) {
              io.err(`error: ${opened.reason}. The command was not queued: ${who.reason ?? who.warning}`);
              process.exitCode = 3;
              return;
            }
            const by = principalString(who.principal);
            const file = enqueue(home, { commandId, kind: 'transition', taskId: id, event, actor: by, evidence });
            emit(io, o.json, { ok: false, queued: true, commandId, reason: opened.reason }, () => io.err(`error: ${opened.reason}. Saved, not yet in the ledger: the command was queued for ${by} (${file}); the next kim command of the same caller sends it when the server is back.`));
          } else io.err(`error: ${opened.reason}`);
          process.exitCode = opened.kind === 'down' ? 3 : 2;
          return;
        }
        const b = opened.backend;
        try {
          await sendQueued(io, b);
          const task = await b.ledger.get({ id });
          if (!task) {
            emit(io, o.json, { ok: false, reason: 'no-such-task' }, () => io.err(`no such task: ${formatTaskId(id)}`));
            process.exitCode = 1;
            return;
          }
          const r = await b.ledger.transition({ commandId, taskId: id, event, rev: task.rev, actor: 'user', evidence });
          // A refusal says what to do next, from one table of reasons (the same idea as the release refusals).
          const next = r.ok ? null : transitionNext(r.reason, process.env.KIM_SESSION_ID);
          emit(io, o.json, r.ok ? r : { ...r, next }, () => (r.ok ? io.out(`${name}: task ${formatTaskId(id)} is now ${r.state}`) : io.err(`${name} refused: ${r.reason}${next ? `\n${next}` : ''}`)));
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
          for (const i of items) io.out(i.status === 'ready' && i.item ? `${i.item.event} ${formatTaskId(i.item.taskId)} (${i.item.commandId}, queued ${i.item.queuedAt} by ${queuedBy(i.item) ?? 'an earlier version of kim, which did not record who'})` : `${i.file}: not sent (${i.reason})`);
        });
      } catch (e) {
        process.exitCode = reportFailure(io, e);
      }
    });

  program
    .command('export')
    .description('write the work done since a time as portable task files (for handing it back to the system it was imported from); changes nothing')
    .requiredOption('--since <iso>', 'only tasks with a ledger event at or after this ISO-8601 time (with a zone)')
    .requiredOption('--out <dir>', 'folder to write into; it must not exist or be empty')
    .option('--json', 'print one JSON document')
    .action(async (o: { since: string; out: string; json?: boolean }) => {
      const problem = !parseSince(o.since) ? '--since must be an ISO-8601 time with a zone, for example 2029-06-02T10:00:00Z' : outFolderProblem(o.out);
      if (problem) {
        emit(io, o.json, { ok: false, reason: problem }, () => io.err(`error: ${problem}`));
        process.exitCode = 2;
        return;
      }
      const r = await withBackend(io, (b) => exportSince(b, o.since, o.out), { quiet: true, json: o.json ?? false, readOnly: true });
      if (r === undefined) return;
      emit(io, o.json, r, () => {
        for (const w of r.warnings) io.err(`warning: ${w}`);
        io.out(`${r.written} task file(s) written to ${o.out}: ${r.newTasks} new, ${r.changedTasks} changed; ${r.threadEntries} thread entries, ${r.artifacts} report files since ${r.since}`);
        if (r.invalid > 0) io.out(`${r.invalid} task(s) were not valid portable tasks and are not written`);
      });
      if (!r.ok || r.invalid > 0) process.exitCode = 1;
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

  const migrateCmd = program.command('migrate').description('one-time conversions of an existing state folder (stop the server first)');
  migrateCmd
    .command('task-ids')
    .description('convert the database to short integer task ids (docs/architecture/task-ids.md); try it on a copy first, or with --dry-run')
    .option('--dry-run', 'do everything and every check inside the transaction, then roll back; writes no data (the engine may still touch its lock or WAL files)')
    .option('--workspace-dir <dir...>', 'a folder that holds workspace meta files, besides the ones the plugin settings name')
    .option('--home-files-only', 'rewrite only files inside the state folder (for a restored copy, whose database names the original run folders and workspaces)')
    .option('--rewrite-external-files', 'also rewrite the run folders and workspace files outside the state folder (without this flag or --home-files-only such files make the command refuse)')
    .option('--json', 'print one JSON document')
    .action(async (o: { dryRun?: boolean; workspaceDir?: string[]; homeFilesOnly?: boolean; rewriteExternalFiles?: boolean; json?: boolean }) => {
      try {
        const r = await migrateTaskIds({ ...(o.dryRun ? { dryRun: true } : {}), ...(o.workspaceDir ? { workspaceDirs: o.workspaceDir } : {}), ...(o.homeFilesOnly ? { homeFilesOnly: true } : {}), ...(o.rewriteExternalFiles ? { rewriteExternalFiles: true } : {}), progress: (l) => (o.json ? undefined : io.err(l)) });
        emit(io, o.json, { ok: true, ...r }, () => {
          io.out(`${r.dryRun ? 'dry run (nothing was written): ' : ''}${r.tasks} tasks numbered 1..${r.tasks}`);
          if (r.backup) io.out(`  backup: ${r.backup}`);
          if (r.mapFile) io.out(`  map of old ids: ${r.mapFile}`);
          io.out(`  columns converted: ${r.convertedColumns.length}; modules moved to the new version: ${r.modules.join(', ')}`);
          for (const [k, n] of Object.entries(r.dangling)) io.out(`  dangling reference set to empty: ${k}: ${n}`);
          const f = r.files;
          io.out(`  files: outbox ${f.outbox.changed}/${f.outbox.scanned}, run folders ${f.runs.changed}/${f.runs.scanned}, workspaces ${f.workspaces.changed}/${f.workspaces.scanned} (changed/scanned)`);
          for (const x of [...f.outbox.unreadable, ...f.runs.unreadable, ...f.workspaces.unreadable]) io.out(`  not readable as JSON, left as it is: ${x}`);
          for (const c of r.checks) io.out(`  check ${c.ok ? 'ok  ' : 'FAIL'} ${c.name} (${c.detail})`);
        });
      } catch (e) {
        if (e instanceof MigrationRefused) {
          io.err(`refused: ${e.message}`);
          process.exitCode = 2;
        } else process.exitCode = reportFailure(io, e);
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

  // ---- grants ---------------------------------------------------------------------------------------------------------
  // A session asks for, holds and gives back a grant of a machine or an editor. Everything here is read-only except the caller's own lease.
  const grantCmd = program.command('grant').description('ask for, hold and give back a grant of a machine or an editor');
  // With a credential (KIM_TOKEN) the server names the session from it (caller-identity.md, ID1c), so no id is needed here.
  const sessionOf = (o: { session?: string }): string | null => o.session ?? process.env.KIM_SESSION_ID ?? (process.env.KIM_TOKEN ? CREDENTIAL_SESSION : null);
  const grantId = (): string => `grant:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
  // A request imported from an earlier system keeps that system's key, a JSON list such as ["T-1","k1-pp-1","pc.editor"], and its
  // sessions know only the plain request id inside it. A key that names a request is used as given; otherwise a plain id names the
  // one imported request whose key lists it. Two or more such requests are refused (ambiguous), so a plain id never picks a guess.
  // Only open requests (a lease that is requested or granted) are candidates: an ended request no longer makes a live id ambiguous, and
  // the lease query caps its answer, so an answer that reaches the cap is refused (too-many-leases) rather than read as complete.
  const LEASE_CAP = 1000;
  const resolveKey = async (
    b: Backend,
    key: string,
  ): Promise<{ key: string } | { refusal: 'ambiguous-request'; candidates: string[] } | { refusal: 'too-many-leases' }> => {
    if (!(await b.resources.requestStatus({ requestKey: key })).refusal) return { key };
    const listed = (k: string): boolean => {
      if (!k.startsWith('[')) return false;
      try {
        const parts: unknown = JSON.parse(k);
        return Array.isArray(parts) && parts.some((p) => p === key);
      } catch {
        return false;
      }
    };
    const waiting = await b.resources.leases({ state: 'requested' });
    const granted = await b.resources.leases({ state: 'granted' });
    const open = [...waiting, ...granted];
    // A lease id (the id `kim grant list` shows) names the request it belongs to: an owner who sees a lease can end it without finding its key first. An exact id wins over the plain-id search and over the cap (task 2063).
    const byLease = open.find((l) => l.id === key);
    if (byLease !== undefined) return { key: byLease.requestKey };
    if (waiting.length >= LEASE_CAP || granted.length >= LEASE_CAP) return { refusal: 'too-many-leases' };
    const candidates = [...new Set(open.map((l) => l.requestKey).filter(listed))].sort();
    if (candidates.length === 1) return { key: candidates[0] as string };
    if (candidates.length > 1) return { refusal: 'ambiguous-request', candidates };
    return { key };
  };
  /** Resolves the key for a grant command; on an ambiguous plain id it reports the candidates, sets exit code 2 and returns null. */
  const keyFor = async (b: Backend, given: string, json: boolean | undefined): Promise<string | null> => {
    const r = await resolveKey(b, given);
    if ('key' in r) return r.key;
    process.exitCode = 2;
    if (r.refusal === 'too-many-leases') {
      emit(io, json, { requestKey: given, refusal: r.refusal }, () => io.err(`request id ${given} cannot be resolved: ${LEASE_CAP} or more open leases; give the full key`));
      return null;
    }
    emit(io, json, { requestKey: given, refusal: r.refusal, candidates: r.candidates }, () => {
      io.err(`request id ${given} is ambiguous; it names ${r.candidates.length} requests, give the full key:`);
      for (const c of r.candidates) io.err(`  ${c}`);
    });
    return null;
  };
  /** What the holder does next, said in the answer to the request (R8: a grant that no sign of life follows is warned and revoked as not-started). */
  const grantAdvice = (key: string, status: RequestStatus): void => {
    if (status.leases.some((l) => l.state === 'granted')) io.out(`you hold it from now: keep it alive with \`kim grant heartbeat ${key}\` while you work, and give it back with \`kim grant release ${key} --contract-protection free\` when you are done; a grant that never shows a sign of life is revoked as not-started. A long job that no call of yours beats for (a build, a bake) needs \`kim grant keepalive ${key} --pid <job pid> --session <id> --detach\`: it beats while that process runs, with no turn of yours. Better still, start the job under the grant: \`kim grant run ${key} --session <id> -- <executable> [args]\` waits, starts and beats in one process`);
    else if (status.leases.some((l) => l.state === 'requested')) io.out(`you are queued: wait with \`kim grant wait ${key}\` (add --session <id>); the return of the wait counts as your start. Do not poll \`kim grant status\` and then forget it: a grant that arrives and is not taken is revoked as not-started`);
  };
  /** A grant given at once is in the holder's hands when the answer returns: that is its start (R8). Returns the status to show. */
  const beatGranted = async (b: Backend, key: string, status: RequestStatus): Promise<RequestStatus> => {
    const mine = status.leases.filter((l) => l.state === 'granted' && l.requestKey === key);
    for (const l of mine) await b.resources.heartbeat({ leaseId: l.id, caller: { sessionId: l.holder } }).catch(() => undefined);
    return mine.length > 0 ? await b.resources.requestStatus({ requestKey: key }) : status;
  };
  /** Printed under a request that waits, so a session that reads nothing else knows what it may do meanwhile (task 2063). */
  const WHILE_QUEUED = [
    'While queued: keep doing work that needs no editor (read code/assets, plan, prepare scripts and steps).',
    'For inspection only (inspect, query, screenshot in an editor already open) ask for a read grant: `kim grant request <resource> --mode read`; it is granted next to a writer, and a read lease does not allow a level change, save, PIE, asset edit or close (those need write).',
    'Without a read grant, an editor already open on this machine may still be looked at read-only.',
    'Do not launch another editor or headless Unreal.',
    'Keep one request: a repeat request for the same resource reuses the queued one.',
    'A queued grant is not a reason to end your turn or stop: list the remaining work that needs no editor and keep doing it; finish the editor-free parts completely (scripts, specs, tests, analysis) so the editor step is only execution.',
    'Run `kim grant list` to see when it is granted.',
  ].join(' ');
  const showGrant = (status: RequestStatus): void => {
    for (const l of status.leases) io.out(`${l.resourceId} ${l.mode}: ${l.state}${l.blockedReason ? ` (waits: ${l.blockedReason})` : ''}${l.endReason ? ` (${l.endReason})` : ''}`);
    // A grant that arrived while the holder was not watching (it was queued) has not started until the holder says so: the holder must see that, or R8 revokes it unseen (#2089).
    for (const l of status.leases) {
      if (l.state !== 'granted' || l.startedAt || l.heartbeatAt) continue;
      const warned = (l.notices ?? []).some((n) => n.kind === 'unstarted');
      io.out(`${l.resourceId}: GRANTED BUT NOT STARTED${l.startBy ? `; start by ${l.startBy}${warned ? ' (warning sent: it is revoked if you do not start)' : ''}` : ''}. Start it with: kim grant heartbeat ${l.requestKey} --session <id>`);
    }
    // lease-reclaim.md 6: a granted lease that is past its estimate and quiet is warned a few minutes before the server can take it back.
    for (const l of status.leases) {
      if (l.state === 'granted' && (l.notices ?? []).some((n) => n.kind === 'inactive')) io.out(`${l.resourceId}: WARNING, no sign of use and past its estimate: it can be reclaimed soon. Say it is in use with: kim grant heartbeat ${l.requestKey} --session <id>, or for a long job that runs on its own: kim grant keepalive ${l.requestKey} --pid <job pid> --session <id> --detach (or raise the estimate)`);
    }
    if (status.reply) io.out(`place in the queue: ${status.reply.rank}${status.reply.conflicts.length > 0 ? `; waits for ${status.reply.conflicts.join(', ')}` : ''}`);
    if (status.event) io.out(`event: ${status.event}${status.reason ? ` (${status.reason})` : ''}`);
    if (status.state === 'open') io.out(WHILE_QUEUED);
  };
  grantCmd
    .command('request')
    .argument('<resources...>', 'resource ids')
    .option('--session <id>', 'the full id of the asking session (or KIM_SESSION_ID)')
    .option('--mode <mode>', 'read (look at what is open: inspect, query, screenshot), write (change it; readers still allowed) or exclusive (no other holder, readers too; needs --note with the reason)', 'write')
    .option('--eta <minutes>', 'minutes the session expects to hold it', '60')
    .option('--priority <n>', 'higher goes first', '0')
    .option('--key <id>', 'the request id; asking again with the same id returns the same grant (the default is a new id, printed in the answer)')
    .option('--task <id>', 'the work item (default: the task you have claimed, when there is exactly one)')
    .option('--for <worker>', 'owner or coordinator: ask for a person (person:<name>) or the owner; that worker is the holder')
    .option('--note <text>', 'shown, never read by a decision')
    .option('--json', 'print one JSON document')
    .description('ask for a grant of one or more resources; all of them are granted together or none')
    .action(async (resources: string[], o: { session?: string; mode: string; eta: string; priority: string; key?: string; task?: string; for?: string; note?: string; json?: boolean }) => {
      if (o.for !== undefined && o.for !== 'owner' && !/^person:\S{1,64}$/.test(o.for)) {
        io.err('error: --for must be person:<name> (no spaces) or owner');
        process.exitCode = 2;
        return;
      }
      const session = o.for ?? sessionOf(o);
      if (!session) {
        io.err('error: give --session <id> (or set KIM_SESSION_ID)');
        process.exitCode = 2;
        return;
      }
      if (!['read', 'write', 'exclusive'].includes(o.mode)) {
        io.err('error: --mode is read, write or exclusive');
        process.exitCode = 2;
        return;
      }
      if (o.mode === 'exclusive' && (o.note ?? '').trim() === '') {
        io.err('error: --mode exclusive blocks readers too: give the reason with --note "<why no reader may look>" (the default mode write lets readers in)');
        process.exitCode = 2;
        return;
      }
      // A closed request id is never reused (R9), so a default id is new for every request; repeat a request with the id this command printed.
      // The default key ends in one digits-only segment (R9), so keyless requests of one session, resource set and mode are one family and the newer closes the older.
      // With a credential the session is the placeholder, which the server replaces: the default id must not be built from it.
      let key = o.key ?? `${session === CREDENTIAL_SESSION ? 'credential' : session}:${resources.join('+')}:${o.mode}-${Date.now()}${String(Math.floor(Math.random() * 10000)).padStart(4, '0')}`;
      const keyless = o.key === undefined;
      let reused = false;
      await withBackend(
        io,
        async (b) => {
          // The task of the claim is the default, so the board can say who works the task that holds the machine (13.9). Only the caller's own live claim counts.
          let taskId: string | null = o.task === undefined ? null : await resolveTaskId(b, o.task);
          if (taskId === null) {
            const mine = (await b.sessions.active({ kinds: ['external'] })).filter((x) => x.taskId !== null && (o.for === undefined ? x.claimedBy === `declared:${session.toLowerCase()}` : workerOf(x).id === o.for));
            if (mine.length === 1) taskId = mine[0]!.taskId;
          }
          // A keyless repeat of a request that still waits (same session, resources, mode and task) is that request: its place in the queue stays and no duplicate is added (task 2063).
          if (keyless && session !== CREDENTIAL_SESSION) {
            const prefix = `${session}:${resources.join('+')}:${o.mode}-`;
            const waiting = (await b.resources.leases({ state: 'requested' })).filter((l) => l.taskId === taskId && l.requestKey.startsWith(prefix) && /^\d+$/.test(l.requestKey.slice(prefix.length)));
            const oldest = waiting.sort((x, y) => (x.requestedAt < y.requestedAt ? -1 : x.requestedAt > y.requestedAt ? 1 : 0))[0];
            if (oldest !== undefined) {
              key = oldest.requestKey;
              reused = true;
            }
          }
          const r = await b.resources.request({
            commandId: grantId(),
            requestKey: key,
            // A worker started by a run carries the run id (KIM_RUN_ID): what the run's own bundle already holds is answered with that lease, not queued behind the run.
            holder: { key: session, taskId, kind: 'external', runId: o.for === undefined ? (process.env.KIM_RUN_ID ?? null) : null },
            needs: resources.map((resource) => ({ resource, mode: o.mode as 'read' | 'write' | 'exclusive' })),
            priority: Number(o.priority),
            etaMin: Number(o.eta),
            note: o.note ?? '',
          });
          if (r.refusal || r.errors.length > 0 || r.rejected.length > 0) {
            process.exitCode = 1;
            emit(io, o.json, r, () => {
              if (r.refusal) io.err(`refused: ${r.refusal}`);
              for (const e of r.errors) io.err(`refused: ${JSON.stringify(e)}`);
              for (const x of r.rejected) io.err(`refused: ${x.need}: ${x.reason}`);
            });
            return;
          }
          // A worker inside a run whose ask the run's own bundle covers is answered with the bundle's leases (they carry the key `ws:<runId>`, not this one): it has them now.
          const reentrant = r.leases.length > 0 && r.leases.every((l) => l.requestKey !== key);
          if (reentrant) {
            emit(io, o.json, { requestKey: key, reentrant: true, leases: r.leases }, () => {
              io.out(`request ${key}: answered with the lease of your run (nothing queued, nothing to release)`);
              for (const l of r.leases) io.out(`${l.resourceId} ${l.mode}: ${l.state} (held by run ${l.runId ?? l.holder})`);
            });
            return;
          }
          let status = await b.resources.requestStatus({ requestKey: key });
          // A grant that is given at once is in the holder's hands when this returns: that is its start (R8), like a first heartbeat. Not for `--for`: that holder is another worker.
          if (o.for === undefined) status = await beatGranted(b, key, status);
          // The server names a session as itself: `--for` from anyone but the owner or a coordinator ends with another holder, and that is said.
          const named = status.leases[0]?.holder;
          if (o.for !== undefined && named !== undefined && named !== o.for && !o.json) io.err(`note: the holder is ${named}, not ${o.for}: --for is for the owner or a coordinator`);
          emit(io, o.json, { requestKey: key, ...(reused ? { reused: true } : {}), ...(status.state === 'open' ? { whileQueued: WHILE_QUEUED } : {}), ...status }, () => {
            io.out(`request ${key}${reused ? ' (your earlier request, still queued: reused, nothing added)' : ''}`);
            showGrant(status);
            if (o.for === undefined) grantAdvice(key, status);
          });
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  grantCmd
    .command('status')
    .argument('<key>', 'the request id, or the plain id inside an imported key (refused as ambiguous-request when it names more than one open request)')
    .option('--json', 'print one JSON document')
    .description('the leases of a request, its place in the queue, and how it ended')
    .action(async (given: string, o: { json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          const key = await keyFor(b, given, o.json);
          if (key === null) return;
          const status = await b.resources.requestStatus({ requestKey: key });
          if (status.refusal) process.exitCode = 2;
          emit(io, o.json, { requestKey: key, ...(status.state === 'open' ? { whileQueued: WHILE_QUEUED } : {}), ...status }, () => {
            if (status.refusal) io.err(`no such request: ${key} (${status.refusal})`);
            else showGrant(status);
          });
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  grantCmd
    .command('wait')
    .argument('<key>', 'the request id, or the plain id inside an imported key (refused as ambiguous-request when it names more than one open request)')
    .option('--timeout <sec>', 'give up after this many seconds (exit 4)', '600')
    .option('--session <id>', 'the full id of the owner (or KIM_SESSION_ID): when the grant arrives, the wait tells the manager that the holder has it and is starting (the first sign of life, so the grant is not revoked as not-started)')
    .option('--json', 'print one JSON document')
    .description('wait (needs a running server) until the request is granted or ends; an id that no lease carries is refused. This is how a worker learns that its grant arrived: give --session so the arrival counts as the start. Stopping the wait does not cancel the request: release it to give it up')
    .action(async (given: string, o: { timeout: string; session?: string; json?: boolean }) => {
      const seconds = Number(o.timeout);
      if (!Number.isFinite(seconds) || seconds < 0) {
        io.err('error: --timeout is a number of seconds');
        process.exitCode = 2;
        return;
      }
      const until = Date.now() + seconds * 1000;
      let reached = false;
      // Needs a server: without one this process would be the host and hold the database lock for the whole wait, so the
      // session that would release the grant could not get in.
      await withBackend(
        io,
        async (b) => {
          reached = true;
          // A failed read of the key's candidates is not a refusal: the loop below asks for the request by the key as given and says what it finds.
          let key: string | null = given;
          try {
            key = await keyFor(b, given, o.json);
          } catch {
            // keep the key as given
          }
          if (key === null) return;
          const r = await waitForGrant(b.resources, key, { session: sessionOf(o) ?? undefined, until, now: () => Date.now(), sleep });
          if (r.kind === 'unreadable') {
            process.exitCode = 4;
            emit(io, o.json, { requestKey: key, waitOutcome: 'still-waiting', timedOut: true, readError: r.readError }, () => io.err(`NOT GRANTED: the status could not be read (${r.readError}). The request may still be open: run \`kim grant wait ${key}\` again or \`kim grant status ${key}\``));
          } else if (r.kind === 'refused') {
            process.exitCode = 2;
            emit(io, o.json, { requestKey: key, ...r.status }, () => io.err(`no such request: ${key} (${r.status.refusal})`));
          } else if (r.kind === 'event') {
            if (r.status.event !== 'granted') process.exitCode = 1;
            emit(io, o.json, { requestKey: key, ...r.shown, ...(r.refusals.length > 0 ? { heartbeatRefusals: r.refusals } : {}) }, () => {
              showGrant(r.shown);
              if (r.status.event === 'granted') grantAdvice(key as string, r.shown); // the queued path is where a holder meets its grant late: it learns here how to keep it
              for (const x of r.refusals) io.err(`note: the arrival of ${x.leaseId} did not count as a start (${x.refusal}); only the holder's own session counts`);
            });
          } else if (r.kind === 'timeout') {
            process.exitCode = 4;
            emit(io, o.json, { requestKey: key, ...r.status, waitOutcome: 'still-waiting', timedOut: true }, () => {
              showGrant(r.status);
              io.err(`NOT GRANTED YET: the wait timed out (exit 4) and the request is still queued. Run \`kim grant wait ${key}\` again to keep waiting, or give it up with: kim grant release ${key} --session <id>`);
            });
          }
        },
        { quiet: true, json: o.json ?? false, serverOnly: true },
      );
      if (!reached) io.err('hint: start the server first (kim server start), then wait again; without a server use kim grant status <key> to look once');
    });
  /** What the refused caller must pass to release the grant (the refusal code alone does not say). */
  const releaseHint = (next: ReleaseNext | null, key: string, session: string): string => {
    if (next === null) return '';
    switch (next.kind) {
      case 'pass-contract-protection':
        return `Your release needs the statement that this session no longer needs the grant: run \`kim grant release ${key} --session ${session} --contract-protection free\` (add \`--outcome ok|fail|invalid|aborted|partial\` to record how the work ended; the default is ok).`;
      case 'run-owns-lease':
        return `This grant belongs to a run (${next.run}); the module gives it back when the run ends.`;
      case 'ask-holder':
        return `Session ${session} is not the holder; the holder is ${next.holder}. Only the holder (or an actor named on the request) can release it: ask that session, or the owner, to run the release with its own session id.`;
    }
  };
  grantCmd
    .command('directives')
    .option('--resource <id>', 'only this resource')
    .option('--state <state>', 'only this state (requested, acked, done, failed, expired, escalated, cancelled)')
    .option('--json', 'print one JSON document')
    .description('the requests to bring a resource down (release directives) and where each one stands (read-only)')
    .action(async (o: { resource?: string; state?: string; json?: boolean }) => {
      const states = ['requested', 'acked', 'done', 'failed', 'expired', 'escalated', 'cancelled'];
      if (o.state !== undefined && !states.includes(o.state)) {
        io.err(`error: --state is one of ${states.join(', ')}`);
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const list = await b.resources.directives({ ...(o.resource ? { resourceId: o.resource } : {}), ...(o.state ? { state: o.state as never } : {}) });
          emit(io, o.json, list, () => {
            if (list.length === 0) io.out('no directive');
            for (const d of list) io.out(`${d.resourceId}: ${d.state} since ${d.requestedAt}  ${d.leaseId ? `lease ${d.leaseId}  ` : ''}${d.questionId ? `question ${d.questionId}  ` : ''}${d.reason}`);
          });
        },
        { quiet: true, json: o.json ?? false, readOnly: true },
      );
    });
  grantCmd
    .command('list')
    .option('--resource <id>', 'only this resource')
    .option('--json', 'print one JSON document')
    .description('who holds and who waits (read-only)')
    .action(async (o: { resource?: string; json?: boolean }) => {
      await withBackend(
        io,
        async (b) => {
          // The lease query answers the oldest 1000 rows of any state, so ended leases could hide a live one: ask for the live states themselves.
          const base = o.resource ? { resourceId: o.resource } : {};
          const live = [...(await b.resources.leases({ ...base, state: 'granted' })), ...(await b.resources.leases({ ...base, state: 'requested' }))].sort((x, y) => (x.requestedAt < y.requestedAt ? -1 : x.requestedAt > y.requestedAt ? 1 : x.id < y.id ? -1 : 1));
          const now = new Date().toISOString();
          const overdue = live.filter((l) => l.state === 'granted' && l.dueAt !== null && l.dueAt !== undefined && l.dueAt < now);
          emit(io, o.json, live, () => {
            if (live.length === 0) io.out('no grant is held or waiting');
            for (const l of live) io.out(`${l.resourceId} ${l.mode}: ${l.state} by ${l.holder} (request ${l.requestKey}, lease ${l.id})${overdue.includes(l) ? ` OVERDUE since ${l.dueAt}` : ''}`);
            if (overdue.length > 0) io.out('a lease that is past its estimate is ended by the manager only when its resource\'s reclaim mode is on (mode warn only says OVERDUE); the owner or a coordinator ends it now with `kim grant release <lease id or request> --as-owner --reason "<why>"`');
          });
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  grantCmd
    .command('heartbeat')
    .argument('<key>', 'the request id, or the plain id inside an imported key (refused as ambiguous-request when it names more than one open request)')
    .option('--session <id>', 'the full id of the owner or a registered actor (or KIM_SESSION_ID)')
    .option('--phase <phase>', 'idle, working or critical (a critical phase is never reclaimed)')
    .option('--job-open', 'a job of the session is still running (an open job is never reclaimed)')
    .option('--no-job-open', 'no job is running')
    .option('--json', 'print one JSON document')
    .description('tell the manager that the holder is alive; the newest sign of life keeps a grant that is past its estimate from being reclaimed')
    .action(async (given: string, o: { session?: string; phase?: string; jobOpen?: boolean; json?: boolean }) => {
      const session = sessionOf(o);
      if (!session) {
        io.err('error: give --session <id> (or set KIM_SESSION_ID)');
        process.exitCode = 2;
        return;
      }
      if (o.phase && !['idle', 'working', 'critical'].includes(o.phase)) {
        io.err('error: --phase is idle, working or critical');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const key = await keyFor(b, given, o.json);
          if (key === null) return;
          const leases = (await b.resources.requestStatus({ requestKey: key })).leases.filter((l) => l.state === 'granted');
          if (leases.length === 0) {
            process.exitCode = 2;
            emit(io, o.json, { requestKey: key, beaten: [], refusals: ['no-granted-lease'] }, () => io.err(`no granted lease for request ${key}`));
            return;
          }
          const beaten: string[] = [];
          const refusals: Array<{ leaseId: string; refusal: string }> = [];
          for (const l of leases) {
            const r = await b.resources.heartbeat({ leaseId: l.id, caller: { sessionId: session }, ...(o.phase ? { phase: o.phase as 'idle' | 'working' | 'critical' } : {}), ...(o.jobOpen !== undefined ? { jobOpen: o.jobOpen } : {}) });
            if (r.ok) beaten.push(l.id);
            else refusals.push({ leaseId: l.id, refusal: r.refusal ?? `not-${r.state ?? 'found'}` });
          }
          if (refusals.length > 0) process.exitCode = 1;
          emit(io, o.json, { requestKey: key, beaten, refusals }, () => {
            for (const id of beaten) io.out(`alive ${id}`);
            for (const r of refusals) io.err(`refused ${r.leaseId}: ${r.refusal}`);
          });
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  /**
   * The resources calls of a long-lived loop (`grant keepalive`, `grant run`): each call opens a backend and lets go, so the loop holds nothing while it sleeps and a server that is restarted
   * meanwhile is there again at the next call. With `serverOnly` a call never becomes the host of the database (a down server is a failed call, which the loops ignore).
   */
  const perCallResources = (serverOnly: boolean): Pick<Backend['resources'], 'requestStatus' | 'heartbeat' | 'release'> => {
    const once = async <T>(fn: (b: Backend) => Promise<T>): Promise<T> => {
      const opened = await openImpl(serverOnly ? { serverOnly: true } : {});
      if (!opened.ok) throw new Error(opened.reason);
      try {
        return await fn(opened.backend);
      } finally {
        await opened.backend.close();
      }
    };
    return {
      requestStatus: (x) => once((b) => b.resources.requestStatus(x)),
      heartbeat: (x) => once((b) => b.resources.heartbeat(x)),
      release: (x) => once((b) => b.resources.release(x)),
    };
  };
  grantCmd
    .command('run')
    .argument('<key>', 'the request id, or the plain id inside an imported key')
    .argument('<command...>', 'the executable and its arguments: everything from the executable on is passed to it untouched, also an argument that starts with `-` (kim puts the `--` for you; writing it is allowed). Run directly: name a script host as the executable')
    .option('--session <id>', 'the full id of the owner or a registered actor (or KIM_SESSION_ID)')
    .option('--timeout <sec>', 'give up waiting for the grant after this many seconds; the command is then not started (exit 4)', '600')
    .option('--interval <sec>', 'seconds between beats while the command runs (10 to 300)', '60')
    .option('--keep', 'do not give the grant back when the command ends (default: give it back)')
    .option('--json', 'print one JSON document')
    .description('wait for the grant, start the command and keep the grant alive while it runs, in one process, so nothing sits between the grant and the start (lease-reclaim.md 6.4). Needs a running server. The exit code is the command\'s; 2, 4 and 5 mean it was not started (refused, not granted in time, the request ended); 6 means the grant ended (released, revoked, reclaimed) while the command ran, so the command and its children were stopped')
    .action(async (given: string, command: string[], o: { session?: string; timeout: string; interval: string; keep?: boolean; json?: boolean }) => {
      const session = sessionOf(o);
      const timeout = Number(o.timeout);
      const interval = Number(o.interval);
      if (!session) {
        io.err('error: give --session <id> (or set KIM_SESSION_ID)');
        process.exitCode = 2;
        return;
      }
      if (!Number.isFinite(timeout) || timeout < 0 || !Number.isInteger(interval) || interval < 10 || interval > 300) {
        io.err('error: --timeout is a number of seconds, --interval is 10 to 300 seconds');
        process.exitCode = 2;
        return;
      }
      const key = await withBackend(io, async (b) => keyFor(b, given, o.json), { quiet: true, json: o.json ?? false, serverOnly: true });
      if (key === undefined || key === null) return;
      const lockDir = join(loadConfig().home, 'keepalive');
      let lockBorn: number | null = null;
      let abortCode: number | null = null;
      let child: ReturnType<typeof spawnJob> | null = null;
      const onInt = (): void => {
        abortCode = 130;
        child?.stop();
      };
      const onTerm = (): void => {
        abortCode = 143;
        child?.stop();
      };
      process.once('SIGINT', onInt);
      process.once('SIGTERM', onTerm);
      try {
        const r = await runGrant(
          perCallResources(true),
          {
            key,
            session,
            untilMs: Date.now() + timeout * 1000,
            intervalMs: interval * 1000,
            keep: o.keep === true,
            now: () => Date.now(),
            sleep: (ms, wake) => sleepOrWake(ms, wake),
            acquire: async () => {
              const t = await acquireKeepalive(lockDir, key, process.pid);
              if (!t.ok) return false;
              lockBorn = t.born;
              return true;
            },
            releaseLock: () => releaseKeepalive(lockDir, key, { pid: process.pid, born: lockBorn }),
            start: () => {
              child = spawnJob(command[0] as string, command.slice(1));
              if (abortCode !== null) child.stop();
              return child;
            },
            abortCode: () => abortCode,
            newCommandId: grantId,
          },
          osSignals,
        );
        process.exitCode = r.exitCode;
        emit(io, o.json, { requestKey: key, ...r }, () => {
          if (!r.started) {
            const why: Record<string, string> = {
              'keepalive-exists': 'a keepalive already beats this request: nothing was started',
              'unknown-request': `no such request: ${key}`,
              'wait-timeout': `NOT GRANTED YET: the wait timed out and the request is still queued (exit 4); the command was not started`,
              'wait-unreadable': `the status could not be read (${r.detail ?? ''}); the command was not started`,
              'ended-before-grant': `the request ended without a grant (${r.detail ?? ''}); the command was not started`,
              aborted: 'stopped while waiting: the request was withdrawn and the command was not started',
            };
            io.err(why[r.reason] ?? r.reason);
            for (const x of r.releaseRefusals ?? []) io.err(`refused to release ${x.leaseId}: ${x.refusal}`);
            for (const id of r.released ?? []) io.out(`released ${id}`);
            return;
          }
          if (r.spawnError) io.err(`could not start the command: ${r.spawnError}`);
          if (r.grantEnded) io.err(`note: the grant ended while the command ran (${r.grantEnded}); the command was left running`);
          for (const x of r.releaseRefusals) io.err(`refused to release ${x.leaseId}: ${x.refusal}`);
          for (const id of r.released) io.out(`released ${id}`);
        });
      } finally {
        process.off('SIGINT', onInt);
        process.off('SIGTERM', onTerm);
      }
    });
  grantCmd
    .command('keepalive')
    .argument('<key>', 'the request id, or the plain id inside an imported key')
    .requiredOption('--pid <pid>', 'the process of the job; the lease is beaten while it exists and the beating stops when it ends')
    .option('--session <id>', 'the full id of the owner or a registered actor (or KIM_SESSION_ID)')
    .option('--interval <sec>', 'seconds between beats (10 to 300)', '60')
    .option('--max-minutes <min>', 'the longest to go on when the job process cannot be read (1 to 1440)', '720')
    .option('--detach', 'start the beating as a hidden background process and return at once (no console window, no agent turn)')
    .option('--start-token <token>', 'internal: the token of the start that made this background process, written into its lock so the starter knows the lock is its own')
    .option('--json', 'print one JSON document')
    .description('keep a grant alive for a long job that the machine resource cannot see (lease-reclaim.md 6.3): beats the granted leases of the request every minute while --pid exists, stops when it ends or the lease ends')
    .action(async (given: string, o: { pid: string; session?: string; interval: string; maxMinutes: string; detach?: boolean; startToken?: string; json?: boolean }) => {
      const st: { v: { child: number; lockDir: string; key: string; token: string } | null; loop: { key: string; lockDir: string; jobState: () => Promise<'alive' | 'dead' | 'unknown'> } | null } = { v: null, loop: null };
      const session = sessionOf(o);
      const pid = Number(o.pid);
      const interval = Number(o.interval);
      const maxMin = Number(o.maxMinutes);
      if (!session) {
        io.err('error: give --session <id> (or set KIM_SESSION_ID)');
        process.exitCode = 2;
        return;
      }
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(interval) || interval < 10 || interval > 300 || !Number.isInteger(maxMin) || maxMin < 1 || maxMin > 1440) {
        io.err('error: --pid is a process id, --interval is 10 to 300 seconds, --max-minutes is 1 to 1440');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const key = await keyFor(b, given, o.json);
          if (key === null) return;
          const leases = (await b.resources.requestStatus({ requestKey: key })).leases.filter((l) => l.state === 'granted');
          if (leases.length === 0) {
            process.exitCode = 2;
            emit(io, o.json, { requestKey: key, refusals: ['no-granted-lease'] }, () => io.err(`no granted lease for request ${key}`));
            return;
          }
          const jobState = await jobStateReader(pid);
          const lockDir = join(loadConfig().home, 'keepalive');
          if (o.detach) {
            if ((await jobState()) === 'dead') {
              process.exitCode = 2;
              emit(io, o.json, { requestKey: key, refusals: ['job-not-running'] }, () => io.err(`process ${pid} is not running`));
              return;
            }
            // The caller rule is the heartbeat's own: one beat here, before anything is started, so a caller that may not beat this lease learns it now and not from a background process.
            const refusals: Array<{ leaseId: string; refusal: string }> = [];
            for (const l of leases) {
              const r = await b.resources.heartbeat({ leaseId: l.id, caller: { sessionId: session } });
              if (!r.ok) refusals.push({ leaseId: l.id, refusal: r.refusal ?? `not-${r.state ?? 'found'}` });
            }
            if (refusals.length > 0) {
              process.exitCode = 1;
              emit(io, o.json, { requestKey: key, refusals }, () => refusals.forEach((r) => io.err(`refused ${r.leaseId}: ${r.refusal}`)));
              return;
            }
            // One keepalive per request: a second start names the one that exists.
            const held = await liveKeepalive(lockDir, key);
            if (held) {
              emit(io, o.json, { requestKey: key, keepalivePid: held.pid, jobPid: held.jobPid, existing: true }, () => io.out(`keepalive ${held.pid} already beats ${key} while process ${held.jobPid} runs`));
              return;
            }
            const token = randomUUID(); // one per spawn: the lock of this child carries it
            const args = ['grant', 'keepalive', key, '--pid', String(pid), '--session', session, '--interval', String(interval), '--max-minutes', String(maxMin), '--start-token', token];
            const child = deps.spawnKeepalive ? deps.spawnKeepalive(args) : spawnKeepalive(CLI_ENTRY, args);
            if (child === null) {
              process.exitCode = 1;
              io.err('error: the keepalive process could not be started');
              return;
            }
            st.v = { child, lockDir, key, token };
            return;
          }
          st.loop = { key, lockDir, jobState };
        },
        { quiet: true, json: o.json ?? false },
      );
      if (st.loop) {
        // The loop keeps no backend open between beats: each call opens one and lets go, so the program holds nothing while it sleeps and a server that is restarted meanwhile is simply there again at the next beat.
        const { key, lockDir, jobState } = st.loop;
        const res = perCallResources(false);
        const taken = await acquireKeepalive(lockDir, key, pid, process.pid, o.startToken);
        if (!taken.ok) {
          emit(io, o.json, { requestKey: key, keepalivePid: taken.owner.pid, jobPid: taken.owner.jobPid, existing: true }, () => io.out(`keepalive ${taken.owner.pid} already beats ${key}`));
          return;
        }
        try {
          const r = await runKeepalive(res as never, { key, session, intervalMs: interval * 1000, maxUnknownMs: maxMin * 60_000, now: () => Date.now(), sleep, jobState });
          if (r.end === 'refused') process.exitCode = 1;
          emit(io, o.json, { requestKey: key, ...r }, () => (r.end === 'refused' ? io.err(`refused: ${r.refusal} (${r.beats} beats)`) : io.out(`keepalive ended: ${r.end} (${r.beats} beats)`)));
        } finally {
          releaseKeepalive(lockDir, key, { pid: process.pid, born: taken.born });
        }
        return;
      }
      if (st.v) {
        // The background process takes the request's file itself (exclusively), after this process has let go of the backend it opened; two starts at once end with one owner, and both callers are told that one.
        const { child, lockDir, key, token } = st.v;
        const owner = await awaitKeepaliveOwner(lockDir, key, { pid: child, born: await processStartTime(child) }, { waitMs: KEEPALIVE_START_CAP_MS, token });
        if (owner === 'unverified') {
          process.exitCode = 1;
          io.err(`error: the keepalive process ${child} did not take the request in time and could not be identified, so it was not ended; it may still start and beat the lease: check with \`kim grant status\``);
          return;
        }
        if (!owner) {
          process.exitCode = 1;
          io.err('error: the keepalive process did not take the request (it was ended or had ended)');
          return;
        }
        emit(io, o.json, { requestKey: key, keepalivePid: owner.pid, jobPid: owner.jobPid, existing: owner.pid !== child }, () => io.out(`keepalive ${owner!.pid} beats ${key} while process ${owner!.jobPid} runs`));
      }
    });
  grantCmd
    .command('extend')
    .argument('<key>', 'the request id, or the plain id inside an imported key (refused as ambiguous-request when it names more than one open request)')
    .requiredOption('--eta <minutes>', 'the new estimate in minutes; it must be higher than the current one')
    .option('--session <id>', 'the full id of the owner (or KIM_SESSION_ID)')
    .option('--json', 'print one JSON document')
    .description('raise the estimated time of your own grant (the estimate is information for the queue and for reclaim)')
    .action(async (given: string, o: { eta: string; session?: string; json?: boolean }) => {
      const session = sessionOf(o);
      if (!session) {
        io.err('error: give --session <id> (or set KIM_SESSION_ID)');
        process.exitCode = 2;
        return;
      }
      const eta = Number(o.eta);
      if (!Number.isInteger(eta) || eta < 1) {
        io.err('error: --eta is a whole number of minutes, at least 1');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const key = await keyFor(b, given, o.json);
          if (key === null) return;
          const leases = (await b.resources.requestStatus({ requestKey: key })).leases.filter((l) => l.state === 'granted');
          if (leases.length === 0) {
            process.exitCode = 2;
            emit(io, o.json, { requestKey: key, extended: [], refusals: ['no-granted-lease'] }, () => io.err(`no granted lease for request ${key}`));
            return;
          }
          const extended: string[] = [];
          const refusals: Array<{ leaseId: string; refusal: string }> = [];
          for (const l of leases) {
            const r = await b.resources.extend({ commandId: grantId(), leaseId: l.id, caller: { sessionId: session }, etaMin: eta });
            if (r.refusal) refusals.push({ leaseId: l.id, refusal: r.refusal });
            else extended.push(l.id);
          }
          if (refusals.length > 0) process.exitCode = 1;
          emit(io, o.json, { requestKey: key, extended, refusals }, () => {
            for (const id of extended) io.out(`extended ${id} to ${eta} minutes`);
            for (const r of refusals) io.err(`refused ${r.leaseId}: ${r.refusal}`);
          });
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  grantCmd
    .command('reclaim')
    .argument('<key>', 'the request id, or the plain id inside an imported key')
    .requiredOption('--reason <text>', 'why; it stays on the lease event')
    .option('--confirm-alive', 'go on although the grant reads as alive (the holder looks in use)')
    .option('--confirm-unknown', 'go on although the reading could not be made (no observation, or the resource is inactive or missing)')
    .option('--json', 'print one JSON document')
    .description('the owner takes a grant back: shows what the holder looks like first (alive, idle, gone or unknown), refuses an alive grant unless --confirm-alive and an unread one (unknown) unless --confirm-unknown, then ends it as the owner (the same end as `release --as-owner`)')
    .action(async (given: string, o: { reason: string; confirmAlive?: boolean; confirmUnknown?: boolean; json?: boolean }) => {
      if (o.reason.trim() === '') {
        io.err('error: --reason needs text');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const key = await keyFor(b, given, o.json);
          if (key === null) return;
          // The leases come from the request itself, the readings from the resource view: a lease the view does not show (an inactive or missing resource) has no reading, which counts as unknown.
          const mine = (await b.resources.requestStatus({ requestKey: key })).leases.filter((l) => l.state === 'granted');
          const groups = await b.resources.machines({});
          const shown = new Map(groups.flatMap((m) => m.held).map((l) => [l.id, l.liveness] as const));
          const readings = mine.map((l) => ({ leaseId: l.id, resourceId: l.resourceId, holder: l.holder, liveness: (shown.get(l.id) ?? 'unknown') as 'alive' | 'idle' | 'gone' | 'unknown' }));
          const gate = reclaimGate({ readings: mine.map((l) => shown.get(l.id) ?? null), confirmAlive: o.confirmAlive === true, confirmUnknown: o.confirmUnknown === true });
          if (!gate.go) {
            process.exitCode = 1;
            const flag = gate.reason === 'alive' ? '--confirm-alive' : '--confirm-unknown';
            const bad = readings.filter((r) => r.liveness === gate.reason);
            emit(io, o.json, { requestKey: key, ok: false, reason: gate.reason, readings }, () => {
              io.err(`refused: ${bad.map((r) => `${r.resourceId} held by ${r.holder}`).join(', ')} reads ${gate.reason === 'alive' ? 'as in use (alive)' : 'as unknown (no usable reading)'}. Nothing changed. If you still mean it, run again with ${flag}.`);
            });
            return;
          }
          const r = await b.resources.releaseAsOwner({ commandId: grantId(), actor: 'user', requestKey: key, reason: `owner-reclaim: ${o.reason.trim()}` });
          if (!r.ok) process.exitCode = r.reason === 'not-owner' ? 1 : 2;
          emit(io, o.json, { requestKey: key, ...r, readings }, () => {
            for (const x of readings) io.out(`reading before: ${x.resourceId} held by ${x.holder}: ${x.liveness}`);
            if (r.ok) for (const l of r.released) io.out(`released ${l.leaseId} (${l.resourceId}, was ${l.from}) as owner`);
            else io.err(r.reason === 'not-owner' ? 'refused: only the owner or a coordinator may reclaim' : `no open request: ${key}`);
          });
        },
        { quiet: true, json: o.json ?? false },
      );
    });
  grantCmd
    .command('release')
    .argument('<key>', 'the request id, a lease id of it, or the plain id inside an imported key (refused as ambiguous-request when it names more than one open request)')
    .option('--session <id>', 'the full id of the releasing session (or KIM_SESSION_ID)')
    .option('--contract-protection <state>', 'free (the default: releasing is the statement that this session no longer needs the grant) or needed (the work still needs it; the release is refused and the grant is kept)')
    .option('--outcome <outcome>', 'ok, fail, invalid, aborted or partial')
    .option('--as-owner', 'the owner or a coordinator ends a request that is not theirs (a holder that is gone); needs --reason, no session id')
    .option('--reason <text>', 'why (with --as-owner); it stays on the lease event')
    .option('--json', 'print one JSON document')
    .description('give back the grant of your own request; a lease that is not yours is refused and nothing changes. With --as-owner the owner or a coordinator ends someone else\'s request, with a reason')
    .action(async (given: string, o: { session?: string; contractProtection?: string; outcome?: string; asOwner?: boolean; reason?: string; json?: boolean }) => {
      if (o.asOwner) {
        if (!o.reason || o.reason.trim() === '') {
          io.err('error: --as-owner needs --reason <text>');
          process.exitCode = 2;
          return;
        }
        await withBackend(
          io,
          async (b) => {
            const key = await keyFor(b, given, o.json);
            if (key === null) return;
            const r = await b.resources.releaseAsOwner({ commandId: grantId(), actor: 'user', requestKey: key, reason: o.reason!.trim() });
            if (!r.ok) process.exitCode = r.reason === 'not-owner' ? 1 : 2;
            emit(io, o.json, { requestKey: key, ...r }, () => {
              if (r.ok) for (const l of r.released) io.out(`released ${l.leaseId} (${l.resourceId}, was ${l.from}) as owner`);
              else io.err(r.reason === 'not-owner' ? 'refused: only the owner or a coordinator may release another holder\'s lease' : `no open request: ${key}`);
            });
          },
          { quiet: true, json: o.json ?? false },
        );
        return;
      }
      const session = sessionOf(o);
      if (!session) {
        io.err('error: give --session <id> (or set KIM_SESSION_ID)');
        process.exitCode = 2;
        return;
      }
      if (o.contractProtection && !['needed', 'free'].includes(o.contractProtection)) {
        io.err('error: --contract-protection is needed or free');
        process.exitCode = 2;
        return;
      }
      await withBackend(
        io,
        async (b) => {
          const key = await keyFor(b, given, o.json);
          if (key === null) return;
          const leases = (await b.resources.requestStatus({ requestKey: key })).leases.filter((l) => l.state === 'granted' || l.state === 'requested');
          if (leases.length === 0) {
            // A request of a worker inside a run, answered with the lease of the run's bundle, made no lease of its own: there is nothing to give back, and the run keeps its lease.
            const runId = process.env.KIM_RUN_ID;
            const status = await b.resources.requestStatus({ requestKey: key });
            if (runId && status.refusal === 'unknown-request' && (await b.resources.leases({ requestKey: `ws:${runId}`, state: 'granted' })).length > 0) {
              emit(io, o.json, { requestKey: key, released: [], reentrant: true }, () => io.out(`nothing to release for ${key}: it was answered with the lease of run ${runId}, which the run keeps`));
              return;
            }
            process.exitCode = 2;
            emit(io, o.json, { requestKey: key, released: [], refusals: ['unknown-request'] }, () => io.err(`no open request: ${key}`));
            return;
          }
          const released: string[] = [];
          const refusals: Array<{ leaseId: string; refusal: string; hint: string }> = [];
          for (const l of leases) {
            const r = await b.resources.release({
              commandId: grantId(),
              leaseId: l.id,
              reason: 'returned',
              caller: { sessionId: session },
              contractProtection: (o.contractProtection ?? 'free') as 'needed' | 'free',
              ...(o.outcome ? { outcome: o.outcome as 'ok' } : {}),
            });
            if (r.refusal) refusals.push({ leaseId: l.id, refusal: r.refusal, hint: releaseHint(r.next, given, session) });
            else released.push(l.id);
          }
          if (refusals.length > 0) process.exitCode = 1;
          emit(io, o.json, { requestKey: key, released, refusals }, () => {
            for (const id of released) io.out(`released ${id}`);
            for (const r of refusals) io.err(`refused ${r.leaseId}: ${r.refusal}${r.hint ? `. ${r.hint}` : ''}`);
          });
        },
        { quiet: true, json: o.json ?? false },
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
  configCmd
    .command('reload')
    .description('reload resources.d into the resident server without restarting it')
    .option('--json', 'print JSON')
    .action(async (o: { json?: boolean }) => {
      const r = await withBackend(io, async (b) => b.reloadConfig(), { serverOnly: true, json: o.json });
      if (r) emit(io, o.json, r, () => io.out(`configuration reloaded (${r.resources} resources, ${r.active} active, ${r.inactive} inactive${r.changed ? ', changed' : ', unchanged'})`));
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
          if (r?.judgmentReadsFiles) io.out('    a judgment run that uses it can read files outside its folder (its sandbox stops writing, not reading)');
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
    .option('--resource <id>', 'a resource plugin: test it against this resource file of the home (config/resources.d) instead of the generic probe')
    .action(async (id: string, o: { resource?: string }) => {
      try {
        const results = await testPlugin(id, o.resource !== undefined ? { resource: o.resource } : {});
        for (const r of results) io.out(`${r.status.padEnd(4)}  ${r.suite}: ${r.name}${r.message ? ` (${r.message})` : ''}`);
        const failed = results.filter((r) => r.status === 'fail').length;
        io.out(`${results.filter((r) => r.status === 'pass').length} passed, ${failed} failed, ${results.filter((r) => r.status === 'skip').length} skipped`);
        if (failed > 0) process.exitCode = 1;
      } catch (e) {
        process.exitCode = reportFailure(io, e);
      }
    });

  registerChat(program, io, { withBackend, emit, newCommandId });
  registerOps(program, io, { reportFailure, emit });
  registerAuditCommands(program, { io, emit: (json, value, human) => emit(io, json, value, human), withBackend: async (fn, o) => void (await withBackend(io, fn, { quiet: true, ...o })), commandId: newCommandId });
  // Pack commands (`kim <pack id> <name>`) come last, so a pack id equal to a built-in name is seen; a failure here never touches the others.
  const packWarnings = registerPackCommands(program, deps.packCommands);
  // A refused pack command is silent on other runs; it is said when the user names that pack.
  for (const w of packWarnings) if (argv[0] !== undefined && w.startsWith(`pack ${argv[0]}:`)) io.err(w);

  // `kim "<text>"` is `kim chat "<text>"` when the text is a sentence.
  const commandNames = new Set([...program.commands.flatMap((c) => [c.name(), ...c.aliases()]), 'help']);
  // One word that is no command must not become a task: refuse it and name the command it probably meant.
  const nested = new Map<string, string>();
  for (const c of program.commands) for (const sub of c.commands) if (!nested.has(sub.name()) || c.name() === 'auth') nested.set(sub.name(), `kim ${c.name()} ${sub.name()}`);
  const slip = unknownWord(argv, commandNames, nested);
  if (slip !== null) {
    io.err(`error: unknown command '${slip.word}'${slip.command === null ? '; kim --help lists the commands' : `, did you mean \`${slip.command}\`?`} (nothing was sent; to send it as a request, write it as a sentence or use kim chat "<text>")`);
    process.exitCode = 1;
    return;
  }
  addTextFileOptions(program);
  await program.parseAsync(grantRunArgv(bareChatArgv(argv)), { from: 'user' });
}
