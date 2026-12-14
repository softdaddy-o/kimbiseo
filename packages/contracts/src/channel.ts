import { z } from 'zod';
import type { PluginContext } from './provider.js';

// ---- The `channel` slot (core-extensions 4.15.7): notification and chat through one interface --------------------------------
// ---- and the `secrets` slot (4.15.14): a secret is named in settings and resolved only in memory ------------------------------

export const ChannelCapabilities = z.object({
  /** `send-only` delivers notifications; `conversation` also receives user entries and answers with `replyTo`. */
  mode: z.enum(['send-only', 'conversation']),
  /** The channel can show the options of a question as buttons and report the one pressed. */
  interactive: z.boolean(),
  /** The far side drops a message whose `dedupeKey` it has already seen. */
  dedupe: z.boolean(),
});
export type ChannelCapabilities = z.infer<typeof ChannelCapabilities>;

export const ChannelMessage = z.object({
  /** The same key is sent at most once (the notifier keeps the key; a channel with `dedupe` also tells the far side). */
  dedupeKey: z.string().min(1),
  text: z.string().min(1),
  taskId: z.string().optional(),
  askId: z.string().optional(),
  options: z.array(z.string()).optional(),
  /** The far-side id of the entry this message answers (a conversation channel). */
  replyTo: z.string().optional(),
});
export type ChannelMessage = z.infer<typeof ChannelMessage>;

export interface ChannelSendResult {
  ok: boolean;
  /** The far-side id of the message, when it has one. */
  externalId?: string;
  /** Why it failed, with no secret in it. */
  error?: string;
  /** The failure may pass on a later try (network, 5xx, rate limit). */
  retryable?: boolean;
}

/** One message a user wrote on a conversation channel. `from` is the far-side sender id; the channel settings decide who is allowed. */
export interface ChannelInbound {
  from: string;
  text: string;
  /** The far-side id of the message this entry answers (a reply to a notification). */
  replyTo?: string;
  /** The option pressed on a question's buttons. */
  option?: string;
  at: string;
  /** The far-side id of this entry. */
  externalId?: string;
}

export interface Channel {
  capabilities: ChannelCapabilities;
  send(msg: ChannelMessage): Promise<ChannelSendResult>;
  /** Conversation channels only: the core registers one handler; the channel calls it for each entry it receives. */
  onInbound?(handler: (m: ChannelInbound) => Promise<void>): void;
  /** Stops receiving and frees the connection. */
  close?(): Promise<void>;
}

/** Resolves a secret by name (`secrets-env` reads the environment). The value is used in memory only and never written. */
export interface SecretResolver {
  resolve(name: string): Promise<string | undefined>;
}

/** The name in a secret reference `{"env": "NAME"}` (the one form a settings file may hold for a secret, core 4.7), or undefined. */
export function secretRefName(v: unknown): string | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return undefined;
  const name = (v as { env?: unknown }).env;
  return typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? name : undefined;
}

/** What a channel plugin opens one channel from: the `channels/<id>.json` values and the secret resolver. */
export interface ChannelOpenContext {
  /** The channel id (the settings file name). */
  id: string;
  /** The plugin values of the settings file. A secret appears only as a name. */
  options: Record<string, unknown>;
  secrets: SecretResolver;
}

/** One channel plugin can open many channels (one per settings file). */
export interface ChannelKit {
  open(ctx: ChannelOpenContext): Promise<Channel>;
}

export const ChannelManifestSchema = z.object({
  slot: z.literal('channel'),
  apiVersion: z.string(),
  capabilities: ChannelCapabilities,
});

export interface ChannelPlugin {
  manifest: z.infer<typeof ChannelManifestSchema>;
  create(ctx: PluginContext): Promise<ChannelKit> | ChannelKit;
}

export const SecretsManifestSchema = z.object({
  slot: z.literal('secrets'),
  apiVersion: z.string(),
  capabilities: z.object({}).passthrough().default({}),
});

export interface SecretsPlugin {
  manifest: z.infer<typeof SecretsManifestSchema>;
  create(ctx: PluginContext): Promise<SecretResolver> | SecretResolver;
}

/** Looks up a loaded channel plugin by its id. */
export interface ChannelLookup {
  get(id: string): ChannelKit | undefined;
  list(): Array<{ id: string; capabilities: ChannelCapabilities }>;
}

/**
 * `channels/<id>.json` (core 4.7): which plugin, which events it is told about, who may write on it, and the plugin values.
 * A secret is a reference `{"env": "NAME"}` resolved through the `secrets` slot, never a value.
 */
export const ChannelFileSchema = z
  .object({
    schemaVersion: z.literal(1).optional(),
    plugin: z.string().min(1),
    /** The notifications this channel gets for every task (a task's own `--notify` channel gets its task's notifications too). */
    events: z.array(z.enum(['done', 'result', 'question', 'failed'])).default([]),
    /** Conversation channels: far-side sender ids whose entries are taken. Empty: nobody (entries are dropped). */
    allowFrom: z.array(z.string().min(1)).default([]),
    enabled: z.boolean().default(true),
    options: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type ChannelFile = z.output<typeof ChannelFileSchema>;
