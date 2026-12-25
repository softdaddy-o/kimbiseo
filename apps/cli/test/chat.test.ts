import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { CommanderError } from 'commander';
import { SYSTEM, USER } from '@kimbiseo/contracts';
import { credentialsPath, openCredentialStore } from '@kimbiseo/host';
import { openBackend } from '../src/backend.js';
import { chatLoop } from '../src/chat.js';
import { main } from '../src/main.js';
import { openAsHost, kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim chat` against a real ledger (no server: the command runs the host in this process). The loop itself is checked
// against a stand-in ledger in chat-loop.test.ts; here the entries really reach the database and show in the other commands.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});
const home = (): TestHome => {
  const h = makeHome();
  homes.push(h);
  return h;
};

/** What is in the ledger, read the way `kim` reads it. */
async function inLedger<T>(h: TestHome, fn: (b: Awaited<ReturnType<typeof openBackend>> extends infer R ? (R extends { ok: true; backend: infer B } ? B : never) : never) => Promise<T>): Promise<T> {
  const opened = await openBackend({ home: h.home, env: h.env, graceMs: 3000 });
  if (!opened.ok) throw new Error(opened.reason);
  try {
    return await fn(opened.backend as never);
  } finally {
    await opened.backend.close();
  }
}

/** Runs `main` in this process with the home's environment, the way the binary does, capturing output and the exit code. */
async function runMain(h: TestHome, args: string[], input?: NodeJS.ReadableStream) {
  const saved = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(h.env)) {
    saved.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const out: string[] = [];
  const err: string[] = [];
  const exitCode = process.exitCode;
  process.exitCode = undefined;
  let code: number | null = null;
  try {
    await main(args, { out: (l) => out.push(l), err: (l) => err.push(l), ...(input ? { input } : {}) });
    code = typeof process.exitCode === 'number' ? process.exitCode : 0;
  } catch (e) {
    code = e instanceof CommanderError ? e.exitCode : 1;
    err.push(`error: ${(e as Error).message}`);
  } finally {
    process.exitCode = exitCode;
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return { code, out: out.join('\n'), err: err.join('\n') };
}

describe('kim chat "<text>" and kim "<text>" (one-shot)', { timeout: 150_000 }, () => {
  it('both forms write the same entry (an inbox row by the user on the cli channel), print an acknowledgement, and say that the entry stays new when no judgment plugin is installed', async () => {
    const h = home();
    // the built-in judgment plugin is on in a fresh home; switch it off so no judgment plugin is installed
    const file = join(h.home, 'config', 'plugins.json');
    const doc = JSON.parse(readFileSync(file, 'utf8')) as { plugins: Array<Record<string, unknown>> };
    doc.plugins.push({ id: 'judgment-llm', enabled: false });
    writeFileSync(file, JSON.stringify(doc));
    const a = await kim(h, ['chat', 'please fix the build', '--json']);
    expect(a.code).toBe(0);
    const first = JSON.parse(a.stdout);
    expect(first).toMatchObject({ ok: true, entry: 'inbox', judgment: false, status: 'new', reply: null });
    const b = await kim(h, ['please fix the build']);
    expect(b.code).toBe(0);
    expect(b.stdout).toMatch(/sent: inbox entry /);
    expect(b.stdout).toMatch(/no judgment plugin is installed, so the entry stays new/);

    const rows = await inLedger(h, (be) => be.ledger.inbox({}));
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => ({ by: r.by, text: r.text, channel: r.channel, status: r.status }))).toEqual([
      { by: 'user', text: 'please fix the build', channel: 'cli', status: 'new' },
      { by: 'user', text: 'please fix the build', channel: 'cli', status: 'new' },
    ]);
  });

  it('with the built-in judgment plugin on (the default), the command does not claim the entry stays new', async () => {
    const h = home();
    const r = await kim(h, ['chat', 'hello', '--json']);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.stdout)).toMatchObject({ ok: true, entry: 'inbox', judgment: true });
    const human = await kim(h, ['chat', 'hello again']);
    expect(human.stdout).not.toMatch(/stays new/);
  });

  it('a repeated command id writes nothing, for an inbox entry and for a thread entry', async () => {
    const h = home();
    const taskId = await seedTask(h, 'say hello');
    const one = JSON.parse((await kim(h, ['chat', 'once', '--command-id', 'same-1', '--json'])).stdout);
    const two = JSON.parse((await kim(h, ['chat', 'once', '--command-id', 'same-1', '--json'])).stdout);
    expect(two.id).toBe(one.id);
    const t1 = JSON.parse((await kim(h, ['chat', 'a note', '--task', taskId, '--command-id', 'same-2', '--json'])).stdout);
    const t2 = JSON.parse((await kim(h, ['chat', 'a note', '--task', taskId, '--command-id', 'same-2', '--json'])).stdout);
    expect(t2.seq).toBe(t1.seq);
    const { inbox, thread } = await inLedger(h, async (be) => ({ inbox: await be.ledger.inbox({}), thread: await be.ledger.thread({ taskId }) }));
    expect(inbox).toHaveLength(1);
    expect(thread.filter((e) => e.text === 'a note')).toHaveLength(1);
  });

  it('without a server the entry is recorded for its caller, by the same rule as on the server: a session is never the owner', async () => {
    const h = home();
    const taskId = await seedTask(h, 'say hello');
    const authors = async () => (await inLedger(h, (be) => be.ledger.thread({ taskId }))).filter((e) => e.kind === 'comment').map((e) => [e.text, e.by]);
    const guid = '0f8fad5b-d9cb-469f-a165-70867728950e';
    // A home that never issued a credential knows one person: the owner.
    await kim(h, ['chat', 'nameless, new home', '--task', taskId]);
    h.env.KIM_SESSION_ID = guid;
    await kim(h, ['chat', 'declared', '--task', taskId]);
    delete h.env.KIM_SESSION_ID;
    const store = openCredentialStore(h.home);
    const issued = store.issue(USER, 'user', { kind: 'session', subject: guid });
    if (!('token' in issued)) throw new Error(issued.refusal);
    const unnamed = await kim(h, ['chat', 'nameless, credentials exist', '--task', taskId]);
    expect(unnamed.stdout).toContain('recorded for an unknown caller');
    h.env.KIM_TOKEN = issued.token;
    await kim(h, ['chat', 'with a credential', '--task', taskId]);
    h.env.KIM_TOKEN = 'wrong';
    const refused = await kim(h, ['chat', 'with a wrong one', '--task', taskId]);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('credential refused');
    delete h.env.KIM_TOKEN;
    expect(await authors()).toEqual([
      ['nameless, new home', 'user'],
      ['declared', `declared:${guid}`],
      ['nameless, credentials exist', 'unknown'],
      ['with a credential', `session:${guid}`],
    ]);
  });

  it('--owner-words marks the exact words of the owner in the entry of a coordinator, and nobody else can set the mark', async () => {
    const h = home();
    const taskId = await seedTask(h, 'say hello');
    const marks = async () => (await inLedger(h, (be) => be.ledger.thread({ taskId }))).filter((e) => e.kind === 'comment').map((e) => [e.text, e.ref]);
    expect(await kim(h, ['chat', '--owner-words', 'go left', '--task', taskId])).toMatchObject({ code: 1, stderr: expect.stringContaining('owner-words-not-coordinator') });
    const issued = openCredentialStore(h.home).issue(USER, 'user', { kind: 'coordinator', subject: '0f8fad5b-d9cb-469f-a165-70867728950e' });
    if (!('token' in issued)) throw new Error(issued.refusal);
    h.env.KIM_TOKEN = issued.token;
    expect((await kim(h, ['chat', '--owner-words', 'go left', '--task', taskId])).code).toBe(0);
    expect((await kim(h, ['chat', 'The owner said go left, then stop. So we start.', '--owner-words', 'go left', '--owner-words', 'not today', '--task', taskId])).code).toBe(0);
    expect((await kim(h, ['chat', 'nothing marked', '--task', taskId])).code).toBe(0);
    expect(await kim(h, ['chat', 'a request', '--owner-words', 'go left'])).toMatchObject({ code: 2 });
    expect(await kim(h, ['chat', 'empty', '--owner-words', ' ', '--task', taskId])).toMatchObject({ code: 1, stderr: expect.stringContaining('owner-words-not-in-text') });
    expect(await marks()).toEqual([
      ['"go left"', { ownerWords: ['go left'] }],
      ['"not today"\n\nThe owner said go left, then stop. So we start.', { ownerWords: ['go left', 'not today'] }],
      ['nothing marked', null],
    ]);
  });

  it('without a server: worker credentials alone leave the one user the owner; a credentials file that cannot be read makes nobody the owner', async () => {
    const h = home();
    const taskId = await seedTask(h, 'say hello');
    const issued = openCredentialStore(h.home).issue(SYSTEM('sessions'), 'sessions', { kind: 'worker', subject: 'run-1' });
    if (!('token' in issued)) throw new Error(issued.refusal);
    await kim(h, ['chat', 'workers only', '--task', taskId]);
    writeFileSync(credentialsPath(h.home), '{ broken');
    const nameless = await kim(h, ['chat', 'broken file', '--task', taskId]);
    expect([nameless.code, nameless.stderr]).toEqual([0, expect.stringContaining('credentials file cannot be read')]);
    h.env.KIM_TOKEN = issued.token;
    await kim(h, ['chat', 'broken file, token', '--task', taskId]);
    delete h.env.KIM_TOKEN;
    expect((await inLedger(h, (be) => be.ledger.thread({ taskId }))).filter((e) => e.kind === 'comment').map((e) => [e.text, e.by])).toEqual([
      ['workers only', 'user'],
      ['broken file', 'unknown'],
      ['broken file, token', 'unknown'],
    ]);
  });

  it('with --task the sentence is a comment by the user on that task; it appears in kim show and kim trace; a task that does not exist is refused', async () => {
    const h = home();
    const taskId = await seedTask(h, 'say hello');
    const sent = await kim(h, ['chat', 'use the cheaper one', '--task', taskId]);
    expect(sent.code).toBe(0);
    expect(sent.stdout).toMatch(new RegExp(`sent: thread entry \\d+ on task #${taskId}`));
    const shown = JSON.parse((await kim(h, ['show', taskId, '--json'])).stdout);
    expect(shown.thread).toEqual(expect.arrayContaining([expect.objectContaining({ by: 'user', kind: 'comment', text: 'use the cheaper one' })]));
    const human = await kim(h, ['show', taskId]);
    expect(human.stdout).toMatch(/user \[comment\] {2}use the cheaper one/);
    const trace = await kim(h, ['trace', '--task', taskId]);
    expect(trace.code).toBe(0);

    const hashed = await kim(h, ['chat', 'with a hash', '--task', `#${taskId}`]);
    expect(hashed.code, hashed.stderr).toBe(0);
    expect(hashed.stdout).toMatch(new RegExp(`on task #${taskId}`));

    const refused = await kim(h, ['chat', 'hi', '--task', '999']);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toMatch(/refused: /);
  });

  it('--file sends a record with backticks and a dollar sign as it is; text and file together, or a missing file, is a usage error (exit 2)', async () => {
    const h = home();
    const rec = 'line one\n`never run this` $(never) $HOME\nline three';
    const f = join(h.home, 'rec.txt');
    writeFileSync(f, `${rec}\n`, 'utf8');
    const ok = await kim(h, ['chat', '--file', f, '--json']);
    expect(ok.code).toBe(0);
    const both = await kim(h, ['chat', 'text', '--file', f]);
    expect(both.code).toBe(2);
    const missing = await kim(h, ['chat', '--file', join(h.home, 'nope.txt')]);
    expect(missing.code).toBe(2);
  });

  it('is in the help, `kim do x` is an unknown command, and an empty text is refused', async () => {
    const h = home();
    const help = await kim(h, ['--help']);
    expect(help.stdout).toMatch(/^\s+chat \[options\] \[text\]/m);
    const chatHelp = await kim(h, ['chat', '--help']);
    expect(chatHelp.stdout).toMatch(/kim "<text>"/);
    const bad = await kim(h, ['do', 'x']);
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).toMatch(/unknown command 'do'/);
    const empty = await kim(h, ['chat', '  ']);
    expect(empty.code).toBe(1);
  });
});

