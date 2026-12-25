import type { AskView, Channel, ChannelFile, ChannelInbound, Clock, CollectionSchema, ContractClient, Logger, Storage, TaskView, ledgerContract } from '@kimbiseo/contracts';
import type { z } from 'zod';
import type { LedgerEventRow as LedgerEventRowSchema } from '@kimbiseo/contracts';

type LedgerEventRow = z.infer<typeof LedgerEventRowSchema>;
import { actionKindOfAsk, formatTaskId, iso, isHumanActor, readySentence } from '@kimbiseo/contracts';

// ---- notify (core 4.13 `notify`, core-extensions 4.15.7, roadmap M6 6.3) -------------------------------------------------------------
// Reads the ledger events from its own cursor, turns the ones a person should hear about into one message per event and channel, and
// sends them with retries. Entries from a conversation channel become inbox or thread entries, or answers to a question. Code decides
// everything; no model is called. The ledger is only read through its contract and written through its commands.

type Ledger = ContractClient<typeof ledgerContract>;

/** What a person hears about (`channels/<id>.json` `events`). */
export type NotifyKind = 'done' | 'result' | 'question' | 'failed';

/** A loaded channel: its settings file and the open channel. */
export interface OpenChannel {
  id: string;
  file: ChannelFile;
  channel: Channel;
}

export const NOTIFY_DEFAULTS = { pageSize: 200, maxAttempts: 3, backoffSec: 60, perTick: 20, tickBudgetMs: 15_000 } as const;

/**
 * State of the module (all derived from the ledger events except what the module itself did):
 * - `notify_state` row `cursor`: the last ledger event sequence read (`seq`).
 * - `notify_deliveries` (id = dedupe key `<eventSeq>:<channelId>`): one message to one channel. `status`: `pending` -> `sent`, or
 *   `pending` -> `pending` (a retryable failure, `attempts` + 1, `nextAt`), or `pending` -> `failed` (not retryable, or the last
 *   attempt), or `pending` -> `skipped` (the channel is gone). Only the notifier writes it.
 * - `notify_task_channels` (id = task id): the channel a task chose (`--notify`), set once by the entrance that created the task.
 */
export const notifySchema: CollectionSchema[] = [
  { name: 'notify_state', fields: { seq: { type: 'int' }, updatedAt: { type: 'timestamp' } } },
  {
    name: 'notify_deliveries',
    fields: {
      channelId: { type: 'string' },
      eventSeq: { type: 'int' },
      kind: { type: 'string' },
      taskId: { type: 'intid', nullable: true },
      askId: { type: 'string', nullable: true },
      text: { type: 'string' },
      options: { type: 'json', nullable: true },
      status: { type: 'string', enum: ['pending', 'sent', 'failed', 'skipped'] },
      attempts: { type: 'int' },
      nextAt: { type: 'timestamp', nullable: true },
      externalId: { type: 'string', nullable: true },
      error: { type: 'string', nullable: true },
      createdAt: { type: 'timestamp' },
      updatedAt: { type: 'timestamp' },
    },
    indexes: [['status', 'nextAt'], ['channelId', 'externalId'], ['askId', 'channelId']],
  },
  { name: 'notify_task_channels', fields: { channelId: { type: 'string' }, at: { type: 'timestamp' } } },
];

/**
 * The event a person hears about, from a `task.transitioned` row (core-schema 5.3), or null. A transition the user made is never told
 * back (their own answer, close or hold).
 * - `done`: the task reached `done` (V6, a run finished by itself; V14 approval is the user's own act).
 * - `result`: a result waits for review (V5 opens a result question).
 * - `question`: a question was opened (V9 run question, V13e escalation of an expired wait).
 *   A question or a result that was held back is told when it gets its sentence (`question.brief`, question-brief.md), once per channel.
 * - `failed`: the runs failed and the task waits for a judgment (V11), or the dispatcher held it (V15 by `dispatcher`).
 */
export function kindOf(e: Pick<LedgerEventRow, 'type' | 'actor' | 'payload'>): NotifyKind | null {
  const p = (e.payload ?? {}) as { to?: unknown; rule?: unknown; state?: unknown; askKind?: unknown };
  if (e.type === 'question.brief') return p.state !== 'ready' ? null : actionKindOfAsk(String(p.askKind)) === 'review' ? 'result' : 'question';
  if (e.type !== 'task.transitioned' || isHumanActor(e.actor)) return null;
  if (p.rule === 'V5') return 'result';
  if (p.rule === 'V9' || p.rule === 'V13e') return 'question';
  if (p.rule === 'V11' || (p.rule === 'V15' && e.actor === 'dispatcher')) return 'failed';
  if (p.to === 'done') return 'done';
  return null;
}

