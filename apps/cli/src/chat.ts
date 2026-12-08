import { createInterface } from 'node:readline';
import type { Command } from 'commander';
import { sleep } from '@kimbiseo/contracts';
import type { AskView } from '@kimbiseo/contracts';
import { listPlugins } from '@kimbiseo/host';
import type { Backend } from './backend.js';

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
const VALUE_OPTIONS = new Set(['--task', '--wait', '--command-id']);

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
  if (positional.length !== 1 || commandNames.has(positional[0] as string)) return argv;
  return ['chat', ...argv];
}

async function judgmentInstalled(): Promise<boolean> {
  try {
    return (await listPlugins()).some((p) => p.slot === 'judgment' && p.status === 'loaded');
  } catch {
    return false;
  }
}

type Sent = { ok: true; entry: 'inbox'; id: string } | { ok: true; entry: 'thread'; taskId: string; seq: number } | { ok: false; reason: string };

/** Writes one entry: an inbox row, or a thread entry by the user when a task is given. The command id makes a repeat write nothing. */
async function sendEntry(b: Backend, commandId: string, text: string, taskId: string | null): Promise<Sent> {
  if (taskId) {
    const r = await b.ledger.addThread({ commandId, taskId, by: AUTHOR, kind: 'comment', text, runId: null, ref: null });
    return r.ok ? { ok: true, entry: 'thread', taskId, seq: r.seq } : { ok: false, reason: r.reason };
  }
  const r = await b.ledger.addInbox({ commandId, by: AUTHOR, text, channel: CHANNEL });
  return { ok: true, entry: 'inbox', id: r.id };
}

function describeSent(s: Extract<Sent, { ok: true }>): string {
  return s.entry === 'inbox' ? `sent: inbox entry ${s.id}` : `sent: thread entry ${s.seq} on task ${s.taskId}`;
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
async function answerAsk(b: Backend, ask: AskView, typed: string): Promise<string> {
  const a = answerFor(ask, typed);
  if (!a.ok) return a.reason;
  const task = await b.ledger.get({ id: ask.taskId });
  if (!task) return `no such task ${ask.taskId}`;
  const r = await b.ledger.transition({ commandId: `chat-answer:${ask.id}`, taskId: ask.taskId, event: 'answer', rev: task.rev, actor: AUTHOR, evidence: { askId: ask.id, answer: a.answer, answeredBy: AUTHOR } });
  return r.ok ? `answered: task ${r.taskId} is now ${r.state}` : `the answer was refused: ${r.reason}`;
}

const HELP = ['type a sentence and press enter to send it as one entry;', '/answer <n> <option number or words>   answer open question n', '/task <id>   send the next lines as comments on this task;  /inbox   back to new requests', '/quit   leave (also end of input or Ctrl-C)'].join('\n');

/** The interactive loop: every typed line is one entry; replies and open questions show up in place. Ends on end of input or /quit. */
export async function chatLoop(b: Backend, io: ChatIo, o: { task?: string; pollMs: number; hasJudgment?: () => Promise<boolean> }): Promise<void> {
  const input = io.input ?? process.stdin;
  const rl = createInterface({ input, terminal: false });
  let current: string | null = o.task ?? null;
  const asks = new Map<number, AskView>();
  const shownAsks = new Set<string>();
  const shownReplies = new Set<string>();
  let nextNumber = 1;
  let judgment: boolean | null = null;
  let told = false;

  const note = (line: string) => io.out(line);

  /** Shows what is new since the last look: open questions, and the assistant's replies to the entries of this user. */
  const look = async (first: boolean): Promise<void> => {
    for (const ask of await b.ledger.asks({ status: 'open', limit: 200 })) {
      if (shownAsks.has(ask.id)) continue;
      shownAsks.add(ask.id);
      const n = nextNumber++;
      asks.set(n, ask);
      note(`question [${n}] on task ${ask.taskId} (${ask.kind}): ${ask.question}`);
      if (ask.options.length > 0) note(`  options: ${ask.options.map((x, i) => `${i + 1}) ${x}`).join('  ')}${ask.recommend ? `  (recommended: ${ask.recommend})` : ''}`);
      note(`  answer with: /answer ${n} ${ask.options.length > 0 ? '<option>' : '<words>'}`);
      current = ask.taskId;
    }
    const inbox = await b.ledger.inbox({ statuses: ['clarifying'], limit: 200 });
    for (const e of inbox) {
      if (e.by !== AUTHOR || e.channel !== CHANNEL || e.reply === null || shownReplies.has(`${e.id}:${e.status}`)) continue;
      shownReplies.add(`${e.id}:${e.status}`);
      if (!first) note(`assistant: ${e.reply}`);
    }
    for (const x of await b.ledger.recentExchanges({ by: AUTHOR, channel: CHANNEL, limit: 20 })) {
      if (shownReplies.has(`${x.entryId}:${x.outcome.status}`)) continue;
      shownReplies.add(`${x.entryId}:${x.outcome.status}`);
      if (first) continue; // what was said before this session is history, not news
      if (x.assistant) note(`assistant: ${x.assistant}`);
      if (x.outcome.taskId) {
        note(`  ${x.outcome.status === 'created' ? 'created' : x.outcome.status === 'routed' ? 'added to' : 'dropped:'} task ${x.outcome.taskId}${x.outcome.reason ? ` (${x.outcome.reason})` : ''}`);
        if (x.outcome.status !== 'dropped') current = x.outcome.taskId;
      } else if (x.outcome.reason) note(`  dropped: ${x.outcome.reason}`);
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
      current = taskCmd[1] as string;
      note(`the next lines are comments on task ${current}`);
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
    .argument('[text]', 'one sentence to send (without it, an interactive conversation opens in this terminal)')
    .option('--task <id>', 'send the sentence as a comment on this task instead of as a new request')
    .option('--wait <seconds>', 'one-shot: wait up to this long for the assistant\'s reply', '0')
    .option('--command-id <id>', 'one-shot: the command id, so that a repeat writes nothing')
    .option('--json', 'one-shot: print one JSON document')
    .description('talk to KimBiseo in plain sentences: `kim chat "<text>"` sends one and exits, `kim chat` opens a conversation; `kim "<text>"` is the same as the first form')
    .action(async (text: string | undefined, o: { task?: string; wait: string; commandId?: string; json?: boolean }) => {
      const pollMs = Number(process.env.KIM_CHAT_POLL_MS ?? '2000');
      if (text === undefined) {
        if (o.json || o.commandId) {
          io.err('error: --json and --command-id are for the one-shot form; give the text');
          process.exitCode = 1;
          return;
        }
        await d.withBackend(io, (b) => chatLoop(b, io, { ...(o.task ? { task: o.task } : {}), pollMs: Number.isFinite(pollMs) && pollMs > 0 ? pollMs : 2000 }), { quiet: true });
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
          const sent = await sendEntry(b, commandId, text, o.task ?? null);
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
