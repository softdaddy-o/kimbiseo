import { describe, expect, it } from 'vitest';
import type { ChannelFile, ChannelInbound, ChannelMessage } from '@kimbiseo/contracts';
import { ChannelFileSchema, ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { createNotifier, kindOf, messageText } from '@kimbiseo/notify';
import type { OpenChannel } from '@kimbiseo/notify';
import { client, createInprocTransport, createTestRegistry, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';

// The notify module (M6 6.3) against a real ledger and the scripted channel plugin: which events are told, once per channel, retries, inbound entries.

/** The options object of `@kimbiseo/channel-fake` (loaded through the registry, so the test does not import the plugin). */
interface FakeChannelScript {
  sent: ChannelMessage[];
  fail: Array<{ retryable: boolean }>;
  deliver?: (m: ChannelInbound) => Promise<void>;
  beforeSend?: (m: ChannelMessage) => void | Promise<void>;
}

async function fakeChannel(o: { fail?: Array<{ retryable: boolean }>; beforeSend?: FakeChannelScript['beforeSend'] } = {}) {
  const script: FakeChannelScript = { sent: [], fail: [...(o.fail ?? [])], ...(o.beforeSend ? { beforeSend: o.beforeSend } : {}) };
  const reg = await createTestRegistry({ plugins: [{ id: 'fake', package: '@kimbiseo/channel-fake' }] });
  const channel = await reg.channels.get('fake')!.open({ id: 'fake', options: { script }, secrets: reg.secrets });
  return { channel, sent: script.sent, script };
}

const file = (o: Partial<ChannelFile> = {}): ChannelFile => ChannelFileSchema.parse({ plugin: 'fake', ...o });

async function world(chans: OpenChannel[], questionBriefs: 'off' | 'on' = 'off') {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const clock = fixedClock('2030-01-01T00:00:00.000Z', 0);
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock, ids: sequentialIds('id'), questionBriefs, exhaustion: 'judgment', retry: { maxAttempts: 1 } });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  const c = client(ledgerContract, t);
  const warnings: Array<Record<string, unknown>> = [];
  const make = () => createNotifier({ ledger: c, storage: storage.namespace('notify'), clock, logger: { info() {}, warn: (_m: string, d?: Record<string, unknown>) => void warnings.push(d ?? {}) }, channels: () => chans, backoffSec: 60 });
  const n = await make();
  let k = 0;
  const cid = () => `c${++k}`;
  async function mk(title = 'job', ack: 'auto' | 'user' = 'auto') {
    const r = await c.create({ commandId: cid(), title, lane: 'normal', actor: 'user', ack, state: 'ready', project: null, blockedBy: [], origin: 'local' });
    if (!r.ok) throw new Error(r.reason);
    return r.id;
  }
  const rev = async (id: string) => (await c.get({ id }))!.rev;
  async function run(id: string) {
    const r = await c.transition({ commandId: cid(), taskId: id, event: 'run-start', rev: await rev(id), actor: 'dispatcher', evidence: { runId: `r-${id}` } });
    if (!r.ok) throw new Error(r.reason);
  }
  async function finish(id: string) {
    await run(id);
    const a = await c.registerArtifact({ commandId: cid(), taskId: id, runId: `r-${id}`, kind: 'result', path: 'out.md' });
    if (!a.ok) throw new Error(a.reason);
    const r = await c.transition({ commandId: cid(), taskId: id, event: 'run-end:result', rev: await rev(id), actor: 'dispatcher', evidence: { runId: `r-${id}`, artifactId: a.id, resultKind: 'done', summary: 's' } });
    if (!r.ok) throw new Error(r.reason);
  }
  async function ask(id: string, brief?: unknown) {
    await run(id);
    const r = await c.transition({ commandId: cid(), taskId: id, event: 'run-end:ask', rev: await rev(id), actor: 'dispatcher', evidence: { runId: `r-${id}`, ask: { kind: 'direction', subject: 'way', question: 'Which way?', options: ['left', 'right'], ...(brief ? { brief } : {}) } } });
    if (!r.ok) throw new Error(r.reason);
    return (r as unknown as { askId: string }).askId;
  }
  async function fail(id: string) {
    await run(id);
    const r = await c.transition({ commandId: cid(), taskId: id, event: 'run-end:fail', rev: await rev(id), actor: 'dispatcher', evidence: { runId: `r-${id}`, attempt: 1, retryable: false, reason: 'boom' } });
    if (!r.ok) throw new Error(r.reason);
  }
  return { c, n, make, clock, mk, finish, ask, fail, warnings };
}

