import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { attachReport, readReport } from '@kimbiseo/reports';
import { openBackend } from '../src/backend.js';
import { kim, makeHome, seedTask } from './helpers.js';
import type { TestHome } from './helpers.js';

// Reports attached to a task (docs/architecture/reports.md, section 7): `kim report attach|list`, `kim submit --report`, and the one rule behind them.

const homes: TestHome[] = [];
afterEach(async () => {
  for (const h of homes.splice(0)) await h.cleanup();
});

const file = (h: TestHome, name: string, text: string): string => {
  const p = join(h.home, name);
  writeFileSync(p, text);
  return p;
};

/** The ledger of a home for the direct calls of the rule; always closed. */
async function withLedger<T>(h: TestHome, fn: (b: NonNullable<Awaited<ReturnType<typeof openBackend>> extends infer R ? (R extends { ok: true; backend: infer B } ? B : never) : never>) => Promise<T>): Promise<T> {
  const opened = await openBackend({ home: h.home, env: h.env, graceMs: 3000 });
  if (!opened.ok) throw new Error(opened.reason);
  try {
    return await fn(opened.backend as never);
  } finally {
    await opened.backend.close();
  }
}

describe('kim report attach / list', () => {
  it('attaches a markdown file, lists it, and attaching the same file again changes nothing', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'a task with a report');
    const f = file(h, 'design.md', '# The design\n\nA body.\n');
    const a = await kim(h, ['report', 'attach', id, f, '--json']);
    expect(a.code, a.stderr).toBe(0);
    const doc = JSON.parse(a.stdout) as { ok: boolean; attached: Array<{ result: { ok: true; artifactId: string; title: string; format: string; duplicate: boolean; path: string } }> };
    expect(doc.ok).toBe(true);
    const r = doc.attached[0]!.result;
    expect(r).toMatchObject({ title: 'The design', format: 'md', duplicate: false, path: `report:${id}/design.md` });
    expect(readFileSync(join(h.home, 'reports', id, 'design.md'), 'utf8')).toBe('# The design\n\nA body.\n');

    const again = JSON.parse((await kim(h, ['report', 'attach', id, f, '--json'])).stdout);
    expect(again.attached[0].result).toMatchObject({ duplicate: true, artifactId: r.artifactId });

    const list = JSON.parse((await kim(h, ['report', 'list', id, '--json'])).stdout) as Array<{ artifactId: string; title: string; openable: boolean }>;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ artifactId: r.artifactId, title: 'The design', openable: true });
    expect((await kim(h, ['report', 'list', id])).stdout).toContain('The design');
  });

  it('a different text under the same name is kept next to the first, not over it', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'two versions');
    await kim(h, ['report', 'attach', id, file(h, 'plan.md', 'first version\n')]);
    const second = JSON.parse((await kim(h, ['report', 'attach', id, file(h, 'plan.md', 'second version\n'), '--json'])).stdout);
    const stored = second.attached[0].result.path as string;
    expect(stored).toMatch(new RegExp(`^report:${id}/plan-[0-9a-f]{8}\\.md$`));
    expect(readFileSync(join(h.home, 'reports', id, 'plan.md'), 'utf8')).toBe('first version\n');
    expect(JSON.parse((await kim(h, ['report', 'list', id, '--json'])).stdout)).toHaveLength(2);
  });

  it('refuses what is not a report, with the cause, and attaches nothing', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'refusals');
    const bad = await kim(h, ['report', 'attach', id, file(h, 'tool.exe', 'text')]);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('.md, .markdown, .txt, .html or .htm');
    const empty = await kim(h, ['report', 'attach', id, file(h, 'empty.md', '  \n')]);
    expect(empty.code).toBe(2);
    expect(empty.stderr).toContain('empty');
    const binary = await kim(h, ['report', 'attach', id, file(h, 'bin.txt', 'a\u0000b')]);
    expect(binary.code).toBe(2);
    expect(binary.stderr).toContain('not text');
    const missing = await kim(h, ['report', 'attach', id, join(h.home, 'nothing.md')]);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('cannot read');
    expect(existsSync(join(h.home, 'reports', id))).toBe(false);
    expect(JSON.parse((await kim(h, ['report', 'list', id, '--json'])).stdout)).toEqual([]);
  });

  it('submit --report attaches first, and a file that cannot be attached stops the submit', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'work with a report', { state: 'ready', ack: 'user' });
    expect((await kim(h, ['task', 'executor', id, 'external'])).code).toBe(0);
    expect((await kim(h, ['claim', id, '--for', 'person:min'])).code).toBe(0);
    const result = file(h, 'result.md', 'what landed');
    const stop = await kim(h, ['submit', id, '--result', result, '--kind', 'done', '--report', file(h, 'x.exe', 'no')]);
    expect(stop.code).toBe(2);
    expect(stop.stderr).toContain('nothing was submitted');
    expect(JSON.parse((await kim(h, ['show', id, '--json'])).stdout).task.state).toBe('running');
    const ok = await kim(h, ['submit', id, '--result', result, '--kind', 'done', '--report', file(h, 'note.md', '# Notes\n'), '--report', file(h, 'raw.txt', 'plain')]);
    expect(ok.code, ok.stderr).toBe(0);
    expect(JSON.parse((await kim(h, ['report', 'list', id, '--json'])).stdout).map((r: { title: string }) => r.title).sort()).toEqual(['Notes', 'plain']);
  });
});

