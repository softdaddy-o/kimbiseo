// An in-memory `media-store` for tests. `options.failDelete` (a list of keys, changeable while it runs) makes those deletes fail,
// as a store that does not answer.
import { createHash } from 'node:crypto';
import { MediaStoreError, isSafeMediaKey } from '@kimbiseo/contracts';
import type { MediaStore, MediaStorePlugin, PluginContext } from '@kimbiseo/contracts';

export const manifest: MediaStorePlugin['manifest'] = { slot: 'media-store', apiVersion: '1.0.0', capabilities: { range: true, signedUrl: false, maxObjectBytes: null } };

export interface FakeMediaStore extends MediaStore {
  objects: Map<string, Uint8Array>;
  failDelete: Set<string>;
  /** While true every call fails, as an unreachable store. */
  down: boolean;
}

export function create(ctx: Pick<PluginContext, 'id' | 'options'>): FakeMediaStore {
  const objects = new Map<string, Uint8Array>();
  const failDelete = new Set((ctx.options.failDelete as string[] | undefined) ?? []);
  const check = (key?: string): void => {
    if (store.down) throw new MediaStoreError('store-unavailable', 'the store is down');
    if (key !== undefined && !isSafeMediaKey(key)) throw new MediaStoreError('unsafe-path', `unsafe path ${key}`);
  };
  const store: FakeMediaStore = {
    id: ctx.id,
    capabilities: { ...manifest.capabilities },
    objects,
    failDelete,
    down: false,
    async put(key, body, info) {
      check(key);
      const parts: Uint8Array[] = [];
      let bytes = 0;
      for await (const chunk of body) {
        bytes += chunk.length;
        if (bytes > info.bytes) throw new MediaStoreError('too-large', 'more bytes than announced');
        parts.push(Uint8Array.from(chunk));
      }
      const whole = Buffer.concat(parts);
      objects.set(key, whole);
      return { bytes, hash: createHash('sha256').update(whole).digest('hex') };
    },
    async open(key, range) {
      check(key);
      const o = objects.get(key);
      if (!o) throw new MediaStoreError('not-found', `no object ${key}`);
      if (range && !(range.start >= 0 && range.start <= range.end && range.end < o.length)) throw new MediaStoreError('bad-range', 'the range is outside the object');
      const part = range ? o.subarray(range.start, range.end + 1) : o;
      return {
        body: (async function* () {
          yield part;
        })(),
        bytes: part.length,
      };
    },
    async stat(key) {
      check(key);
      const o = objects.get(key);
      return o ? { bytes: o.length } : null;
    },
    async delete(key) {
      check(key);
      if (failDelete.has(key)) throw new MediaStoreError('store-unavailable', `cannot delete ${key}`);
      objects.delete(key);
      return true;
    },
    async usage() {
      check();
      return { bytes: [...objects.values()].reduce((n, o) => n + o.length, 0) };
    },
    async sweepTemp() {
      check();
      return 0;
    },
  };
  return store;
}
