import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { importProfileOf, ledgerContract, portableTaskToImportRequest, selectKeyEntries, validatePortableTask } from '@kimbiseo/contracts';

const dir = new URL('./fixtures/portable-task/', import.meta.url);
const load = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(name, dir), 'utf8'));
const withChange = (name: string, change: (d: Record<string, unknown>) => void) => {
  const d = load(name);
  change(d);
  return d;
};
const fields = (r: ReturnType<typeof validatePortableTask>): string[] => {
  if (r.ok) throw new Error('expected refusal');
  return r.errors.map((e) => e.field);
};

describe('portable-task schema', () => {
  it('accepts every golden sample', () => {
    for (const f of readdirSync(fileURLToPath(dir)).filter((n) => n.endsWith('.json'))) {
      expect(validatePortableTask(load(f)), f).toMatchObject({ ok: true });
    }
  });

  it('fills the documented defaults', () => {
    const r = validatePortableTask(load('held-minimal.json'));
    if (!r.ok) throw new Error('expected ok');
    expect(r.value).toMatchObject({ body: {}, priority: 500, tier: 'small', ack: 'user', project: null, artifacts: [] });
  });

  it('refuses an unknown schema version and names the field', () => {
    const r = validatePortableTask(withChange('done-with-reports.json', (d) => (d.version = 3)));
    if (r.ok) throw new Error('expected refusal');
    expect(r.errors[0]).toMatchObject({ field: 'version' });
    expect(r.errors[0]!.message).toMatch(/version 3/);
  });

  it('refuses a wrong schema name and a non-object', () => {
    expect(fields(validatePortableTask(withChange('done-with-reports.json', (d) => (d.schema = 'other'))))).toContain('schema');
    expect(fields(validatePortableTask('text'))).toEqual(['']);
  });

  it('refuses a missing field and names it', () => {
    expect(fields(validatePortableTask(withChange('done-with-reports.json', (d) => delete d.title)))).toContain('title');
  });

  it('refuses a time that is not a time, anywhere in the file', () => {
    expect(fields(validatePortableTask(withChange('done-with-reports.json', (d) => (d.createdAt = 'yesterday'))))).toContain('createdAt');
    const bad = withChange('done-with-reports.json', (d) => ((d.thread as { at: string }[])[1]!.at = '2029-13-40T00:00:00Z'));
    expect(fields(validatePortableTask(bad))).toContain('thread.1.at');
  });

  it('refuses a date that does not exist instead of rolling it over (Feb 30, Apr 31, 24:00, a non-leap Feb 29, minute 60)', () => {
    for (const at of ['2029-02-30T00:00:00Z', '2029-04-31T00:00:00Z', '2029-01-01T24:00:00Z', '2029-02-29T10:00:00Z', '2029-01-01T10:60:00Z', '2029-01-01T10:00:00+24:00']) {
      expect(fields(validatePortableTask(withChange('done-with-reports.json', (d) => ((d.thread as { at: string }[])[1]!.at = at)))), at).toContain('thread.1.at');
    }
    for (const at of ['2028-02-29T10:00:00Z', '2029-12-31T23:59:59.999+09:00']) {
      expect(validatePortableTask(withChange('done-with-reports.json', (d) => ((d.thread as { at: string }[])[1]!.at = at)))).toMatchObject({ ok: true });
    }
  });

  it('refuses a blank title and names the field', () => {
    expect(fields(validatePortableTask(withChange('done-with-reports.json', (d) => (d.title = '   '))))).toContain('title');
  });

  it('refuses a state the ledger cannot create (running, waiting)', () => {
    for (const state of ['running', 'waiting', 'open']) {
      expect(fields(validatePortableTask(withChange('done-with-reports.json', (d) => (d.state = state)))), state).toContain('state');
    }
  });

  it('refuses a report file path that leaves the folder of the file', () => {
    for (const file of ['../secret.md', '/etc/passwd', ['C', ':/x.md'].join(''), 'a/../../b.md', 'a\\b.md', '']) {
      const bad = withChange('done-with-reports.json', (d) => ((d.artifacts as { file: string }[])[0]!.file = file));
      expect(fields(validatePortableTask(bad)), JSON.stringify(file)).toContain('artifacts.0.file');
    }
  });

  it('refuses a thread entry with no text and an unknown key', () => {
    const empty = withChange('done-with-reports.json', (d) => ((d.thread as { text: string }[])[0]!.text = ''));
    expect(fields(validatePortableTask(empty))).toContain('thread.0.text');
    const r = validatePortableTask(withChange('done-with-reports.json', (d) => (d.surprise = 1)));
    if (r.ok) throw new Error('expected refusal');
    expect(r.errors[0]!.message).toMatch(/surprise/);
  });

  it('refuses an update time before the creation time', () => {
    expect(fields(validatePortableTask(withChange('done-with-reports.json', (d) => (d.updatedAt = '2020-01-01T00:00:00Z'))))).toContain('updatedAt');
  });

  it('refuses a held task with no held time', () => {
    expect(fields(validatePortableTask(withChange('held-minimal.json', (d) => delete d.heldAt)))).toContain('heldAt');
  });
});

