import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { kim, makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim import dir --resume` and `kim import verify` (roadmap MG4) through the real command line. The batch and sampling logic is tested
// without processes in import-batch.test.ts, and the comparison in packages/core/ledger/test/verify-import.test.ts.

const homes: TestHome[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
  for (const f of folders.splice(0)) await removeDirPatiently(f);
});

const task = (i: number, state: 'ready' | 'done') => ({
  schema: 'kimbiseo.portable-task',
  version: 2,
  source: 'legacy',
  sourceId: `L-${i}`,
  title: `Task ${i}`,
  state,
  importOutcome: state === 'done' ? 'succeeded' : null,
  createdAt: '2029-05-01T08:00:00.000Z',
  updatedAt: '2029-06-02T10:00:00.000Z',
  thread: [
    { at: '2029-05-01T08:00:00.000Z', by: 'user', kind: 'comment', text: `please do ${i}` },
    { at: '2029-05-01T08:05:00.000Z', by: 'worker', kind: 'decision', text: `use plan ${i}` },
  ],
  artifacts: [{ kind: 'report', file: `r${i}.md`, hash: '', at: '2029-06-02T09:50:00.000Z' }],
});

describe('kim import dir --resume and kim import verify', { timeout: 300_000 }, () => {
  it('imports a folder, resumes it with nothing left to do, verifies zero differences with a spot-check list, and names a damaged report copy', async () => {
    const home = makeHome();
    homes.push(home);
    const folder = mkdtempSync(join(tmpdir(), 'kb-verify-'));
    folders.push(folder);
    for (let i = 0; i < 4; i++) {
      writeFileSync(join(folder, `r${i}.md`), `report ${i}\n`);
      writeFileSync(join(folder, `L-${i}.json`), JSON.stringify(task(i, i < 2 ? 'ready' : 'done')));
    }
    const first = await kim(home, ['import', 'dir', folder, '--json']);
    expect(first.code, first.stderr).toBe(0);
    expect(JSON.parse(first.stdout)).toMatchObject({ ok: true, imported: 4, skipped: 0 });

    const resumed = await kim(home, ['import', 'dir', folder, '--resume', '--json']);
    expect(resumed.code, resumed.stderr).toBe(0);
    expect(JSON.parse(resumed.stdout)).toMatchObject({ ok: true, imported: 0, skipped: 4 });

    const v = await kim(home, ['import', 'verify', folder, '--sample', '1', '--seed', 'abc', '--json']);
    expect(v.code, v.stderr).toBe(0);
    const doc = JSON.parse(v.stdout);
    expect(doc).toMatchObject({ ok: true, totals: { files: 4, open: 2, history: 2, withDifferences: 0 } });
    expect(doc.results.map((r: { profile: string }) => r.profile)).toEqual(['full', 'full', 'history', 'history']);
    expect(doc.spotCheck.open).toHaveLength(1);
    expect(doc.spotCheck.history).toHaveLength(1);
    expect(doc.spotCheck.history[0]).toMatchObject({ taskId: expect.any(String), file: expect.stringMatching(/L-[23]\.json$/) });
    const again = JSON.parse((await kim(home, ['import', 'verify', folder, '--sample', '1', '--seed', 'abc', '--json'])).stdout);
    expect(again.spotCheck).toEqual(doc.spotCheck);

    // a damaged copy of a stored report is a difference and the command fails
    const shown = JSON.parse((await kim(home, ['show', doc.results[0].taskId, '--json'])).stdout);
    const stored = join(home.home, ...(shown.artifacts[0].path as string).split('/'));
    writeFileSync(stored, 'damaged');
    const bad = await kim(home, ['import', 'verify', folder, '--json']);
    expect(bad.code).toBe(1);
    expect(JSON.parse(bad.stdout).results[0].differences).toEqual([{ code: 'report-file-changed', ref: shown.artifacts[0].path }]);
  });
});
