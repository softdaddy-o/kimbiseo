import type { Channel, ChannelInbound, ChannelKit, ChannelMessage, ChannelOpenContext, ChannelPlugin, ChannelSendResult } from '@kimbiseo/contracts';

export const manifest: ChannelPlugin['manifest'] = {
  slot: 'channel',
  apiVersion: '1.0.0',
  capabilities: { mode: 'conversation', interactive: true, dedupe: false },
};

/** What a test reads and drives: the messages sent, the scripted failures still to come, and a way to deliver an inbound entry. */
export interface FakeChannelScript {
  sent: ChannelMessage[];
  fail: Array<{ retryable: boolean }>;
  deliver?: (m: ChannelInbound) => Promise<void>;
  /** Called before each send (a test advances its clock here to play a slow receiver). */
  beforeSend?: (m: ChannelMessage) => void | Promise<void>;
}

/**
 * A scripted conversation channel (no network). Options: `script`, a `FakeChannelScript` object the test keeps (the channel pushes each sent
 * message to `script.sent`, answers the next `script.fail` entry with a failure, and sets `script.deliver` to the inbound handler).
 * Without `script` it sends into a list of its own.
 */
export function create(): ChannelKit {
  return {
    async open(ctx: ChannelOpenContext): Promise<Channel> {
      const script = (ctx.options.script as FakeChannelScript | undefined) ?? { sent: [], fail: [] };
      let n = 0;
      return {
        capabilities: { ...manifest.capabilities },
        async send(m: ChannelMessage): Promise<ChannelSendResult> {
          await script.beforeSend?.(m);
          const f = script.fail.shift();
          if (f) return { ok: false, retryable: f.retryable, error: 'scripted failure' };
          script.sent.push(m);
          return { ok: true, externalId: `fake-${++n}` };
        },
        onInbound(handler) {
          script.deliver = handler;
        },
      };
    },
  };
}
