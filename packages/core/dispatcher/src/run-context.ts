import type { ArtifactView, ThreadView } from '@kimbiseo/contracts';

/**
 * The task context of a run (roadmap MG3): a bounded block that follows the task's prompt, so a worker that continues an imported task
 * sees what was said and which report files exist. Pure: it reads typed rows and writes text; it decides nothing.
 *
 * Schema of the result: { text, meta } where text is '' when the task has no thread entry and no file (the prompt is then unchanged), and
 * meta = { entries, artifacts, bytes, cap, truncated } is what `sessions.run.context` records (the text itself is never recorded).
 *   entries    = thread entries in the block, artifacts = files listed, bytes = UTF-8 size of the block,
 *   cap        = the byte cap that applied, truncated = an entry or a file was left out or clipped.
 *
 * Order of cuts when the block is over the cap: (1) every entry text is clipped to ENTRY_CLIP characters, (2) the oldest entries go first, down to the newest one,
 * (3) the last files go, (4) the newest entry goes last of all. The header and the footer stay. The cap is derived from the profile `startBudget` (tokens) at one byte per token,
 * about a quarter of the budget at four bytes per token, so the block cannot use the whole start context; without a budget it is DEFAULT_CAP.
 */
export const CONTEXT_DEFAULT_ENTRIES = 20;
export const CONTEXT_DEFAULT_CAP = 16_384;
export const CONTEXT_MAX_FILES = 50;
const ENTRY_CLIP = 1_200;

export interface TaskContextMeta {
  entries: number;
  artifacts: number;
  bytes: number;
  cap: number;
  truncated: boolean;
}

export interface TaskContextInput {
  /** The last entries, oldest first. One more than `maxEntries` means that earlier entries exist. */
  thread: ReadonlyArray<Pick<ThreadView, 'at' | 'by' | 'kind' | 'text'>>;
  artifacts: ReadonlyArray<Pick<ArtifactView, 'kind' | 'path' | 'hash'>>;
  maxEntries: number;
  startBudget?: number;
}

const HEAD = '--- Task history (what was said and done on this task before; newest last) ---';
const FOOT = '--- End of task history ---';
const bytesOf = (s: string): number => Buffer.byteLength(s, 'utf8');

export const contextCap = (startBudget: number | undefined): number => (startBudget === undefined ? CONTEXT_DEFAULT_CAP : Math.max(256, Math.min(CONTEXT_DEFAULT_CAP, startBudget)));

export function buildTaskContext(i: TaskContextInput): { text: string; meta: TaskContextMeta } {
  const cap = contextCap(i.startBudget);
  if (i.thread.length === 0 && i.artifacts.length === 0) return { text: '', meta: { entries: 0, artifacts: 0, bytes: 0, cap, truncated: false } };
  let truncated = false;
  const hasEarlier = i.thread.length > i.maxEntries;
  let entries = i.thread.slice(-i.maxEntries).map((e) => {
    const clipped = e.text.length > ENTRY_CLIP;
    if (clipped) truncated = true;
    return `[${e.at} ${e.by} ${e.kind}] ${clipped ? `${e.text.slice(0, ENTRY_CLIP)} ...(clipped)` : e.text}`;
  });
  if (hasEarlier) truncated = true;
  let files = i.artifacts.slice(0, CONTEXT_MAX_FILES).map((a) => `- ${a.kind}: ${a.path}${a.hash ? ` (${a.hash})` : ''}`);
  if (i.artifacts.length > files.length) truncated = true;
  const render = (): string => {
    const lines = [HEAD];
    if (entries.length > 0) lines.push(`Thread (${entries.length} entries${truncated && (hasEarlier || entries.length < i.thread.length) ? '; earlier entries are not shown' : ''}):`, ...entries);
    if (files.length > 0) lines.push('Files of this task:', ...files);
    lines.push(FOOT);
    return lines.join('\n');
  };
  let text = render();
  while (bytesOf(text) > cap && (entries.length > 1 || files.length > 0 || entries.length > 0)) {
    // The newest entry is the last to go: older entries first, then the files, then that entry.
    if (entries.length > 1) entries = entries.slice(1);
    else if (files.length > 0) files = files.slice(0, -1);
    else entries = [];
    truncated = true;
    text = render();
  }
  return { text, meta: { entries: entries.length, artifacts: files.length, bytes: bytesOf(text), cap, truncated } };
}
