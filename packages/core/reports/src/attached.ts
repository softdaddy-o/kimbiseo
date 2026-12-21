import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { REPORT_FORMATS, reportMaxBytes } from '@kimbiseo/contracts';
import type { ContractClient, ledgerContract } from '@kimbiseo/contracts';

/**
 * Reports attached to a task (docs/architecture/reports.md, section 7): a document (markdown, text or html) that a worker or the owner puts on a task so
 * it can be opened from the task page. One canonical file under `<home>/reports/<task>/<name>` and one ledger artifact of kind `report` that names it
 * (`path` = `report:<task>/<name>`, `hash` = sha256 of the bytes, `meta` = `{ title, format, bytes, name, by }`). Nothing else is stored; the link of the web
 * page and the text a reader sees are derived. The CLI (local mode) and the server use these two functions, so there is one rule.
 */

type Ledger = Pick<ContractClient<typeof ledgerContract>, 'get' | 'registerArtifact' | 'artifactsList' | 'addThread'>;
export type ReportFormat = (typeof REPORT_FORMATS)[number];

export interface AttachReq { commandId: string; taskId: string; name: string; title?: string | undefined; content: string; runId?: string | null | undefined }
export type AttachResult =
  | { ok: true; artifactId: string; path: string; hash: string; bytes: number; format: ReportFormat; title: string; duplicate: boolean }
  | { ok: false; reason: 'no-such-task' | 'bad-name' | 'bad-format' | 'empty' | 'too-large' | 'not-text' | 'write-failed' | 'register-failed' };
export type ReadResult =
  | { ok: true; artifactId: string; taskId: string; name: string; title: string; format: ReportFormat; bytes: number; hash: string; hashOk: boolean; registeredAt: string; by: string | null; text: string }
  | { ok: false; reason: 'not-found' | 'not-a-report' | 'unopenable' | 'missing-file' | 'too-large' };

const FORMAT_OF_EXT: Record<string, ReportFormat> = { md: 'md', markdown: 'md', txt: 'txt', html: 'html', htm: 'html' };
const NAME = /^[\p{L}\p{N}][\p{L}\p{N}._-]{0,99}$/u;
/** Device names of Windows: a file of such a name is a device on some builds, so no report may have one. */
const DEVICE = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(\..*)?$/i;
const escapeRe = (t: string): string => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const TASK = /^[A-Za-z0-9_-]{1,64}$/;
const PATH = /^report:([A-Za-z0-9_-]{1,64})\/(.{1,100})$/u;

/** The format a file name stands for, or null when the name is not allowed: letters, digits and `._-` only, at most 100 characters, an extension of a known format. */
export function reportNameInfo(name: string): { name: string; format: ReportFormat } | null | 'bad-format' {
  if (!NAME.test(name) || name.includes('..') || DEVICE.test(name)) return null;
  const dot = name.lastIndexOf('.');
  const format = dot > 0 ? FORMAT_OF_EXT[name.slice(dot + 1).toLowerCase()] : undefined;
  return format === undefined ? 'bad-format' : { name, format };
}

const sha256 = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');

/** The visible text of an html document: its own title element, else the first heading, else the first line of the body. A style or script block, a comment and the head are never text (a report that opens with a style block used to take the css as its title). */
function htmlTitleOf(content: string): string | null {
  const text = (s: string): string => s.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/\s+/g, ' ').trim();
  const bare = content.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(style|script|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, ' ');
  const title = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(bare);
  if (title !== null && text(title[1] ?? '') !== '') return text(title[1] ?? '');
  const body = bare.replace(/<head\b[\s\S]*?<\/head\s*>/gi, ' ');
  const heading = /<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]\s*>/i.exec(body);
  if (heading !== null && text(heading[1] ?? '') !== '') return text(heading[1] ?? '');
  for (const line of body.split(/\r?\n/)) { const t = text(line); if (t !== '') return t; }
  return null;
}

/** The title of a document: the first markdown heading or non-empty line (html: its title element or first heading), else the file name. */
export function reportTitleOf(content: string, name: string): string {
  if (/\.html?$/i.test(name)) {
    const t = htmlTitleOf(content);
    return t === null ? name : t.slice(0, 120);
  }
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.replace(/^\s{0,3}#{1,6}\s+/, '').replace(/<[^>]*>/g, '').trim();
    if (line !== '') return line.slice(0, 120);
  }
  return name;
}

