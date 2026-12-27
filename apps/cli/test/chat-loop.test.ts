import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { AskView, InboxView, RecentExchange } from '@kimbiseo/contracts';
import { MAX_ENTRY_CHARS, answerFor, bareChatArgv, chatLoop, specGapAnswerFor, unknownWord } from '../src/chat.js';
import type { Backend } from '../src/backend.js';

// The conversation loop and the argument rules against a stand-in ledger: no process, no socket, no database.

const COMMANDS = new Set(['run', 'show', 'status', 'chat', 'help', 'take']);

describe('bareChatArgv: `kim "<sentence>"` is `kim chat "<sentence>"`', () => {
  it('turns a sentence or a text file into chat, keeping the options', () => {
    expect(bareChatArgv(['fix the build'])).toEqual(['chat', 'fix the build']);
    expect(bareChatArgv(['fix the build', '--task', 'task-1'])).toEqual(['chat', 'fix the build', '--task', 'task-1']);
    expect(bareChatArgv(['--task', 'task-1', 'fix it'])).toEqual(['chat', '--task', 'task-1', 'fix it']);
    expect(bareChatArgv(['--file', 'a.txt', '--task', '7'])).toEqual(['chat', '--file', 'a.txt', '--task', '7']);
  });

  it('leaves one word, a command, several words, help and version alone', () => {
    for (const argv of [['hello'], ['hello', '--json'], ['status'], ['do', 'x'], ['show', 'task-1'], ['chat', 'hi'], ['--help'], ['fix the build', '--help'], ['-V'], [], ['--task', 'task-1']]) expect(bareChatArgv(argv)).toEqual(argv);
  });
});

describe('unknownWord: one word that is no command is refused, never sent', () => {
  const nested = new Map([['whoami', 'kim auth whoami'], ['test', 'kim plugin test']]);
  const said = (...argv: string[]) => unknownWord(argv, COMMANDS, nested);
  it('names the command it probably meant, or none', () => {
    expect(said('whoami')).toEqual({ word: 'whoami', command: 'kim auth whoami' });
    expect(said('whoami', '--json')?.command).toBe('kim auth whoami');
    expect(said('--task', '12', 'test')?.command).toBe('kim plugin test');
    expect(said('resources')?.command).toBe('kim machines');
    expect(said('doctor')?.command).toBe('kim health');
    expect(said('stauts')?.command).toBe('kim status');
    expect(said('shw')?.command).toBe('kim show');
    expect(said('hello')).toEqual({ word: 'hello', command: null });
    expect(said('hello', '--task', '12')).toEqual({ word: 'hello', command: null });
  });
  it('says nothing for a command, a sentence, several words, a text file and help', () => {
    for (const argv of [['status'], ['fix the build'], ['whoami', 'x'], ['chat', 'hello'], ['--file', 'a.txt'], ['doctor', '--help'], []]) expect(said(...argv)).toBeNull();
  });
});

describe('answerFor: a typed answer is chosen, not interpreted', () => {
  const ask = { options: ['a', 'b'] };
  it('takes an option by its number or its words, and refuses anything else', () => {
    expect(answerFor(ask, '2')).toEqual({ ok: true, answer: { choice: 'b' } });
    expect(answerFor(ask, 'A')).toEqual({ ok: true, answer: { choice: 'a' } });
    expect(answerFor(ask, '3')).toMatchObject({ ok: false });
    expect(answerFor(ask, 'go with a please')).toMatchObject({ ok: false });
    expect(answerFor(ask, '  ')).toMatchObject({ ok: false });
  });
  it('takes free words for a question with no options', () => {
    expect(answerFor({ options: [] }, ' use the staging server ')).toEqual({ ok: true, answer: { text: 'use the staging server' } });
  });
});

const ask = (id: string, over: Partial<AskView> = {}): AskView => ({
  id,
  taskId: 'task-1',
  kind: 'direction',
  subject: 's',
  question: 'Which way?',
  options: ['a', 'b'],
  recommend: 'a',
  reversible: true,
  status: 'open',
  createdAt: '2026-01-01T00:00:00.000Z',
  answeredAt: null,
  answer: null,
  answeredBy: null,
  fromWait: null,
  ...over,
}) as AskView;

