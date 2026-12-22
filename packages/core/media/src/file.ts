// Attaching a file of this machine: the size and hash are read from the file, then it is streamed through the service like an upload.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import type { AttachMediaReq, AttachMediaResult, MediaService } from './service.js';

export type AttachFileReq = Omit<AttachMediaReq, 'name' | 'bytes' | 'hash' | 'body'> & { path: string };

/** A path on a share (`\\host\share`): reading it would send this account's credentials to that host. */
const isShare = (path: string): boolean => /^[\\/]{2}/.test(path);

/**
 * Attaches the file at an absolute `path`. A file over `maxBytes` is refused before it is read. A file that changes while it
 * is read is refused by the compare at commit (`size-mismatch`, `hash-mismatch`).
 */
export async function attachMediaFile(service: Pick<MediaService, 'attach'>, req: AttachFileReq, maxBytes: number): Promise<AttachMediaResult> {
  const { path, ...rest } = req;
  const no = (reason: string): AttachMediaResult => ({ ok: false, reason });
  if (!isAbsolute(path) || isShare(path)) return no('bad-path');
  let bytes: number;
  const hash = createHash('sha256');
  try {
    const info = await stat(path);
    if (!info.isFile()) return no('not-a-file');
    bytes = info.size;
    if (bytes > maxBytes) return no('too-large');
    for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  } catch {
    return no('cannot-read');
  }
  // Opened only when the service reads it, so a refusal on what was announced leaves no open file behind.
  async function* body(): AsyncGenerator<Uint8Array> {
    yield* createReadStream(path) as AsyncIterable<Buffer>;
  }
  return service.attach({ ...rest, name: basename(path), bytes, hash: hash.digest('hex'), body: body() });
}
