import type { ChannelCapabilities, ChannelKit, SecretResolver } from '@kimbiseo/contracts';
import type { ConformanceCase } from './types.js';

export interface ChannelConformanceKit {
  kit: ChannelKit;
  capabilities: ChannelCapabilities;
  /** The values of a `channels/<id>.json` to open against (a test endpoint); without them only the refusal cases run. */
  options?: Record<string, unknown>;
}

const noSecrets: SecretResolver = { resolve: async () => undefined };

/** A channel plugin opens channels whose capabilities match its manifest, and refuses settings it cannot use instead of sending anywhere. */
export const channelCases: ConformanceCase<ChannelConformanceKit>[] = [
  {
    name: 'opening with empty settings fails with a message, or opens a channel that matches the manifest',
    async run(k) {
      let ch;
      try {
        ch = await k.kit.open({ id: 'conformance', options: {}, secrets: noSecrets });
      } catch (e) {
        if (!(e instanceof Error) || !e.message) throw new Error('open failed without a message');
        return;
      }
      if (ch.capabilities.mode !== k.capabilities.mode) throw new Error(`the channel says mode ${ch.capabilities.mode}, the manifest ${k.capabilities.mode}`);
      if ((typeof ch.onInbound === 'function') !== (k.capabilities.mode === 'conversation')) throw new Error('onInbound must exist exactly for a conversation channel');
      await ch.close?.();
    },
  },
];

export const secretsCases: ConformanceCase<SecretResolver>[] = [
  {
    name: 'an unknown name resolves to undefined, never throws',
    async run(r) {
      const v = await r.resolve('KIM_CONFORMANCE_UNSET_SECRET_NAME');
      if (v !== undefined) throw new Error('an unset name resolved to a value');
    },
  },
];
