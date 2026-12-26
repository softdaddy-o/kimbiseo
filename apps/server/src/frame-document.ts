import { Worker } from 'node:worker_threads';
import type { HttpFrameDocument, HttpFrames } from '@kimbiseo/contracts';
import { NOT_SHOWN } from './frame-links.js';

/** The largest real report (4.5 MB) takes under a second; a document that is built to hold the parser is stopped here. */
const MAX_MS = 10_000;
const MAX_WAITING = 20;
export const BUSY = '<!doctype html><p>The server is busy with other reports. Open this one again in a moment.</p>';

/**
 * The served copies of reports (frame-links.ts), made in a thread of their own: the parser works on text that anyone can write, and in the server's thread a
 * large or hostile report would hold every other request. One report is read and made at a time. Calls for a report that is waiting or being made share its
 * result, so repeated calls add no work and hold no text.
 */
export function frameDocuments(read: (key: string) => Promise<string | null>, maxMs = MAX_MS): HttpFrames['read'] {
  const pending = new Map<string, Promise<string | HttpFrameDocument | null>>();
  let last: Promise<unknown> = Promise.resolve();
  return (key) => {
    const same = pending.get(key);
    if (same) return same;
    if (pending.size >= MAX_WAITING) return Promise.resolve(BUSY);
    const made = last
      .then(() => read(key))
      .then((html) => (html === null ? null : inThread(html, maxMs)))
      .finally(() => pending.delete(key));
    pending.set(key, made);
    // The next report starts whatever became of this one.
    last = made.catch(() => undefined);
    return made;
  };
}

async function inThread(html: string, maxMs: number): Promise<string | HttpFrameDocument> {
  let worker: Worker | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    const thread = (worker = new Worker(new URL('./frame-links-worker.js', import.meta.url), { workerData: html, env: {}, execArgv: [] }));
    return await new Promise<string | HttpFrameDocument>((resolve) => {
      timer = setTimeout(() => resolve(NOT_SHOWN), maxMs);
      thread.once('message', (html: string) => resolve({ html, opensLinks: true }));
      thread.once('error', () => resolve(NOT_SHOWN));
      thread.once('exit', () => resolve(NOT_SHOWN));
    });
  } catch {
    return NOT_SHOWN; // the thread could not be started
  } finally {
    clearTimeout(timer);
    await worker?.terminate();
  }
}