export type Translate = (en: string, values?: Record<string, string | number>) => string;
const plain: Translate = (en, values) => {
  let t = en;
  for (const [k, v] of Object.entries(values ?? {})) t = t.split(`{${k}}`).join(String(v));
  return t;
};

/** The text of one message. English keys; a translation map may replace them (the public repository holds no other language). */
export function messageText(kind: NotifyKind, task: Pick<TaskView, 'id' | 'title'> | null, ask: (Pick<AskView, 'question' | 'options'> & { brief?: AskView['brief'] }) | null, t: Translate = plain, link?: string): string {
  const title = task?.title ?? '';
  const id = task ? formatTaskId(task.id) : '';
  const lines: string[] = [];
  if (kind === 'done') lines.push(t('Done: {title} ({id})', { title, id }));
  else if (kind === 'result') lines.push(t('A result waits for your review: {title} ({id})', { title, id }));
  else if (kind === 'failed') lines.push(t('The runs failed and the task waits for a decision: {title} ({id})', { title, id }));
  else lines.push(t('A question on {title} ({id})', { title, id }));
  if (ask) {
    const said = readySentence(ask.brief);
    lines.push(said?.what ?? ask.question);
    ask.options.forEach((o, i) => lines.push(`${i + 1}) ${said?.options.find((x) => x.id === o)?.label ?? o}`));
  }
  if (link) lines.push(link);
  return lines.join('\n');
}

export interface NotifierOptions {
  ledger: Ledger;
  storage: Storage;
  clock: Clock;
  logger: Pick<Logger, 'warn' | 'info'>;
  /** The loaded channels, read at every tick. */
  channels: () => OpenChannel[];
  translate?: Translate;
  /** A link to the task page: called with the task id. */
  link?: (taskId: string) => string | undefined;
  maxAttempts?: number;
  backoffSec?: number;
  /** Messages sent in one tick at most; the rest wait for the next tick. */
  perTick?: number;
  /** After this long a tick starts no new send (a slow channel never holds the others or the caller for long). */
  tickBudgetMs?: number;
}

export interface Notifier {
  /**
   * Reads new events into deliveries and sends the ones that are due. Returns the number sent. Never throws. Delivery is at least once:
   * a stop between a send and its record sends the message again at the next start (the `dedupeKey` lets a receiver drop it).
   * Channels are sent to side by side; each channel gets its messages in event order.
   */
  tick(): Promise<number>;
  /** One entry from a conversation channel. Returns what became of it. */
  inbound(channelId: string, m: ChannelInbound): Promise<{ outcome: 'inbox' | 'thread' | 'answer' | 'dropped'; reason?: string }>;
  /** The channel a task chose (`--notify`). Refused for an unknown channel. */
  setTaskChannel(taskId: string, channelId: string): Promise<{ ok: boolean; reason?: string }>;
}

/** A short, stable digest of a text (FNV-1a), for a replay key; not a secret and not a security check. */
function fingerprint(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16);
}

