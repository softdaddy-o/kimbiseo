// A file the calling process opens itself: its size and hash, and its bytes in chunks.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { MEDIA_CHUNK_BYTES } from '@kimbiseo/contracts';
import type { AttachMediaReq, AttachMediaResult, MediaService } from './service.js';

export type AttachFileReq = Omit<AttachMediaReq, 'name' | 'bytes' | 'hash' | 'body'> & { path: string };

export type MediaFile =
  | { ok: true; name: string; bytes: number; hash: string; /** Opened when it is first read, so an early refusal leaves no open file behind. */ body(): AsyncIterable<Uint8Array> }
  | { ok: false; reason: 'not-a-file' | 'cannot-read' | 'too-large' };

/** A file over `maxBytes` is refused before it is read. One that changes while it is sent is refused by the compare at commit. */
export async function readMediaFile(path: string, maxBytes = Number.MAX_SAFE_INTEGER): Promise<MediaFile> {
  const hash = createHash('sha256');
  let bytes: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) return { ok: false, reason: 'not-a-file' };
    bytes = info.size;
    if (bytes > maxBytes) return { ok: false, reason: 'too-large' };
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  } catch {
    return { ok: false, reason: 'cannot-read' };
  }
  async function* body(): AsyncGenerator<Uint8Array> {
    yield* createReadStream(path, { highWaterMark: MEDIA_CHUNK_BYTES }) as AsyncIterable<Buffer>;
  }
  return { ok: true, name: basename(path), bytes, hash: hash.digest('hex'), body };
}

/** Attaches a file through a service of this process (no server is running). */
export async function attachMediaFile(service: Pick<MediaService, 'attach'>, req: AttachFileReq, maxBytes: number): Promise<AttachMediaResult> {
  const { path, ...rest } = req;
  const file = await readMediaFile(path, maxBytes);
  if (!file.ok) return file;
  return service.attach({ ...rest, name: file.name, bytes: file.bytes, hash: file.hash, body: file.body() });
}
