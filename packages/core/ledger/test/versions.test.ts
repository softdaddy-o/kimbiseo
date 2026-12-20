import { describe, expect, it } from 'vitest';
import { VersionError, readSchemaVersion } from '@kimbiseo/contracts';
import { createLedger } from '@kimbiseo/ledger';
import { checkTask } from '../src/index.js';
import { boot, mk } from './helpers.js';

describe('ledger data versions', () => {
  it('a fresh ledger is stamped with the current version', async () => {
    const h = await boot();
    expect(await readSchemaVersion(h.storage.namespace('ledger'), 'ledger')).toBe(18);
  });

  it('a ledger without a _schema row (data from before versions) is adopted and brought to the current version and keeps its rows', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    await ns.transaction(async (tx) => {
      await tx.append('thread', { taskId: '1', at: h.iso(), by: 'u', kind: 'comment', text: 'old', runId: null });
      await tx.update('_schema', 'ledger', { version: 0 });
    });
    await createLedger({ storage: ns, clock: h.clock });
    expect(await readSchemaVersion(ns, 'ledger')).toBe(18);
    const rows = await ns.transaction((tx) => tx.read('thread', 0, 10));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.v ?? null).toBeNull();
  });

  it('a ledger from a newer program refuses to start and changes nothing', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    await ns.transaction((tx) => tx.update('_schema', 'ledger', { version: 19 }));
    await expect(createLedger({ storage: ns, clock: h.clock })).rejects.toBeInstanceOf(VersionError);
    expect(await readSchemaVersion(ns, 'ledger')).toBe(19);
  });

  it('migration 8 to 9 rewrites executor session to external on tasks and project settings', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    const a = await mk(h);
    const b = await mk(h);
    await ns.transaction(async (tx) => {
      await tx.update('tasks', a.id, { executor: 'session' });
      await tx.insert('projects', { id: 'old', title: 'old', status: 'active', goal: {}, settings: { executor: 'session', requireReview: true } });
      await tx.update('_schema', 'ledger', { version: 8 });
    });
    await createLedger({ storage: ns, clock: h.clock });
    const rows = await ns.transaction(async (tx) => ({ a: await tx.get('tasks', a.id), b: await tx.get('tasks', b.id), p: await tx.get('projects', 'old') }));
    // migration 9 rewrites `session` to `external`; migration 14 then moves the value into the set
    expect(rows.a?.assignees).toEqual(['session:*', 'llm:*', 'person:*']);
    expect(rows.b?.assignees ?? null).toBeNull();
    expect(rows.p?.settings).toEqual({ assignees: ['session:*', 'llm:*', 'person:*'], requireReview: true });
    expect(await readSchemaVersion(ns, 'ledger')).toBe(18);
  });

  it('migration 9 to 10 gives a question written before its decision', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    const t = await mk(h);
    const row = (id: string, kind: string, subject: string) => ({ id, taskId: t.id, kind, subject, question: 'q', options: [], recommend: null, reversible: true, status: 'open', createdAt: h.iso(), answeredAt: null, answer: null, answeredBy: null, fromWait: null });
    await ns.transaction(async (tx) => {
      await tx.insert('asks', row('a1', 'result_review', 'result-review:r1'));
      await tx.insert('asks', { ...row('a2', 'decision', 'wait-expired:w1'), fromWait: { kind: 'external', on: {}, span: 60 } });
      await tx.insert('asks', row('a3', 'decision', 'vcs-conflict:k:1'));
      await tx.insert('asks', row('a4', 'direction', 'which'));
      await tx.update('_schema', 'ledger', { version: 9 });
    });
    await createLedger({ storage: ns, clock: h.clock });
    const got = await ns.transaction(async (tx) => Promise.all(['a1', 'a2', 'a3', 'a4'].map((id) => tx.get('asks', id))));
    expect(got.map((a) => a?.decision)).toEqual(['accept-result', 'escalation', 'vcs-conflict', 'run-question']);
    expect(got[0]?.conclusion).toEqual({ resultKind: 'done' });
  });

  it('migration 11 to 12 withdraws the open question of a progress result and puts the task back to ready with its summary', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    const prog = await mk(h);
    const fin = await mk(h);
    const row = (id: string, taskId: string, runId: string, kind: string) => ({ id, taskId, kind: 'result_review', subject: `result-review:${runId}`, question: 'q', options: ['approve', 'changes'], recommend: null, reversible: true, status: 'open', createdAt: h.iso(), answeredAt: null, answer: null, answeredBy: null, fromWait: null, decision: 'accept-result', conclusion: { resultKind: kind } });
    const art = (id: string, taskId: string, runId: string, kind: string) => ({ id, taskId, runId, kind: 'result', path: `run:${runId}`, hash: '', meta: { kind, summary: `summary of ${runId}` }, registeredAt: h.iso(), projectId: null });
    await ns.transaction(async (tx) => {
      await tx.insert('asks', row('ap', prog.id, 'rp', 'progress'));
      await tx.insert('asks', row('af', fin.id, 'rf', 'done'));
      await tx.insert('artifacts', art('xp', prog.id, 'rp', 'progress'));
      await tx.insert('artifacts', art('xf', fin.id, 'rf', 'done'));
      await tx.update('tasks', prog.id, { state: 'running', runId: null });
      await tx.update('tasks', fin.id, { state: 'running', runId: null });
      await tx.update('_schema', 'ledger', { version: 11 });
    });
    await createLedger({ storage: ns, clock: h.clock });
    const got = await ns.transaction(async (tx) => ({
      ap: await tx.get('asks', 'ap'),
      af: await tx.get('asks', 'af'),
      p: await tx.get('tasks', prog.id),
      f: await tx.get('tasks', fin.id),
      moves: await tx.find('transitions', { where: { taskId: prog.id, actor: 'ledger' } }),
    }));
    expect(got.ap?.status).toBe('cancelled');
    expect(got.af?.status).toBe('open');
    expect(got.p?.state).toBe('ready');
    expect(got.p?.nextStep).toMatchObject({ kind: 'work', text: 'summary of rp', by: 'ledger' });
    expect(got.f?.state).toBe('running');
    expect(got.moves).toHaveLength(1);
    expect(got.moves[0]).toMatchObject({ from: 'running', to: 'ready', rule: 'V7p' });
    expect(got.p?.rev).toBe(2);
    expect(got.ap?.answeredBy).toBe('ledger');
    expect(await ns.transaction((tx) => checkTask(tx, prog.id))).toEqual([]);
    const after = await ns.transaction(async (tx) => ({ thread: await tx.find('thread', { where: { taskId: prog.id, by: 'ledger' } }), moves: await tx.find('transitions', { where: { taskId: prog.id, actor: 'ledger' } }) }));
    expect(after.thread).toHaveLength(1);
    expect(after.moves[0]?.evidence).toMatchObject({ askId: 'ap', runId: 'rp' });
    // the migration itself runs again: nothing more to withdraw
    await ns.transaction((tx) => tx.update('_schema', 'ledger', { version: 11 }));
    await createLedger({ storage: ns, clock: h.clock });
    expect(await ns.transaction((tx) => tx.find('transitions', { where: { taskId: prog.id, actor: 'ledger' } }))).toHaveLength(1);
  });

  it('migration 11 to 12 leaves a review run, a held task, an artifact-less question and a task with a second open question alone', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    const [rev, held, none, two] = [await mk(h), await mk(h), await mk(h), await mk(h)];
    const row = (id: string, taskId: string, runId: string, kind: string) => ({ id, taskId, kind: 'result_review', subject: `result-review:${runId}`, question: 'q', options: ['approve', 'changes'], recommend: null, reversible: true, status: 'open', createdAt: h.iso(), answeredAt: null, answer: null, answeredBy: null, fromWait: null, decision: 'accept-result', conclusion: { resultKind: kind } });
    const art = (id: string, taskId: string, runId: string, kind: string) => ({ id, taskId, runId, kind, path: `run:${runId}`, hash: '', meta: { kind: 'progress', summary: 's' }, registeredAt: h.iso(), projectId: null });
    await ns.transaction(async (tx) => {
      await tx.insert('asks', row('a-rev', rev.id, 'r1', 'progress'));
      await tx.insert('artifacts', art('x1', rev.id, 'r1', 'review'));
      await tx.insert('asks', row('a-none', none.id, 'r2', 'progress'));
      await tx.insert('asks', row('a-two', two.id, 'r3', 'progress'));
      await tx.insert('artifacts', art('x3', two.id, 'r3', 'result'));
      await tx.insert('asks', { ...row('a-two-b', two.id, 'r4', 'done'), kind: 'decision', decision: 'run-question', conclusion: null, subject: 'which' });
      await tx.insert('asks', row('a-held', held.id, 'r5', 'progress'));
      await tx.insert('artifacts', art('x5', held.id, 'r5', 'result'));
      for (const t of [rev, none, two]) await tx.update('tasks', t.id, { state: 'running', runId: null });
      await tx.update('tasks', held.id, { state: 'held', runId: null, heldFrom: 'running' });
      await tx.update('_schema', 'ledger', { version: 11 });
    });
    await createLedger({ storage: ns, clock: h.clock });
    const asks = await ns.transaction(async (tx) => Promise.all(['a-rev', 'a-none', 'a-two', 'a-held'].map((id) => tx.get('asks', id))));
    expect(asks.map((a) => a?.status)).toEqual(['open', 'open', 'open', 'open']);
    const states = await ns.transaction(async (tx) => Promise.all([rev, none, two, held].map((t) => tx.get('tasks', t.id))));
    expect(states.map((t) => t?.state)).toEqual(['running', 'running', 'running', 'held']);
  });

  it('migration 12 to 13 withdraws the three named questions (one continues as ready, two are held), skips a named task that is not waiting on it, and leaves other questions', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    const [cont, sup, busy, other] = [await mk(h), await mk(h), await mk(h), await mk(h)];
    const CONT = '01M9NTXEPE40NXFA73A77YP72H', SUP = '01M9Q1NQZYPR8Y9NP1MY2K7Q73', BUSY = '01M9Q4FZ1VGXBAQ981SDGRVJDY';
    const row = (id: string, taskId: string, runId: string) => ({ id, taskId, kind: 'result_review', subject: `result-review:${runId}`, question: 'q', options: ['approve', 'changes'], recommend: 'approve', reversible: true, status: 'open', createdAt: h.iso(), answeredAt: null, answer: null, answeredBy: null, fromWait: null, decision: 'accept-result', conclusion: { resultKind: 'done' } });
    await ns.transaction(async (tx) => {
      for (const [id, t, r] of [[CONT, cont, 'r1'], [SUP, sup, 'r2'], [BUSY, busy, 'r3'], ['other-ask', other, 'r4']] as const) await tx.insert('asks', row(id, t.id, r));
      for (const t of [cont, sup, busy, other]) await tx.update('tasks', t.id, { state: 'running', runId: null });
      await tx.update('tasks', busy.id, { state: 'running', runId: 'live-run' });
      await tx.update('tasks', cont.id, { executor: 'external' });
      await tx.update('_schema', 'ledger', { version: 12 });
    });
    await createLedger({ storage: ns, clock: h.clock });
    const get = (id: string) => ns.transaction((tx) => tx.get('tasks', id));
    expect((await get(cont.id))?.state).toBe('ready');
    expect(String(((await get(cont.id))?.nextStep as { text?: string })?.text)).toBe('The work is not finished; continue it.');
    const s2 = await get(sup.id);
    expect(s2?.state).toBe('held');
    expect(s2?.heldFrom).toBe('ready');
    expect((await get(busy.id))?.state).toBe('running');
    expect((await get(other.id))?.state).toBe('running');
    const asks = await ns.transaction(async (tx) => Promise.all([CONT, SUP, BUSY, 'other-ask'].map((id) => tx.get('asks', id))));
    expect(asks.map((x) => x?.status)).toEqual(['cancelled', 'cancelled', 'open', 'open']);
    const moves = await ns.transaction((tx) => tx.find('transitions', { where: { taskId: sup.id, actor: 'ledger' } }));
    expect(moves.map((m) => `${m.from}>${m.to}:${m.rule}`)).toEqual(['running>ready:V14', 'ready>held:V15']);
    for (const t of [cont, sup]) expect(await ns.transaction((tx) => checkTask(tx, t.id))).toEqual([]);
  });

  it('a repair never hands a task to the dispatcher by accident: an executor kim task that a repair would make ready is held instead (the 1966 incident)', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    const kimTask = await mk(h);
    await ns.transaction(async (tx) => {
      await tx.insert('asks', { id: '01M9NTXEPE40NXFA73A77YP72H', taskId: kimTask.id, kind: 'result_review', subject: 'result-review:r1', question: 'q', options: ['approve', 'changes'], recommend: 'approve', reversible: true, status: 'open', createdAt: h.iso(), answeredAt: null, answer: null, answeredBy: null, fromWait: null, decision: 'accept-result', conclusion: { resultKind: 'done' } });
      await tx.update('tasks', kimTask.id, { state: 'running', runId: null, executor: 'kim' });
      await tx.update('_schema', 'ledger', { version: 12 });
    });
    await createLedger({ storage: ns, clock: h.clock });
    const t = await ns.transaction((tx) => tx.get('tasks', kimTask.id));
    expect(t?.state).toBe('held');
    expect(await ns.transaction((tx) => checkTask(tx, kimTask.id))).toEqual([]);
    const moves = await ns.transaction((tx) => tx.find('transitions', { where: { taskId: kimTask.id, actor: 'ledger' } }));
    expect(moves.map((m) => `${m.to}:${m.rule}`)).toEqual(['ready:V14', 'held:V15']);
  });

  it('appended rows carry v; a row of a newer v is kept but not returned', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    await ns.transaction((tx) => tx.append('events', { v: 99, type: 'future.kind', taskId: 'T', actor: 'x', payload: {}, at: h.iso() }));
    await ns.transaction((tx) => tx.append('events', { type: 'legacy.kind', taskId: 'T', actor: 'x', payload: {}, at: h.iso() }));
    await mk(h);
    const rows = (await h.c.events({ afterSeq: 0, limit: 10 })) as Array<{ type: string }>;
    expect(rows.map((r) => r.type)).not.toContain('future.kind');
    expect(rows.map((r) => r.type)).toContain('legacy.kind');
    const stored = await ns.transaction((tx) => tx.read('events', 0, 50));
    expect(stored.some((r) => r.type === 'future.kind')).toBe(true);
    expect(stored.filter((r) => r.type !== 'future.kind' && r.type !== 'legacy.kind').every((r) => r.v === 2)).toBe(true);
    const t0 = await mk(h);
    await h.c.addThread({ commandId: h.cid(), taskId: t0.id, by: 'user', kind: 'comment', text: 'hi' });
    const thread = await ns.transaction((tx) => tx.read('thread', 0, 10));
    expect(thread.length).toBeGreaterThan(0);
    expect(thread.every((r) => r.v === 2)).toBe(true);
    const moves = await ns.transaction((tx) => tx.find('transitions', {}));
    expect(moves.length).toBeGreaterThan(0);
    expect(moves.every((r) => r.v === 2)).toBe(true);
  });
});