/** A ledger that keeps what the loop writes and lets the test add replies and questions while the loop runs. */
function stub() {
  const state = {
    asks: [] as AskView[],
    inbox: [] as InboxView[],
    exchanges: [] as RecentExchange[],
    written: [] as Array<{ kind: 'inbox' | 'thread'; commandId: string; text: string; taskId?: string }>,
    transitions: [] as Array<{ commandId: string; evidence: Record<string, unknown>; taskId: string; rev: number }>,
    answered: new Set<string>(),
    specAnswers: [] as Array<{ commandId: string; askId: string; answer: Record<string, unknown>; actor: string }>,
  };
  const ledger = {
    async asks(r?: { status?: string }) {
      return r?.status === 'open' ? state.asks.filter((a) => a.status === 'open') : state.asks;
    },
    async inbox() {
      return state.inbox;
    },
    async recentExchanges() {
      return state.exchanges;
    },
    async addInbox(r: { commandId: string; text: string }) {
      if (!state.written.some((w) => w.commandId === r.commandId)) state.written.push({ kind: 'inbox', commandId: r.commandId, text: r.text });
      return { ok: true as const, id: `inbox-${state.written.length}` };
    },
    async addThread(r: { commandId: string; text: string; taskId: string }) {
      if (!state.written.some((w) => w.commandId === r.commandId)) state.written.push({ kind: 'thread', commandId: r.commandId, text: r.text, taskId: r.taskId });
      return { ok: true as const, seq: state.written.length };
    },
    async writtenSince(r: { seenAt: string }) {
      return [{ taskId: '1', seq: 9, at: r.seenAt, text: 'left is broken' }];
    },
    async get() {
      return { id: 'task-1', rev: 7 };
    },
    async transition(r: { commandId: string; evidence: Record<string, unknown>; taskId: string; rev: number }) {
      if (state.answered.has(r.commandId)) return { ok: true as const, taskId: r.taskId, state: 'ready' };
      state.answered.add(r.commandId);
      state.transitions.push(r);
      const a = state.asks.find((x) => x.id === r.evidence.askId);
      if (a) Object.assign(a, { status: 'answered', answer: r.evidence.answer, answeredBy: 'user' });
      return { ok: true as const, taskId: r.taskId, state: 'ready' };
    },
    async answerSpecGap(r: { commandId: string; askId: string; answer: Record<string, unknown>; actor: string }) {
      state.specAnswers.push(r);
      const a = state.asks.find((x) => x.id === r.askId);
      if (a) Object.assign(a, { status: 'answered', answer: r.answer, answeredBy: r.actor });
      return { ok: true as const, ownerKind: (a?.ownerKind ?? 'milestone') as 'task' | 'milestone', ownerId: a?.ownerId ?? 'm1', specRev: 2, specState: 'approved' as const, outcome: 'approved' };
    },
  };
  return { state, backend: { ledger } as unknown as Backend };
}

