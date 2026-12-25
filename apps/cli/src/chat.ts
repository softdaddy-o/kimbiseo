import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Command } from 'commander';
import { actionKindOfAsk, formatTaskId, isHumanActor, parseTaskId, readySentence, recordedWords, sleep } from '@kimbiseo/contracts';
import type { AskView } from '@kimbiseo/contracts';
import { listPlugins } from '@kimbiseo/host';
import type { Backend } from './backend.js';
import { FILE_HELP, textFrom } from './text-input.js';

// `kim chat`: the sentence entrance on the command line (roadmap CH2a). Pure CLI: it writes entries through the ledger contract
// and reads replies back from it; it opens no window, browser, page or server. The entry is interpreted by a judgment run (CH2b-2),
// not here: with no judgment plugin installed an entry stays `new` and the command says so.

export interface ChatIo {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Where the interactive loop reads lines from. Default: standard input. */
  input?: NodeJS.ReadableStream;
}

export interface ChatDeps {
  withBackend: <T>(io: ChatIo, fn: (b: Backend) => Promise<T>, o?: { quiet?: boolean; json?: boolean }) => Promise<T | undefined>;
  emit: (io: ChatIo, json: boolean | undefined, value: unknown, human: () => void) => void;
  newCommandId: (prefix: string) => string;
}

const AUTHOR = 'user';
const CHANNEL = 'cli';
const NO_JUDGMENT = 'no judgment plugin is installed, so the entry stays new until one is';
/** Options that take a value, so that the bare form can tell the text from an option value. */
const VALUE_OPTIONS = new Set(['--task', '--wait', '--command-id', '--owner-words']);

/**
 * The bare form `kim "<text>" [--task <id>]`: when the only positional argument is not a command name, it is the text of
 * `kim chat`. A word that is a command name runs the command, and two or more positional words are not text (`kim do x` stays an
 * unknown command). Returns the arguments to parse.
 */
export function bareChatArgv(argv: string[], commandNames: ReadonlySet<string>): string[] {
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === '-h' || a === '--help' || a === '-V' || a === '--version') return argv;
    if (a.startsWith('-')) {
      if (VALUE_OPTIONS.has(a)) i++;
      continue;
    }
    positional.push(a);
  }
  const word = positional[0] as string;
  if (positional.length !== 1 || commandNames.has(word)) return argv;
  // A single word that is one slip away from a command name is a typo, not a sentence: the parser answers with its own suggestion.
  if (word.length >= 4 && !/\s/.test(word) && [...commandNames].some((c) => nearMiss(word, c))) return argv;
  return ['chat', ...argv];
}

/** Words a user tries for a command that is named differently; the answer says the real command. */
const COMMAND_GUESSES: Readonly<Record<string, string>> = { resources: 'kim machines', resource: 'kim machines', whoami: 'kim auth whoami', tasks: 'kim ls', list: 'kim ls' };

/** Sub-command names that are also ordinary words: a lone one may be text, so it is not refused. */
const PLAIN_WORDS: ReadonlySet<string> = new Set(['test', 'start', 'wait', 'check', 'add', 'remove', 'set', 'request', 'title', 'map', 'install', 'away', 'progress']);

/**
 * A single bare word that names a sub-command of another command (`whoami` is `auth whoami`), or a guess from the table above, is
 * a slip, not a request: it must not become a task. Returns the command to suggest, or null when the word may be text.
 * `nested` maps a sub-command name to the full command that has it.
 */
export function mistypedCommand(argv: string[], commandNames: ReadonlySet<string>, nested: ReadonlyMap<string, string>): { word: string; command: string } | null {
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === '-h' || a === '--help' || a === '-V' || a === '--version') return null;
    if (a.startsWith('-')) {
      if (VALUE_OPTIONS.has(a)) i++;
      continue;
    }
    positional.push(a);
  }
  const word = positional[0];
  if (positional.length !== 1 || word === undefined || commandNames.has(word) || /\s/.test(word)) return null;
  const lower = word.toLowerCase();
  if (PLAIN_WORDS.has(lower)) return null;
  const command = nested.get(lower) ?? COMMAND_GUESSES[lower];
  return command === undefined ? null : { word, command };
}

/** One insertion, deletion, replacement or swap of two neighbours turns one word into the other. */
function nearMiss(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const diff: number[] = [];
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff.push(i);
    if (diff.length === 1) return true;
    return diff.length === 2 && diff[1] === (diff[0] as number) + 1 && a[diff[0] as number] === b[diff[1] as number] && a[diff[1] as number] === b[diff[0] as number];
  }
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && long[i] === short[i]) i++;
  return long.slice(i + 1) === short.slice(i);
}