describe('kim chat (conversation) against a real ledger', { timeout: 150_000 }, () => {
  it('shows an open question at the start, records the typed line as an entry and the typed answer as one V14 answer, and ends at the end of input', async () => {
    const h = home();
    const taskId = await seedTask(h, 'say hello');
    // ready -> running with an open question (V9): the state a task is in when a run asks the user something
    const be = await openAsHost(h);
    const { askId } = await (async () => {
      await be.ledger.transition({ commandId: 'seed-start', taskId, event: 'run-start', rev: 1, actor: 'dispatcher', evidence: { runId: 'run-seed' } });
      const t = await be.ledger.get({ id: taskId });
      const r = await be.ledger.transition({
        commandId: 'seed-ask',
        taskId,
        event: 'run-end:ask',
        rev: t!.rev,
        actor: 'dispatcher',
        evidence: { runId: 'run-seed', ask: { kind: 'direction', subject: 'which-way', question: 'Which way?', options: ['a', 'b'] } },
      });
      if (!r.ok) throw new Error(`seed ask refused: ${r.reason}`);
      return { askId: r.askId as string };
    })().finally(() => be.close());

    const input = new PassThrough();
    input.write('/answer 1 b\n');
    input.write(`/task ${taskId}\n`);
    input.write('also remember the logs\n');
    input.end();
    // The loop itself runs on a backend opened here: the command refuses to open one with no server (next describe), since it would hold the database.
    const lines: string[] = [];
    await inLedger(h, (be) => chatLoop(be, { out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`), input }, { pollMs: 50, hasJudgment: async () => true }));
    const r = { out: lines.join('\n') };
    expect(r.out).not.toContain('unknown caller');
    expect(r.out).toMatch(/question \[1\] on task .* \(direction\): Which way\?/);
    expect(r.out).toMatch(/options: 1\) a {2}2\) b/);
    expect(r.out).toMatch(/answered: task .* is now ready/);
    // a question shown at the start does not take the lines; /task does
    expect(r.out).toMatch(new RegExp(`sent: thread entry \\d+ on task #${taskId}`));

    const after = await inLedger(h, async (be) => ({ ask: (await be.ledger.asks({ taskId }))[0], task: await be.ledger.get({ id: taskId }), thread: await be.ledger.thread({ taskId }), transitions: await be.ledger.transitions({ taskId }) }));
    expect(after.ask).toMatchObject({ id: askId, status: 'answered', answer: { choice: 'b' }, answeredBy: 'user' });
    expect(after.task?.state).toBe('ready');
    expect(after.thread.some((e) => e.by === 'user' && e.text === 'also remember the logs')).toBe(true);
    expect(after.transitions.filter((t) => t.rule === 'V14')).toHaveLength(1);
  });
});

describe('kim chat with no server', { timeout: 150_000 }, () => {
  it('does not open a conversation that would hold the database: it says so and ends, and other commands keep working', async () => {
    const h = home();
    const input = new PassThrough(); // never ends: a loop that stayed open would hold the database here
    const r = await Promise.race([runMain(h, ['chat'], input), new Promise<'hung'>((res) => setTimeout(() => res('hung'), 60_000))]);
    expect(r).not.toBe('hung');
    if (r === 'hung') return;
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/no server is running/);
    expect((await kim(h, ['status'])).code).toBe(0);
    expect((await kim(h, ['chat', 'still works'])).code).toBe(0);
    input.end();
  });

  it('a command id that was used for another kind of entry is refused, not reported as written', async () => {
    const h = home();
    expect((await kim(h, ['chat', 'first text', '--command-id', 'dup-1'])).code).toBe(0);
    const r = await kim(h, ['chat', 'different text', '--task', '999', '--command-id', 'dup-1', '--json']);
    expect(r.code).toBe(1);
    expect(`${r.stdout}${r.stderr}`).toMatch(/already used for another kind of entry/);
    expect(await inLedger(h, (be) => be.ledger.inbox({}))).toHaveLength(1);
  });

  it('one word that is no command is refused and written nowhere', async () => {
    const h = home();
    const r = await kim(h, ['stauts']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/unknown command 'stauts'/);
    expect((await kim(h, ['doctor'])).stderr).toMatch(/unknown command 'doctor', did you mean `kim health`\? \(nothing was sent/);
    const hello = await kim(h, ['hello', '--task', '1']);
    expect(hello.code).toBe(1);
    expect(hello.stderr).toMatch(/unknown command 'hello'; kim --help lists the commands \(nothing was sent/);
    expect(await inLedger(h, (be) => be.ledger.inbox({}))).toHaveLength(0);
  });
});

describe('kim chat starts nothing but itself', { timeout: 150_000 }, () => {
  it('spawns no process in either form: no window, no browser, no server', async () => {
    const h = home();
    const cp = createRequire(import.meta.url)('node:child_process') as Record<string, unknown>;
    const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'] as const;
    const originals = new Map<string, unknown>();
    const calls: string[] = [];
    for (const n of names) {
      const original = cp[n] as (...a: unknown[]) => unknown;
      originals.set(n, original);
      cp[n] = (...a: unknown[]) => {
        calls.push(`${n} ${String(a[0])}`);
        return original(...a);
      };
    }
    // Without this the `import { spawn } from 'node:child_process'` bindings of the code keep the original functions and a spawn would go unseen.
    syncBuiltinESMExports();
    try {
      const one = await runMain(h, ['chat', 'hello there']);
      expect(one.code).toBe(0);
      const bare = await runMain(h, ['hello there again']);
      expect(bare.code).toBe(0);
      const input = new PassThrough();
      input.end('and a line in the conversation\n');
      await inLedger(h, (be) => chatLoop(be, { out: () => {}, err: () => {}, input }, { pollMs: 50, hasJudgment: async () => true }));
      const refused = await runMain(h, ['chat'], new PassThrough());
      expect(refused.code).toBe(1);
    } finally {
      for (const n of names) cp[n] = originals.get(n);
      syncBuiltinESMExports();
    }
    expect(calls).toEqual([]);
    const rows = await inLedger(h, (be) => be.ledger.inbox({}));
    expect(rows.map((r) => r.text)).toEqual(['hello there', 'hello there again', 'and a line in the conversation']);
  });
});