/** Writes the file and registers the artifact. Nothing is written when a check fails; the same bytes under the same name attach once. */
export async function attachReport(deps: { home: string; ledger: Ledger; by: string }, req: AttachReq): Promise<AttachResult> {
  const info = reportNameInfo(req.name);
  if (info === null) return { ok: false, reason: 'bad-name' };
  if (info === 'bad-format') return { ok: false, reason: 'bad-format' };
  const bytes = Buffer.byteLength(req.content, 'utf8');
  if (req.content.trim() === '') return { ok: false, reason: 'empty' };
  if (bytes > reportMaxBytes(info.format)) return { ok: false, reason: 'too-large' };
  if (req.content.includes('\u0000')) return { ok: false, reason: 'not-text' };
  if (!TASK.test(req.taskId) || !(await deps.ledger.get({ id: req.taskId }))) return { ok: false, reason: 'no-such-task' };
  const hash = sha256(Buffer.from(req.content, 'utf8'));
  const title = (req.title ?? '').trim() !== '' ? (req.title as string).trim().slice(0, 200) : reportTitleOf(req.content, info.name);
  const dir = join(resolve(deps.home), 'reports', req.taskId);
  // The same content under the same name is already attached: answer with that artifact. A stored file that is gone is written again, so the report can be repaired.
  // Names are compared without case, as the file system does: Plan.md and plan.md are one file.
  const stem = info.name.slice(0, info.name.lastIndexOf('.'));
  const ext = info.name.slice(info.name.lastIndexOf('.'));
  const suffixed = new RegExp(`^report:${escapeRe(req.taskId)}/${escapeRe(stem)}-${hash.slice(0, 8)}${escapeRe(ext)}$`, 'iu');
  const existing = (await deps.ledger.artifactsList({ taskId: req.taskId, kind: 'report', limit: 1000 })).filter((a) => a.hash === hash && PATH.test(a.path));
  const same = existing.find((a) => a.path.toLowerCase() === `report:${req.taskId}/${info.name}`.toLowerCase()) ?? existing.find((a) => suffixed.test(a.path));
  if (same) {
    const file = join(dir, PATH.exec(same.path)![2]!);
    let present = false;
    try {
      present = lstatSync(file).isFile();
    } catch {
      present = false;
    }
    if (!present) {
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(file, req.content, { encoding: 'utf8', flag: 'wx' });
      } catch {
        return { ok: false, reason: 'write-failed' };
      }
    }
    return { ok: true, artifactId: same.id, path: same.path, hash, bytes, format: info.format, title: String((same.meta as { title?: unknown }).title ?? title), duplicate: true };
  }
  // Written once and never over another file: the first free name of the wanted name, the name with the hash, then the name with a longer hash.
  const base = (n: string): string => `${stem.slice(0, Math.max(1, 100 - ext.length - n.length))}${n}${ext}`;
  const names = [info.name, base(`-${hash.slice(0, 8)}`), base(`-${hash.slice(0, 24)}`)];
  let stored: string | null = null;
  try {
    mkdirSync(dir, { recursive: true });
    for (const name of names) {
      try {
        writeFileSync(join(dir, name), req.content, { encoding: 'utf8', flag: 'wx' });
        stored = name;
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        // a file of the same bytes is already there (a failed attach left it): it is the file of this report
        const there = lstatSync(join(dir, name));
        if (there.isFile() && there.size === bytes && sha256(readFileSync(join(dir, name))) === hash) {
          stored = name;
          break;
        }
      }
    }
  } catch {
    return { ok: false, reason: 'write-failed' };
  }
  if (stored === null) return { ok: false, reason: 'write-failed' };
  const path = `report:${req.taskId}/${stored}`;
  // Keep the source file's modification time with the artifact. Reports are immutable by name,
  // so this is the timestamp readers need to detect a file updated after it was attached.
  const modifiedAt = statSync(join(dir, stored)).mtime.toISOString();
  const r = await deps.ledger.registerArtifact({ commandId: `${req.commandId}:${hash.slice(0, 16)}`, taskId: req.taskId, runId: req.runId ?? null, kind: 'report', path, hash, meta: { title, format: info.format, bytes, name: stored, by: deps.by, modifiedAt }, by: deps.by });
  if (!r.ok) return { ok: false, reason: 'register-failed' };
  // The thread says it, so the task page and `kim show` show that a report arrived. A failed note never undoes the attach.
  await deps.ledger.addThread({ commandId: `report-note:${r.id}`, taskId: req.taskId, by: deps.by, kind: 'note', text: `Report attached: ${title} (${stored})`, runId: req.runId ?? null, ref: { artifactId: r.id } }).catch(() => {});
  return { ok: true, artifactId: r.id, path, hash, bytes, format: info.format, title, duplicate: false };
}

/** The text of one attached report. The file is opened only when it is a plain file inside `<home>/reports/<task>/`; any other path is refused, never read. */
export async function readReport(deps: { home: string; ledger: Pick<Ledger, 'artifactsList'> }, req: { taskId: string; artifactId: string }): Promise<ReadResult> {
  if (!TASK.test(req.taskId)) return { ok: false, reason: 'not-found' };
  const art = (await deps.ledger.artifactsList({ taskId: req.taskId, kind: 'report', limit: 1000 })).find((a) => a.id === req.artifactId);
  if (!art) return { ok: false, reason: 'not-found' };
  const m = PATH.exec(art.path);
  const info = m ? reportNameInfo(m[2]!) : null;
  if (!m || m[1] !== req.taskId || info === null || info === 'bad-format') return { ok: false, reason: 'not-a-report' };
  const base = join(resolve(deps.home), 'reports', req.taskId);
  const file = join(base, info.name);
  let text: string;
  try {
    const st = lstatSync(file);
    if (!st.isFile()) return { ok: false, reason: 'unopenable' };
    if (st.size > reportMaxBytes(info.format)) return { ok: false, reason: 'too-large' };
    const real = realpathSync(file);
    const realBase = realpathSync(base);
    if (!real.toLowerCase().startsWith((realBase + sep).toLowerCase())) return { ok: false, reason: 'unopenable' };
    text = readFileSync(real, 'utf8');
  } catch (e) {
    return { ok: false, reason: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing-file' : 'unopenable' };
  }
  const meta = art.meta as { title?: unknown; by?: unknown };
  return { ok: true, artifactId: art.id, taskId: req.taskId, name: info.name, title: typeof meta.title === 'string' && meta.title !== '' ? meta.title : info.name, format: info.format, bytes: Buffer.byteLength(text, 'utf8'), hash: art.hash, hashOk: sha256(Buffer.from(text, 'utf8')) === art.hash, registeredAt: art.registeredAt, by: typeof meta.by === 'string' ? meta.by : null, text };
}