describe('ledger events with rows of a newer version', () => {
  it('a subscriber moves past a whole batch of skipped rows', async () => {
    const h = await boot();
    const ns = h.storage.namespace('ledger');
    await ns.transaction(async (tx) => {
      for (let i = 0; i < 5; i++) await tx.append('events', { v: 99, type: 'future.kind', taskId: 'T', actor: 'x', payload: {}, at: h.iso() });
      await tx.append('events', { v: 2, type: 'known.kind', taskId: 'T', actor: 'x', payload: {}, at: h.iso() });
    });
    const rows = (await h.c.events({ afterSeq: 0, limit: 3 })) as Array<{ seq: number; type: string }>;
    expect(rows.map((r) => r.type)).toEqual(['known.kind']);
    expect(rows[0]!.seq).toBe(6);
    expect(await h.c.events({ afterSeq: 6, limit: 3 })).toEqual([]);
  });
});

describe('ledger health: pending enum checks', () => {
  it('reports ok when every enum check is validated', async () => {
    const h = await boot();
    expect(await h.c.healthSignals({})).toEqual([
      { name: 'ledger.enum_check_pending', level: 'ok', value: 0, reason: 'every enum check is validated' },
      { name: 'ledger.spec_gap_stale', level: 'ok', value: 0, reason: 'no specification question is stale' },
    ]);
  });
});