export async function createNotifier(o: NotifierOptions): Promise<Notifier> {
  const { ledger, storage, clock } = o;
  await storage.define(notifySchema);
  const t = o.translate ?? plain;
  const maxAttempts = o.maxAttempts ?? NOTIFY_DEFAULTS.maxAttempts;
  const backoffMs = (o.backoffSec ?? NOTIFY_DEFAULTS.backoffSec) * 1000;
  const perTick = o.perTick ?? NOTIFY_DEFAULTS.perTick;
  const tickBudgetMs = o.tickBudgetMs ?? NOTIFY_DEFAULTS.tickBudgetMs;
  const warned = new Set<string>();
  const warnOnce = (key: string, msg: string, data: Record<string, unknown>) => {
    if (warned.has(key)) return;
    // Bounded: an outside sender writing from many ids cannot grow it without end (a cleared key may be said once more).
    if (warned.size >= 1000) warned.clear();
    warned.add(key);
    o.logger.warn(msg, data);
  };

  /** The first start tells nothing old: the cursor starts at the end of the log. */
  async function cursor(): Promise<number> {
    const row = await storage.transaction((tx) => tx.get('notify_state', 'cursor'));
    if (row) return row.seq as number;
    let end = 0;
    for (;;) {
      const page = await ledger.events({ afterSeq: end, limit: 1000 });
      if (page.length) end = (page[page.length - 1] as LedgerEventRow).seq;
      if (page.length < 1000) break;
    }
    await storage.transaction((tx) => tx.insert('notify_state', { id: 'cursor', seq: end, updatedAt: iso(clock.now()) }));
    return end;
  }

  /** Reads one page of events and records the deliveries they make, moving the cursor in the same transaction. */
  async function readEvents(): Promise<void> {
    let after = await cursor();
    for (;;) {
      const page = await ledger.events({ afterSeq: after, limit: NOTIFY_DEFAULTS.pageSize });
      if (page.length === 0) return;
      const channels = o.channels().filter((c) => c.file.enabled);
      const rows: Array<Record<string, unknown>> = [];
      for (const e of page) {
        const kind = kindOf(e);
        if (!kind || e.taskId.startsWith('milestone:')) continue; // a question of a milestone has no task to tell about
        const chosen = await storage.transaction((tx) => tx.get('notify_task_channels', e.taskId));
        const to = new Set<string>();
        for (const c of channels) if (c.file.events.includes(kind)) to.add(c.id);
        if (chosen && channels.some((c) => c.id === chosen.channelId)) to.add(chosen.channelId as string);
        if (to.size === 0) continue;
        const task = await ledger.get({ id: e.taskId });
        const asked = kind === 'question' || kind === 'result';
        const ask = asked ? ((await ledger.asks({ taskId: e.taskId, status: 'open', limit: 5, audience: 'owner' })).at(-1) ?? null) : null;
        // The only open question is one the owner is not asked yet: it is told when it is (question-brief.md).
        if (ask === null && e.type === 'question.brief') continue; // answered or taken back since
        if (asked && ask === null && (await ledger.asks({ taskId: e.taskId, status: 'open', limit: 1 })).length > 0) continue;
        const text = messageText(kind, task, ask, t, o.link?.(e.taskId));
        const at = iso(clock.now());
        for (const channelId of to) {
          // A question that was told, was read for again and comes back is not told twice.
          if (e.type === 'question.brief' && ask !== null && (rows.some((r) => r.askId === ask.id && r.channelId === channelId) || (await storage.transaction((tx) => tx.find('notify_deliveries', { where: { askId: ask.id, channelId, status: { in: ['pending', 'sent'] } }, limit: 1 }))).length > 0)) continue;
          rows.push({ id: `${e.seq}:${channelId}`, channelId, eventSeq: e.seq, kind, taskId: e.taskId, askId: ask?.id ?? null, text, options: ask?.options ?? null, status: 'pending', attempts: 0, nextAt: at, externalId: null, error: null, createdAt: at, updatedAt: at });
        }
      }
      const last = (page[page.length - 1] as LedgerEventRow).seq;
      await storage.transaction(async (tx) => {
        for (const r of rows) if (!(await tx.get('notify_deliveries', r.id as string))) await tx.insert('notify_deliveries', r);
        await tx.update('notify_state', 'cursor', { seq: last, updatedAt: iso(clock.now()) });
      });
      after = last;
      if (page.length < NOTIFY_DEFAULTS.pageSize) return;
    }
  }

  async function sendDue(): Promise<number> {
    const now = iso(clock.now());
    const due = await storage.transaction((tx) => tx.find('notify_deliveries', { where: { status: 'pending', nextAt: { lte: now } }, orderBy: [{ field: 'eventSeq' }], limit: perTick }));
    const byId = new Map(o.channels().map((c) => [c.id, c]));
    const started = clock.now().getTime();
    const lanes = new Map<string, typeof due>();
    for (const d of due) lanes.set(d.channelId as string, [...(lanes.get(d.channelId as string) ?? []), d]);
    const counts = await Promise.all([...lanes].map(([channelId, list]) => sendLane(byId.get(channelId), list, started)));
    return counts.reduce((a, b) => a + b, 0);
  }

  /** The due messages of one channel, in event order, until the tick's time budget is used. */
  async function sendLane(ch: OpenChannel | undefined, list: Array<Record<string, unknown>>, started: number): Promise<number> {
    let sent = 0;
    for (const d of list) {
      if (clock.now().getTime() - started >= tickBudgetMs) break;
      const patch = (p: Record<string, unknown>) => storage.transaction((tx) => tx.update('notify_deliveries', d.id as string, { ...p, updatedAt: iso(clock.now()) }));
      if (!ch || !ch.file.enabled) {
        await patch({ status: 'skipped', error: 'the channel is not loaded' });
        continue;
      }
      const options = Array.isArray(d.options) ? (d.options as string[]) : undefined;
      let r: Awaited<ReturnType<Channel['send']>>;
      try {
        r = await ch.channel.send({ dedupeKey: d.id as string, text: d.text as string, ...(d.taskId ? { taskId: d.taskId as string } : {}), ...(d.askId ? { askId: d.askId as string } : {}), ...(options && options.length ? { options } : {}) });
      } catch {
        r = { ok: false, retryable: true, error: 'the channel failed' };
      }
      const attempts = (d.attempts as number) + 1;
      if (r.ok) {
        sent++;
        await patch({ status: 'sent', attempts, externalId: r.externalId ?? null, error: null, nextAt: null });
      } else if (r.retryable && attempts < maxAttempts) {
        await patch({ attempts, error: r.error ?? null, nextAt: iso(new Date(clock.now().getTime() + backoffMs * 2 ** (attempts - 1))) });
      } else {
        await patch({ status: 'failed', attempts, error: r.error ?? null, nextAt: null });
        warnOnce(`failed:${d.id as string}`, 'a notification could not be sent', { event: 'notify.delivery.failed', channel: d.channelId, kind: d.kind, taskId: d.taskId, error: r.error ?? null });
      }
    }
    return sent;
  }

  return {
    async tick() {
      try {
        await readEvents();
        return await sendDue();
      } catch (e) {
        warnOnce(`tick:${(e as Error).message}`, 'notify could not run', { event: 'notify.failed', error: (e as Error).message });
        return 0;
      }
    },

    async inbound(channelId, m) {
      const ch = o.channels().find((c) => c.id === channelId);
      if (!ch || !ch.file.enabled) return { outcome: 'dropped', reason: 'unknown-channel' };
      // Only the senders the settings name are taken; anything else is discarded (said once per sender).
      if (!ch.file.allowFrom.includes(m.from)) {
        warnOnce(`from:${channelId}:${m.from}`, 'an entry from a sender that is not allowed was discarded', { event: 'notify.inbound.dropped', channel: channelId, from: m.from });
        return { outcome: 'dropped', reason: 'sender-not-allowed' };
      }
      // The channel's own message id makes a repeated delivery a replay; without one, the time, sender and content do.
      const key = `channel:${channelId}:${m.externalId ?? `${m.at}:${m.from}:${m.option ?? ''}:${fingerprint(m.text)}`}`;
      const replied = m.replyTo ? (await storage.transaction((tx) => tx.find('notify_deliveries', { where: { channelId, externalId: m.replyTo }, limit: 1 })))[0] : undefined;
      // A pressed option of a question is the user's answer (V14), with the channel as the evidence.
      if (m.option !== undefined && replied?.askId && replied.taskId) {
        // Only an option the question offered: a stale or garbled press must not become a different answer (a result review takes
        // anything but `approve` as "changes").
        const offered = Array.isArray(replied.options) ? (replied.options as string[]) : [];
        if (!offered.includes(m.option)) return { outcome: 'dropped', reason: 'not-an-option' };
        const task = await ledger.get({ id: replied.taskId as string });
        if (!task) return { outcome: 'dropped', reason: 'no-such-task' };
        const r = await ledger.transition({ commandId: `${key}:answer`, taskId: task.id, event: 'answer', rev: task.rev, actor: 'user', evidence: { askId: replied.askId, answer: { choice: m.option }, via: `channel:${channelId}`, answeredBy: 'user' } });
        return r.ok ? { outcome: 'answer' } : { outcome: 'dropped', reason: r.reason };
      }
      const text = m.text.trim();
      if (!text) return { outcome: 'dropped', reason: 'empty' };
      // A reply to a message about a task goes to that task's thread; anything else is a new inbox entry.
      if (replied?.taskId) {
        const r = await ledger.addThread({ commandId: key, taskId: replied.taskId as string, by: 'user', kind: 'comment', text, runId: null, ref: null });
        return r.ok ? { outcome: 'thread' } : { outcome: 'dropped', reason: r.reason };
      }
      await ledger.addInbox({ commandId: key, by: 'user', text, channel: channelId });
      return { outcome: 'inbox' };
    },

    async setTaskChannel(taskId, channelId) {
      if (!o.channels().some((c) => c.id === channelId && c.file.enabled)) return { ok: false, reason: 'unknown-channel' };
      await storage.transaction(async (tx) => {
        const row = { channelId, at: iso(clock.now()) };
        if (!(await tx.update('notify_task_channels', taskId, row))) await tx.insert('notify_task_channels', { id: taskId, ...row });
      });
      return { ok: true };
    },
  };
}
