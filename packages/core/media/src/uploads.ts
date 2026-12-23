// An upload that arrives as separate calls: the sender opens its own file and pushes the bytes, the service pulls them.
import { randomUUID } from 'node:crypto';
import type { AttachMediaResult } from './service.js';

/** An upload whose sender says nothing for this long is given up. */
const UPLOAD_IDLE_MS = 60_000;

export type UploadStep = { done: false; uploadId: string; received: number } | { done: true; result: AttachMediaResult };

interface Upload {
  owner: string;
  received: number;
  /** Hands the next chunk to the service; null while the service is not waiting for one. */
  give: ((chunk: Uint8Array) => void) | null;
  fail: (e: Error) => void;
  /** Resolves when the service asks for the next chunk. */
  asked: Promise<void>;
  onAsk: () => void;
  result: Promise<AttachMediaResult>;
  idle: NodeJS.Timeout | undefined;
}

const refused = (reason: string): UploadStep => ({ done: true, result: { ok: false, reason } });

export function createMediaUploads(o: { idleMs?: number } = {}) {
  const idleMs = o.idleMs ?? UPLOAD_IDLE_MS;
  const open = new Map<string, Upload>();

  const expectAsk = (u: Upload): void => {
    u.asked = new Promise<void>((resolve) => (u.onAsk = resolve));
  };

  /** Waits until the service wants more or has its answer. */
  async function step(uploadId: string, u: Upload): Promise<UploadStep> {
    const next = await Promise.race([u.asked.then(() => null), u.result]);
    if (next) return { done: true, result: next };
    u.idle = setTimeout(() => u.fail(new Error('the sender went away')), idleMs);
    u.idle.unref();
    return { done: false, uploadId, received: u.received };
  }

  return {
    /** `attach` is the service's attach with this body; a refusal before the first byte answers at once. `owner`: only it may send the chunks. */
    start(owner: string, bytes: number, attach: (body: AsyncIterable<Uint8Array>) => Promise<AttachMediaResult>): Promise<UploadStep> {
      const uploadId = randomUUID();
      const u = { owner, received: 0, give: null, fail: () => {}, idle: undefined } as unknown as Upload;
      expectAsk(u);
      async function* body(): AsyncGenerator<Uint8Array> {
        let taken = 0;
        while (taken < bytes) {
          const chunk = await new Promise<Uint8Array>((resolve, reject) => {
            u.give = resolve;
            u.fail = reject;
            u.onAsk();
          });
          taken += chunk.length;
          yield chunk;
        }
      }
      open.set(uploadId, u);
      u.result = attach(body());
      const forget = (): void => {
        clearTimeout(u.idle);
        open.delete(uploadId);
      };
      u.result.then(forget, forget);
      return step(uploadId, u);
    },

    chunk(owner: string, uploadId: string, offset: number, data: Uint8Array): Promise<UploadStep> {
      const u = open.get(uploadId);
      if (!u || u.owner !== owner) return Promise.resolve(refused('no-such-upload'));
      // Every accepted chunk makes progress: one that carries nothing (also text that is no base64) would keep a slot and restart the idle time.
      if (data.length === 0) return Promise.resolve(refused('empty-chunk'));
      // A repeated or reordered chunk would corrupt the object; the upload stays as it is.
      if (!u.give || offset !== u.received) return Promise.resolve(refused('out-of-order'));
      const give = u.give;
      u.give = null;
      clearTimeout(u.idle);
      u.received += data.length;
      expectAsk(u);
      give(data);
      return step(uploadId, u);
    },

    /** Gives up every open upload and waits for the service to have cleaned up. */
    async close(): Promise<void> {
      const left = [...open.values()];
      for (const u of left) u.fail(new Error('the host is stopping'));
      await Promise.allSettled(left.map((u) => u.result));
    },
  };
}
export type MediaUploads = ReturnType<typeof createMediaUploads>;
