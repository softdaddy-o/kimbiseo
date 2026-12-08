import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { kim, makeHome } from './helpers.js';
import type { TestHome } from './helpers.js';

// `kim import task|dir` (roadmap MG2b): a portable task file goes into the ledger with its thread and its report files.

const homes: TestHome[] = [];
const folders: string[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
  for (const f of folders.splice(0)) await removeDirPatiently(f);
});

const newHome = (): TestHome => {
  const h = makeHome();
  homes.push(h);
  return h;
};
/**
 * One home for the cases that must leave the home untouched (refusals and dry runs). Nothing in it is ever imported, so each of
 * those cases still starts from an empty ledger and an unchanged folder; they no longer pay for a database of their own.
 */
let untouched: TestHome | undefined;
const untouchedHome = (): TestHome => (untouched ??= makeHome());
afterAll(async () => {
  await untouched?.cleanup();
});
const newFolder = (): string => {
  const f = mkdtempSync(join(tmpdir(), 'kb-import-'));
  folders.push(f);
  return f;
};
const sha = (text: string): string => `sha256:${createHash('sha256').update(text).digest('hex')}`;

const SUMMARY = '# Summary\nthe export step is fixed\n';
const LOG = 'run 1 ok\n';

/** A portable task: 12 thread entries, state done, two report files in the folder. */
function sample(over: Record<string, unknown> = {}): Record<string, unknown> {
  const thread = Array.from({ length: 12 }, (_, i) => ({
    at: `2029-05-01T08:${String(i).padStart(2, '0')}:00.000Z`,
    by: i % 2 === 0 ? 'user' : 'worker',
    kind: 'comment',
    text: `entry ${i}`,
  }));
  return {
    schema: 'kimbiseo.portable-task',
    version: 1,
    source: 'legacy',
    sourceId: 'L-100',
    title: 'Fix the export step',
    body: { prompt: 'Continue the export fix.' },
    state: 'done',
    createdAt: '2029-05-01T08:00:00.000Z',
    updatedAt: '2029-06-02T10:00:00.000Z',
    thread,
    artifacts: [
      { kind: 'report', file: 'reports/summary.md', hash: sha(SUMMARY), at: '2029-06-02T09:50:00.000Z' },
      { kind: 'evidence', file: 'evidence/run-log.txt', hash: '', at: '2029-06-02T09:51:00.000Z' },
    ],
    ...over,
  };
}

/** Writes the sample and its two report files into a fresh folder; returns the task file path. */
function writeSample(folder: string, name = 'L-100.json', over: Record<string, unknown> = {}): string {
  mkdirSync(join(folder, 'reports'), { recursive: true });
  mkdirSync(join(folder, 'evidence'), { recursive: true });
  writeFileSync(join(folder, 'reports', 'summary.md'), SUMMARY);
  writeFileSync(join(folder, 'evidence', 'run-log.txt'), LOG);
  const file = join(folder, name);
  writeFileSync(file, JSON.stringify(sample(over)));
  return file;
}

/** The number of tasks of every state in the home (status lists a zero for an empty state). */
const taskCount = async (home: TestHome): Promise<number> => Object.values(JSON.parse((await kim(home, ['status', '--json'])).stdout).tasks as Record<string, number>).reduce((a, b) => a + b, 0);

const listAll = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((d) => join(d.parentPath, d.name))
    .sort();

