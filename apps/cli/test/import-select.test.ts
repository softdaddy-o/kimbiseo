import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validatePortableTask } from '@kimbiseo/contracts';
import type { PortableTask } from '@kimbiseo/contracts';
import { removeDirPatiently } from '@kimbiseo/sdk/testing';
import { decide, importedKey, keptFiles, loadSelectOptions, parseExceptions, parseReferences, readItems, selectFinished } from '../src/import-select.js';
import type { Exceptions, References } from '../src/import-select.js';

// The selection of the finished tasks that have history value (roadmap MG6): the decision table row by row, the order of the rows,
// the two small files and the file helpers. Pure functions, no ledger.

const dirs: string[] = [];
afterEach(async () => {
  for (const d of dirs.splice(0)) await removeDirPatiently(d);
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'kb-select-'));
  dirs.push(d);
  return d;
};

const none: Exceptions = { include: new Set(), exclude: new Set() };
const key = (source: string, sourceId: string) => JSON.stringify([source, sourceId]);

function make(id: string, over: Record<string, unknown> = {}): PortableTask {
  const r = validatePortableTask({
    schema: 'kimbiseo.portable-task',
    version: 2,
    source: 'legacy',
    sourceId: id,
    title: `Task ${id}`,
    state: 'done',
    importOutcome: 'succeeded',
    createdAt: '2029-05-01T08:00:00.000Z',
    updatedAt: '2029-06-02T10:00:00.000Z',
    ...over,
  });
  if (!r.ok) throw new Error(JSON.stringify(r.errors));
  return r.value;
}
const result = { kind: 'result', file: 'r.md', at: '2029-06-02T09:00:00.000Z' };
const userDecision = { at: '2029-05-02T08:00:00.000Z', by: 'user', kind: 'decision', text: 'do it this way' };
const item = (t: PortableTask) => ({ file: `${t.sourceId}.json`, task: t });
const run = (t: PortableTask, ex: Exceptions = none, refs: References = new Map()) => {
  const d = decide(item(t), ex, refs);
  return `${d.decision}:${d.reason}`;
};

describe('the decision table, one row at a time', () => {
  it('an open task is always imported', () => {
    for (const state of ['backlog', 'ready', 'held'] as const) expect(run(make('o', { state, importOutcome: null, ...(state === 'held' ? { heldAt: '2029-06-01T00:00:00Z' } : {}), body: { legacyClass: 'duplicate' } }))).toBe('import:open');
  });
  it('1 forced exclude', () => expect(run(make('a', { artifacts: [result] }), { include: new Set(), exclude: new Set([key('legacy', 'a')]) })).toBe('skip:forced-exclude'));
  it('2 forced include', () => expect(run(make('a', { importOutcome: 'cancelled' }), { include: new Set([key('legacy', 'a')]), exclude: new Set() })).toBe('import:forced-include'));
  it('3 referenced', () => expect(run(make('a', { importOutcome: 'cancelled' }), none, new Map([['a', ['milestone:M3']]]))).toBe('import:referenced'));
  it('4 noise classes', () => {
    for (const c of ['idle-report', 'auto-alert', 'duplicate']) expect(run(make('a', { body: { legacyClass: c }, artifacts: [result] }))).toBe(`skip:noise:${c}`);
  });
  it('an unknown class is not noise', () => expect(run(make('a', { body: { legacyClass: 'something' }, artifacts: [result] }))).toBe('import:result-file'));
  it('5 a result file', () => expect(run(make('a', { artifacts: [result] }))).toBe('import:result-file'));
  it('a report or evidence file alone is not a result file', () => expect(run(make('a', { artifacts: [{ ...result, kind: 'report' }, { ...result, kind: 'evidence' }] }))).toBe('skip:no-history-value'));
  it('6 a decision or an answer by the user', () => {
    expect(run(make('a', { thread: [userDecision] }))).toBe('import:user-decision');
    expect(run(make('a', { thread: [{ ...userDecision, kind: 'answer' }] }))).toBe('import:user-decision');
  });
  it('a decision by a worker, or a comment by the user, is not a user decision', () => {
    expect(run(make('a', { thread: [{ ...userDecision, by: 'worker' }] }))).toBe('skip:no-history-value');
    expect(run(make('a', { thread: [{ ...userDecision, kind: 'comment' }] }))).toBe('skip:no-history-value');
  });
  it('7 cancelled or abandoned with nothing else', () => {
    expect(run(make('a', { importOutcome: 'cancelled' }))).toBe('skip:cancelled-no-result');
    expect(run(make('a', { importOutcome: 'abandoned' }))).toBe('skip:cancelled-no-result');
  });
  it('a cancelled task with a result is kept (rows 5 and 6 come before row 7)', () => {
    expect(run(make('a', { importOutcome: 'cancelled', artifacts: [result] }))).toBe('import:result-file');
    expect(run(make('a', { importOutcome: 'cancelled', thread: [userDecision] }))).toBe('import:user-decision');
  });
  it('8 everything else', () => expect(run(make('a', { thread: [{ at: '2029-05-02T08:00:00.000Z', by: 'worker', kind: 'comment', text: 'working' }] }))).toBe('skip:no-history-value'));
});

