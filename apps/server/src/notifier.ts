import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { ContractClient, Logger, ledgerContract } from '@kimbiseo/contracts';
import { actionKindOfAsk, formatTaskId, isHumanActor, readySentence } from '@kimbiseo/contracts';

/** The stop-gap's own send-only channel shape (the `channel` slot of 6.3 replaces it; see docs/architecture/notify-migration.md). */
export interface ChannelMessage {
  title: string;
  body: string;
  level: 'info' | 'warn' | 'error';
  dedupeKey?: string;
}
export interface Channel {
  id: string;
  send(message: ChannelMessage): Promise<{ delivered: boolean; ref?: string }>;
}

// M18: tell the user when something needs them or something finished, through one Channel (send-only). It reads the ledger only (open questions and the
// ledger events), keeps a cursor and the questions it already told about in one small file, and never sends twice for the same thing. Nothing here is
// a new ledger function: a question is told once when it is open, a finished or stuck task is told from the event log.

type Ledger = ContractClient<typeof ledgerContract>;

export interface NotifySettings {
  enabled: boolean;
  /** Where the user opens the web page (used for the link in a message). */
  webBase?: string | undefined;
  /** At most this many messages for one poll; the rest are one summary line. */
  maxPerPoll: number;
  channel: { kind: 'telegram'; tokenEnv: string; chatIdEnv: string; apiBase?: string | undefined };
}

interface NotifyState {
  version: 1;
  afterSeq: number;
  told: string[];
}

const EVENT_PAGE = 200;

/** Rules whose transition the user should hear about: V6 (the task finished by itself) and V11 (no retry left: a judgment wait). Everything else is the user's own action or routine. */
const EVENT_RULES = new Set(['V6', 'V11']);

export type Translate = (en: string, values?: Record<string, string | number>) => string;

export function makeTranslate(strings: Record<string, string>): Translate {
  return (en, values) => {
    let t = Object.prototype.hasOwnProperty.call(strings, en) ? String(strings[en]) : en;
    for (const [k, v] of Object.entries(values ?? {})) t = t.split(`{${k}}`).join(String(v));
    return t;
  };
}

export function loadNotifySettings(file: string): NotifySettings | undefined {
  if (!existsSync(file)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return undefined;
  }
  const o = raw as Partial<NotifySettings> & { channel?: Partial<NotifySettings['channel']> };
  if (!o || o.enabled !== true || o.channel?.kind !== 'telegram') return undefined;
  const { tokenEnv, chatIdEnv, apiBase } = o.channel;
  if (typeof tokenEnv !== 'string' || typeof chatIdEnv !== 'string') return undefined;
  const maxPerPoll = typeof o.maxPerPoll === 'number' && o.maxPerPoll >= 1 ? Math.floor(o.maxPerPoll) : 5;
  return { enabled: true, webBase: typeof o.webBase === 'string' ? o.webBase : undefined, maxPerPoll, channel: { kind: 'telegram', tokenEnv, chatIdEnv, apiBase: typeof apiBase === 'string' ? apiBase : undefined } };
}