describe('notify: which events are told', () => {
  it('maps transitions to kinds; the user\'s own transitions are never told', () => {
    const e = (rule: string, to: string, actor = 'dispatcher') => ({ type: 'task.transitioned', actor, payload: { rule, to } });
    expect(kindOf(e('V6', 'done'))).toBe('done');
    expect(kindOf(e('V5', 'running'))).toBe('result');
    expect(kindOf(e('V9', 'running'))).toBe('question');
    expect(kindOf(e('V13e', 'running'))).toBe('question');
    expect(kindOf(e('V11', 'waiting'))).toBe('failed');
    expect(kindOf(e('V15', 'held'))).toBe('failed');
    expect(kindOf(e('V15', 'held', 'user'))).toBeNull();
    expect(kindOf(e('V14', 'done', 'user'))).toBeNull();
    expect(kindOf(e('V4', 'running'))).toBeNull();
    expect(kindOf({ type: 'inbox.routed', actor: 'judgment', payload: {} })).toBeNull();
  });

  it('the first start tells nothing old; then done, question and failure are each sent once to the channels that ask for them', async () => {
    const all = await fakeChannel();
    const quiet = await fakeChannel();
    const w = await world([{ id: 'all', file: file({ events: ['done', 'question', 'failed'] }), channel: all.channel }, { id: 'quiet', file: file(), channel: quiet.channel }]);
    const old = await w.mk('old');
    await w.finish(old);
    // A fresh notifier starts at the end of the log.
    const n = await w.make();
    expect(await n.tick()).toBe(0);
    const a = await w.mk('a');
    await w.finish(a);
    const b = await w.mk('b');
    await w.ask(b);
    const d = await w.mk('d');
    await w.fail(d);
    expect(await n.tick()).toBe(3);
    expect(all.sent.map((m) => m.text.split('\n')[0])).toEqual([`Done: a (#${a})`, `A question on b (#${b})`, `The runs failed and the task waits for a decision: d (#${d})`]);
    expect(all.sent[1]).toMatchObject({ options: ['left', 'right'], taskId: b });
    expect(quiet.sent).toHaveLength(0);
    expect(await n.tick()).toBe(0);
  });

  it('a task\'s own channel (--notify) gets its notifications even without events; an unknown channel is refused', async () => {
    const mine = await fakeChannel();
    const w = await world([{ id: 'mine', file: file(), channel: mine.channel }]);
    await w.n.tick();
    const a = await w.mk();
    expect(await w.n.setTaskChannel(a, 'nope')).toMatchObject({ ok: false, reason: 'unknown-channel' });
    expect(await w.n.setTaskChannel(a, 'mine')).toEqual({ ok: true });
    const b = await w.mk();
    await w.finish(a);
    await w.finish(b);
    await w.n.tick();
    expect(mine.sent.map((m) => m.taskId)).toEqual([a]);
  });
});

describe('notify: retries', () => {
  it('a retryable failure is tried again after the backoff; the last attempt or a final failure marks it failed with one warning', async () => {
    const flaky = await fakeChannel({ fail: [{ retryable: true }] });
    const broken = await fakeChannel({ fail: [{ retryable: false }] });
    const w = await world([{ id: 'flaky', file: file({ events: ['done'] }), channel: flaky.channel }, { id: 'broken', file: file({ events: ['done'] }), channel: broken.channel }]);
    await w.n.tick();
    await w.finish(await w.mk());
    expect(await w.n.tick()).toBe(0);
    expect(await w.n.tick()).toBe(0);
    w.clock.advance(60_000);
    expect(await w.n.tick()).toBe(1);
    expect(flaky.sent).toHaveLength(1);
    expect(broken.sent).toHaveLength(0);
    expect(w.warnings.filter((x) => x.event === 'notify.delivery.failed')).toHaveLength(1);
  });
});