describe('the order of the rows', () => {
  const full = make('a', { importOutcome: 'cancelled', body: { legacyClass: 'duplicate' }, artifacts: [result], thread: [userDecision] });
  it('exclude beats include, include beats a reference, a reference beats noise, noise beats a result', () => {
    const both = { include: new Set([key('legacy', 'a')]), exclude: new Set([key('legacy', 'a')]) };
    expect(run(full, both, new Map([['a', ['x']]]))).toBe('skip:forced-exclude');
    expect(run(full, { include: new Set([key('legacy', 'a')]), exclude: new Set() }, new Map())).toBe('import:forced-include');
    expect(run(full, none, new Map([['a', ['x']]]))).toBe('import:referenced');
    expect(run(full)).toBe('skip:noise:duplicate');
  });
  it('an exception names source and id: the same id of another source is not touched', () => {
    expect(run(make('a', { source: 'other' }), { include: new Set(), exclude: new Set([key('legacy', 'a')]) })).toBe('skip:no-history-value');
  });
});

describe('the selection of a set of files', () => {
  const items = [
    item(make('open1', { state: 'ready', importOutcome: null, thread: [{ at: '2029-05-02T08:00:00.000Z', by: 'worker', kind: 'comment', text: 'see', ref: { legacyId: 'refd' } }] })),
    item(make('res', { artifacts: [result] })),
    item(make('refd', { importOutcome: 'cancelled' })),
    item(make('idle', { body: { legacyClass: 'idle-report' } })),
    item(make('canc', { importOutcome: 'cancelled' })),
  ];
  it('keeps the open tasks, the referenced ones (by an open task too) and those with value; counts add up; is pure', () => {
    const a = selectFinished(items);
    expect(a.decisions.map((d) => `${d.sourceId}=${d.reason}`)).toEqual(['open1=open', 'res=result-file', 'refd=referenced', 'idle=noise:idle-report', 'canc=cancelled-no-result']);
    expect(a.counts).toMatchObject({ files: 5, open: 1, finished: 4, import: 3, skip: 2 });
    expect(Object.values(a.counts.byReason).reduce((x, y) => x + y, 0)).toBe(5);
    expect(a.counts.import + a.counts.skip).toBe(a.counts.files);
    expect(selectFinished(items)).toEqual(a);
  });
  it('a list of ids as ref.legacyIds counts as well', () => {
    const open = item(make('open2', { state: 'ready', importOutcome: null, thread: [{ at: '2029-05-02T08:00:00.000Z', by: 'worker', kind: 'comment', text: 'see', ref: { legacyIds: ['canc', 7] } }] }));
    expect(selectFinished([open, items[4]!]).decisions.map((d) => d.reason)).toEqual(['open', 'referenced']);
  });
  it('a reference of a finished task does not keep another one', () => {
    const done = item(make('d1', { importOutcome: 'cancelled', thread: [{ at: '2029-05-02T08:00:00.000Z', by: 'worker', kind: 'comment', text: 'see', ref: { legacyId: 'canc' } }] }));
    expect(selectFinished([done, items[4]!]).decisions.map((d) => d.reason)).toEqual(['cancelled-no-result', 'cancelled-no-result']);
  });
  it('keptFiles drops only the skipped files', () => {
    const files = items.map((i) => i.file).concat('broken.json');
    expect(keptFiles(files, selectFinished(items))).toEqual(['open1.json', 'res.json', 'refd.json', 'broken.json']);
  });
});