/** A Telegram send-only channel. The token is read from the environment by the caller and never written to a log or an error text. */
export function telegramChannel(o: { token: string; chatId: string; apiBase?: string | undefined; fetchImpl?: typeof fetch }): Channel {
  const base = (o.apiBase ?? 'https://api.telegram.org').replace(/\/+$/, '');
  const doFetch = o.fetchImpl ?? fetch;
  return {
    id: 'telegram',
    async send(message: ChannelMessage) {
      const text = `${message.title}\n${message.body}`.slice(0, 4000);
      let res: Response;
      try {
        res = await doFetch(`${base}/bot${o.token}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: o.chatId, text, disable_web_page_preview: true }), signal: AbortSignal.timeout(10_000) });
      } catch {
        return { delivered: false };
      }
      return { delivered: res.ok };
    },
  };
}

function readState(file: string): NotifyState | undefined {
  try {
    const s = JSON.parse(readFileSync(file, 'utf8')) as Partial<NotifyState>;
    if (s && s.version === 1 && typeof s.afterSeq === 'number' && Array.isArray(s.told)) return { version: 1, afterSeq: s.afterSeq, told: s.told.filter((x): x is string => typeof x === 'string') };
  } catch {
    /* no state yet: the first poll makes one */
  }
  return undefined;
}

function writeState(file: string, s: NotifyState): void {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(s));
  renameSync(tmp, file);
}

/** Keeps the questions that are still open (so none is told twice) and the event keys above the saved cursor (those are re-read next poll); everything else is forgotten. */
function prune(told: Set<string>, open: Array<{ id: string }>, afterSeq: number): string[] {
  const openIds = new Set(open.map((a) => a.id));
  return [...told].filter((k) => (k.startsWith('ev:') ? Number(k.slice(3)) > afterSeq : openIds.has(k)));
}

export interface Notifier {
  /** One look at the ledger: tells what is new. Returns how many messages were delivered. */
  poll(): Promise<number>;
}

export function createNotifier(o: { ledger: Ledger; channel: Channel; stateFile: string; settings: NotifySettings; t: Translate; logger: Pick<Logger, 'warn' | 'info'> }): Notifier {
  const { ledger, channel, stateFile, settings, t, logger } = o;
  const link = (taskId: string): string => (settings.webBase ? `\n${settings.webBase.replace(/\/+$/, '')}/#/item/${encodeURIComponent(taskId)}` : '');
  const titleOf = new Map<string, string>();
  async function title(taskId: string): Promise<string> {
    const known = titleOf.get(taskId);
    if (known !== undefined) return known;
    const task = await ledger.get({ id: taskId });
    const name = task ? `${formatTaskId(taskId)} ${task.title}` : formatTaskId(taskId);
    titleOf.set(taskId, name);
    if (titleOf.size > 500) titleOf.delete(titleOf.keys().next().value as string);
    return name;
  }
  let failures = 0;

  async function maxSeq(): Promise<number> {
    let seq = 0;
    for (;;) {
      const rows = await ledger.events({ afterSeq: seq, limit: 1000 });
      if (rows.length === 0) return seq;
      seq = (rows[rows.length - 1] as { seq: number }).seq;
    }
  }

  return {
    async poll() {
      let state = readState(stateFile);
      const every = (await ledger.asks({ status: 'open', limit: 1000 })).filter((a) => a.taskId !== null);
      // Only what the owner is asked is told; a question that was told, is read for again and comes back is not told twice (`every` keeps its key).
      const openAsks = (await ledger.asks({ status: 'open', limit: 200, audience: 'owner' })).filter((a) => a.taskId !== null);
      if (!state) {
        // The first poll tells nothing old: it remembers where the log ends and which questions are open, and says how many wait.
        state = { version: 1, afterSeq: await maxSeq(), told: openAsks.map((a) => a.id) };
        if (openAsks.length > 0) {
          const sent = await channel.send({ title: t('KimBiseo is watching'), body: t('{n} question(s) are waiting for you.', { n: openAsks.length }) + (settings.webBase ? `\n${settings.webBase}` : ''), level: 'info', dedupeKey: 'start' });
          if (!sent.delivered) {
            if (failures++ === 0) logger.warn('a notification could not be delivered; it is tried again', { event: 'notify.send_failed', channel: channel.id });
            return 0;
          }
          failures = 0;
          writeState(stateFile, state);
          return 1;
        }
        writeState(stateFile, state);
        return 0;
      }
      const told = new Set(state.told);
      const todo: Array<{ key: string; message: ChannelMessage }> = [];
      for (const a of openAsks) {
        const key = a.id;
        if (told.has(key)) continue;
        const head = actionKindOfAsk(a.kind) === 'review' ? t('Result waiting for your review') : t('A question for you');
        const name = await title(a.taskId as string);
        todo.push({ key, message: { title: `${head}: ${name}`, body: (actionKindOfAsk(a.kind) === 'review' ? t('Open it to finish it as is or give feedback.') : (readySentence(a.brief)?.what ?? a.question)) + link(a.taskId as string), level: 'warn', dedupeKey: key } });
      }
      let seq = state.afterSeq;
      for (;;) {
        const rows = await ledger.events({ afterSeq: seq, limit: EVENT_PAGE });
        if (rows.length === 0) break;
        for (const e of rows) {
          seq = e.seq;
          if (e.type === 'artifact.registered' && (e.payload as { kind?: string }).kind === 'change') {
            const key = `ev:${e.seq}`;
            if (told.has(key)) continue;
            // a change list that became ready to hand in (the ledger's own list decides: deliverable, checked, not excluded)
            const artifactId = (e.payload as { artifactId?: string }).artifactId;
            const hit = (await ledger.submitRequests({ limit: 500 })).find((r) => r.artifactId === artifactId);
            if (hit) todo.push({ key, message: { title: `${t('Ready to hand in')}: ${t('Change list {ref}', { ref: hit.ref })}`, body: `${await title(e.taskId)}${link(e.taskId)}`, level: 'warn', dedupeKey: key } });
            continue;
          }
          if (e.type !== 'task.transitioned') continue;
          const p = e.payload as { rule?: string; from?: string | null; to?: string };
          if (!p.rule || !EVENT_RULES.has(p.rule) || isHumanActor(e.actor)) continue;
          const name = await title(e.taskId);
          const key = `ev:${e.seq}`;
          if (told.has(key)) continue;
          // The question of this escalation is with a coordinator first (question-brief.md); it is told above when the owner is asked.
          if (p.rule === 'V11' && every.some((a) => a.taskId === e.taskId) && !openAsks.some((a) => a.taskId === e.taskId)) continue;
          todo.push(p.rule === 'V6'
            ? { key, message: { title: `${t('Finished')}: ${name}`, body: link(e.taskId).trim(), level: 'info', dedupeKey: key } }
            : { key, message: { title: `${t('Needs your decision')}: ${name}`, body: t('The work stopped and waits for a judgment.') + link(e.taskId), level: 'warn', dedupeKey: key } });
        }
        if (rows.length < EVENT_PAGE) break;
      }
      let delivered = 0;
      const sendNow = todo.slice(0, settings.maxPerPoll);
      const rest = todo.slice(settings.maxPerPoll);
      let blocked = false;
      for (const item of sendNow) {
        const r = await channel.send(item.message).catch(() => ({ delivered: false }));
        if (!r.delivered) {
          blocked = true;
          break;
        }
        told.add(item.key);
        delivered++;
      }
      if (!blocked && rest.length > 0) {
        const r = await channel.send({ title: t('{n} more update(s)', { n: rest.length }), body: settings.webBase ?? '', level: 'info', dedupeKey: `more:${seq}` }).catch(() => ({ delivered: false }));
        if (r.delivered) {
          for (const item of rest) told.add(item.key);
          delivered++;
        } else blocked = true;
      }
      if (blocked) {
        // A failed send keeps the cursor: the same items are tried at the next poll. One warning per streak, not one per poll.
        if (failures++ === 0) logger.warn('a notification could not be delivered; it is tried again', { event: 'notify.send_failed', channel: channel.id });
        writeState(stateFile, { version: 1, afterSeq: state.afterSeq, told: prune(told, every, state.afterSeq) });
        return delivered;
      }
      failures = 0;
      writeState(stateFile, { version: 1, afterSeq: seq, told: prune(told, every, seq) });
      return delivered;
    },
  };
}