async function judgmentInstalled(): Promise<boolean> {
  try {
    return (await listPlugins()).some((p) => p.slot === 'judgment' && p.status === 'loaded');
  } catch {
    return false;
  }
}

type Sent = { ok: true; entry: 'inbox'; id: string } | { ok: true; entry: 'thread'; taskId: string; seq: number; by: string } | { ok: false; reason: string };

/** Writes one entry: an inbox row, or a thread entry by the user when a task is given. The command id makes a repeat write nothing. */
/** The longest sentence that is sent as one entry. It goes into a judgment prompt, so it is bounded here, at the entrance. */
export const MAX_ENTRY_CHARS = 4000;

/** The text of an entry that records words of the owner: the passages it does not hold yet come first, in quotation marks. */
export function withOwnerWords(text: string | undefined, words: readonly string[]): string {
  const missing = recordedWords(text ?? '', { ownerWords: words })!.missing;
  return [...missing.filter((w) => w.trim() !== '').map((w) => `"${w.trim()}"`), ...(text === undefined ? [] : [text])].join('\n\n');
}

async function sendEntry(b: Backend, commandId: string, text: string, taskId: string | null, ownerWords: string[] = []): Promise<Sent> {
  if (text.length > MAX_ENTRY_CHARS) return { ok: false, reason: `the text is ${text.length} characters; at most ${MAX_ENTRY_CHARS} are sent as one entry. Shorten it or split it.` };
  const reused = { ok: false as const, reason: `command id ${commandId} was already used for another kind of entry; nothing was written` };
  try {
    if (taskId) {
      const r = await b.ledger.addThread({ commandId, taskId, by: AUTHOR, kind: 'comment', text, runId: null, ref: ownerWords.length > 0 ? { ownerWords } : null });
      if (!r.ok) return { ok: false, reason: r.reason };
      // A repeated command id gives back the first answer as it was; one of another kind has no `seq`, and nothing was written here.
      return typeof r.seq === 'number' ? { ok: true, entry: 'thread', taskId, seq: r.seq, by: r.by ?? AUTHOR } : reused;
    }
    const r = await b.ledger.addInbox({ commandId, by: AUTHOR, text, channel: CHANNEL });
    return typeof r.id === 'string' ? { ok: true, entry: 'inbox', id: r.id } : reused;
  } catch (e) {
    // With response checks on, the contract refuses the first answer of the other kind before this code sees it.
    if (/response invalid/.test((e as Error).message)) return reused;
    throw e;
  }
}

function describeSent(s: Extract<Sent, { ok: true }>): string {
  if (s.entry === 'inbox') return `sent: inbox entry ${s.id}`;
  const sent = `sent: thread entry ${s.seq} on task ${formatTaskId(s.taskId)}`;
  return s.by === 'unknown' ? `${sent}\nrecorded for an unknown caller, not for the owner: it is in the thread, and no judgment run reads it` : sent;
}

/** The answer a typed reply stands for: an option (by its number or its words) or, for a question with no options, free text. */
export function answerFor(ask: Pick<AskView, 'options'>, typed: string): { ok: true; answer: Record<string, unknown> } | { ok: false; reason: string } {
  const text = typed.trim();
  if (text === '') return { ok: false, reason: 'an answer is empty' };
  if (ask.options.length === 0) return { ok: true, answer: { text } };
  const n = /^\d+$/.test(text) ? Number(text) : 0;
  const byNumber = n >= 1 && n <= ask.options.length ? ask.options[n - 1] : undefined;
  const byWords = ask.options.find((o) => o.toLowerCase() === text.toLowerCase());
  const choice = byNumber ?? byWords;
  if (choice === undefined) return { ok: false, reason: `pick one of the options: ${ask.options.map((o, i) => `${i + 1}) ${o}`).join('  ')}` };
  return { ok: true, answer: { choice } };
}