describe('the exceptions and references files', () => {
  const ex = { schema: 'kimbiseo.import-exceptions', version: 1, include: [{ source: 'legacy', sourceId: 'a', reason: 'milestone proof' }], exclude: [{ source: 'legacy', sourceId: 'b' }] };
  it('reads a good file', () => {
    const r = parseExceptions(ex);
    expect(r.ok).toBe(true);
    if (r.ok) expect([...r.value.include, ...r.value.exclude]).toEqual([key('legacy', 'a'), key('legacy', 'b')]);
    expect(parseExceptions({ schema: 'kimbiseo.import-exceptions', version: 1 }).ok).toBe(true);
  });
  it('refuses unknown keys, a wrong schema, a key in both lists and a malformed entry', () => {
    for (const bad of [{ ...ex, extra: 1 }, { ...ex, version: 2 }, { ...ex, schema: 'x' }, { ...ex, include: [{ source: 'legacy', sourceId: 'a', extra: 1 }] }, { ...ex, include: [{ source: 'legacy' }] }, { ...ex, include: 'a' }, [], null]) expect(parseExceptions(bad).ok).toBe(false);
    const both = parseExceptions({ ...ex, exclude: [{ source: 'legacy', sourceId: 'a' }] });
    expect(both).toMatchObject({ ok: false, error: expect.stringContaining('in both lists: legacy:a') });
  });
  it('reads and checks the references file', () => {
    const r = parseReferences({ schema: 'kimbiseo.import-references', version: 1, references: [{ legacyId: 'a', by: 'milestone:M1' }, { legacyId: 'a', by: 'milestone:M2' }] });
    expect(r.ok && r.value.get('a')).toEqual(['milestone:M1', 'milestone:M2']);
    for (const bad of [{ schema: 'kimbiseo.import-references', version: 1, references: [{ legacyId: 'a' }] }, { schema: 'kimbiseo.import-references', version: 1, extra: 1 }, { schema: 'x', version: 1 }]) expect(parseReferences(bad).ok).toBe(false);
  });
  it('loads the files named on the command line, and names the file of a bad one', () => {
    const d = tmp();
    writeFileSync(join(d, 'ex.json'), JSON.stringify(ex));
    writeFileSync(join(d, 'bad.json'), JSON.stringify({ ...ex, extra: 1 }));
    expect(loadSelectOptions({ exceptions: join(d, 'ex.json') }).ok).toBe(true);
    expect(loadSelectOptions({})).toMatchObject({ ok: true });
    expect(loadSelectOptions({ exceptions: join(d, 'bad.json') })).toMatchObject({ ok: false, error: expect.stringContaining('bad.json') });
    expect(loadSelectOptions({ references: join(d, 'missing.json') }).ok).toBe(false);
  });
  it('readItems leaves out a file that does not pass the schema', () => {
    const d = tmp();
    writeFileSync(join(d, 'a.json'), JSON.stringify(make('a')));
    writeFileSync(join(d, 'b.json'), '{ not json');
    writeFileSync(join(d, 'c.json'), JSON.stringify({ schema: 'nope' }));
    expect(readItems(readdirSync(d).sort().map((n) => join(d, n))).map((i) => i.task.sourceId)).toEqual(['a']);
  });
});

describe('a task the ledger already knows, warnings and sorted counts', () => {
  const plain = make('p', { importOutcome: 'cancelled' });
  it('row 0: an already imported task is imported again whatever else says, even a forced exclude or noise', () => {
    const known = new Set([importedKey('legacy', 'p')]);
    expect(decide(item(plain), none, new Map(), known)).toMatchObject({ decision: 'import', reason: 'already-imported', group: 'finished' });
    const forced = { include: new Set(), exclude: new Set([importedKey('legacy', 'p')]) };
    expect(decide(item(make('p', { body: { legacyClass: 'duplicate' } })), forced, new Map(), known).reason).toBe('already-imported');
    expect(decide(item(plain), none, new Map(), new Set([importedKey('legacy', 'other')])).reason).toBe('cancelled-no-result');
  });
  it('selectFinished passes the known keys on', () => {
    const sel = selectFinished([item(plain)], none, new Map(), new Set([importedKey('legacy', 'p')]));
    expect(sel.counts).toMatchObject({ import: 1, skip: 0 });
  });
  it('warns about a legacy id that is not a string and about an exception that matches no task', () => {
    const open = item(make('o', { state: 'ready', importOutcome: null, thread: [{ at: '2029-05-02T08:00:00.000Z', by: 'worker', kind: 'comment', text: 'x', ref: { legacyId: 7, legacyIds: 'nope' } }] }));
    const sel = selectFinished([open], { include: new Set([importedKey('legacy', 'ghost')]), exclude: new Set() });
    expect(sel.warnings).toEqual([
      'o.json: ref.legacyId is not a string and was ignored',
      'o.json: ref.legacyIds is not a list and was ignored',
      'exceptions include: legacy:ghost matches no task of the folder',
    ]);
    expect(selectFinished([open]).warnings).toHaveLength(2);
  });
  it('lists the counts per reason in sorted order', () => {
    const sel = selectFinished([item(make('z', { artifacts: [result] })), item(make('a', { importOutcome: 'cancelled' })), item(make('m', { state: 'ready', importOutcome: null }))]);
    expect(Object.keys(sel.counts.byReason)).toEqual(['cancelled-no-result', 'open', 'result-file']);
  });
});
