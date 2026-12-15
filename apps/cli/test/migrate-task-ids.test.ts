import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SCHEMA_VERSIONS, ledgerContract, nullLogger, schemaCollection, systemClock, traceOutboxSchema } from '@kimbiseo/contracts';
import type { CollectionSchema, FieldDef, Storage } from '@kimbiseo/contracts';
import { client, createDatabaseStorage, createInprocTransport, fixedClock } from '@kimbiseo/sdk/testing';
import { createLedger, ledgerSchema } from '@kimbiseo/ledger';
import { sessionsSchema } from '@kimbiseo/sessions';
import { tokensSchema } from '@kimbiseo/tokens';
import { trackerSchema } from '@kimbiseo/tracker';
import { notifySchema } from '@kimbiseo/notify';
import { dispatcherSchema } from '@kimbiseo/dispatcher';
import { resourcesSchema } from '@kimbiseo/resources';
import { traceSchema } from '@kimbiseo/trace';
import { migrateTaskIds, MigrationRefused } from '../src/migrate-task-ids.js';
import { kim, makeHome } from './helpers.js';

const AT = '2030-01-01T00:00:00.000Z';
const A = '01HZA000000000000000000AAA'; // created second
const B = '01HZB000000000000000000BBB'; // created first
const C = '01HZC000000000000000000CCC'; // created third
const GHOST = '01HZ0000000000000000000GHO';
const MAP = new Map([
  [B, '1'],
  [A, '2'],
  [C, '3'],
]);

const NAMESPACES: Array<[string, CollectionSchema[]]> = [
  ['ledger', ledgerSchema],
  ['sessions', sessionsSchema],
  ['tokens', tokensSchema],
  ['tracker', trackerSchema],
  ['notify', notifySchema],
  ['dispatcher', dispatcherSchema],
  ['resources', resourcesSchema],
  ['trace', traceSchema],
  ['server', [traceOutboxSchema]],
];
const BEFORE: Record<string, number> = { ledger: 4, sessions: 1, tokens: 2, tracker: 1, dispatcher: 3, resources: 3, trace: 1 };

/** The schemas as the program before this change declared them: text ids, no serial collection. */
const oldShape = (schema: CollectionSchema[]): CollectionSchema[] =>
  schema.map((c) => {
    const { idKind: _idKind, ...rest } = c;
    return { ...rest, fields: Object.fromEntries(Object.entries(c.fields).map(([k, f]) => [k, f.type === 'intid' ? { ...f, type: 'string' as const } : f])) };
  });

/** A row with every field filled by a default of its type, then the given values on top. */
function row(schema: CollectionSchema[], collection: string, over: Record<string, unknown>): Record<string, unknown> {
  const c = schema.find((x) => x.name === collection)!;
  const out: Record<string, unknown> = {};
  for (const [name, f] of Object.entries(c.fields) as Array<[string, FieldDef]>) {
    if (f.nullable) out[name] = null;
    else if (f.enum) out[name] = f.enum[0];
    else out[name] = { string: 'x', timestamp: AT, int: 0, bool: false, json: {}, intid: '1' }[f.type];
  }
  return { ...out, ...over };
}

const homes: Array<{ cleanup(): Promise<void> }> = [];
const opened: Storage[] = [];
afterEach(async () => {
  for (const s of opened.splice(0)) await s.close();
  for (const h of homes.splice(0)) await h.cleanup();
});

interface Fixture {
  home: string;
  env: NodeJS.ProcessEnv;
  dataDir: string;
  outboxFile: string;
  specFile: string;
  resultFile: string;
  metaFile: string;
}

const open = async (dataDir: string): Promise<Storage> => {
  const s = await createDatabaseStorage({ options: { dataDir }, clock: systemClock, logger: nullLogger });
  opened.push(s);
  return s;
};

