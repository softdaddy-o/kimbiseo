import { secretRefName } from '@kimbiseo/contracts';
import type { Channel, ChannelKit, ChannelMessage, ChannelOpenContext, ChannelPlugin, ChannelSendResult } from '@kimbiseo/contracts';

export const manifest: ChannelPlugin['manifest'] = {
  slot: 'channel',
  apiVersion: '1.0.0',
  capabilities: { mode: 'send-only', interactive: false, dedupe: true },
};

/** Milliseconds a post may take; a stop of the server never waits longer for a notification. */
export const SEND_TIMEOUT_MS = 10_000;

/**
 * Options of `channels/<id>.json` for this plugin:
 * - `url`: a secret reference `{"env": "NAME"}` that holds the address to post to (https; http only for 127.0.0.1 and localhost). A webhook
 *   address usually carries its token, so it is a secret; a plain address is taken only for this machine;
 * - `headers`: header name to a secret reference `{"env": "NAME"}`, for a token header.
 * The body is JSON `{dedupeKey, text, taskId?, askId?, options?}`; the receiver drops a `dedupeKey` it has seen. Redirects are refused,
 * so the body and its headers never follow one to another host.
 */
export function create(): ChannelKit {
  return {
    async open(ctx: ChannelOpenContext): Promise<Channel> {
      const o = ctx.options;
      const urlRef = secretRefName(o.url);
      const url = typeof o.url === 'string' ? o.url : urlRef ? await ctx.secrets.resolve(urlRef) : undefined;
      if (!url) throw new Error(`channel ${ctx.id}: give url, as an address or a secret reference {"env": "NAME"} that is set`);
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new Error(`channel ${ctx.id}: the url is not a valid address`);
      }
      const local = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]';
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && local)) throw new Error(`channel ${ctx.id}: the url must be https (http only for this machine)`);
      if (typeof o.url === 'string' && !local) throw new Error(`channel ${ctx.id}: write the url as a secret reference {"env": "NAME"} (an address for this machine may be plain)`);
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      const hs = (o.headers ?? {}) as Record<string, unknown>;
      for (const [h, ref] of Object.entries(hs)) {
        const name = secretRefName(ref);
        if (!name) throw new Error(`channel ${ctx.id}: headers.${h} must be a secret reference {"env": "NAME"}`);
        const v = await ctx.secrets.resolve(name);
        if (v === undefined) throw new Error(`channel ${ctx.id}: the secret for header ${h} is not set`);
        if (!/^[\x20-\x7e]*$/.test(v)) throw new Error(`channel ${ctx.id}: the secret for header ${h} cannot be sent in a header`);
        headers[h] = v;
      }
      const fetchImpl = (o.fetch as typeof fetch | undefined) ?? fetch;
      return {
        capabilities: { ...manifest.capabilities },
        async send(msg: ChannelMessage): Promise<ChannelSendResult> {
          const body = JSON.stringify({ dedupeKey: msg.dedupeKey, text: msg.text, ...(msg.taskId ? { taskId: msg.taskId } : {}), ...(msg.askId ? { askId: msg.askId } : {}), ...(msg.options ? { options: msg.options } : {}) });
          let res: Response;
          try {
            res = await fetchImpl(parsed.href, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
          } catch (e) {
            // The address and headers may hold secrets: the error names only the kind of failure.
            return { ok: false, retryable: true, error: (e as Error).name === 'TimeoutError' ? 'timed out' : 'could not connect' };
          }
          if (res.ok) return { ok: true };
          return { ok: false, retryable: res.status >= 500 || res.status === 429, error: `the receiver answered ${res.status}` };
        },
      };
    },
  };
}