describe('notify: inbound entries from a conversation channel', () => {
  it('a disallowed sender is discarded; a new entry goes to the inbox; a reply goes to the task thread; a pressed option answers the question', async () => {
    const chat = await fakeChannel();
    const w = await world([{ id: 'chat', file: file({ events: ['question', 'done'], allowFrom: ['42'] }), channel: chat.channel }]);
    await w.n.tick();
    expect(await w.n.inbound('chat', { from: '99', text: 'hi', at: '2030-01-01T00:00:00.000Z' })).toMatchObject({ outcome: 'dropped', reason: 'sender-not-allowed' });
    expect(await w.c.inbox({ status: 'new' })).toHaveLength(0);

    expect(await w.n.inbound('chat', { from: '42', text: 'do X', at: '2030-01-01T00:00:01.000Z', externalId: 'm1' })).toEqual({ outcome: 'inbox' });
    expect((await w.c.inbox({ status: 'new' }))[0]).toMatchObject({ text: 'do X', channel: 'chat', by: 'user' });

    const t = await w.mk('t');
    const askId = await w.ask(t);
    await w.n.tick();
    const told = chat.sent.at(-1)!;
    expect(told.askId).toBe(askId);
    expect(await w.n.inbound('chat', { from: '42', text: 'more detail', replyTo: `fake-${chat.sent.length}`, at: '2030-01-01T00:00:02.000Z', externalId: 'm2' })).toEqual({ outcome: 'thread' });
    expect((await w.c.thread({ taskId: t })).some((e) => e.by === 'user' && e.text === 'more detail')).toBe(true);
    expect(await w.n.inbound('chat', { from: '42', text: '', option: 'left', replyTo: `fake-${chat.sent.length}`, at: '2030-01-01T00:00:03.000Z', externalId: 'm3' })).toEqual({ outcome: 'answer' });
    const a = (await w.c.asks({ taskId: t })).find((x) => x.id === askId)!;
    expect(a).toMatchObject({ status: 'answered', answer: { choice: 'left' } });
  });
});

describe('messageText', () => {
  it('uses a translation map when one is given', () => {
    const t = (en: string, v?: Record<string, string | number>) => (en.startsWith('Done') ? `DONE ${v?.title}` : en);
    expect(messageText('done', { id: 'i', title: 'x' }, null, t, 'http://host/t/i')).toBe('DONE x\nhttp://host/t/i');
  });
});

