import { describe, expect, it, vi } from 'vitest';
import { createMediaUploads } from '../src/uploads.js';
import type { AttachMediaResult } from '../src/service.js';

const collect = async (body: AsyncIterable<Uint8Array>): Promise<AttachMediaResult> => {
  let bytes = 0;
  try {
    for await (const c of body) bytes += c.length;
  } catch {
    return { ok: false, reason: 'upload-failed' };
  }
  return { ok: true, artifactId: 'a', path: 'p', bytes, hash: 'h', mime: 'image/png', title: 't' };
};

describe('an upload sent as calls', () => {
  it('asks for chunks until the announced size is there', async () => {
    const u = createMediaUploads();
    const first = await u.start('me', 6, collect);
    if (first.done) throw new Error('done too early');
    expect(await u.chunk('me', first.uploadId, 0, Buffer.from('abc'))).toEqual({ done: false, uploadId: first.uploadId, received: 3 });
    expect(await u.chunk('me', first.uploadId, 3, Buffer.from('def'))).toMatchObject({ done: true, result: { ok: true, bytes: 6 } });
    expect(await u.chunk('me', first.uploadId, 6, Buffer.from('g'))).toEqual({ done: true, result: { ok: false, reason: 'no-such-upload' } });
  });

  it('refuses a chunk that carries nothing, and the idle time goes on', async () => {
    vi.useFakeTimers();
    try {
      const u = createMediaUploads({ idleMs: 1_000 });
      let seen: AttachMediaResult | undefined;
      const first = await u.start('me', 6, async (body) => (seen = await collect(body)));
      if (first.done) throw new Error('done too early');
      await vi.advanceTimersByTimeAsync(600);
      expect(await u.chunk('me', first.uploadId, 0, Buffer.from('!', 'base64'))).toEqual({ done: true, result: { ok: false, reason: 'empty-chunk' } });
      await vi.advanceTimersByTimeAsync(600);
      expect(seen).toEqual({ ok: false, reason: 'upload-failed' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers at once when nothing is wanted', async () => {
    const u = createMediaUploads();
    expect(await u.start('me', 6, async () => ({ ok: false, reason: 'too-large' }))).toEqual({ done: true, result: { ok: false, reason: 'too-large' } });
  });

  it('gives up a silent sender, and every open upload at close', async () => {
    vi.useFakeTimers();
    try {
      const u = createMediaUploads({ idleMs: 1_000 });
      let seen: AttachMediaResult | undefined;
      const watch = async (body: AsyncIterable<Uint8Array>) => (seen = await collect(body));
      await u.start('me', 6, watch);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(seen).toEqual({ ok: false, reason: 'upload-failed' });
      seen = undefined;
      await u.start('me', 6, watch);
      await u.close();
      expect(seen).toEqual({ ok: false, reason: 'upload-failed' });
    } finally {
      vi.useRealTimers();
    }
  });
});