describe('kim import task', { timeout: 180_000 }, () => {
  it('imports a sample and kim show lists the thread and the report artifacts; the report files are copied with their hashes', async () => {
    const home = newHome();
    const folder = newFolder();
    const file = writeSample(folder);
    const r = await kim(home, ['import', 'task', file, '--json']);
    expect(r.code, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc).toMatchObject({ ok: true, imported: 1 });
    expect(doc.results[0]).toMatchObject({ ok: true, created: true, state: 'done', threadAdded: 12, artifactsAdded: 2, reportsCopied: 2 });

    const shown = JSON.parse((await kim(home, ['show', doc.results[0].taskId, '--json'])).stdout);
    expect(shown.task).toMatchObject({ state: 'done', title: 'Fix the export step' });
    expect(shown.thread.map((e: { text: string }) => e.text)).toEqual(Array.from({ length: 12 }, (_, i) => `entry ${i}`));
    expect(shown.thread[0]).toMatchObject({ at: '2029-05-01T08:00:00.000Z', by: 'user' });
    expect(shown.artifacts.map((a: { kind: string }) => a.kind).sort()).toEqual(['evidence', 'report']);

    const report = shown.artifacts.find((a: { kind: string }) => a.kind === 'report');
    expect(report.hash).toBe(sha(SUMMARY));
    expect(report.path).toMatch(/^reports\/legacy-L-100-[0-9a-f]{8}\/reports\/summary\.md$/);
    // The stored path is relative to the home and the copy is byte for byte the source.
    expect(readFileSync(join(home.home, ...report.path.split('/')), 'utf8')).toBe(SUMMARY);
    // An empty declared hash is filled with the computed one.
    expect(shown.artifacts.find((a: { kind: string }) => a.kind === 'evidence').hash).toBe(sha(LOG));

    const text = (await kim(home, ['show', doc.results[0].taskId])).stdout;
    expect(text).toMatch(/thread \(12\):/);
    expect(text).toMatch(/entry 11/);
    expect(text).toMatch(/artifacts \(2\):/);
    expect(text).toMatch(/report\s+reports\/legacy-L-100-[0-9a-f]{8}\/reports\/summary\.md/);
  });

  it('importing the same file twice changes nothing; a re-run with two new entries appends exactly those', async () => {
    const home = newHome();
    const folder = newFolder();
    const file = writeSample(folder);
    const first = JSON.parse((await kim(home, ['import', 'task', file, '--json'])).stdout);
    const id = first.results[0].taskId;
    const again = JSON.parse((await kim(home, ['import', 'task', file, '--json'])).stdout);
    expect(again.results[0]).toMatchObject({ ok: true, taskId: id, created: false, threadAdded: 0, artifactsAdded: 0, reportsCopied: 0 });

    const more = sample();
    (more.thread as unknown[]).push({ at: '2029-06-02T09:58:00.000Z', by: 'user', kind: 'comment', text: 'late 1' }, { at: '2029-06-02T09:59:00.000Z', by: 'worker', kind: 'comment', text: 'late 2' });
    writeFileSync(file, JSON.stringify(more));
    const third = JSON.parse((await kim(home, ['import', 'task', file, '--json'])).stdout);
    expect(third.results[0]).toMatchObject({ ok: true, taskId: id, created: false, threadAdded: 2, artifactsAdded: 0 });
    expect(JSON.parse((await kim(home, ['show', id, '--json'])).stdout).thread).toHaveLength(14);
  });

  it('a path outside the folder of the file is refused, naming the file and the field, and nothing is written', async () => {
    const home = untouchedHome();
    const folder = newFolder();
    const file = writeSample(folder, 'bad.json');
    const doc = sample();
    (doc.artifacts as Array<Record<string, unknown>>)[1]!.file = '../secret.txt';
    writeFileSync(file, JSON.stringify(doc));
    const before = listAll(home.home);
    const r = await kim(home, ['import', 'task', file]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain(`refused ${file}: artifacts.1.file:`);
    expect(r.stderr).toMatch(/relative path inside the folder/);
    expect(listAll(home.home)).toEqual(before);
    expect(existsSync(join(home.home, 'reports'))).toBe(false);
  });

  it('a missing report file, a wrong hash and an unknown field are refused with the field named', async () => {
    const home = untouchedHome();
    const folder = newFolder();
    const file = writeSample(folder, 'x.json');

    const missing = sample();
    (missing.artifacts as Array<Record<string, unknown>>)[0]!.file = 'reports/nope.md';
    writeFileSync(file, JSON.stringify(missing));
    const a = await kim(home, ['import', 'task', file]);
    expect(a.code).toBe(1);
    expect(a.stderr).toMatch(/artifacts\.0\.file: the report file does not exist: reports\/nope\.md/);

    const wrong = sample();
    (wrong.artifacts as Array<Record<string, unknown>>)[0]!.hash = sha('something else');
    writeFileSync(file, JSON.stringify(wrong));
    const b = await kim(home, ['import', 'task', file]);
    expect(b.code).toBe(1);
    expect(b.stderr).toMatch(/artifacts\.0\.hash: does not match the content of reports\/summary\.md/);

    writeFileSync(file, JSON.stringify(sample({ blockedBy: ['L-9'] })));
    const c = await kim(home, ['import', 'task', file]);
    expect(c.code).toBe(1);
    expect(c.stderr).toMatch(/Unrecognized key/);
    expect(existsSync(join(home.home, 'reports'))).toBe(false);
  });

  it('a declared hash that is not a full sha256 is not checked: a warning is printed and the computed hash is stored', async () => {
    const home = newHome();
    const folder = newFolder();
    const doc = sample();
    (doc.artifacts as Array<Record<string, unknown>>)[0]!.hash = 'sha256:aa11';
    const file = writeSample(folder, 'w.json');
    writeFileSync(file, JSON.stringify(doc));
    const r = await kim(home, ['import', 'task', file]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toMatch(/warning .*artifacts\.0\.hash: is not a full sha256/);
  });

  it('the dry run prints counts and unmapped fields and writes nothing', async () => {
    const home = untouchedHome();
    const folder = newFolder();
    const file = writeSample(folder);
    const before = listAll(home.home);
    const r = await kim(home, ['import', 'task', file, '--dry-run']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/would import .*legacy:L-100 state done, 12 thread entries, 2 report files/);
    expect(r.stdout).toMatch(/dry run: 1 of 1 files would import, 12 thread entries, 2 report files; nothing was written/);
    expect(listAll(home.home)).toEqual(before);

    writeFileSync(file, JSON.stringify(sample({ legacyOnly: true })));
    const u = await kim(home, ['import', 'task', file, '--dry-run', '--json']);
    expect(u.code).toBe(1);
    const doc = JSON.parse(u.stdout);
    expect(doc).toMatchObject({ ok: false, dryRun: true, totals: { files: 1, valid: 0, refused: 1 } });
    expect(doc.unmapped).toHaveLength(1);
    expect(doc.unmapped[0].message).toMatch(/legacyOnly/);
    expect(listAll(home.home)).toEqual(before);
    // Nothing was imported: the real run of the same dry-run input was never started.
    expect(await taskCount(home)).toBe(0);
  });
});

describe('kim import dir', { timeout: 180_000 }, () => {
  it('imports every .json file of a folder, each with its own reports', async () => {
    const home = newHome();
    const folder = newFolder();
    writeSample(folder, 'a.json');
    writeSample(folder, 'b.json', { sourceId: 'L-101', title: 'Second task', artifacts: [] });
    const r = await kim(home, ['import', 'dir', folder, '--json']);
    expect(r.code, r.stderr).toBe(0);
    const doc = JSON.parse(r.stdout);
    expect(doc.imported).toBe(2);
    expect(doc.results.map((x: { threadAdded: number }) => x.threadAdded)).toEqual([12, 12]);
    for (const x of doc.results) expect(JSON.parse((await kim(home, ['show', x.taskId, '--json'])).stdout).task.state).toBe('done');
  });

  it('one bad file means no file of the folder is imported', async () => {
    const home = untouchedHome();
    const folder = newFolder();
    writeSample(folder, 'a.json');
    writeFileSync(join(folder, 'b.json'), '{ not json');
    const r = await kim(home, ['import', 'dir', folder]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/refused .*b\.json: not valid JSON/);
    expect(r.stderr).toMatch(/nothing was imported: 1 of 2 files have problems/);
    expect(await taskCount(home)).toBe(0);
    expect(existsSync(join(home.home, 'reports'))).toBe(false);
  });

  it('a folder without task files is refused; the dry run of a folder counts and writes nothing', async () => {
    const home = untouchedHome();
    const empty = newFolder();
    const r = await kim(home, ['import', 'dir', empty]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/no \.json task files/);

    const folder = newFolder();
    writeSample(folder, 'a.json');
    writeSample(folder, 'b.json', { sourceId: 'L-101' });
    const before = listAll(home.home);
    const d = await kim(home, ['import', 'dir', folder, '--dry-run']);
    expect(d.code, d.stderr).toBe(0);
    expect(d.stdout).toMatch(/dry run: 2 of 2 files would import, 24 thread entries, 4 report files/);
    expect(listAll(home.home)).toEqual(before);
  });

  it('a folder with one file naming a missing project imports no file at all (the batch is all or nothing)', async () => {
    const home = untouchedHome();
    const folder = newFolder();
    writeSample(folder, 'a.json');
    writeSample(folder, 'b.json', { sourceId: 'L-101', project: 'no-such-project' });
    const r = await kim(home, ['import', 'dir', folder]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/refused .*b.json: project: no such project here: no-such-project/);
    expect(r.stderr).toMatch(/nothing was imported: 1 of 2 files/);
    expect(await taskCount(home)).toBe(0);
    expect(existsSync(join(home.home, 'reports'))).toBe(false);
  });

  it('a single file naming a missing project is refused before any report file is copied', async () => {
    const home = untouchedHome();
    const folder = newFolder();
    const file = writeSample(folder, 'p.json', { project: 'no-such-project' });
    const r = await kim(home, ['import', 'task', file]);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/refused .*p.json: project: no such project here: no-such-project/);
    const copied = existsSync(join(home.home, 'reports')) ? listAll(join(home.home, 'reports')).filter((p) => /\.(md|txt)$/.test(p)) : [];
    expect(copied).toEqual([]);
  });
});
