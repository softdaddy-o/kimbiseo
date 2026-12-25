// `kim media` and `kim submit --media` (docs/architecture/media.md section 5): through the server when one runs, in this process otherwise.
import { statSync } from 'node:fs';
import { resolve } from 'node:path';
import { actsForOwner, principalString } from '@kimbiseo/contracts';
import type { ArtifactView, MediaMeta } from '@kimbiseo/contracts';
import { attachMediaFile, readMediaFile } from '@kimbiseo/media';
import type { AttachMediaResult } from '@kimbiseo/media';
import type { Backend } from './backend.js';

const REFUSAL: Record<string, string> = {
  'no-such-task': 'there is no such task',
  'not-a-file': 'it is not a file',
  'cannot-read': 'it cannot be read',
  busy: 'too many uploads are running; try again shortly',
  'no-such-upload': 'the server gave the upload up',
  'out-of-order': 'the chunks did not arrive in order',
  'upload-failed': 'the upload did not complete',
  empty: 'the file is empty',
  'too-large': 'the file is over the size limit of one file (maxFileBytes of media.json)',
  'bad-type': 'media is a .png, .jpg, .jpeg, .webp, .gif, .mp4, .webm or .mov file',
  'type-mismatch': 'the content of the file is not what its name says',
  'unsafe-path': 'the file name cannot be stored',
  'upload-in-progress': 'the same file is being attached right now; try again when that ended',
  'being-removed': 'it is being removed',
  'store-full': 'the store is full and nothing can be removed for this file',
  'store-unavailable': 'the media store does not answer',
  'size-mismatch': 'the file changed while it was read',
  'hash-mismatch': 'the file changed while it was read',
  'not-found': 'there is no such media',
  'not-stored': 'it is not stored any more',
  'not-owner': 'only the owner or a coordinator may do this (with a server, set KIM_TOKEN to their credential)',
  'other-store': 'it lies in another store than the configured one',
};

type Refused = { reason: string; artifactId?: string | undefined; holders?: Array<{ artifactId: string; taskId: string; title: string; bytes: number }> | undefined; outsideBytes?: number | undefined; object?: string | undefined };

/** The reason code first, then what it means and what the refusal named. */
export function mediaRefusalText(r: Refused): string {
  const lines = [`${r.reason}: ${REFUSAL[r.reason] ?? 'refused'}`];
  if (r.object) lines.push(`  object: ${r.object}`);
  if (r.outsideBytes) lines.push(`  ${r.outsideBytes} bytes in the store are not registered by KimBiseo`);
  for (const h of r.holders ?? []) lines.push(`  held by ${h.artifactId} (task ${h.taskId}, ${h.bytes} bytes): ${h.title}`);
  return lines.join('\n');
}

/** Why a file cannot be read, or null. Every file is looked at before the first is attached. */
export function unreadableMedia(files: readonly string[]): string | null {
  for (const file of files) {
    try {
      if (!statSync(file).isFile()) return `${file}: ${REFUSAL['not-a-file']}`;
    } catch (e) {
      return `${file}: cannot read it (${(e as NodeJS.ErrnoException).code ?? 'error'})`;
    }
  }
  return null;
}

/** Sends a file this process opens to the server, chunk by chunk. */
async function sendMedia(b: Backend, req: { taskId: string; path: string; title?: string; capturedBy?: string }, commandId: string): Promise<AttachMediaResult> {
  const { path, ...rest } = req;
  const file = await readMediaFile(path);
  if (!file.ok) return file;
  let step = await b.server!.mediaUploadStart({ commandId, ...rest, name: file.name, bytes: file.bytes, hash: file.hash, runId: null });
  let offset = 0;
  if (!step.done) {
    for await (const chunk of file.body()) {
      step = await b.server!.mediaUploadChunk({ commandId: `${commandId}:${offset}`, uploadId: step.uploadId, offset, data: Buffer.from(chunk).toString('base64') });
      offset += chunk.length;
      if (step.done) break;
    }
  }
  // The file got shorter while it was read; the server gives the upload up when nothing more comes.
  return step.done ? step.result : { ok: false, reason: 'size-mismatch' };
}

export interface AttachedMedia { file: string; result: AttachMediaResult }

/** Attaches files to a task as media. A duplicate counts as attached. The first refusal stops the rest; what was attached before it stays attached. */
export async function attachMedia(b: Backend, taskId: string, files: string[], o: { title?: string | undefined; capturedBy?: string | undefined; commandId: string }): Promise<{ ok: true; attached: AttachedMedia[] } | { ok: false; error: string; attached: AttachedMedia[] }> {
  if (o.title !== undefined && files.length > 1) return { ok: false, error: '--title names one file: attach one file at a time to give it a title', attached: [] };
  const unreadable = unreadableMedia(files);
  if (unreadable) return { ok: false, error: unreadable, attached: [] };
  const attached: AttachedMedia[] = [];
  for (const [i, file] of files.entries()) {
    const req = { taskId, path: resolve(file), ...(o.title !== undefined ? { title: o.title.slice(0, 200) } : {}), ...(o.capturedBy !== undefined ? { capturedBy: o.capturedBy } : {}) };
    let result: AttachMediaResult;
    if (b.server) result = await sendMedia(b, req, `${o.commandId}:${i}`);
    else {
      const opened = await b.media!.open();
      result = opened.ok ? await attachMediaFile(opened.service, { ...req, by: principalString(await b.caller()) }, b.media!.config().maxFileBytes) : { ok: false, reason: 'store-unavailable', object: opened.problem };
    }
    attached.push({ file, result });
    if (!result.ok && result.reason !== 'duplicate') return { ok: false, error: `${file}: ${mediaRefusalText(result)}`, attached };
  }
  return { ok: true, attached };
}

/** The media of a task as the ledger holds it; an upload that was given up is not one. */
export async function listMedia(b: Backend, taskId: string): Promise<Array<{ artifactId: string; title: string; mime: string; bytes: number; state: string; pinned: boolean; lost: boolean; capturedBy: string; registeredAt: string }>> {
  const rows: ArtifactView[] = await b.ledger.mediaRows({ taskId });
  return rows
    .map((r) => ({ r, m: r.meta as MediaMeta }))
    .filter(({ m }) => m.state !== 'aborted')
    .map(({ r, m }) => ({ artifactId: r.id, title: m.title, mime: m.mime, bytes: m.bytes, state: m.state, pinned: m.pinned, lost: m.lost === true, capturedBy: m.capturedBy, registeredAt: r.registeredAt }));
}

export async function deleteMedia(b: Backend, artifactId: string, o: { commandId: string }) {
  if (b.server) return b.server.mediaDelete({ commandId: o.commandId, artifactId });
  // The media service writes as the host, so the rule of the server's call is applied here.
  const who = await b.caller();
  if (!actsForOwner(who)) return { ok: false as const, reason: 'not-owner' };
  const opened = await b.media!.open();
  return opened.ok ? opened.service.delete(artifactId, principalString(who)) : { ok: false as const, reason: 'store-unavailable', object: opened.problem };
}

export async function pinMedia(b: Backend, artifactId: string, pinned: boolean, o: { commandId: string }) {
  return b.ledger.mediaPin({ commandId: o.commandId, by: principalString(await b.caller()), artifactId, pinned });
}

export async function mediaUsage(b: Backend) {
  if (b.server) return b.server.mediaUsage({});
  const opened = await b.media!.open();
  return opened.ok ? { usage: await opened.service.usage(), problem: null } : { usage: null, problem: opened.problem };
}