/** Records the user's answer to an open question as one V14 answer. The command id is the question, so a repeat writes nothing. */
/** The answer to a specification question (SP1b): the one option (`accept-recommended`, by number or words), or a JSON object `{"values": {path: value}, "approve": true}`. */
export function specGapAnswerFor(ask: Pick<AskView, 'options'>, typed: string): { ok: true; answer: Record<string, unknown> } | { ok: false; reason: string } {
  const text = typed.trim();
  if (text.startsWith('{')) {
    try {
      const v = JSON.parse(text) as unknown;
      if (typeof v === 'object' && v !== null && 'text' in v) return { ok: false, reason: 'words are not given as JSON' };
      if (typeof v === 'object' && v !== null && !Array.isArray(v)) return { ok: true, answer: v as Record<string, unknown> };
    } catch {
      // falls through to the reason below
    }
    return { ok: false, reason: 'the answer is not a JSON object' };
  }
  if (ask.options.length === 0) return { ok: false, reason: 'this question has no recommended value for every item: answer with {"values": {"<path>": <value>}}' };
  const a = answerFor(ask, text);
  return a.ok ? { ok: true, answer: { choice: 'accept-recommended' } } : a;
}

/** A question that asks for values of a specification (the kind of act `answer`): it is answered by `answerSpecGap`, not by a task transition. */
const isSpecQuestion = (ask: AskView): boolean => actionKindOfAsk(ask.kind) === 'answer';

/** How to answer in own words from here: a typed line that names no option is never taken as words, so a mistyped option is not an answer. */
const ownWordsHint = (ask: AskView): string => `; or in your own words: kim todo answer ask:${ask.id} --text "..."`;

/** The sentence of a question that was read for, as the card shows it: what follows from each option, the recommendation, and that something newer was said. */
function sentenceLines(b: NonNullable<ReturnType<typeof readySentence>>, ask: AskView): string[] {
  const of = (id: string) => b.options.find((o) => o.id === id);
  return [
    ...(ask.rereadSince ? ['  something was said after this was written; it is being read for'] : []),
    ...ask.options.map((id, i) => `  ${i + 1}) ${of(id)?.label ?? id}: ${of(id)?.effect ?? ''}${of(id)?.limits ? ` (limits: ${of(id)!.limits})` : ''}`),
    `  recommended: ${of(b.recommend)?.label ?? b.recommend}. ${b.recommendWhy}`,
  ];
}

/** What a coordinator wrote after the sentence that was answered (question-brief.md). */
async function sinceLines(b: Backend, ask: AskView): Promise<string> {
  const seen = readySentence(ask.brief);
  if (!seen) return '';
  return (await b.ledger.writtenSince({ askId: ask.id, seenAt: seen.at }).catch(() => [])).map((s) => `\n  written after the question: ${formatTaskId(s.taskId)} entry ${s.seq}: ${s.text}`).join('');
}

async function answerAsk(b: Backend, ask: AskView, typed: string): Promise<string> {
  if (isSpecQuestion(ask)) {
    const g = specGapAnswerFor(ask, typed);
    if (!g.ok) return g.reason + ownWordsHint(ask);
    const r = await b.ledger.answerSpecGap({ commandId: `chat-answer:${ask.id}`, askId: ask.id, answer: g.answer, actor: AUTHOR } as never);
    if (!r.ok) return `the answer was refused: ${r.reason}`;
    return `answered: the specification of ${r.ownerKind} ${r.ownerId} is now ${r.specState}${r.outcome === 'asked' ? ' (one more question was asked)' : r.outcome === 'split-requested' ? ' (it is too big to settle in two questions: it is to be split)' : ''}${await sinceLines(b, ask)}`;
  }
  const a = answerFor(ask, typed);
  if (!a.ok) return a.reason + ownWordsHint(ask);
  if (ask.taskId === null) return 'this question belongs to a milestone and cannot be answered here';
  const task = await b.ledger.get({ id: ask.taskId });
  if (!task) return `no such task ${formatTaskId(ask.taskId)}`;
  const r = await b.ledger.transition({ commandId: `chat-answer:${ask.id}`, taskId: ask.taskId, event: 'answer', rev: task.rev, actor: AUTHOR, evidence: { askId: ask.id, answer: a.answer, answeredBy: AUTHOR } });
  if (!r.ok) return `the answer was refused: ${r.reason}`;
  // The command id is the question, so an answer sent twice (or from another session) gives back the first one: say which answer stands.
  const stored = (await b.ledger.asks({ taskId: ask.taskId, limit: 1000 })).find((x) => x.id === ask.id);
  if (stored && stored.status === 'answered' && JSON.stringify(stored.answer) !== JSON.stringify(a.answer)) return `already answered: ${JSON.stringify(stored.answer)} stands; this answer was not recorded`;
  return `answered: task ${formatTaskId(r.taskId)} is now ${r.state}${await sinceLines(b, ask)}`;
}