function run(backend: Backend, o: { task?: string; hasJudgment?: boolean } = {}) {
  const input = new PassThrough();
  const lines: string[] = [];
  const done = chatLoop(backend, { out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), input }, { ...(o.task ? { task: o.task } : {}), pollMs: 20, hasJudgment: async () => o.hasJudgment ?? true });
  const until = async (what: string, pred: () => boolean) => {
    const end = Date.now() + 5000;
    while (!pred()) {
      if (Date.now() > end) throw new Error(`timed out: ${what}\n${lines.join('\n')}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  return { input, lines, done, until, type: (t: string) => input.write(`${t}\n`), end: () => input.end() };
}

describe('specGapAnswerFor: the answer to a specification question', () => {
  it('takes the one option as accept-recommended, a JSON object as it is, and refuses the rest', () => {
    expect(specGapAnswerFor({ options: ['accept-recommended'] }, '1')).toEqual({ ok: true, answer: { choice: 'accept-recommended' } });
    expect(specGapAnswerFor({ options: ['accept-recommended'] }, 'accept-recommended')).toEqual({ ok: true, answer: { choice: 'accept-recommended' } });
    expect(specGapAnswerFor({ options: ['accept-recommended'] }, '2')).toMatchObject({ ok: false });
    expect(specGapAnswerFor({ options: [] }, '{"values": {"budget": {"maxTurns": 5, "maxMinutes": 9}}, "approve": true}')).toEqual({ ok: true, answer: { values: { budget: { maxTurns: 5, maxMinutes: 9 } }, approve: true } });
    expect(specGapAnswerFor({ options: [] }, 'yes')).toMatchObject({ ok: false });
    expect(specGapAnswerFor({ options: ['accept-recommended'] }, '{oops')).toMatchObject({ ok: false, reason: 'the answer is not a JSON object' });
    expect(specGapAnswerFor({ options: [] }, '{"text": "my own words"}')).toMatchObject({ ok: false, reason: 'words are not given as JSON' });
  });
});

describe('kim chat conversation loop', () => {
  it('a question that was read for is shown with its sentence, and the answer says what was written after it (2198)', async () => {
    const { state, backend } = stub();
    const brief = { state: 'ready', what: 'Shall it go left?', options: [{ id: 'a', label: 'Left', effect: 'It goes left.', limits: 'Not today.' }, { id: 'b', label: 'Right', effect: 'It goes right.' }], recommend: 'b', recommendWhy: 'It is shorter.', checks: [], searched: [], source: null, by: 'judgment', at: '2026-01-01T00:00:00.000Z' };
    state.asks.push({ id: 'q1', taskId: '1', kind: 'decision', subject: 's', question: 'raw text', options: ['a', 'b'], recommend: 'b', status: 'open', createdAt: '2026-01-01T00:00:00.000Z', brief, rereadSince: '2026-01-01T01:00:00.000Z' } as unknown as AskView);
    const c = run(backend);
    await c.until('question shown', () => c.lines.some((l) => l.includes('Shall it go left?')));
    const shown = c.lines.join('\n');
    expect(shown).not.toContain('raw text');
    expect(shown).toContain('1) Left: It goes left. (limits: Not today.)');
    expect(shown).toContain('recommended: Right. It is shorter.');
    expect(shown).toContain('something was said after this was written');
    c.type('/answer 1 2');
    await c.until('answered', () => c.lines.some((l) => l.includes('answered: task')));
    expect(c.lines.join('\n')).toContain('written after the question: #1 entry 9: left is broken');
    c.end();
    await c.done;
  });

  it('the answer to a specification question says it too', async () => {
    const { state, backend } = stub();
    const brief = { state: 'ready', what: 'Is this the goal?', options: [{ id: 'accept-recommended', label: 'Yes', effect: 'The work starts.' }], recommend: 'accept-recommended', recommendWhy: 'It is what was asked.', checks: [], searched: [], source: null, by: 'judgment', at: '2026-01-01T00:00:00.000Z' };
    state.asks.push({ id: 'g1', taskId: null, ownerKind: 'milestone', ownerId: 'm1', kind: 'spec_gap', subject: 's', question: 'raw', options: ['accept-recommended'], recommend: 'accept-recommended', status: 'open', createdAt: '2026-01-01T00:00:00.000Z', brief, rereadSince: null } as unknown as AskView);
    const c = run(backend);
    await c.until('question shown', () => c.lines.some((l) => l.includes('Is this the goal?')));
    c.type('/answer 1 1');
    await c.until('answered', () => c.lines.some((l) => l.includes('answered: the specification')));
    expect(c.lines.join('\n')).toContain('written after the question: #1 entry 9: left is broken');
    c.end();
    await c.done;
  });

  it('an open clarifying question is shown on the first look, and an entry closed for lack of an answer is told once', async () => {
    const { state, backend } = stub();
    const row = (id: string, status: InboxView['status'], over: Partial<InboxView> = {}): InboxView => ({ id, at: '2026-01-01T00:00:00.000Z', by: 'user', text: 'x', channel: 'cli', status, taskId: null, runId: null, reply: null, reason: null, ...over });
    state.inbox.push(row('i1', 'clarifying', { reply: 'Which project?' }));
    state.exchanges.push({ at: new Date(Date.now() - 3600_000).toISOString(), entryId: 'i0', text: 'fix the thing', outcome: { status: 'dropped', taskId: null, reason: 'clarify-expired' }, assistant: 'I did not hear back' });
    const c = run(backend);
    await c.until('question shown', () => c.lines.some((l) => l.includes('assistant: Which project?')));
    await c.until('expiry told', () => c.lines.some((l) => l.includes('closed while you were away') && l.includes('fix the thing')));
    expect(c.lines.some((l) => l.includes('assistant: Which project?') && l.includes('about: "x"'))).toBe(true);
    c.end();
    await c.done;
  });

  it('a clarifying question stored under the caller\'s principal (a session, or no token) is shown; one of another author is not', async () => {
    const { state, backend } = stub();
    const row = (id: string, by: string, reply: string): InboxView => ({ id, at: '2026-01-01T00:00:00.000Z', by, text: 'x', channel: 'cli', status: 'clarifying', taskId: null, runId: null, reply, reason: null });
    state.inbox.push(row('i1', 'declared:0f8fad5b-d9cb-469f-a165-70867728950e', 'Which project?'), row('i2', 'unknown', 'Which branch?'), row('i3', 'tracker:t1', 'Not for a person'));
    const c = run(backend);
    await c.until('questions shown', () => c.lines.some((l) => l.includes('assistant: Which project?')) && c.lines.some((l) => l.includes('assistant: Which branch?')));
    expect(c.lines.some((l) => l.includes('Not for a person'))).toBe(false);
    c.end();
    await c.done;
  });

  it('a display file that cannot be written leaves no temporary file behind', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kim-chat-'));
    try {
      mkdirSync(join(dir, 'chat-expiry-shown.json')); // the target is a directory: the rename fails
      const s = stub();
      (s.backend as unknown as { home: string }).home = dir;
      s.state.exchanges.push({ at: new Date(Date.now() - 3600_000).toISOString(), entryId: 'i0', text: 'fix the thing', outcome: { status: 'dropped', taskId: null, reason: 'clarify-expired' }, assistant: 'I did not hear back' });
      const c = run(s.backend);
      await c.until('told', () => c.lines.some((l) => l.includes('closed while you were away')));
      c.end();
      await c.done;
      expect(readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the closing for lack of an answer is told once, not in every session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kim-chat-'));
    try {
      const mk = () => {
        const s = stub();
        (s.backend as unknown as { home: string }).home = dir;
        s.state.exchanges.push({ at: new Date(Date.now() - 3600_000).toISOString(), entryId: 'i0', text: 'fix the thing', outcome: { status: 'dropped', taskId: null, reason: 'clarify-expired' }, assistant: 'I did not hear back' });
        return s;
      };
      const first = run(mk().backend);
      await first.until('told', () => first.lines.some((l) => l.includes('closed while you were away')));
      first.end();
      await first.done;
      const second = run(mk().backend);
      second.type('hello');
      second.end();
      await second.done;
      expect(second.lines.some((l) => l.includes('closed while you were away'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a question that was already open when the session started is shown but does not take the next lines', async () => {
    const { state, backend } = stub();
    state.asks.push(ask('ask-old', { taskId: 'task-old' }));
    const c = run(backend);
    await c.until('question at start', () => c.lines.some((l) => /^question \[1\] on task task-old/.test(l)));
    c.type('a new request');
    c.end();
    await c.done;
    expect(state.written.map((w) => [w.kind, w.taskId ?? null])).toEqual([['inbox', null]]);
  });

  it('an answer to a question that was already answered differently is not reported as recorded', async () => {
    const { state, backend } = stub();
    const c = run(backend);
    await c.until('started', () => c.lines.some((l) => /^kim chat:/.test(l)));
    state.asks.push(ask('ask-1'));
    await c.until('question', () => c.lines.some((l) => /^question \[1\]/.test(l)));
    c.type('/answer 1 2');
    await c.until('first', () => c.lines.some((l) => /^answered:/.test(l)));
    c.type('/answer 1 1');
    await c.until('second', () => c.lines.some((l) => /^already answered: /.test(l)));
    expect(state.transitions).toHaveLength(1);
    expect(c.lines.filter((l) => /^answered:/.test(l))).toHaveLength(1);
    c.end();
    await c.done;
  });

  it('the same words are the same answer, also when another window stored them with blanks around', async () => {
    const { state, backend } = stub();
    const c = run(backend);
    await c.until('started', () => c.lines.some((l) => /^kim chat:/.test(l)));
    state.asks.push({ ...ask('ask-1'), options: [] });
    await c.until('question', () => c.lines.some((l) => /^question \[1\]/.test(l)));
    c.type('/answer 1 yes, please');
    await c.until('first', () => c.lines.some((l) => /^answered:/.test(l)));
    state.asks[0]!.answer = { text: ' yes, please ' };
    c.type('/answer 1 yes, please');
    await c.until('second', () => c.lines.filter((l) => /^(already )?answered:/.test(l)).length === 2);
    c.type('/answer 1 no');
    await c.until('third', () => c.lines.filter((l) => /^(already )?answered:/.test(l)).length === 3);
    expect(c.lines.filter((l) => /^(already )?answered:/.test(l)).map((l) => l.startsWith('answered:'))).toEqual([true, true, false]);
    expect(state.transitions).toHaveLength(1);
    c.end();
    await c.done;
  });

  it('shows a new reply and a new open question without a restart, and an answer typed there is one V14 answer', async () => {
    const { state, backend } = stub();
    const c = run(backend);
    c.type('please fix the build');
    await c.until('sent', () => c.lines.some((l) => /sent: inbox entry/.test(l)));
    expect(state.written).toMatchObject([{ kind: 'inbox', text: 'please fix the build' }]);
    const entryId = 'inbox-1';

    // while the loop runs: the assistant replies, and a question appears
    state.exchanges.push({ at: 'now', entryId, text: 'please fix the build', outcome: { status: 'created', taskId: 'task-1', reason: null }, assistant: 'I made a task for it.' });
    state.asks.push(ask('ask-1'));
    await c.until('reply', () => c.lines.some((l) => l === 'assistant: I made a task for it.'));
    await c.until('question', () => c.lines.some((l) => /^question \[1\] on task task-1/.test(l)));
    expect(c.lines.some((l) => /options: 1\) a {2}2\) b/.test(l))).toBe(true);
    expect(c.lines.filter((l) => l === 'assistant: I made a task for it.')).toHaveLength(1); // shown once

    c.type('/answer 1 2');
    await c.until('answered', () => c.lines.some((l) => /^answered: task task-1 is now ready/.test(l)));
    expect(state.transitions).toHaveLength(1);
    expect(state.transitions[0]).toMatchObject({ commandId: 'chat-answer:ask-1', taskId: 'task-1', rev: 7, evidence: { askId: 'ask-1', answer: { choice: 'b' }, answeredBy: 'user' } });

    // the same answer typed again writes nothing new (the command id is the question)
    c.type('/answer 1 2');
    await c.until('second answer', () => c.lines.filter((l) => /^answered:/.test(l)).length === 2);
    expect(state.transitions).toHaveLength(1);
    c.end();
    await c.done;
  });

  it('a specification question of a milestone is shown with its items and answered by accept-recommended through answerSpecGap', async () => {
    const { state, backend } = stub();
    const c = run(backend);
    await c.until('started', () => c.lines.some((l) => /^kim chat:/.test(l)));
    state.asks.push(
      ask('gap-1', {
        taskId: null,
        kind: 'spec_gap',
        ownerKind: 'milestone',
        ownerId: 'm1',
        options: ['accept-recommended'],
        recommend: 'accept-recommended',
        question: 'Specification of "Sync retry": 2 item(s) need your answer.',
        items: [{ path: 'budget', reason: 'missing', recommend: { maxTurns: 30, maxMinutes: 120 } }, { path: 'approve', reason: 'approve', recommend: true }],
      }),
    );
    await c.until('question', () => c.lines.some((l) => /^question \[1\] on milestone m1 \(specification\)/.test(l)));
    expect(c.lines.some((l) => l.includes('- budget (missing): recommended {"maxTurns":30,"maxMinutes":120}'))).toBe(true);
    // a milestone question does not take the next lines
    expect(c.lines.some((l) => l.startsWith('the next lines are comments on task'))).toBe(false);
    c.type('/answer 1 1');
    await c.until('answered', () => c.lines.some((l) => /^answered: the specification of milestone m1 is now approved/.test(l)));
    expect(state.specAnswers).toEqual([{ commandId: 'chat-answer:gap-1', askId: 'gap-1', answer: { choice: 'accept-recommended' }, actor: 'user' }]);
    c.end();
    await c.done;
  });

  it('after a question or a reply names a task, the next lines are comments on it; /inbox goes back to new requests', async () => {
    const { state, backend } = stub();
    const c = run(backend);
    await c.until('started', () => c.lines.some((l) => /^kim chat:/.test(l)));
    state.asks.push(ask('ask-9', { taskId: '9' }));
    await c.until('question', () => c.lines.some((l) => /^question \[1\] on task #9/.test(l)));
    expect(c.lines).toContain('the next lines are comments on task #9 (/inbox for a new request)');
    c.type('use the cheaper one');
    c.type('/inbox');
    c.type('something else');
    c.type('/task task-2'); // not a task number: refused, the next line stays an inbox entry
    c.type('another thing');
    c.type('/task #2');
    c.type('and this');
    c.end();
    await c.done;
    expect(state.written.map((w) => [w.kind, w.taskId ?? null, w.text])).toEqual([
      ['thread', '9', 'use the cheaper one'],
      ['inbox', null, 'something else'],
      ['inbox', null, 'another thing'],
      ['thread', '2', 'and this'],
    ]);
  });

  it('a question with no options takes free words; a wrong choice and an unknown number are refused and write nothing', async () => {
    const { state, backend } = stub();
    state.asks.push(ask('ask-1'), ask('ask-2', { options: [], question: 'Which server?' }));
    const c = run(backend);
    await c.until('questions', () => c.lines.some((l) => /^question \[2\]/.test(l)));
    c.type('/answer 1 maybe');
    c.type('/answer 5 a');
    c.type('/answer 2 the staging one');
    c.end();
    await c.done;
    expect(c.lines.some((l) => /pick one of the options/.test(l))).toBe(true);
    expect(c.lines.some((l) => /no open question \[5\]/.test(l))).toBe(true);
    expect(state.transitions).toHaveLength(1);
    expect(state.transitions[0]).toMatchObject({ evidence: { askId: 'ask-2', answer: { text: 'the staging one' } } });
  });

  it('with no judgment plugin the first entry says that it stays new; an old reply from before the session is not shown again', async () => {
    const { state, backend } = stub();
    state.exchanges.push({ at: 'old', entryId: 'old-1', text: 'old words', outcome: { status: 'dropped', taskId: null, reason: 'noise' }, assistant: 'an old reply' });
    const c = run(backend, { hasJudgment: false });
    c.type('hello');
    c.type('hello again');
    await c.until('both sent', () => c.lines.filter((l) => /^sent:/.test(l)).length === 2);
    c.end();
    await c.done;
    expect(c.lines.filter((l) => /stays new/.test(l))).toHaveLength(1);
    expect(c.lines.some((l) => /an old reply/.test(l))).toBe(false);
    expect(state.written).toHaveLength(2);
  });

  it('a line longer than the limit is refused and writes nothing', async () => {
    const { state, backend } = stub();
    const c = run(backend);
    c.type('x'.repeat(MAX_ENTRY_CHARS + 1));
    c.type('short');
    c.end();
    await c.done;
    expect(c.lines.some((l) => /^refused: the text is \d+ characters/.test(l))).toBe(true);
    expect(state.written.map((w) => w.text)).toEqual(['short']);
  });

  it('ends on /quit, on end of input, and ignores empty lines and unknown slash commands', async () => {
    const { backend } = stub();
    const a = run(backend);
    a.type('');
    a.type('/nope');
    a.type('/quit');
    await a.done;
    expect(a.lines.some((l) => /unknown command \/nope/.test(l))).toBe(true);
    const b = run(backend);
    b.end();
    await b.done;
  });
});