describe('notify: review follow-ups', () => {
  it('a press of an option the question did not offer is dropped; a reply to another channel\'s message is a new inbox entry', async () => {
    const chat = await fakeChannel();
    const other = await fakeChannel();
    const w = await world([{ id: 'chat', file: file({ events: ['question'], allowFrom: ['42'] }), channel: chat.channel }, { id: 'other', file: file({ events: ['question'], allowFrom: ['42'] }), channel: other.channel }]);
    await w.n.tick();
    const t = await w.mk('t');
    const askId = await w.ask(t);
    await w.n.tick();
    expect(await w.n.inbound('chat', { from: '42', text: '', option: 'sideways', replyTo: 'fake-1', at: '2030-01-01T00:00:01.000Z', externalId: 'p1' })).toEqual({ outcome: 'dropped', reason: 'not-an-option' });
    expect((await w.c.asks({ taskId: t })).find((x) => x.id === askId)).toMatchObject({ status: 'open' });
    // `fake-1` is also the id of other's first message, but a reply is looked up on its own channel only: chat has no `fake-9`.
    expect(await w.n.inbound('chat', { from: '42', text: 'hello', replyTo: 'fake-9', at: '2030-01-01T00:00:02.000Z', externalId: 'p2' })).toEqual({ outcome: 'inbox' });
  });

  it('a question is told with its sentence and a held-back result when it gets one, each once and to the channels of its kind (2198)', async () => {
    const results = await fakeChannel();
    const questions = await fakeChannel();
    const w = await world([{ id: 'r', file: file({ events: ['result'] }), channel: results.channel }, { id: 'q', file: file({ events: ['question'] }), channel: questions.channel }], 'on');
    await w.n.tick();
    const t = await w.mk('one', 'user');
    await w.finish(t);
    const two = await w.mk('two');
    await w.ask(two, { state: 'ready', what: 'Shall it go on?', options: ['left', 'right'].map((id) => ({ id, label: id, effect: `It goes ${id}.` })), recommend: 'left', recommendWhy: 'It works.', searched: [{ taskId: two, upTo: 0 }] });
    expect(await w.n.tick()).toBe(1);
    const brief = async (askId: string) => {
      const r = (await w.c.briefReading({ askId }))!;
      const options = r.ask.options.map((id) => ({ id, label: `Say ${id}`, effect: `It goes ${id}.` }));
      expect(await w.c.briefQuestion({ commandId: `b${Math.random()}`, askId, actor: 'user', brief: { state: 'ready', what: 'Shall it go on?', options, recommend: options[0]!.id, recommendWhy: 'It works.', checks: [{ text: 'it runs', state: 'said' }], searched: r.searched } })).toMatchObject({ ok: true });
    };
    const asks = await w.c.asks({ status: 'open' });
    for (const a of asks) await brief(a.id);
    expect(await w.n.tick()).toBe(1);
    expect(results.sent).toHaveLength(1);
    expect(questions.sent).toHaveLength(1);
    expect(questions.sent[0]!.text).toContain('Shall it go on?');
    // The owner comments, it is read for again and comes back: nothing new is told.
    await w.c.addThread({ commandId: 'say', taskId: t, by: 'user', kind: 'comment', text: 'wait' });
    for (const a of asks) await brief(a.id);
    expect(await w.n.tick()).toBe(0);
    // A question that was answered before the notifier looked is not told, although it had got its sentence.
    const three = await w.mk('three', 'user');
    await w.finish(three);
    expect(await w.n.tick()).toBe(0);
    const late = (await w.c.asks({ taskId: three, status: 'open' }))[0]!;
    await brief(late.id);
    expect(await w.c.answerTodo({ commandId: 'yes', itemId: `ask:${late.id}`, choice: 'approve', actor: 'user' } as never)).toMatchObject({ ok: true });
    await w.n.tick();
    expect(results.sent).toHaveLength(1);
  });

  it('a question whose notice failed for good is told when it comes back, and then not a second time', async () => {
    const flaky = await fakeChannel({ fail: [{ retryable: false }] });
    const w = await world([{ id: 'q', file: file({ events: ['question'] }), channel: flaky.channel }], 'on');
    await w.n.tick();
    const t = await w.mk('one');
    const brief = { state: 'ready', what: 'Shall it go on?', options: ['left', 'right'].map((id) => ({ id, label: id, effect: `It goes ${id}.` })), recommend: 'left', recommendWhy: 'It works.', searched: [{ taskId: t, upTo: 0 }] };
    await w.ask(t, brief);
    expect(await w.n.tick()).toBe(0);
    expect(flaky.sent).toHaveLength(0);
    const askId = (await w.c.asks({ taskId: t, status: 'open' }))[0]!.id;
    const again = async (n: number) => {
      const r = (await w.c.briefReading({ askId }))!;
      expect(await w.c.briefQuestion({ commandId: `again${n}`, askId, actor: 'user', brief: { ...brief, searched: r.searched } as never })).toMatchObject({ ok: true });
    };
    await again(1);
    expect(await w.n.tick()).toBe(1);
    expect(flaky.sent).toHaveLength(1);
    await again(2);
    expect(await w.n.tick()).toBe(0);
  });

  it('a restart sends nothing twice; a new notifier on the same state goes on from its cursor', async () => {
    const ch = await fakeChannel();
    const w = await world([{ id: 'c', file: file({ events: ['done'] }), channel: ch.channel }]);
    await w.n.tick();
    await w.finish(await w.mk('one'));
    expect(await w.n.tick()).toBe(1);
    const again = await w.make();
    expect(await again.tick()).toBe(0);
    await w.finish(await w.mk('two'));
    expect(await again.tick()).toBe(1);
    expect(ch.sent.map((m) => m.text.split(':')[1]!.trim().split(' ')[0])).toEqual(['one', 'two']);
  });

  it('a slow channel uses up the tick budget for itself only; the next tick goes on', async () => {
    let clockRef: { advance(ms: number): void } | undefined;
    const fast = await fakeChannel();
    // The slow receiver answers after the fast channel is through, and takes 20 seconds of the clock.
    const slow = await fakeChannel({
      beforeSend: async () => {
        for (let i = 0; i < 200 && fast.sent.length < 2; i++) await new Promise((r) => setTimeout(r, 1));
        clockRef?.advance(20_000);
      },
    });
    const w = await world([{ id: 'slow', file: file({ events: ['done'] }), channel: slow.channel }, { id: 'fast', file: file({ events: ['done'] }), channel: fast.channel }]);
    clockRef = w.clock;
    await w.n.tick();
    await w.finish(await w.mk('a'));
    await w.finish(await w.mk('b'));
    await w.n.tick();
    expect(fast.sent).toHaveLength(2);
    expect(slow.sent).toHaveLength(1);
    await w.n.tick();
    expect(slow.sent).toHaveLength(2);
  });
});