const HELP = ['type a sentence and press enter to send it as one entry;', '/answer <n> <option number or words>   answer open question n', '/task <n>   send the next lines as comments on this task;  /inbox   back to new requests', '/quit   leave (also end of input or Ctrl-C)'].join('\n');

/** The interactive loop: every typed line is one entry; replies and open questions show up in place. Ends on end of input or /quit. */
function readTold(file: string): string[] {
  try {
    const v = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function writeTold(file: string, ids: Set<string>): void {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify([...ids].slice(-100)));
    renameSync(tmp, file); // whole or not at all
  } catch {
    // a display memory only: when it cannot be written the line may repeat; no half-written file is left behind
    try {
      unlinkSync(tmp);
    } catch {
      // nothing to remove
    }
  }
}

export async function chatLoop(b: Backend, io: ChatIo, o: { task?: string; pollMs: number; hasJudgment?: () => Promise<boolean> }): Promise<void> {
  const input = io.input ?? process.stdin;
  const rl = createInterface({ input, terminal: false });
  let current: string | null = o.task === undefined ? null : (parseTaskId(o.task.trim()) ?? o.task);
  const asks = new Map<number, AskView>();
  const shownAsks = new Set<string>();
  const shownReplies = new Set<string>();
  let nextNumber = 1;
  let judgment: boolean | null = null;
  let told = false;
  /** Entries whose closing for lack of an answer was already told to this user. A display memory of the CLI (a file in the data home), not ledger state: lost, it only repeats a line. */
  const shownExpiry = join(b.home ?? '', 'chat-expiry-shown.json');
  const expiryTold = new Set<string>(b.home ? readTold(shownExpiry) : []);
  let toldChanged = false;

  const note = (line: string) => io.out(line);
  const switchTo = (taskId: string): void => {
    if (current === taskId) return;
    current = taskId;
    note(`the next lines are comments on task ${formatTaskId(taskId)} (/inbox for a new request)`);
  };

  /** Shows what is new since the last look: open questions, and the assistant's replies to the entries of this user. */
  const look = async (first: boolean): Promise<void> => {
    for (const ask of await b.ledger.asks({ status: 'open', limit: 200, audience: 'owner' })) {
      // A question owned by a milestone has no task: only a specification question (the kind of act `answer`) is answered here.
      if (ask.taskId === null && !isSpecQuestion(ask)) continue;
      if (shownAsks.has(ask.id)) continue;
      shownAsks.add(ask.id);
      const n = nextNumber++;
      asks.set(n, ask);
      if (isSpecQuestion(ask)) {
        note(`question [${n}] on ${ask.ownerKind ?? 'milestone'} ${ask.ownerId ?? (ask.taskId ? formatTaskId(ask.taskId) : '-')} (specification): ${readySentence(ask.brief)?.what ?? ask.question}`);
        const spec = readySentence(ask.brief);
        if (spec) sentenceLines(spec, ask).forEach((l) => note(l));
        for (const item of ask.items ?? []) note(`  - ${item.path} (${item.reason})${item.recommend !== undefined ? `: recommended ${JSON.stringify(item.recommend)}` : ': no recommendation, give a value'}`);
        note(`  answer with: /answer ${n} ${ask.options.length > 0 ? '1   (accept every recommended value and approve)' : '{"values": {"<path>": <value>}}'}`);
        continue;
      }
      const said = readySentence(ask.brief);
      note(`question [${n}] on task ${ask.taskId ? formatTaskId(ask.taskId) : '-'} (${ask.kind}): ${said?.what ?? ask.question}`);
      if (said) sentenceLines(said, ask).forEach((l) => note(l));
      else if (ask.options.length > 0) note(`  options: ${ask.options.map((x, i) => `${i + 1}) ${x}`).join('  ')}${ask.recommend ? `  (recommended: ${ask.recommend})` : ''}`);
      note(`  answer with: /answer ${n} ${ask.options.length > 0 ? '<option>' : '<words>'}`);
      // What was open before this session started is history: it does not take the next lines.
      if (!first && ask.taskId !== null) switchTo(ask.taskId);
    }
    const inbox = await b.ledger.inbox({ statuses: ['clarifying'], limit: 200 });
    for (const e of inbox) {
      if (!isHumanActor(e.by) || e.channel !== CHANNEL || e.reply === null || shownReplies.has(`${e.id}:${e.status}`)) continue;
      shownReplies.add(`${e.id}:${e.status}`);
      note(`assistant: ${e.reply}  (about: "${e.text.length > 80 ? `${e.text.slice(0, 77)}...` : e.text}")`); // an open question is a state, so it is shown on the first look too
    }
    for (const x of await b.ledger.recentExchanges({ by: AUTHOR, channel: CHANNEL, limit: 20 })) {
      if (shownReplies.has(`${x.entryId}:${x.outcome.status}`)) continue;
      shownReplies.add(`${x.entryId}:${x.outcome.status}`);
      if (first) {
        // What was said before this session is history, not news; except an entry that was closed because nobody answered it in time (within a week).
        if (x.outcome.reason === 'clarify-expired' && Date.now() - Date.parse(x.at) < 7 * 24 * 3600 * 1000 && !expiryTold.has(x.entryId)) {
          expiryTold.add(x.entryId);
          toldChanged = true;
          note(`closed while you were away, no answer in time: "${x.text}" (send it again if you still want it)`);
        }
        continue;
      }
      if (x.assistant) note(`assistant: ${x.assistant}`);
      if (x.outcome.taskId) {
        note(`  ${x.outcome.status === 'created' ? 'created' : x.outcome.status === 'routed' ? 'added to' : 'dropped:'} task ${x.outcome.taskId ? formatTaskId(x.outcome.taskId) : '-'}${x.outcome.reason ? ` (${x.outcome.reason})` : ''}`);
        if (x.outcome.status !== 'dropped') switchTo(x.outcome.taskId);
      } else if (x.outcome.reason) note(`  dropped: ${x.outcome.reason}`);
    }
    if (toldChanged && b.home) {
      writeTold(shownExpiry, expiryTold);
      toldChanged = false;
    }
  };

  const handle = async (raw: string): Promise<boolean> => {
    const line = raw.trim();
    if (line === '') return true;
    if (line === '/quit' || line === '/exit') return false;
    if (line === '/help') {
      note(HELP);
      return true;
    }
    if (line === '/inbox') {
      current = null;
      note('the next lines are new requests');
      return true;
    }
    const taskCmd = /^\/task\s+(\S+)$/.exec(line);
    if (taskCmd) {
      const typed = parseTaskId(taskCmd[1] as string);
      if (typed === null) {
        note(`"${taskCmd[1]}" is not a task number; use /task 123`);
        return true;
      }
      current = typed;
      note(`the next lines are comments on task ${formatTaskId(current)}`);
      return true;
    }
    const answerCmd = /^\/answer\s+(\d+)\s+(.+)$/.exec(line);
    if (answerCmd) {
      const ask = asks.get(Number(answerCmd[1]));
      note(ask ? await answerAsk(b, ask, answerCmd[2] as string) : `no open question [${answerCmd[1]}]`);
      return true;
    }
    if (line.startsWith('/')) {
      note(`unknown command ${line.split(/\s+/, 1)[0]}; /help lists them`);
      return true;
    }
    const sent = await sendEntry(b, `chat:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`, line, current);
    note(sent.ok ? describeSent(sent) : `refused: ${sent.reason}`);
    if (sent.ok && sent.entry === 'inbox') {
      judgment ??= await (o.hasJudgment ?? judgmentInstalled)();
      if (!judgment && !told) {
        told = true;
        note(NO_JUDGMENT);
      }
    }
    return true;
  };

  // One thing at a time: a poll never runs in the middle of a typed line, and lines typed while the first look is still running wait for it.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn);
    chain = next.catch(() => undefined);
    return next;
  };
  const finished = new Promise<void>((resolve) => {
    // End of input closes the reader, but the lines already typed are still handled; only /quit stops the rest.
    let quit = false;
    rl.on('close', () => resolve());
    rl.on('SIGINT', () => rl.close());
    rl.on('line', (line) => {
      void serial(async () => {
        if (quit) return;
        try {
          if (!(await handle(line))) {
            quit = true;
            rl.close();
          }
        } catch (e) {
          io.err(`error: ${(e as Error).message}`);
        }
      });
    });
  });
  void serial(async () => {
    note('kim chat: type a sentence to send it; /help lists the commands');
    await look(true);
  }).catch((e: unknown) => io.err(`error: ${(e as Error).message}`));
  const timer = setInterval(() => void serial(() => look(false)).catch(() => undefined), o.pollMs);
  await finished;
  clearInterval(timer);
  await chain;
}

