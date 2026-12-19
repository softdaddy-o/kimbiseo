import { readFileSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import { REPORT_HTML_MAX_BYTES, REPORT_MAX_BYTES, reportMaxBytes } from '@kimbiseo/contracts';
import { attachReport, reportNameInfo } from '@kimbiseo/reports';
import type { AttachResult } from '@kimbiseo/reports';
import type { Backend } from './backend.js';

/** What a refusal of an attach says, in words for the command line. */
export const ATTACH_REFUSAL: Record<string, string> = {
  'no-such-task': 'there is no such task',
  'bad-name': 'the file name may hold only letters, digits and . _ - (at most 100 characters)',
  'bad-format': 'a report is a .md, .markdown, .txt, .html or .htm file',
  empty: 'the file is empty',
  'too-large': `the file is larger than ${REPORT_MAX_BYTES} bytes (${REPORT_HTML_MAX_BYTES} for an html report)`,
  'not-text': 'the file is not text',
  'write-failed': 'the file could not be stored',
  'register-failed': 'the ledger refused the registration',
};

export interface AttachedFile { file: string; result: AttachResult }

/**
 * Attaches files to a task as reports (docs/architecture/reports.md, section 7): through the server when one runs, in this process otherwise. Every file is read
 * and checked first, so a file that cannot be read attaches none. The first refusal stops the rest; what was attached before it stays attached (the same file attaches once).
 */
export async function attachFiles(b: Backend, taskId: string, files: string[], o: { title?: string | undefined; by: string; commandId: string; runId?: string | null }): Promise<{ ok: true; attached: AttachedFile[] } | { ok: false; error: string; attached: AttachedFile[] }> {
  if (o.title !== undefined && files.length > 1) return { ok: false, error: '--title names one report: attach one file at a time to give it a title', attached: [] };
  const read: Array<{ file: string; name: string; content: string }> = [];
  for (const file of files) {
    try {
      const info = reportNameInfo(basename(file));
      // a name that is no report name is refused by the attach itself, with its own reason
      if (statSync(file).size > (info !== null && info !== 'bad-format' ? reportMaxBytes(info.format) : REPORT_MAX_BYTES)) return { ok: false, error: `${file}: ${ATTACH_REFUSAL['too-large']}`, attached: [] };
      // bytes that are not UTF-8 are refused, not changed: the stored hash is the hash of the file as it was
      read.push({ file, name: basename(file), content: new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(file)) });
    } catch (e) {
      if (e instanceof TypeError) return { ok: false, error: `${file}: ${ATTACH_REFUSAL['not-text']}`, attached: [] };
      return { ok: false, error: `${file}: cannot read it (${(e as NodeJS.ErrnoException).code ?? 'error'})`, attached: [] };
    }
  }
  const attached: AttachedFile[] = [];
  for (const [i, f] of read.entries()) {
    const req = { commandId: `${o.commandId}:${i}`, taskId, name: f.name, ...(o.title !== undefined ? { title: o.title.slice(0, 200) } : {}), content: f.content, runId: o.runId ?? null };
    const result: AttachResult = b.server ? await b.server.reportAttach(req) : await attachReport({ home: b.home, ledger: b.ledger, by: o.by }, req);
    attached.push({ file: f.file, result });
    if (!result.ok) return { ok: false, error: `${f.file}: ${ATTACH_REFUSAL[result.reason] ?? result.reason}`, attached };
  }
  return { ok: true, attached };
}