/** Builds a database as the previous program left it: text ids, ULIDs, mixed subjects, JSON references and a dangling reference. */
async function oldDatabase(o: { danglingThread?: boolean; activeRun?: boolean; ledgerVersion?: number; clashingLease?: boolean } = {}): Promise<Fixture> {
  const h = makeHome({ seed: false });
  homes.push(h);
  const dataDir = join(h.home, 'data', 'db');
  const s = await open(dataDir);
  for (const [ns, schema] of NAMESPACES) await s.namespace(ns).define([...oldShape(schema), schemaCollection]);
  const L = (c: string, over: Record<string, unknown>) => row(ledgerSchema, c, over);
  const runDir = join(h.home, 'runs', 'run-1');
  mkdirSync(runDir, { recursive: true });
  const specFile = join(runDir, 'spec.json');
  const resultFile = join(runDir, 'result.json');
  writeFileSync(specFile, JSON.stringify({ formatVersion: 1, env: { KIM_TASK: A, KIM_RUN_ID: 'run-1' }, args: [`--note=${A}`] }));
  writeFileSync(resultFile, JSON.stringify({ summary: 'done', refs: [{ task: B }] }));
  const outboxDir = join(h.home, 'outbox');
  mkdirSync(outboxDir, { recursive: true });
  const outboxFile = join(outboxDir, '2030-01-01-hold.json');
  writeFileSync(outboxFile, JSON.stringify({ formatVersion: 1, commandId: 'hold:1', kind: 'transition', taskId: A, event: 'hold', actor: 'user', evidence: { reason: 'wait' }, queuedAt: AT }, null, 2));
  const wsDir = join(h.home, 'work', 'ws', '.kimbiseo');
  mkdirSync(wsDir, { recursive: true });
  const metaFile = join(wsDir, 'run-1.json');
  writeFileSync(metaFile, JSON.stringify({ formatVersion: 1, runId: 'run-1', taskId: A, state: 'kept' }));

  await s.namespace('ledger').transaction(async (tx) => {
    await tx.insert('tasks', L('tasks', { id: A, title: 'second', needs: [], blockedBy: [], createdAt: '2030-01-02T00:00:00.000Z', updatedAt: AT, state: 'ready' }));
    await tx.insert('tasks', L('tasks', { id: B, title: 'first', needs: [], blockedBy: [], createdAt: '2030-01-01T00:00:00.000Z', body: { ref: A, nested: [{ t: A }, 'plain'] } }));
    await tx.insert('tasks', L('tasks', { id: C, title: 'third', needs: [], createdAt: '2030-01-03T00:00:00.000Z', blockedBy: [A, B] }));
    await tx.insert('waits', L('waits', { id: 'w1', taskId: A, wakeKey: `task:${B}`, on: { taskId: B, note: 'keep' } }));
    await tx.insert('waits', L('waits', { id: 'w2', taskId: B, wakeKey: 'other:1' }));
    await tx.insert('asks', L('asks', { id: 'q1', taskId: A, ownerKind: 'task', ownerId: A, options: [A] }));
    await tx.insert('asks', L('asks', { id: 'q2', taskId: null, ownerKind: 'milestone', ownerId: 'm1', options: [] }));
    await tx.insert('asks', L('asks', { id: 'q3', taskId: GHOST, ownerKind: 'task', ownerId: GHOST, options: [] }));
    await tx.insert('inbox', L('inbox', { id: 'i1', taskId: A }));
    await tx.insert('inbox', L('inbox', { id: 'i2', taskId: null }));
    await tx.append('thread', L('thread', { taskId: A, text: `see ${B} for details` }));
    await tx.append('thread', L('thread', { taskId: B, ref: { fromTask: A } }));
    if (o.danglingThread) await tx.append('thread', L('thread', { taskId: GHOST }));
    await tx.insert('artifacts', L('artifacts', { id: 'a1', taskId: A, meta: { task: A } }));
    await tx.insert('imports', L('imports', { id: JSON.stringify(['legacy', '1']), taskId: B }));
    await tx.append('events', L('events', { taskId: A, payload: { taskId: A, runId: 'run-1', list: [B] } }));
    await tx.append('events', L('events', { taskId: 'judgment' }));
    await tx.append('events', L('events', { taskId: 'milestone:m1' }));
    await tx.append('transitions', L('transitions', { taskId: A, evidence: { by: C } }));
    await tx.append('transitions', L('transitions', { taskId: 'judgment' }));
    await tx.append('transitions', L('transitions', { taskId: A, evidence: { policyAsk: { action: 'tracker.write', key: `${A}:state:abc`, reason: 'r' } } }));
    await tx.insert('asks', L('asks', { id: 'q4', taskId: A, ownerKind: 'task', ownerId: A, options: [], subject: `policy:tracker.write:${A}:state:abc` }));
    await tx.insert('commands', L('commands', { id: 'cmd1', result: { ok: true, id: A, state: 'ready' } }));
    await tx.append('trace_outbox', row([traceOutboxSchema], 'trace_outbox', { taskId: A, inputs: { x: B } }));
    await tx.append('trace_outbox', row([traceOutboxSchema], 'trace_outbox', { taskId: 'typed-by-mistake' }));
  });
  await s.namespace('sessions').transaction(async (tx) => {
    const S = (over: Record<string, unknown>) => row(sessionsSchema, 'runs', over);
    await tx.insert('runs', S({ id: 'run-1', taskId: A, status: 'ended', runDir, runKey: 'k1', modelsUsed: [], spec: { taskId: A } }));
    await tx.insert('runs', S({ id: 'run-2', taskId: null, kind: 'judgment', status: 'ended', runDir: join(runDir, 'none'), runKey: 'k2', modelsUsed: [] }));
    await tx.insert('runs', S({ id: 'run-3', taskId: GHOST, status: o.activeRun ? 'running' : 'lost', runDir: join(runDir, 'none3'), runKey: 'k3', modelsUsed: [] }));
    await tx.append('trace_outbox', row([traceOutboxSchema], 'trace_outbox', { taskId: B }));
  });
  await s.namespace('tokens').transaction(async (tx) => {
    await tx.insert('reservations', row(tokensSchema, 'reservations', { id: 'r1', taskId: A, runKey: 'k1' }));
    await tx.insert('usage', row(tokensSchema, 'usage', { id: 'u1', taskId: A }));
    await tx.append('trace_outbox', row([traceOutboxSchema], 'trace_outbox', { taskId: C }));
  });
  await s.namespace('tracker').transaction(async (tx) => {
    await tx.insert('links', row(trackerSchema, 'links', { id: 'l1', taskId: A, tracker: 't', externalId: 'E1' }));
    await tx.insert('assignments', row(trackerSchema, 'assignments', { id: 'as1', taskId: null, commandId: 'c1' }));
    await tx.insert('policyHolds', row(trackerSchema, 'policyHolds', { id: `${A}:state:abc`, key: `${A}:state:abc`, taskId: A }));
    await tx.insert('policyHolds', row(trackerSchema, 'policyHolds', { id: `${C}:state:def`, key: `${C}:state:def`, taskId: C }));
    await tx.append('trace_outbox', row([traceOutboxSchema], 'trace_outbox', { taskId: A }));
  });
  await s.namespace('notify').transaction(async (tx) => {
    await tx.insert('notify_deliveries', row(notifySchema, 'notify_deliveries', { id: '1:ch', taskId: A }));
    await tx.insert('notify_task_channels', row(notifySchema, 'notify_task_channels', { id: A }));
  });
  await s.namespace('dispatcher').transaction(async (tx) => {
    for (const id of ['*since', 'inbox:i1', 'wait:w1', A]) await tx.insert('judgment_cursor', row(dispatcherSchema, 'judgment_cursor', { id }));
    await tx.append('trace_outbox', row([traceOutboxSchema], 'trace_outbox', { taskId: C }));
  });
  await s.namespace('resources').transaction(async (tx) => {
    await tx.insert('leases', row(resourcesSchema, 'leases', { id: 'ls1', requestKey: 'rk1', taskId: A }));
    await tx.insert('leases', row(resourcesSchema, 'leases', { id: 'ls2', requestKey: 'rk2', taskId: 'external-work-item' }));
    await tx.insert('leases', row(resourcesSchema, 'leases', { id: 'ls3', requestKey: 'rk3', taskId: '9999' })); // an external work item that looks like a number
    await tx.append('trace_outbox', row([traceOutboxSchema], 'trace_outbox', { taskId: A }));
    if (o.clashingLease) await tx.insert('leases', row(resourcesSchema, 'leases', { id: 'ls4', requestKey: 'rk4', taskId: '2' }));
  });
  await s.namespace('trace').transaction(async (tx) => {
    await tx.append('trace', row(traceSchema, 'trace', { src: 'x1', taskId: A, inputs: { t: A } }));
  });
  await s.namespace('server').transaction(async (tx) => {
    await tx.append('trace_outbox', row([traceOutboxSchema], 'trace_outbox', { taskId: A }));
  });
  for (const [ns, v] of Object.entries(BEFORE)) {
    await s.namespace(ns).transaction((tx) => tx.insert('_schema', { id: ns, version: ns === 'ledger' && o.ledgerVersion !== undefined ? o.ledgerVersion : v, appliedAt: AT, appVersion: '0.0.0' }));
  }
  await s.close();
  opened.splice(opened.indexOf(s), 1);
  return { home: h.home, env: h.env, dataDir, outboxFile, specFile, resultFile, metaFile };
}