export function registerChat(program: Command, io: ChatIo, d: ChatDeps): void {
  program
    .command('chat')
    .argument('[text]', 'the text to send; `-` reads standard input (without any text, an interactive conversation opens in this terminal)')
    .option('--file <path>', 'send the text of this file (`-`: standard input); the safe way to send more than one line')
    .option('--task <id>', 'send the sentence as a comment on this task (123 or #123; quote #123 in a shell, a bare # starts a comment) instead of as a new request')
    .option('--owner-words <words>', 'with --task, for a coordinator: the exact words of the owner that this entry records (again for more passages); put before the text when it does not hold them', (v: string, all: string[]) => [...all, v], [] as string[])
    .option('--wait <seconds>', 'one-shot: wait up to this long for the assistant\'s reply', '0')
    .option('--command-id <id>', 'one-shot: the command id, so that a repeat writes nothing')
    .option('--json', 'one-shot: print one JSON document')
    .description('talk to KimBiseo in plain sentences: `kim chat "<text>"` sends one and exits, `kim chat` opens a conversation; `kim "<text>"` is the same as the first form. ' + FILE_HELP)
    .action(async (given: string | undefined, o: { task?: string; wait: string; commandId?: string; json?: boolean; file?: string; ownerWords: string[] }) => {
      const got = textFrom(given, o.file);
      if (!got.ok) {
        io.err(`error: ${got.reason}`);
        process.exitCode = 2;
        return;
      }
      if (o.ownerWords.length > 0 && o.task === undefined) {
        io.err('error: --owner-words is for a comment on a task; give --task');
        process.exitCode = 2;
        return;
      }
      const text = o.ownerWords.length > 0 ? withOwnerWords(got.text, o.ownerWords) : got.text;
      const pollMs = Number(process.env.KIM_CHAT_POLL_MS ?? '2000');
      if (text === undefined) {
        if (o.json || o.commandId) {
          io.err('error: --json and --command-id are for the one-shot form; give the text');
          process.exitCode = 1;
          return;
        }
        await d.withBackend(
          io,
          async (b) => {
            // With no server this process would be the host and hold the database lock for as long as the conversation is open, so every other
            // command (and the server that waits for the lock) would fail. Nothing new can happen without a server anyway.
            if (b.mode === 'local') {
              io.err('error: no server is running, so a conversation would hold the database and show nothing new; start one with `kim server start`. `kim chat "<text>"` still works without a server.');
              process.exitCode = 1;
              return;
            }
            await chatLoop(b, io, { ...(o.task ? { task: o.task } : {}), pollMs: Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 2000 });
          },
          { quiet: true },
        );
        return;
      }
      if (text.trim() === '') {
        io.err('error: the text is empty');
        process.exitCode = 1;
        return;
      }
      const waitSec = Math.max(0, Number(o.wait) || 0);
      await d.withBackend(
        io,
        async (b) => {
          const commandId = o.commandId ?? d.newCommandId('chat');
          const sent = await sendEntry(b, commandId, text, o.task === undefined ? null : (parseTaskId(o.task.trim()) ?? o.task), o.ownerWords);
          if (!sent.ok) {
            d.emit(io, o.json, { ok: false, reason: sent.reason, commandId }, () => io.err(`refused: ${sent.reason}`));
            process.exitCode = 1;
            return;
          }
          const judgment = sent.entry === 'inbox' ? await judgmentInstalled() : true;
          let reply: string | null = null;
          let status: string | null = sent.entry === 'inbox' ? 'new' : null;
          if (sent.entry === 'inbox' && judgment && waitSec > 0) {
            const end = Date.now() + waitSec * 1000;
            while (Date.now() < end) {
              const row = (await b.ledger.inbox({ limit: 1000 })).find((e) => e.id === sent.id);
              if (row && row.status !== 'new') {
                status = row.status;
                reply = row.reply;
                break;
              }
              await sleep(200);
            }
          }
          d.emit(io, o.json, { commandId, ...sent, judgment, status, reply }, () => {
            io.out(describeSent(sent));
            if (sent.entry === 'inbox' && !judgment) io.out(NO_JUDGMENT);
            else if (reply) io.out(`assistant: ${reply}`);
            else if (sent.entry === 'inbox') io.out('waiting for the judgment run; see the reply with `kim chat` or `kim show <task>`');
          });
        },
        { quiet: true, json: o.json ?? false },
      );
    });
}