describe('the rule behind attach and read', () => {
  it('refuses names that leave the folder, and reads back what was attached with its hash checked', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'rule');
    await withLedger(h, async (b) => {
      const deps = { home: h.home, ledger: b.ledger, by: 'test' };
      for (const name of ['../x.md', 'a/b.md', 'a\\b.md', 'C:x.md', '.hidden.md', 'a..b.md', 'x']) {
        const r = await attachReport(deps, { commandId: `n-${name}`, taskId: id, name, content: 'text' });
        expect(r.ok, name).toBe(false);
      }
      expect(await attachReport(deps, { commandId: 'nt', taskId: 'no-such', name: 'a.md', content: 'text' })).toEqual({ ok: false, reason: 'no-such-task' });
      expect(await attachReport(deps, { commandId: 'nt2', taskId: '../x', name: 'a.md', content: 'text' })).toEqual({ ok: false, reason: 'no-such-task' });
      expect(await attachReport(deps, { commandId: 'big', taskId: id, name: 'a.md', content: 'x'.repeat(2_000_001) })).toEqual({ ok: false, reason: 'too-large' });
      // one limit for text, a larger one for html (its pictures are inside it)
      expect(await attachReport(deps, { commandId: 'big-md', taskId: id, name: 'b.md', content: 'x'.repeat(500_001) })).toEqual({ ok: false, reason: 'too-large' });
      expect(await attachReport(deps, { commandId: 'big-txt', taskId: id, name: 'b.txt', content: 'x'.repeat(500_001) })).toEqual({ ok: false, reason: 'too-large' });
      expect(await attachReport(deps, { commandId: 'big-html', taskId: id, name: 'b.html', content: 'x'.repeat(5_000_001) })).toEqual({ ok: false, reason: 'too-large' });
      const bigHtml = await attachReport(deps, { commandId: 'ok-html', taskId: id, name: 'b.html', content: '<p>' + 'x'.repeat(4_999_000) });
      if (!bigHtml.ok) throw new Error(bigHtml.reason);
      expect(await readReport({ home: h.home, ledger: b.ledger }, { taskId: id, artifactId: bigHtml.artifactId })).toMatchObject({ ok: true, format: 'html', bytes: 4_999_003 });

      const put = await attachReport(deps, { commandId: 'ok1', taskId: id, name: 'a.md', content: '# Title\n\nbody' });
      if (!put.ok) throw new Error(put.reason);
      const got = await readReport({ home: h.home, ledger: b.ledger }, { taskId: id, artifactId: put.artifactId });
      expect(got).toMatchObject({ ok: true, title: 'Title', name: 'a.md', format: 'md', hashOk: true, text: '# Title\n\nbody' });

      // the stored file is changed after it was attached: still shown, and the reader is told
      writeFileSync(join(h.home, 'reports', id, 'a.md'), 'changed');
      expect(await readReport({ home: h.home, ledger: b.ledger }, { taskId: id, artifactId: put.artifactId })).toMatchObject({ ok: true, hashOk: false, text: 'changed' });

      // the file is gone
      writeFileSync(join(h.home, 'reports', id, 'gone.md'), 'x');
      const gone = await attachReport(deps, { commandId: 'ok2', taskId: id, name: 'gone.md', content: 'x' });
      if (!gone.ok) throw new Error(gone.reason);
      const { rmSync } = await import('node:fs');
      rmSync(join(h.home, 'reports', id, 'gone.md'));
      expect(await readReport({ home: h.home, ledger: b.ledger }, { taskId: id, artifactId: gone.artifactId })).toEqual({ ok: false, reason: 'missing-file' });
    });
  });

  it('opens only what it stored: a report artifact with a foreign path, another task, or another kind is refused', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'owner of the artifacts');
    const other = await seedTask(h, 'another task');
    await withLedger(h, async (b) => {
      const reg = async (commandId: string, taskId: string, kind: 'result' | 'report' | 'evidence' | 'change' | 'review' | 'request', path: string) => {
        const r = await b.ledger.registerArtifact({ commandId, taskId, runId: null, kind, path, hash: 'h', meta: {}, by: 'test' });
        if (!r.ok) throw new Error('register refused');
        return r.id;
      };
      writeFileSync(join(h.home, 'secret.md'), 'outside');
      const traversal = await reg('t1', id, 'report', `report:${id}/../../secret.md`);
      const absolute = await reg('t2', id, 'report', join(h.home, 'secret.md'));
      const crossTask = await reg('t3', id, 'report', `report:${other}/a.md`);
      const notReport = await reg('t4', id, 'evidence', `report:${id}/a.md`);
      const read = (artifactId: string, taskId = id) => readReport({ home: h.home, ledger: b.ledger }, { taskId, artifactId });
      expect(await read(traversal)).toEqual({ ok: false, reason: 'not-a-report' });
      expect(await read(absolute)).toEqual({ ok: false, reason: 'not-a-report' });
      expect(await read(crossTask)).toEqual({ ok: false, reason: 'not-a-report' });
      expect(await read(notReport)).toEqual({ ok: false, reason: 'not-found' });
      // an artifact of another task is not found under this one
      const mine = await attachReport({ home: h.home, ledger: b.ledger, by: 'test' }, { commandId: 'm1', taskId: id, name: 'mine.md', content: 'mine' });
      if (!mine.ok) throw new Error(mine.reason);
      expect(await read(mine.artifactId, other)).toEqual({ ok: false, reason: 'not-found' });
      expect(await read('no-such-artifact')).toEqual({ ok: false, reason: 'not-found' });
    });
  });

  it('never overwrites an attached file, matches a duplicate only by its own name, and refuses device names', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'names');
    await withLedger(h, async (b) => {
      const deps = { home: h.home, ledger: b.ledger, by: 'test' };
      const read = (name: string) => readFileSync(join(h.home, 'reports', id, name), 'utf8');
      const A = await attachReport(deps, { commandId: 'w1', taskId: id, name: 'plan.md', content: 'text A' });
      if (!A.ok) throw new Error(A.reason);
      const { createHash } = await import('node:crypto');
      const h8 = (t: string) => createHash('sha256').update(t).digest('hex').slice(0, 8);
      // a file that already has the name that the next text would get
      const C = await attachReport(deps, { commandId: 'w2', taskId: id, name: `plan-${h8('text B')}.md`, content: 'text C' });
      if (!C.ok) throw new Error(C.reason);
      const B = await attachReport(deps, { commandId: 'w3', taskId: id, name: 'plan.md', content: 'text B' });
      if (!B.ok) throw new Error(B.reason);
      expect(B.duplicate).toBe(false);
      expect(B.path).not.toBe(C.path);
      expect(read(`plan-${h8('text B')}.md`)).toBe('text C');
      expect(read(B.path.slice(B.path.indexOf('/') + 1))).toBe('text B');
      expect(read('plan.md')).toBe('text A');
      for (const a of [A, B, C]) expect(await readReport({ home: h.home, ledger: b.ledger }, { taskId: id, artifactId: a.artifactId })).toMatchObject({ ok: true, hashOk: true });

      // the same bytes under another name are another report; the same name in another case is the same report
      const other = await attachReport(deps, { commandId: 'w4', taskId: id, name: 'notes.md', content: 'text B' });
      expect(other).toMatchObject({ ok: true, duplicate: false });
      expect(await attachReport(deps, { commandId: 'w5', taskId: id, name: 'PLAN.md', content: 'text A' })).toMatchObject({ ok: true, duplicate: true, artifactId: A.artifactId });

      for (const name of ['CON.md', 'nul.txt', 'Aux.html', 'com1.md', 'LPT9.txt', 'com\u00b9.md']) expect(await attachReport(deps, { commandId: `d-${name}`, taskId: id, name, content: 'x' }), name).toEqual({ ok: false, reason: 'bad-name' });
      expect((await attachReport(deps, { commandId: 'd-ok', taskId: id, name: 'console.md', content: 'x' })).ok).toBe(true);
    });
  });

  it('says a new report on the thread, and writes a deleted file again when the same report is attached again', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'notes and repair');
    await withLedger(h, async (b) => {
      const deps = { home: h.home, ledger: b.ledger, by: 'test' };
      const put = await attachReport(deps, { commandId: 'n1', taskId: id, name: 'doc.md', content: '# Doc\n' });
      if (!put.ok) throw new Error(put.reason);
      const notes = (await b.ledger.thread({ taskId: id, limit: 20 })).filter((e) => e.text.startsWith('Report attached: Doc'));
      expect(notes).toHaveLength(1);
      const { rmSync } = await import('node:fs');
      rmSync(join(h.home, 'reports', id, 'doc.md'));
      expect(await readReport({ home: h.home, ledger: b.ledger }, { taskId: id, artifactId: put.artifactId })).toEqual({ ok: false, reason: 'missing-file' });
      expect(await attachReport(deps, { commandId: 'n2', taskId: id, name: 'doc.md', content: '# Doc\n' })).toMatchObject({ ok: true, duplicate: true, artifactId: put.artifactId });
      expect(await readReport({ home: h.home, ledger: b.ledger }, { taskId: id, artifactId: put.artifactId })).toMatchObject({ ok: true, hashOk: true });
      expect((await b.ledger.thread({ taskId: id, limit: 20 })).filter((e) => e.text.startsWith('Report attached: Doc'))).toHaveLength(1);
    });
  });

  it('refuses a file that is not UTF-8, and a title for several files', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'encoding');
    const bin = join(h.home, 'latin.txt');
    writeFileSync(bin, Buffer.from([0x61, 0xe9, 0x62]));
    const r = await kim(h, ['report', 'attach', id, bin]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('not text');
    const t = await kim(h, ['report', 'attach', id, file(h, 'a.md', 'a'), file(h, 'b.md', 'b'), '--title', 'T']);
    expect(t.code).toBe(2);
    expect(t.stderr).toContain('--title names one report');
    expect(JSON.parse((await kim(h, ['report', 'list', id, '--json'])).stdout)).toEqual([]);
  });

  it('does not follow a link in the reports folder', async () => {
    const h = makeHome();
    homes.push(h);
    const id = await seedTask(h, 'links');
    await withLedger(h, async (b) => {
      const deps = { home: h.home, ledger: b.ledger, by: 'test' };
      const put = await attachReport(deps, { commandId: 'l1', taskId: id, name: 'link.md', content: 'inside' });
      if (!put.ok) throw new Error(put.reason);
      const outside = join(h.home, 'outside.md');
      writeFileSync(outside, 'outside');
      const stored = join(h.home, 'reports', id, 'link.md');
      const { rmSync } = await import('node:fs');
      rmSync(stored);
      try {
        symlinkSync(outside, stored);
      } catch {
        mkdirSync(stored); // no right to link here: a directory in its place is also not a plain file
      }
      expect(await readReport({ home: h.home, ledger: b.ledger }, { taskId: id, artifactId: put.artifactId })).toEqual({ ok: false, reason: 'unopenable' });
    });
  });
});