describe('portableTaskToImportRequest', () => {
  it('converts a sample into a request the ledger contract accepts, without loss', () => {
    const r = validatePortableTask(load('done-with-reports.json'));
    if (!r.ok) throw new Error('expected ok');
    const req = portableTaskToImportRequest(r.value, { commandId: 'c1', artifactPath: (file) => `reports/L-100/${file}` });
    const parsed = ledgerContract.commands.importTask.req.parse(req);
    expect(parsed.thread.map((e) => [e.at, e.by, e.kind, e.text])).toEqual(r.value.thread.map((e) => [e.at, e.by, e.kind, e.text]));
    expect(parsed.artifacts.map((a) => [a.kind, a.path, a.hash, a.at])).toEqual([
      ['report', 'reports/L-100/reports/summary.md', 'sha256:aa11', '2029-06-02T09:50:00.000Z'],
      ['evidence', 'reports/L-100/evidence/run-log.txt', 'sha256:bb22', '2029-06-02T09:51:00.000Z'],
    ]);
    expect(parsed).toMatchObject({
      source: 'legacy',
      sourceId: 'L-100',
      title: 'Fix the export step',
      state: 'done',
      priority: 400,
      createdAt: '2029-05-01T08:00:00.000Z',
      updatedAt: '2029-06-02T10:00:00.000Z',
      commandId: 'c1',
    });
  });

  it('converts a held sample and keeps its offset time', () => {
    const r = validatePortableTask(load('held-minimal.json'));
    if (!r.ok) throw new Error('expected ok');
    const parsed = ledgerContract.commands.importTask.req.parse(portableTaskToImportRequest(r.value, { commandId: 'c2', artifactPath: (f) => f }));
    expect(parsed).toMatchObject({ state: 'held', heldFrom: 'ready', heldAt: '2029-06-03T12:00:00+09:00' });
  });
});

describe('portable-task version 2 (MG2c)', () => {
  const v2 = 'done-v2-history.json';
  const ALL_KINDS = ['comment', 'note', 'system', 'decision', 'question', 'answer', 'result'] as const;
  const SELECTED = ['decision', 'question', 'answer', 'result'];

  it('reads a version 1 file as before: no importOutcome, profile rule gives full', () => {
    const r = validatePortableTask(load('done-with-reports.json'));
    if (!r.ok) throw new Error('expected ok');
    expect(r.value).toMatchObject({ version: 1, importOutcome: null });
    expect(importProfileOf(r.value.version, r.value.state)).toBe('full');
    expect(portableTaskToImportRequest(r.value, { commandId: 'c', artifactPath: (f) => f })).toMatchObject({ portableVersion: 1, importOutcome: null });
  });

  it('refuses the new kinds and importOutcome in a version 1 file (the strict version 1 schema)', () => {
    expect(fields(validatePortableTask(withChange('done-with-reports.json', (d) => ((d.thread as { kind: string }[])[0]!.kind = 'decision'))))).toContain('thread.0.kind');
    expect(validatePortableTask(withChange('done-with-reports.json', (d) => (d.importOutcome = 'succeeded'))).ok).toBe(false);
  });

  it.each(ALL_KINDS)('accepts thread kind %s in a version 2 file', (kind) => {
    const r = validatePortableTask(withChange(v2, (d) => ((d.thread as { kind: string }[])[0]!.kind = kind)));
    expect(r.ok, kind).toBe(true);
  });

  it('refuses an unknown thread kind in a version 2 file', () => {
    expect(fields(validatePortableTask(withChange(v2, (d) => ((d.thread as { kind: string }[])[0]!.kind = 'summary'))))).toContain('thread.0.kind');
  });

  it.each(['succeeded', 'failed', 'cancelled', 'abandoned', null])('accepts import outcome %s on a done task', (o) => {
    const r = validatePortableTask(withChange(v2, (d) => (d.importOutcome = o)));
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(r.value.importOutcome).toBe(o);
    expect(portableTaskToImportRequest(r.value, { commandId: 'c', artifactPath: (f) => f })).toMatchObject({ portableVersion: 2, importOutcome: o });
  });

  it('defaults a missing import outcome to null, refuses an unknown one, and refuses one on an open task', () => {
    const r = validatePortableTask(withChange(v2, (d) => delete d.importOutcome));
    if (!r.ok) throw new Error('expected ok');
    expect(r.value.importOutcome).toBeNull();
    expect(fields(validatePortableTask(withChange(v2, (d) => (d.importOutcome = 'won'))))).toContain('importOutcome');
    expect(fields(validatePortableTask(withChange(v2, (d) => (d.state = 'ready'))))).toContain('importOutcome');
  });

  it('refuses a file that declares a profile, in either version', () => {
    for (const f of [v2, 'done-with-reports.json']) {
      const r = validatePortableTask(withChange(f, (d) => (d.profile = 'history')));
      if (r.ok) throw new Error(`expected refusal (${f})`);
      expect(r.errors[0]!.message).toMatch(/profile/);
    }
  });

  it('selectKeyEntries keeps exactly decision, question, answer and result in their original order', () => {
    const entries = ALL_KINDS.map((kind, i) => ({ kind, i }));
    expect(selectKeyEntries(entries).map((e) => e.kind)).toEqual(['decision', 'question', 'answer', 'result']);
    const shuffled = [...entries].reverse().concat(entries);
    expect(selectKeyEntries(shuffled).map((e) => e.kind)).toEqual(shuffled.filter((e) => SELECTED.includes(e.kind)).map((e) => e.kind));
    expect(selectKeyEntries([])).toEqual([]);
  });

  it('the profile rule: history only for a version 2 file in state done', () => {
    expect(importProfileOf(2, 'done')).toBe('history');
    for (const s of ['backlog', 'ready', 'held']) expect(importProfileOf(2, s)).toBe('full');
    for (const s of ['backlog', 'ready', 'held', 'done']) expect(importProfileOf(1, s)).toBe('full');
  });
});