const migrate = (f: Fixture, extra: Parameters<typeof migrateTaskIds>[0] = {}) => migrateTaskIds({ home: f.home, env: f.env, now: () => new Date('2030-06-01T00:00:00.000Z'), ...extra });

/** Every string of a value, at any depth (keys excluded). */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v);
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v !== null && typeof v === 'object') Object.values(v).forEach((x) => strings(x, out));
  return out;
}

const FREE_TEXT = new Set(['text', 'title', 'question', 'subject', 'reply', 'reason', 'error', 'summary']);

describe('kim migrate task-ids', () => {
  it('converts an old database and every check of the spec holds', async () => {
    const f = await oldDatabase();
    const r = await migrate(f);
    expect(r.checks.length).toBeGreaterThanOrEqual(7);
    expect(r.checks.every((c) => c.ok)).toBe(true);
    expect(r.tasks).toBe(3);
    expect(r.backup).not.toBeNull();
    expect(existsSync(join(r.backup!, 'manifest.json'))).toBe(true);
    // The old id of a task never typed by a person is kept in the map file.
    expect(JSON.parse(readFileSync(r.mapFile!, 'utf8')).map).toEqual(Object.fromEntries(MAP));
    expect(r.modules.sort()).toEqual(['ledger', 'sessions', 'tokens', 'tracker']);
    expect(r.dangling['ledger.asks.taskId']).toBe(1);
    expect(r.dangling['sessions.runs.taskId']).toBe(1);

    const s = await open(f.dataDir);
    const row1 = async (ns: string, c: string, id: string) => (await s.namespace(ns).transaction((tx) => tx.get(c, id))) as Record<string, unknown> | null;
    const all = async (ns: string, c: string) => (await s.namespace(ns).transaction((tx) => tx.find(c, {}))) as Array<Record<string, unknown>>;
    for (const [ns, schema] of NAMESPACES) await s.namespace(ns).define([...schema, schemaCollection]);

    // Numbers by creation order; the column types are bigint; the identity continues after the last number.
    expect(await s.namespace('ledger').storedType?.('tasks', 'id')).toBe('bigint');
    expect(await s.namespace('ledger').storedType?.('thread', 'taskId')).toBe('bigint');
    expect((await row1('ledger', 'tasks', '1'))?.title).toBe('first');
    expect((await row1('ledger', 'tasks', '2'))?.title).toBe('second');
    expect((await row1('ledger', 'tasks', '3'))?.blockedBy).toEqual(['2', '1']);
    expect((await row1('ledger', 'tasks', '1'))?.body).toEqual({ ref: '2', nested: [{ t: '2' }, 'plain'] });
    expect(await row1('ledger', 'tasks', B)).toBeNull();

    // 1.1 columns: rewritten; the dangling ones are empty.
    expect((await row1('ledger', 'waits', 'w1'))).toMatchObject({ taskId: '2', wakeKey: 'task:1', on: { taskId: '1', note: 'keep' } });
    expect((await row1('ledger', 'waits', 'w2'))).toMatchObject({ taskId: '1', wakeKey: 'other:1' });
    expect(await row1('ledger', 'asks', 'q1')).toMatchObject({ taskId: '2', ownerId: '2', options: ['2'] });
    expect(await row1('ledger', 'asks', 'q2')).toMatchObject({ taskId: null, ownerKind: 'milestone', ownerId: 'm1' });
    expect(await row1('ledger', 'asks', 'q3')).toMatchObject({ taskId: null, ownerId: GHOST }); // owner of unknown task is kept as it is
    expect((await all('ledger', 'inbox')).map((x) => x.taskId).sort()).toEqual(['2', null].sort());
    const thread = await all('ledger', 'thread');
    expect(thread.map((x) => x.taskId)).toEqual(['2', '1']);
    expect(thread[0]?.text).toBe(`see ${B} for details`); // free text is not rewritten (decision 6)
    expect(thread[1]?.ref).toEqual({ fromTask: '2' });
    expect(await row1('ledger', 'artifacts', 'a1')).toMatchObject({ taskId: '2', meta: { task: '2' } });
    expect(await row1('ledger', 'imports', JSON.stringify(['legacy', '1']))).toMatchObject({ taskId: '1' });
    expect(await row1('sessions', 'runs', 'run-1')).toMatchObject({ taskId: '2', spec: { taskId: '2' } });
    expect(await row1('sessions', 'runs', 'run-3')).toMatchObject({ taskId: null });
    expect(await row1('tokens', 'reservations', 'r1')).toMatchObject({ taskId: '2' });
    expect(await row1('tokens', 'usage', 'u1')).toMatchObject({ taskId: '2' });
    expect(await row1('tracker', 'links', 'l1')).toMatchObject({ taskId: '2' });
    expect(await row1('notify', 'notify_deliveries', '1:ch')).toMatchObject({ taskId: '2' });

    // 1.2 columns: task values rewritten, other values kept.
    expect((await all('ledger', 'events')).map((x) => x.taskId)).toEqual(['2', 'judgment', 'milestone:m1']);
    expect((await all('ledger', 'events'))[0]?.payload).toEqual({ taskId: '2', runId: 'run-1', list: ['1'] });
    expect((await all('ledger', 'transitions')).map((x) => x.taskId)).toEqual(['2', 'judgment', '2']);
    expect((await all('ledger', 'transitions'))[0]?.evidence).toEqual({ by: '3' });
    expect((await row1('ledger', 'commands', 'cmd1'))?.result).toEqual({ ok: true, id: '2', state: 'ready' });
    expect((await all('dispatcher', 'judgment_cursor')).map((x) => x.id).sort()).toEqual(['*since', '2', 'inbox:i1', 'wait:w1']);
    expect((await all('resources', 'leases')).map((x) => x.taskId).sort()).toEqual(['2', '9999', 'external-work-item']);
    expect((await all('notify', 'notify_task_channels')).map((x) => x.id)).toEqual(['2']);
    expect((await all('tracker', 'policyHolds')).map((x) => x.key).sort()).toEqual(['2:state:abc', '3:state:def']);
    // The hold is found by id = key, as gateWrite looks it up; the ask and the evidence name the new key.
    expect(await row1('tracker', 'policyHolds', '2:state:abc')).toMatchObject({ key: '2:state:abc', taskId: '2' });
    expect(await row1('tracker', 'policyHolds', '3:state:def')).toMatchObject({ key: '3:state:def' });
    expect(await row1('tracker', 'policyHolds', `${A}:state:abc`)).toBeNull();
    expect((await row1('ledger', 'asks', 'q4'))?.subject).toBe('policy:tracker.write:2:state:abc');
    expect((await all('ledger', 'transitions')).find((x) => (x.evidence as { policyAsk?: unknown })?.policyAsk)?.evidence).toEqual({ policyAsk: { action: 'tracker.write', key: '2:state:abc', reason: 'r' } });
    const outbox = await all('ledger', 'trace_outbox');
    expect(outbox.map((x) => x.taskId)).toEqual(['2', 'typed-by-mistake']); // a rejected command's typed id is kept, never nulled
    expect(outbox[0]?.inputs).toEqual({ x: '1' });
    expect((await all('sessions', 'trace_outbox')).map((x) => x.taskId)).toEqual(['1']);
    expect((await all('dispatcher', 'trace_outbox')).map((x) => x.taskId)).toEqual(['3']);
    expect((await all('resources', 'trace_outbox')).map((x) => x.taskId)).toEqual(['2']);
    expect((await all('server', 'trace_outbox')).map((x) => x.taskId)).toEqual(['2']);
    expect((await all('tracker', 'trace_outbox')).map((x) => x.taskId)).toEqual(['2']);
    expect((await all('tokens', 'trace_outbox')).map((x) => x.taskId)).toEqual(['3']);
    expect((await all('trace', 'trace'))[0]).toMatchObject({ taskId: '2', inputs: { t: '2' } });

    // No map key is left anywhere: every JSON value and every task column of every collection, as a whole string.
    const left: string[] = [];
    for (const [ns, schema] of NAMESPACES) {
      for (const c of schema) {
        for (const rec of await all(ns, c.name)) {
          for (const [k, v] of Object.entries(rec)) {
            if (FREE_TEXT.has(k)) continue;
            // `asks.ownerId` of an unknown task keeps its value; the ghost is not a map key.
            for (const str of strings(v)) if (MAP.has(str)) left.push(`${ns}.${c.name}.${k}`);
          }
        }
      }
    }
    expect(left).toEqual([]);

    // Versions moved; a new ledger starts on the migrated database and works: list, show, create, transition.
    for (const ns of ['ledger', 'sessions', 'tokens', 'tracker']) expect((await row1(ns, '_schema', ns))?.version).toBe(SCHEMA_VERSIONS[ns]);
    const ledger = await createLedger({ storage: s.namespace('ledger'), clock: fixedClock(AT, 0) });
    const t = createInprocTransport({ validateResponses: true });
    t.mount(ledgerContract, ledger.handlers);
    const c = client(ledgerContract, t);
    expect((await c.find({})).map((x) => x.id).sort()).toEqual(['1', '2', '3']);
    expect(await c.get({ id: '2' })).toMatchObject({ title: 'second' });
    expect(await c.get({ id: A })).toBeNull();
    const made = await c.create({ commandId: 'after-1', title: 'after the migration', lane: 'normal', actor: 'user' });
    expect(made).toMatchObject({ ok: true, id: '4' });
    const view = await c.get({ id: '4' });
    expect(await c.transition({ commandId: 'after-2', taskId: '4', event: 'hold', rev: view!.rev, actor: 'user', evidence: { reason: 'user' } })).toMatchObject({ ok: true, state: 'held' });

    // Step 9: the files outside the database.
    expect(JSON.parse(readFileSync(f.outboxFile, 'utf8'))).toMatchObject({ taskId: '2', commandId: 'hold:1' });
    expect(readFileSync(f.outboxFile, 'utf8')).toContain('\n  "taskId"'); // the layout of the file is kept
    expect(JSON.parse(readFileSync(f.specFile, 'utf8'))).toMatchObject({ env: { KIM_TASK: '2', KIM_RUN_ID: 'run-1' }, args: [`--note=${A}`] });
    expect(JSON.parse(readFileSync(f.resultFile, 'utf8'))).toEqual({ summary: 'done', refs: [{ task: '1' }] });
    expect(JSON.parse(readFileSync(f.metaFile, 'utf8'))).toMatchObject({ taskId: '2' });
    expect(r.files.outbox).toMatchObject({ scanned: 1, changed: 1 });
    expect(r.files.runs.changed).toBe(2);
    expect(r.files.workspaces.changed).toBe(1);
  }, 180_000);

  it('the command prints the summary and every check; a second run is refused with exit code 2', async () => {
    const f = await oldDatabase();
    const th = { home: f.home, env: f.env, cleanup: async () => {} };
    const r = await kim(th, ['migrate', 'task-ids']);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/3 tasks numbered 1\.\.3/);
    expect(r.stdout).toMatch(/check ok .*no map key is left in any JSON value/);
    expect(r.stdout).toMatch(/dangling reference set to empty: ledger\.asks\.taskId: 1/);
    const again = await kim(th, ['migrate', 'task-ids']);
    expect(again.code).toBe(2);
    expect(again.stderr).toMatch(/refused: .*already integers/);
    const shown = await kim(th, ['show', '#2']);
    expect(shown.code, shown.stderr).toBe(0);
    expect(shown.stdout).toContain('task #2');
    expect(shown.stdout).toContain('title:  second');
    const ls = await kim(th, ['ls']);
    expect(ls.code, ls.stderr).toBe(0);
    expect(ls.stdout + ls.stderr).toMatch(/#1 .*first/);
    expect(ls.stdout).toMatch(/#2 .*second/);
  }, 240_000);

  it('a dry run writes nothing', async () => {
    const f = await oldDatabase();
    const r = await migrate(f, { dryRun: true });
    expect(r.dryRun).toBe(true);
    expect(r.backup).toBeNull();
    expect(r.mapFile).toBeNull();
    expect(r.checks.every((c) => c.ok)).toBe(true);
    expect(r.files.outbox.changed).toBe(1);
    expect(JSON.parse(readFileSync(f.outboxFile, 'utf8')).taskId).toBe(A);
    expect(existsSync(join(f.home, 'backups'))).toBe(false);
    const s = await open(f.dataDir);
    await s.namespace('ledger').define(oldShape(ledgerSchema));
    expect(await s.namespace('ledger').storedType?.('tasks', 'id')).toBe('text');
    expect((await s.namespace('ledger').transaction((tx) => tx.get('tasks', A)))?.title).toBe('second');
  }, 180_000);

  async function withOutsideRun(): Promise<{ f: Fixture; outsideSpec: string; original: string }> {
    const f = await oldDatabase();
    const outside = mkdtempSync(join(tmpdir(), 'kim-outside-'));
    const outsideSpec = join(outside, 'spec.json');
    const original = JSON.stringify({ formatVersion: 1, env: { KIM_TASK: A } });
    writeFileSync(outsideSpec, original);
    const s = await open(f.dataDir);
    await s.namespace('sessions').define(oldShape(sessionsSchema));
    expect(await s.namespace('sessions').transaction((tx) => tx.update('runs', 'run-1', { runDir: outside }))).toBe(true);
    await s.close();
    opened.splice(opened.indexOf(s), 1);
    return { f, outsideSpec, original };
  }

  it('a run folder outside the state folder (a restored copy naming the original) is refused unless a flag says what to do; nothing is written', async () => {
    const { f, outsideSpec, original } = await withOutsideRun();
    await expect(migrate(f)).rejects.toThrow(/outside the state folder.*--home-files-only.*--rewrite-external-files/);
    expect(existsSync(join(f.home, 'backups'))).toBe(false); // refused before the backup
    expect(readFileSync(outsideSpec, 'utf8')).toBe(original);
    await expect(migrate(f, { homeFilesOnly: true, rewriteExternalFiles: true })).rejects.toThrow(/exclude each other/);
  }, 180_000);

  it('with homeFilesOnly, a run folder outside the state folder is not touched and the skipped count is reported', async () => {
    const { f, outsideSpec, original } = await withOutsideRun();
    const r = await migrate(f, { homeFilesOnly: true });
    expect(r.checks.every((c) => c.ok)).toBe(true);
    expect(readFileSync(outsideSpec, 'utf8')).toBe(original);
    expect(r.files.skipped).toBe(1);
    expect(r.checks.find((c) => c.name.startsWith('files outside the state folder'))?.detail).toMatch(/1 file/);
  }, 180_000);

  it('with rewriteExternalFiles, a run folder outside the state folder is rewritten', async () => {
    const { f, outsideSpec } = await withOutsideRun();
    const r = await migrate(f, { rewriteExternalFiles: true });
    expect(r.files.skipped).toBe(0);
    expect(JSON.parse(readFileSync(outsideSpec, 'utf8')).env.KIM_TASK).toBe('2');
  }, 180_000);

  it('refuses when an external work item has a value inside the new task numbers, and names it', async () => {
    const f = await oldDatabase({ clashingLease: true });
    await expect(migrate(f)).rejects.toThrow(/inside the new task numbers.*resources\.leases\.taskId: 2/);
    const s = await open(f.dataDir);
    await s.namespace('ledger').define(oldShape(ledgerSchema));
    expect(await s.namespace('ledger').storedType?.('tasks', 'id')).toBe('text'); // rolled back
  }, 180_000);

  it('refuses a dangling reference in a column that cannot be empty, and writes nothing', async () => {
    const f = await oldDatabase({ danglingThread: true });
    await expect(migrate(f)).rejects.toThrow(/ledger\.thread\.taskId.*nothing was written/);
    expect(existsSync(join(f.home, 'backups'))).toBe(true); // the backup was taken before the write
    expect(JSON.parse(readFileSync(f.outboxFile, 'utf8')).taskId).toBe(A);
    const s = await open(f.dataDir);
    await s.namespace('ledger').define(oldShape(ledgerSchema));
    expect(await s.namespace('ledger').storedType?.('tasks', 'id')).toBe('text');
    expect(await s.namespace('ledger').storedType?.('thread', 'taskId')).toBe('text');
    expect((await s.namespace('ledger').transaction((tx) => tx.get('tasks', A)))?.title).toBe('second');
    expect(readdirSync(join(f.home, 'backups')).some((n) => n.startsWith('task-id-map'))).toBe(false);
  }, 180_000);

  it('refuses while a run is active, while the server runs, when a module is not at its old version, and when already migrated', async () => {
    const active = await oldDatabase({ activeRun: true });
    await expect(migrate(active)).rejects.toThrow(/run\(s\) are active/);
    expect(existsSync(join(active.home, 'backups'))).toBe(false); // refused before the backup

    const old = await oldDatabase({ ledgerVersion: 3 });
    await expect(migrate(old)).rejects.toThrow(/module ledger data is version 3 .* exactly 4/);

    const running = await oldDatabase();
    writeFileSync(join(running.home, 'server.json'), JSON.stringify({ formatVersion: 1, pid: process.pid, endpoint: 'x', token: 'x'.repeat(16), version: '0.0.0', startedAt: AT, home: running.home }));
    await expect(migrate(running)).rejects.toBeInstanceOf(MigrationRefused);
    await expect(migrate(running)).rejects.toThrow(/server .* is running/);

    const done = await oldDatabase();
    await migrate(done);
    await expect(migrate(done)).rejects.toThrow(/already integers/);
  }, 300_000);
});
