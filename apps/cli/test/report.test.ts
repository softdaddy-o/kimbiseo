import { noPackCommands } from './helpers.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { todoOf, dispatcherContract, healthContract, ledgerContract, resourcesContract } from '@kimbiseo/contracts';
import { buildAway, buildProgress, collectAway, collectProgress, parseReportSince, renderAway, machineLines, machineLinesOf, renderProgress, reportExitCode } from '@kimbiseo/reports';
import type { AwayDoc, ProgressDoc, ReportSource } from '@kimbiseo/reports';
import { sourceFromBackend, sourceFromHttp } from '../src/report.js';
import { main } from '../src/main.js';

// `kim report progress` and `kim report away` (docs/architecture/reports.md). A fake source answers; nothing real is opened.

const AT = '2029-06-10T12:00:00.000Z';
/** The time `n` hours before the report. */
const h = (n: number): string => new Date(Date.parse(AT) - n * 3_600_000).toISOString();

type Any = Record<string, any>;
const task = (id: string, o: Any = {}): Any => ({
  id, state: 'ready', rev: 1, lane: 'normal', priority: 100, title: `Task ${id}`, body: {}, project: 'p1', milestone: null, runId: null,
  heldFrom: null, heldAt: null, holdUntil: null, createdAt: h(100), updatedAt: h(10), ...o,
});
const project = (id: string, o: Any = {}): Any => ({ id, title: `Project ${id}`, status: 'active', goal: {}, settings: {}, ...o });
const milestone = (id: string, o: Any = {}): Any => ({ id, projectId: 'p1', order: 1, status: 'pending', goal: {}, dependsOn: [], ...o });
const ask = (id: string, o: Any = {}): Any => ({ id, taskId: 't1', kind: 'decision', ownerKind: 'task', ownerId: 't1', subject: 's', question: `Question ${id}`, options: [], status: 'open', createdAt: h(50), answeredAt: null, answeredBy: null, ...o });
const wait = (id: string, taskId: string, o: Any = {}): Any => ({ id, taskId, kind: 'external', label: 'a build', until: h(-5), escalateAfter: h(-9), resolvedAt: null, ...o });
const th = (seq: number, taskId: string, at: string, by: string, kind: string, text = 'text'): Any => ({ seq, taskId, at, by, kind, text, runId: null, ref: null });
const tr = (taskId: string, seq: number, to: string, at: string, o: Any = {}): Any => ({ seq, taskId, from: null, to, rule: 'V1', event: 'x', actor: 'system', rev: seq, evidence: {}, commandId: `c${seq}`, at, ...o });
const resource = (id: string, o: Any = {}): Any => ({ id, plugin: 'pl', kind: 'editor', machine: null, capacity: 1, observedAt: h(1), present: true, available: true, busyReason: null, held: 0, ...o });
const lease = (id: string, resourceId: string, state: string, o: Any = {}): Any => ({ id, resourceId, state, holder: 'run:1', taskId: null, grantedAt: null, expiresAt: null, requestedAt: h(3), blockedReason: null, etaMin: null, ...o });
const signal = (id: string, level: string, o: Any = {}): Any => ({ id, module: 'ledger', value: 1, unit: 'count', level, thresholds: { yellow: 1, red: 2, direction: 'above' }, window: '1h', reasons: [], note: null, unavailable: false, computedAt: AT, ...o });

interface World {
  tasks: Any[];
  projects: Any[];
  milestones: Any[];
  asks: Any[];
  submits: Any[];
  waits: Any[];
  thread: Any[];
  transitions: Record<string, Any[]>;
  inbox: Any[];
  resources: Any[];
  leases: Any[];
  inconsistencies: Any[];
  health: Any | undefined;
  /** Query names that throw. */
  fail: string[];
}
const calls: string[] = [];

function fake(w: Partial<World> = {}): ReportSource {
  const world: World = { tasks: [], projects: [], milestones: [], asks: [], submits: [], waits: [], thread: [], transitions: {}, inbox: [], resources: [], leases: [], inconsistencies: [], health: undefined, fail: [], ...w };
  const q = <T>(name: string, fn: () => T): (() => Promise<T>) => async () => {
    calls.push(name);
    if (world.fail.includes(name)) throw new Error(`${name} is down`);
    return fn();
  };
  const source: Any = {
    ledger: {
      projects: q('projects', () => world.projects),
      milestones: async ({ projectId }: Any) => q('milestones', () => world.milestones.filter((m) => m.projectId === projectId))(),
      find: async ({ states, limit }: Any) => q('find', () => world.tasks.filter((t) => states.includes(t.state)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, limit))(),
      asks: async ({ status }: Any) => q(status === 'answered' ? 'asksAnswered' : 'asks', () => world.asks.filter((a) => a.status === status))(),
      submitRequests: q('submitRequests', () => world.submits),
      todo: async ({ actor }: Any) => q('todo', () => todoOf({ actor, tasks: world.tasks, milestones: world.milestones, asks: world.asks.filter((a) => a.status === 'open') as never, submits: world.submits }))(),
      waits: q('waits', () => world.waits),
      transitions: async ({ taskId }: Any) => q('transitions', () => world.transitions[taskId] ?? [])(),
      thread: async ({ taskId, limit }: Any) => q('thread', () => world.thread.filter((e) => e.taskId === taskId).sort((a, b) => b.seq - a.seq).slice(0, limit))(),
      threadSince: async ({ since, afterSeq, limit }: Any) => q('threadSince', () => world.thread.filter((e) => e.at >= since && e.seq > (afterSeq ?? 0)).sort((a, b) => a.seq - b.seq).slice(0, limit))(),
      inbox: q('inbox', () => world.inbox),
      holds: q('holds', () => ({ total: 0, rows: [] })),
      counts: q('counts', () => {
        const m = new Map<string, { project: string | null; state: string; n: number }>();
        for (const t of world.tasks) { const k = `${t.project ?? ''}|${t.state}`; const e = m.get(k); if (e) e.n++; else m.set(k, { project: t.project ?? null, state: t.state, n: 1 }); }
        return { rows: [...m.values()] };
      }),
      artifactsList: q('artifactsList', () => []),
    },
    sessions: { active: q('sessionsActive', () => []) },
    resources: {
      // what the resources module answers (its own tests cover the grouping); this fake groups in the simplest way so the report has rows to print
      machines: q('machines', () => {
        const prefix = (id: string): string => id.split('.')[0] ?? id;
        const machineOf = new Map(world.resources.map((r) => [r.id, r.machine ?? prefix(r.id)]));
        const ids = new Set<string>([...machineOf.values(), ...world.leases.map((l) => machineOf.get(l.resourceId) ?? prefix(l.resourceId))]);
        const at = (l: Any): string => machineOf.get(l.resourceId) ?? prefix(l.resourceId);
        return [...ids].sort((a, b) => a.localeCompare(b)).map((id) => ({
          id,
          resources: world.resources.filter((r) => machineOf.get(r.id) === id).sort((a, b) => a.id.localeCompare(b.id)),
          held: world.leases.filter((l) => l.state === 'granted' && at(l) === id).sort((a, b) => (a.grantedAt ?? '').localeCompare(b.grantedAt ?? '') || a.id.localeCompare(b.id)),
          queued: world.leases.filter((l) => l.state === 'requested' && at(l) === id).sort((a, b) => a.requestedAt.localeCompare(b.requestedAt) || a.id.localeCompare(b.id)),
        }));
      }),
    },
    dispatcher: {
      queue: q('queue', () => ({ total: 0, rows: [] })),
      placement: q('placement', () => ({ providers: [], machines: [{ id: 'home-pc', local: true, via: null, maxRuns: null, effectiveMax: null, live: 0, workspaces: [] }, { id: 'mac', local: false, via: 'link-ssh', maxRuns: 1, effectiveMax: 1, live: 0, workspaces: [] }] })),
      changeLink: async ({ items }: Any) => q('changeLink', () => ({ rows: items.map((i: Any) => ({ ref: i.ref, link: `http://x/${i.ref}` })) }))(),
      pendingChanges: q('pendingChanges', () => ({ available: true, error: null, rows: [] })),
      status: q('status', () => ({ activeRuns: 0, ready: 0, running: 0, inconsistencies: world.inconsistencies, oldestInconsistencyAgeSec: null })),
    },
  };
  if (world.health) source.health = { report: q('health', () => world.health) };
  return source as ReportSource;
}

const progress = async (w: Partial<World>, o: Any = {}): Promise<ProgressDoc> => buildProgress(await collectProgress(fake(w), { at: AT }), { at: AT, ...o });
const away = async (w: Partial<World>, since?: string | null, o: Any = {}): Promise<AwayDoc> => buildAway(await collectAway(fake(w), { at: AT, since: since ?? null }), { at: AT, ...o });

afterEach(() => {
  calls.length = 0;
  vi.unstubAllGlobals();
});

describe('progress: projects', () => {
  it('orders projects by the highest priority of their open tasks; held and done do not count', async () => {
    const doc = await progress({
      projects: [project('pA'), project('pB'), project('pC'), project('pD', { status: 'parked' }), project('pE'), project('pF')],
      tasks: [
        task('a1', { project: 'pA', priority: 300, updatedAt: h(5) }),
        task('a2', { project: 'pA', priority: 100 }),
        task('b1', { project: 'pB', state: 'running', priority: 500 }),
        task('d1', { project: 'pD', priority: 999 }),
        task('e1', { project: 'pE', state: 'held', priority: 900 }),
        task('e2', { project: 'pE', state: 'done', priority: 800 }),
        task('f1', { project: 'pF', priority: 300, updatedAt: h(1) }),
      ],
    });
    expect(doc.projects?.rows.map((p) => p.id)).toEqual(['pB', 'pF', 'pA', 'pC', 'pE']); // tie on 300: the newer task first; no open task: last, by id
    expect(doc.projects?.total).toBe(5);
    const two = await progress({ projects: [project('pA'), project('pB'), project('pC')], tasks: [task('a1', { project: 'pA' })] }, { projects: 2 });
    expect(two.projects?.rows.map((p) => p.id)).toEqual(['pA', 'pB']);
    expect(two.projects?.total).toBe(3);
  });

  it('counts milestones without the dropped ones and finds the current and the next', async () => {
    const doc = await progress({
      projects: [project('p1'), project('p2')],
      milestones: [
        milestone('m1', { order: 1, status: 'done' }),
        milestone('m2', { order: 2, status: 'dropped' }),
        milestone('m3', { order: 3, status: 'active', goal: { title: 'Build it' } }),
        milestone('m4', { order: 4, status: 'pending' }),
        milestone('m5', { order: 5, status: 'pending' }),
      ],
      tasks: [task('t1')],
    });
    const p1 = doc.projects?.rows.find((p) => p.id === 'p1');
    expect(p1?.milestones).toEqual({ done: 1, total: 4 });
    expect(p1?.current).toEqual({ id: 'm3', order: 3, title: 'Build it', status: 'active' });
    expect(p1?.next).toEqual({ id: 'm4', order: 4, title: 'm4', status: 'pending' }); // no goal title: the id
    const p2 = doc.projects?.rows.find((p) => p.id === 'p2');
    expect(p2).toMatchObject({ milestones: { done: 0, total: 0 }, current: null, next: null });
  });

  it('takes candidates from the current milestone, by priority then age, and lists the running tasks', async () => {
    const doc = await progress(
      {
        projects: [project('p1')],
        milestones: [milestone('m1', { order: 1, status: 'done' }), milestone('m2', { order: 2, status: 'active' }), milestone('m3', { order: 3 })],
        tasks: [
          task('c1', { milestone: 'm2', priority: 200, createdAt: h(50) }),
          task('c2', { milestone: 'm2', state: 'backlog', priority: 200, createdAt: h(60) }),
          task('c3', { milestone: 'm2', priority: 500 }),
          task('other-ms', { milestone: 'm3', priority: 900 }),
          task('no-ms', { priority: 900 }),
          task('held-in', { milestone: 'm2', state: 'held', priority: 900 }),
          task('run-1', { state: 'running', priority: 100 }),
          task('run-2', { state: 'running', priority: 700 }),
        ],
      },
      { limit: 10 },
    );
    const p = doc.projects?.rows[0];
    expect(p?.candidates.rows.map((t) => t.id)).toEqual(['c3', 'c2', 'c1']);
    expect(p?.running.rows.map((t) => t.id)).toEqual(['run-2', 'run-1']);
    const noMs = await progress({ projects: [project('p1')], tasks: [task('x', { priority: 1 }), task('y', { priority: 2, milestone: 'zz' })] }, { limit: 10 });
    expect(noMs.projects?.rows[0]?.candidates.rows.map((t) => t.id)).toEqual(['y', 'x']); // no current milestone: the project's tasks
  });

  it('names why a task is blocked: owner, wait or held', async () => {
    const doc = await progress(
      {
        projects: [project('p1')],
        tasks: [
          task('t-own', { state: 'waiting', priority: 400 }),
          task('t-wait', { state: 'waiting', priority: 300 }),
          task('t-held', { state: 'held', priority: 200, heldFrom: 'ready', holdUntil: h(-3) }),
          task('t-done', { state: 'done' }),
          task('t-plain'),
          task('t-resolved', { state: 'waiting', priority: 50 }),
        ],
        asks: [ask('a1', { taskId: 't-own', kind: 'user_action' }), ask('a2', { taskId: 't-done' })],
        waits: [wait('w1', 't-wait', { label: 'nightly build', until: h(-2) }), wait('w2', 't-resolved', { resolvedAt: h(1) })],
      },
      { limit: 10 },
    );
    expect(doc.projects?.rows[0]?.blocked?.rows).toEqual([
      { id: 't-own', title: 'Task t-own', state: 'waiting', priority: 400, why: 'owner', askId: 'a1', askKind: 'user_action' },
      { id: 't-wait', title: 'Task t-wait', state: 'waiting', priority: 300, why: 'wait', label: 'nightly build', until: h(-2), text: 'waiting \u2014 for a signal from external', words: { key: 'waiting \u2014 {what}', vals: { what: { say: { key: 'for a signal from {source}', vals: { source: { say: { key: 'external', vals: {} } } } } } } } },
      // no hold read: the hold is the owner's, with no reason (held-and-waiting.md 5)
      { id: 't-held', title: 'Task t-held', state: 'held', priority: 200, why: 'held', heldFrom: 'ready', holdUntil: h(-3), decider: 'owner', reason: '', text: 'held \u2014 decider: owner \u2014 (no reason)', words: { key: 'held \u2014 decider: {who} \u2014 {reason}', vals: { who: { who: 'owner' }, reason: { say: { key: '(no reason)', vals: {} } } } } },
    ]);
  });

  it('lists recent result, decision and note entries of the last 24 hours, newest first, text cut to 160', async () => {
    const long = 'x'.repeat(300);
    const doc = await progress(
      {
        projects: [project('p1'), project('p2')],
        tasks: [task('t1'), task('t2', { project: 'p2' }), task('t3', { state: 'done' })],
        thread: [
          th(1, 't1', h(30), 'worker:1', 'result', 'too old'),
          th(2, 't1', h(5), 'worker:1', 'note', 'first'),
          th(3, 't3', h(2), 'worker:1', 'result', long),
          th(4, 't1', h(1), 'user', 'comment', 'a comment is not shown'),
          th(5, 't1', h(1), 'system', 'system', 'neither is a system line'),
          th(6, 't2', h(1), 'worker:2', 'decision', 'other project'),
          th(7, 't1', h(3), 'coordinator:c', 'decision', 'chose B'),
        ],
      },
      { limit: 10 },
    );
    const rows = doc.projects?.rows.find((p) => p.id === 'p1')?.recent?.rows ?? [];
    expect(rows.map((e) => e.text.slice(0, 8))).toEqual(['xxxxxxxx', 'chose B', 'first']);
    expect(rows[0]?.text.length).toBe(160);
    expect(rows[0]).toMatchObject({ taskId: 't3', title: 'Task t3', kind: 'result' });
  });
});

describe('owner turn', () => {
  const world = (): Partial<World> => ({
    projects: [project('p1')],
    milestones: [milestone('m1', { goal: { title: 'Ship v1' } })],
    tasks: [task('t1', { priority: 100 }), task('t2', { priority: 900 }), task('t3', { priority: 500, milestone: 'm1' }), task('t4', { priority: 700, milestone: 'm1' })],
    asks: [
      ask('a1', { taskId: 't1', kind: 'direction', createdAt: h(40) }),
      ask('a6', { taskId: 't1', kind: 'decision', createdAt: h(60) }),
      ask('a2', { taskId: 't2', kind: 'decision' }),
      ask('a3', { taskId: null, kind: 'spec_gap', ownerKind: 'milestone', ownerId: 'm1', createdAt: h(10) }),
      ask('a4', { taskId: 't1', kind: 'user_action' }),
      ask('a5', { taskId: 't3', kind: 'result_review', decision: 'accept-result' }),
      ask('gone', { taskId: 't1', status: 'answered' }),
    ],
    submits: [
      { ref: 'CL1', taskId: 't1', artifactId: 'x1', description: 'low', checks: {}, by: 'w', registeredAt: h(9) },
      { ref: 'CL2', taskId: 't2', artifactId: 'x2', description: 'high', checks: {}, by: 'w', registeredAt: h(8) },
    ],
  });

  it('groups by category and orders by task priority, a milestone question by its best task, then oldest first', async () => {
    const doc = await progress(world(), { limit: 10 });
    expect(doc.owner.decide?.rows.map((r) => r.askId)).toEqual(['a2', 'a3', 'a6', 'a1']);
    expect(doc.owner.decide?.rows[1]).toMatchObject({ title: 'Ship v1', taskId: null, kind: 'spec_gap' });
    expect(doc.owner.act?.rows.map((r) => r.askId)).toEqual(['a4']);
    expect(doc.owner.review?.rows.map((r) => r.askId)).toEqual(['a5']);
    // the ledger's own change lists show even when no workspace could list change lists
    expect(doc.owner.submit?.rows.map((r) => r.change)).toEqual(['CL2', 'CL1']);
    expect(doc.owner.submit?.rows[0]).toEqual({ change: 'CL2', description: 'high', link: 'http://x/CL2', taskId: 't2' });
  });

  it('keeps the full size of a cut list and says "and N more" in the text', async () => {
    const doc = await progress(world(), { limit: 1 });
    expect(doc.owner.decide).toMatchObject({ total: 4 });
    expect(doc.owner.decide?.rows).toHaveLength(1);
    const text = renderProgress(doc).join('\n');
    expect(text).toContain('and 3 more');
    expect(text).toContain('questions waiting for the owner');
    expect(text).toContain('results waiting for the owner');
  });
});

describe('machines', () => {
  const world = (): Partial<World> => ({
    tasks: [task('t1', { title: 'Bake the level' })],
    resources: [
      resource('ue.a'),
      resource('ue.b', { observedAt: null, present: null, available: null }),
      resource('pc1.gpu', { machine: 'rack1', kind: 'gpu' }),
      resource('solo'),
    ],
    leases: [
      lease('l1', 'ue.a', 'granted', { taskId: 't1', grantedAt: h(5), expiresAt: h(1) }),
      lease('l2', 'pc1.gpu', 'granted', { grantedAt: h(2), expiresAt: h(-2) }),
      lease('l3', 'ue.a', 'requested', { requestedAt: h(1), blockedReason: 'busy' }),
      lease('l4', 'ue.a', 'requested', { requestedAt: h(4), etaMin: 30 }),
      lease('l5', 'ue.a', 'released'),
    ],
  });

  it('groups by machine, then by the id prefix; marks overdue leases; queues oldest first', async () => {
    const doc = await progress(world());
    expect(doc.machines?.map((m) => m.id)).toEqual(['rack1', 'solo', 'ue']);
    const ue = doc.machines?.find((m) => m.id === 'ue');
    expect(ue?.resources.rows.map((r) => r.id)).toEqual(['ue.a', 'ue.b']);
    expect(ue?.held.rows).toEqual([{ leaseId: 'l1', resourceId: 'ue.a', holder: 'run:1', taskId: 't1', title: 'Bake the level', grantedAt: h(5), expiresAt: h(1), dueAt: h(1), overdue: true, liveness: null, worker: null, orphaned: false }]);
    expect(ue?.queued.rows.map((q) => q.leaseId)).toEqual(['l4', 'l3']);
    expect(ue?.queued.rows[0]).toMatchObject({ etaMin: 30, blockedReason: null });
    expect(doc.machines?.find((m) => m.id === 'rack1')?.held.rows[0]?.overdue).toBe(false);
  });

  it('a resource with a granted lease is shown as held by its holder, never as free (the probe and the lease are two facts)', async () => {
    const doc = await progress(world());
    const ue = doc.machines?.find((m) => m.id === 'ue');
    expect(ue?.resources.rows.find((r) => r.id === 'ue.a')).toMatchObject({ available: true, heldBy: ['run:1'] });
    expect(ue?.resources.rows.find((r) => r.id === 'ue.b')?.heldBy).toEqual([]);
    const lines = machineLines(doc.machines);
    expect(lines).toContain('    ue.a (editor): held by run:1');
    expect(lines).toContain('    ue.b (editor): not observed');
    // a lease on a parent path covers the children, and a lease on a child shows on the parent (the grant module's overlap rule)
    const nested = await progress({ resources: [resource('rackpc'), resource('rackpc.acme.editor'), resource('rackpc.acme.binaries'), resource('rackpc2.x')], leases: [lease('p1', 'rackpc', 'granted', { holder: 'sess-p' }), lease('c1', 'rackpc.acme.editor', 'granted', { holder: 'sess-c' })] });
    const heldBy = Object.fromEntries((nested.machines ?? []).flatMap((m) => m.resources.rows.map((r) => [r.id, [...r.heldBy].sort()])));
    expect(heldBy).toEqual({ rackpc: ['sess-c', 'sess-p'], 'rackpc.acme.editor': ['sess-c', 'sess-p'], 'rackpc.acme.binaries': ['sess-p'], 'rackpc2.x': [] });
    const busy = await progress({ resources: [resource('m.a', { available: false, busyReason: 'user' })], leases: [lease('x1', 'm.a', 'granted', { holder: 'sess-1' })] });
    expect(machineLines(busy.machines)).toContain('    m.a (editor): held by sess-1 (busy: user)');
  });

  it('the measured disks of the health report are shown per machine and drive; a machine with no value says "not measured"; a disk-only machine appears', async () => {
    const disk = (drive: string, gib: number | null, level: string, o: Any = {}): Any => signal(`machine.disk_free_gib:ue:${drive}`, level, { module: 'machines', value: gib, unit: 'GiB', thresholds: { yellow: 100, red: 80, direction: 'below' }, sampledAt: h(0.1), ...o });
    const health = { overall: { level: 'yellow', score: 50 }, computedAt: AT, modules: { machines: { level: 'yellow', score: 50, signals: [disk('D', 90, 'yellow'), disk('E', null, 'unknown', { unavailable: true, note: 'ue E: the last sample is older than 30 minutes' }), signal('machine.disk_free_gib:buildmachine:C', 'green', { module: 'machines', value: 200, unit: 'GiB', sampledAt: h(0.1) })] } } };
    const doc = await progress({ ...world(), health });
    const ue = doc.machines?.find((m) => m.id === 'ue');
    expect(ue?.disks).toEqual([{ drive: 'D', freeGiB: 90, level: 'yellow', sampledAt: h(0.1), note: null }, { drive: 'E', freeGiB: null, level: 'unknown', sampledAt: h(0.1), note: 'ue E: the last sample is older than 30 minutes' }]);
    expect(doc.machines?.find((m) => m.id === 'buildmachine')).toMatchObject({ disks: [{ drive: 'C', freeGiB: 200, level: 'green' }], resources: { total: 0 } });
    expect(doc.machines?.find((m) => m.id === 'solo')?.disks).toBeUndefined();
    const lines = machineLines(doc.machines);
    expect(lines[0]).toBe('Machines (memory: not measured)');
    expect(lines).toContain(`    disk D: 90 GiB free (yellow, sampled ${h(0.1)})`);
    expect(lines.some((l) => l.startsWith('    disk E: unknown (unknown, sampled') && l.includes('older than 30 minutes'))).toBe(true);
    expect(lines).toContain(`    disk C: 200 GiB free (green, sampled ${h(0.1)})`);
    expect(lines.filter((l) => l === '    disk: not measured').length).toBe((doc.machines?.length ?? 0) - 2);
    // the away report shows the same disks from the one health report it already reads
    const gone = await away({ ...world(), health });
    expect(gone.machines?.find((m) => m.id === 'ue')?.disks?.[0]).toMatchObject({ drive: 'D', freeGiB: 90 });
    // kim machines (no server) passes the signals itself: the same lines
    expect(machineLinesOf([], AT, health.modules.machines.signals as never)).toContain(`    disk C: 200 GiB free (green, sampled ${h(0.1)})`);
  });

  it('a health report that cannot be read leaves the disks "not measured" with a note, and the report stays complete', async () => {
    const doc = await progress({ ...world(), health: { overall: { level: 'green', score: 100 }, computedAt: AT, modules: {} }, fail: ['health'] });
    expect(doc.partial).toBe(false);
    expect(doc.warnings.some((w) => w.source === 'health' && w.message.includes('could not be read'))).toBe(true);
    expect(doc.machines?.every((m) => m.disks === undefined)).toBe(true);
  });

  it('an observed resource with no answer on availability is unknown, not busy', async () => {
    const doc = await progress({ resources: [resource('m.a', { available: null })] });
    expect(renderProgress(doc).join('\n')).toContain('m.a (editor): unknown');
  });

  it('never shows an unobserved resource as idle', async () => {
    const doc = await progress(world());
    const row = doc.machines?.find((m) => m.id === 'ue')?.resources.rows.find((r) => r.id === 'ue.b');
    expect(row).toMatchObject({ observedAt: null, present: null, available: null });
    expect(renderProgress(doc).join('\n')).toContain('ue.b (editor): not observed');
  });
});

describe('away: the window', () => {
  it('--since is the window start and the owner input is not looked up', async () => {
    const doc = await away({ inbox: [{ id: 'i', at: h(2), by: 'user', status: 'new' }] }, h(24));
    expect(doc.since).toEqual({ at: h(24), basis: 'option' });
    expect(calls).not.toContain('inbox');
    expect(calls).not.toContain('asksAnswered');
  });

  it('the last input is the newest entry by user only; sessions and agents are not the owner', async () => {
    const doc = await away({
      inbox: [
        { id: 'i1', at: h(30), by: 'user', status: 'created' },
        { id: 'i2', at: h(5), by: 'declared:alice', status: 'created' },
        { id: 'i3', at: h(4), by: 'unknown', status: 'created' },
      ],
      tasks: [task('t1')],
      thread: [th(1, 't1', h(20), 'user', 'comment'), th(2, 't1', h(2), 'session:s1', 'comment'), th(3, 't1', h(1), 'coordinator:c', 'comment'), th(4, 't1', h(6), 'worker:w', 'comment')],
      asks: [ask('a1', { status: 'answered', answeredBy: 'user', answeredAt: h(10) }), ask('a2', { status: 'answered', answeredBy: 'worker:w', answeredAt: h(0.5) })],
    });
    expect(doc.since).toEqual({ at: h(10), basis: 'last-input' });
    expect(doc.partial).toBe(false);
  });

  it('an owner entry older than 7 days does not count: fallback, 24 hours, with a warning that is not partial', async () => {
    const doc = await away({ inbox: [{ id: 'i1', at: h(24 * 8), by: 'user', status: 'created' }] });
    expect(doc.since).toEqual({ at: h(24), basis: 'fallback' });
    expect(doc.warnings.some((w) => w.source === 'since' && /could not be found/.test(w.message))).toBe(true);
    expect(doc.partial).toBe(false);
  });

  it('a full inbox page may hide the newest entries: that is a failed lookup, not a quiet fallback', async () => {
    const inbox = Array.from({ length: 1000 }, (_, i) => ({ id: `i${i}`, at: h(24 * 20), by: 'user', status: 'created' }));
    const doc = await away({ inbox });
    expect(doc.partial).toBe(true);
    expect(doc.warnings.some((w) => w.source === 'ledger.inbox')).toBe(true);
  });
});

describe('parseReportSince', () => {
  const now = new Date(2029, 5, 10, 12, 0, 0, 0); // local time
  const local = (d: number, hh: number, mm = 0): string => new Date(2029, 5, d, hh, mm).toISOString();

  it('a time of day is the most recent past such local time', () => {
    expect(parseReportSince('7', now)).toBe(local(10, 7));
    expect(parseReportSince('07:30', now)).toBe(local(10, 7, 30));
    expect(parseReportSince('13', now)).toBe(local(9, 13)); // not yet today: yesterday
    expect(parseReportSince('12:00', now)).toBe(local(10, 12)); // now itself is not in the future
    expect(parseReportSince('12:01', now)).toBe(local(9, 12, 1));
  });

  it('accepts an ISO time with a zone and a date; refuses the rest and the future', () => {
    expect(parseReportSince('2029-06-10T00:00:00Z', now)).toBe('2029-06-10T00:00:00.000Z');
    expect(parseReportSince('2029-06-09', now)).toBe(local(9, 0));
    for (const bad of ['24', '7:61', '2029-02-30', 'yesterday', '2029-06-10T10:00:00', '']) expect(parseReportSince(bad, now)).toEqual({ error: expect.stringContaining('--since') });
    expect(parseReportSince('2029-06-11T00:00:00Z', now)).toEqual({ error: '--since is in the future' });
  });
});

describe('away: sections', () => {
  const SINCE = h(24);

  it('done: the last transition to done is in the window, with its rule, actor and newest result', async () => {
    const doc = await away(
      {
        tasks: [
          task('d1', { state: 'done', updatedAt: h(3) }),
          task('d2', { state: 'done', updatedAt: h(30) }),
          task('d3', { state: 'done', updatedAt: h(2) }),
          task('d4', { state: 'ready', updatedAt: h(9) }),
          task('d5', { state: 'done', updatedAt: h(2) }),
        ],
        transitions: {
          d1: [tr('d1', 1, 'ready', h(90)), tr('d1', 2, 'done', h(3), { rule: 'V4', actor: 'worker:1' })],
          d2: [tr('d2', 3, 'done', h(30))],
          d3: [tr('d3', 4, 'done', h(40)), tr('d3', 5, 'ready', h(35)), tr('d3', 6, 'done', h(2), { rule: 'V9', actor: 'user' })],
          d4: [tr('d4', 7, 'done', h(10)), tr('d4', 8, 'ready', h(9))],
          d5: [tr('d5', 9, 'done', h(40)), tr('d5', 10, 'ready', h(35)), tr('d5', 11, 'done', h(30))], // done again, but before the window
        },
        thread: [th(1, 'd1', h(20), 'worker:1', 'result', 'older result'), th(2, 'd1', h(3), 'worker:1', 'result', 'final result'), th(3, 'd1', h(2), 'worker:1', 'note', 'a note')],
      },
      SINCE,
    );
    expect(doc.done?.rows.map((r) => r.id)).toEqual(['d3', 'd1']); // newest first
    expect(doc.done?.rows[1]).toMatchObject({ doneAt: h(3), rule: 'V4', actor: 'worker:1', result: { text: 'final result', kind: 'result' } });
    expect(doc.done?.rows[0]).toMatchObject({ rule: 'V9', actor: 'user', result: null });
  });

  it('decisions are the decision entries of the window that the owner did not write', async () => {
    const doc = await away(
      {
        tasks: [task('t1', { title: 'Pick a store' })],
        thread: [
          th(1, 't1', h(30), 'coordinator:c', 'decision', 'before the window'),
          th(2, 't1', h(5), 'coordinator:c', 'decision', 'use sqlite'),
          th(3, 't1', h(4), 'user', 'decision', 'the owner decided this'),
          th(4, 't1', h(3), 'worker:w', 'note', 'not a decision'),
        ],
      },
      SINCE,
    );
    expect(doc.decisions?.rows).toEqual([{ taskId: 't1', title: 'Pick a store', at: h(5), by: 'coordinator:c', kind: 'decision', text: 'use sqlite' }]);
  });

  it('stalled: no run, two hours of silence, held in the window, dispatcher inconsistencies', async () => {
    const doc = await away(
      {
        tasks: [
          task('s-silent', { state: 'running', runId: 'r1', priority: 10 }),
          task('s-live', { state: 'running', runId: 'r2' }),
          task('s-transition', { state: 'running', runId: 'r3' }),
          task('s-norun', { state: 'running', runId: null, priority: 5 }),
          task('s-held', { state: 'held', heldFrom: 'ready', heldAt: h(6), priority: 1 }),
          task('s-oldheld', { state: 'held', heldFrom: 'ready', heldAt: h(48) }),
        ],
        transitions: {
          's-silent': [tr('s-silent', 1, 'running', h(4), { event: 'run-start' })],
          's-live': [tr('s-live', 2, 'running', h(5), { event: 'run-start' })],
          's-transition': [tr('s-transition', 3, 'running', h(0.5), { event: 'run-start' })],
        },
        thread: [th(1, 's-silent', h(3), 'worker:1', 'note'), th(2, 's-live', h(1), 'worker:1', 'note'), th(3, 's-transition', h(9), 'worker:1', 'note'), th(4, 's-held', h(6), 'system', 'system', 'Held after three failed runs')],
        inconsistencies: [{ row: 'run-without-task', taskId: null, runId: 'r9', ageSec: 900, assignmentId: 'as1' }],
      },
      SINCE,
    );
    expect(doc.stalled?.rows).toEqual([
      { id: 's-norun', title: 'Task s-norun', state: 'running', priority: 5, reason: 'no-run' },
      { id: 's-silent', title: 'Task s-silent', state: 'running', priority: 10, reason: 'silent', silentMin: 180 },
      { id: 's-held', title: 'Task s-held', state: 'held', priority: 1, reason: 'held', heldAt: h(6), heldFrom: 'ready', note: 'Held after three failed runs' },
      { reason: 'inconsistency', taskId: null, title: null, row: 'run-without-task', runId: 'r9', ageSec: 900, assignmentId: 'as1' },
    ]);
    // what is not stalled runs
    expect(doc.running?.rows.map((r) => r.id).sort()).toEqual(['s-live', 's-transition']);
  });

  it('running: startedAt is the newest run-start and startedInWindow says whether it is in the window', async () => {
    const doc = await away(
      {
        tasks: [task('r1', { state: 'running', runId: 'x', priority: 9 }), task('r2', { state: 'running', runId: 'y', priority: 1 })],
        transitions: { r1: [tr('r1', 1, 'running', h(60), { event: 'run-start' }), tr('r1', 2, 'ready', h(50)), tr('r1', 3, 'running', h(1), { event: 'run-start' })], r2: [tr('r2', 4, 'running', h(40), { event: 'run-start' })] },
        thread: [th(1, 'r2', h(1), 'worker:1', 'note')],
      },
      SINCE,
    );
    expect(doc.running?.rows).toEqual([
      { id: 'r1', title: 'Task r1', state: 'running', priority: 9, startedAt: h(1), startedInWindow: true },
      { id: 'r2', title: 'Task r2', state: 'running', priority: 1, startedAt: h(40), startedInWindow: false },
    ]);
  });

  it('waiting lists open waits only', async () => {
    const doc = await away({ tasks: [task('w1', { state: 'waiting' })], waits: [wait('x1', 'w1', { label: 'build', until: h(-2) }), wait('x2', 'w1', { resolvedAt: h(1) })] }, SINCE);
    expect(doc.waiting?.rows).toEqual([{ id: 'w1', title: 'Task w1', state: 'waiting', priority: 100, waits: [{ kind: 'external', label: 'build', until: h(-2), escalateAfter: h(-9) }] }]);
  });

  it('a task is in one section only: owner, stalled, done, running, waiting', async () => {
    const doc = await away(
      {
        tasks: [
          task('x1', { state: 'running', runId: null }), // owner (open question) beats stalled
          task('x2', { state: 'running', runId: null }), // stalled beats running
          task('x3', { state: 'done', updatedAt: h(2) }), // owner (change list) beats done
          task('x4', { state: 'running', runId: 'r' }),
          task('x5', { state: 'waiting' }), // owner beats waiting
          task('x6', { state: 'waiting' }),
          task('x7', { state: 'done', updatedAt: h(2) }),
        ],
        asks: [ask('q1', { taskId: 'x1' }), ask('q5', { taskId: 'x5', kind: 'user_action' })],
        submits: [{ ref: 'CL9', taskId: 'x3', artifactId: 'a', description: 'd', checks: {}, by: 'w', registeredAt: h(1) }],
        waits: [wait('w5', 'x5'), wait('w6', 'x6')],
        transitions: { x3: [tr('x3', 1, 'done', h(2))], x7: [tr('x7', 2, 'done', h(2))], x4: [tr('x4', 3, 'running', h(1), { event: 'run-start' })] },
        thread: [th(1, 'x4', h(1), 'worker:1', 'note')],
      },
      SINCE,
    );
    const ids = (rows: Array<{ id: string }> | undefined) => (rows ?? []).map((r) => r.id);
    expect(doc.owner.decide?.rows.map((r) => r.taskId)).toEqual(['x1']);
    expect(doc.owner.submit?.rows.map((r) => r.taskId)).toEqual(['x3']);
    expect(ids(doc.stalled?.rows as never)).toEqual(['x2']);
    expect(ids(doc.done?.rows)).toEqual(['x7']);
    expect(ids(doc.running?.rows)).toEqual(['x4']);
    expect(ids(doc.waiting?.rows)).toEqual(['x6']);
    expect(doc.done?.total).toBe(1);
  });

  it('marks the owner rows that arrived in the window as new', async () => {
    const doc = await away({ tasks: [task('t1')], asks: [ask('old', { createdAt: h(40) }), ask('fresh', { createdAt: h(3) })] }, SINCE);
    expect(doc.owner.decide?.rows.map((r) => [r.askId, r.new])).toEqual([['old', false], ['fresh', true]]);
  });
});

describe('away: paging and full pages', () => {
  it('the thread is paged: an owner input and a decision on the second page count', async () => {
    const thread: Any[] = [];
    for (let i = 1; i <= 1199; i++) thread.push(th(i, 't1', h(5), 'worker:w', 'note'));
    thread.push(th(1100, 't1', h(1), 'user', 'comment')); // replaces a filler entry on page 2
    thread.splice(1099, 1);
    thread.push(th(1150, 't1', h(0.5), 'coordinator:c', 'decision', 'chose B'));
    thread.splice(1149, 1);
    const doc = await away({ tasks: [task('t1')], thread });
    expect(calls.filter((c) => c === 'threadSince').length).toBeGreaterThanOrEqual(2);
    expect(doc.since).toEqual({ at: h(1), basis: 'last-input' });
    expect(doc.decisions?.rows.map((r) => r.text)).toEqual(['chose B']);
    const withOption = await away({ tasks: [task('t1')], thread }, h(2));
    expect(withOption.decisions?.rows.map((r) => r.text)).toEqual(['chose B']);
  });

  const many = (n: number, f: (i: number) => Any): Any[] => Array.from({ length: n }, (_, i) => f(i));

  it('1000 ready tasks: partial, source ledger.tasks', async () => {
    const doc = await progress({ tasks: many(1000, (i) => task(`r${i}`)) });
    expect(doc.partial).toBe(true);
    expect(doc.warnings.map((w) => w.source)).toEqual(['ledger.tasks']);
  });

  it('1000 done tasks: partial only when the oldest one read is inside the window', async () => {
    const inside = await away({ tasks: many(1000, (i) => task(`d${i}`, { state: 'done', updatedAt: h(2) })) }, h(24));
    expect(inside.partial).toBe(true);
    expect(inside.warnings.some((w) => w.source === 'ledger.tasks')).toBe(true);
    const outside = await away({ tasks: many(1000, (i) => task(`d${i}`, { state: 'done', updatedAt: h(48) })) }, h(24));
    expect(outside.partial).toBe(false);
  });

  it('1000 answered questions: partial, source ledger.asks', async () => {
    const doc = await away({ asks: many(1000, (i) => ask(`a${i}`, { status: 'answered', answeredBy: 'worker:w', answeredAt: h(30) })) });
    expect(doc.partial).toBe(true);
    expect(doc.warnings.some((w) => w.source === 'ledger.asks')).toBe(true);
  });

  it('a full page of open waits, open questions or change lists is a failed source', async () => {
    const waits = await progress({ waits: many(1000, (i) => wait(`w${i}`, 't1')) });
    expect(waits.warnings.map((w) => w.source)).toEqual(['ledger.waits']);
    const asks = await progress({ asks: many(1000, (i) => ask(`a${i}`)) });
    expect(asks.warnings.map((w) => w.source)).toEqual(['ledger.asks', 'ledger.todo']); // the owner items are the same rows, cut at the same size
    expect('decide' in asks.owner).toBe(false);
    const submits = await progress({ submits: many(500, (i) => ({ ref: `CL${i}`, taskId: 't1', artifactId: 'a', description: 'd', checks: {}, by: 'w', registeredAt: h(1) })) });
    expect(submits.warnings.map((w) => w.source)).toEqual(['ledger.submit']);
    expect(submits.partial).toBe(true);
  });

  it('the owner lists do not need the milestones: a milestone question shows its owner id with priority 0', async () => {
    const doc = await progress({
      tasks: [task('t1', { priority: 50 })],
      asks: [ask('qm', { taskId: null, ownerKind: 'milestone', ownerId: 'm1', createdAt: h(1) }), ask('qt', { taskId: 't1', createdAt: h(2) })],
      fail: ['projects'],
    });
    expect(doc.partial).toBe(true);
    expect(doc.owner.decide?.rows.map((r) => [r.askId, r.title])).toEqual([['qt', 'Task t1'], ['qm', 'm1']]);
  });

  it('a dispatcher inconsistency of a task that already has a stalled row is not listed again', async () => {
    const doc = await away(
      { tasks: [task('s1', { state: 'running', runId: null })], inconsistencies: [{ row: 'x', taskId: 's1', runId: null, ageSec: 5, assignmentId: null }, { row: 'y', taskId: null, runId: 'r', ageSec: 5, assignmentId: 'as' }] },
      h(24),
    );
    expect(doc.stalled?.rows.map((r) => r.reason)).toEqual(['no-run', 'inconsistency']);
  });
});

describe('away: problems', () => {
  const report = {
    overall: { level: 'yellow', score: 70 },
    modules: {
      ledger: { level: 'red', score: 40, signals: [signal('ledger.a', 'green'), signal('ledger.b', 'yellow', { reasons: [{ taskId: 't1' }] }), signal('ledger.c', 'red')] },
      dispatcher: { level: 'unknown', score: null, signals: [signal('d.x', 'unknown'), signal('d.y', 'yellow')] },
    },
    computedAt: AT,
  };

  it('without a server the section is null and a warning says so, which does not make the report partial', async () => {
    const doc = await away({}, h(24));
    expect(doc.problems).toBeNull();
    expect('problems' in doc).toBe(true);
    expect(doc.warnings.some((w) => w.source === 'health')).toBe(true);
    expect(doc.partial).toBe(false);
    expect(reportExitCode(doc)).toBe(0);
  });

  it('with a server, lists the yellow and red signals, red first, with their reasons', async () => {
    const doc = await away({ health: report }, h(24));
    expect(doc.problems?.rows.map((p) => [p.id, p.level])).toEqual([['ledger.c', 'red'], ['d.y', 'yellow'], ['ledger.b', 'yellow']]);
    expect(doc.problems?.rows[2]?.reasons).toEqual([{ taskId: 't1' }]);
    expect(doc.partial).toBe(false);
  });

  it('a health report that fails to read is a failed source, not an empty list', async () => {
    const doc = await away({ health: report, fail: ['health'] }, h(24));
    expect(doc.partial).toBe(true);
    expect('problems' in doc).toBe(false);
  });
});

describe('a failing source', () => {
  it('progress: the list it would fill is absent, the warning names the source, the exit code is 2', async () => {
    const world: Partial<World> = { projects: [project('p1')], tasks: [task('t1')], asks: [ask('a1')], submits: [], resources: [resource('m.a')] };
    const ok = await progress(world);
    expect(ok.partial).toBe(false);
    expect(reportExitCode(ok)).toBe(0);

    const noAsks = await progress({ ...world, fail: ['todo'] });
    expect(noAsks.partial).toBe(true);
    expect(reportExitCode(noAsks)).toBe(2);
    expect(noAsks.warnings).toEqual([{ source: 'ledger.todo', message: 'todo is down' }]);
    expect('decide' in noAsks.owner).toBe(false);
    expect(noAsks.owner.submit).toEqual({ total: 0, rows: [] }); // the change lists are their own source and were read

    const asksDown = await progress({ ...world, fail: ['asks'] });
    expect(asksDown.warnings).toEqual([{ source: 'ledger.asks', message: 'asks is down' }]);
    expect(asksDown.projects?.rows[0] && 'blocked' in asksDown.projects.rows[0]).toBe(false);
    expect(asksDown.owner.decide?.total).toBe(1); // the owner lists do not depend on it

    const noLeases = await progress({ ...world, fail: ['machines'] });
    expect(noLeases.partial).toBe(true);
    expect('machines' in noLeases).toBe(false);

    const noThread = await progress({ ...world, fail: ['threadSince'] });
    expect(noThread.partial).toBe(true);
    expect(noThread.projects?.rows[0] && 'recent' in noThread.projects.rows[0]).toBe(false);

    const noTasks = await progress({ ...world, fail: ['find'] });
    expect(noTasks.partial).toBe(true);
    expect('projects' in noTasks).toBe(false);
    expect('decide' in noTasks.owner).toBe(true); // the owner lists come from ledger.todo, not from the task list
    expect(JSON.parse(JSON.stringify(noTasks))).not.toHaveProperty('projects');
  });

  it('away: the sections that need it are absent', async () => {
    const world: Partial<World> = { tasks: [task('t1', { state: 'running', runId: 'r' })], waits: [], transitions: { t1: [tr('t1', 1, 'running', h(1), { event: 'run-start' })] } };
    const noDispatcher = await away({ ...world, fail: ['status'] }, h(24));
    expect(noDispatcher.partial).toBe(true);
    expect('stalled' in noDispatcher).toBe(false);
    expect(noDispatcher.running?.total).toBe(1);

    const noHistory = await away({ ...world, fail: ['transitions'] }, h(24));
    expect(noHistory.partial).toBe(true);
    expect(noHistory.warnings[0]?.source).toBe('ledger.history');
    for (const k of ['running', 'stalled', 'done']) expect(k in noHistory).toBe(false);

    const noThread = await away({ ...world, fail: ['threadSince'] }, h(24));
    expect('decisions' in noThread).toBe(false);
    expect(noThread.partial).toBe(true);

    const noWaits = await away({ ...world, fail: ['waits'] }, h(24));
    expect('waiting' in noWaits).toBe(false);
  });
});

describe('sources', () => {
  it('sourceFromBackend carries only the read queries, and the health when given', () => {
    const b = { ledger: {}, sessions: {}, resources: {}, dispatcher: {} } as never;
    expect(Object.keys(sourceFromBackend(b)).sort()).toEqual(['dispatcher', 'ledger', 'resources', 'sessions']);
    const health = { report: async () => ({}) } as never;
    expect(sourceFromBackend(b, health).health).toBe(health);
  });

  it('sourceFromHttp posts to /api/<module>/v<major>/<op> with the bearer token and reads {res}', async () => {
    const seen: Array<{ url: string; auth: string | null; body: unknown }> = [];
    vi.stubGlobal('fetch', async (url: URL, init: RequestInit) => {
      seen.push({ url: String(url), auth: new Headers(init.headers).get('authorization'), body: JSON.parse(String(init.body)) });
      return { ok: true, status: 200, json: async () => ({ ok: true, res: [{ id: 'p1' }] }) };
    });
    const src = sourceFromHttp('http://127.0.0.1:9', 'tok');
    expect(await src.ledger.projects({})).toEqual([{ id: 'p1' }]);
    const major = Number.parseInt(ledgerContract.version.split('.')[0] ?? '', 10);
    expect(seen).toEqual([{ url: `http://127.0.0.1:9/api/ledger/v${major}/projects`, auth: 'Bearer tok', body: {} }]);
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 403, json: async () => ({ ok: false, error: { message: 'no access' } }) }));
    await expect(src.ledger.projects({})).rejects.toThrow('no access');
    // a non-2xx answer fails even when the body looks like a result
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 500, json: async () => ({ res: [] }) }));
    await expect(src.ledger.projects({})).rejects.toThrow('HTTP 500');
  });

  it('every module is called with the major of its own contract', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: URL) => {
      urls.push(url.pathname);
      return { ok: true, status: 200, json: async () => ({ ok: true, res: [] }) };
    });
    const src = sourceFromHttp('http://127.0.0.1:9', 'tok');
    await src.resources.machines({});
    await src.dispatcher.status({});
    await src.health?.report({});
    const major = (c: { version: string }): number => Number.parseInt(c.version.split('.')[0] ?? '', 10);
    expect(urls).toEqual([`/api/resources/v${major(resourcesContract)}/machines`, `/api/dispatcher/v${major(dispatcherContract)}/status`, `/api/health/v${major(healthContract)}/report`]);
  });
});

describe('text and --json', () => {
  it('the text is a rendering of the document: warnings first when partial, "not read" for an absent list', async () => {
    const doc = await progress({ projects: [project('p1')], tasks: [task('t1')], fail: ['todo'] });
    const text = renderProgress(doc).join('\n');
    expect(text).toContain('PARTIAL');
    expect(text).toContain('warning: ledger.todo: todo is down');
    expect(text).toContain('questions waiting for the owner: not read');
    const a = renderAway(await away({}, h(24))).join('\n');
    expect(a).toContain('Window starts');
    expect(a).toContain('not available without a server');
  });

  const backendFor = (w: Partial<World>, mode: 'local' | 'server' = 'local') => {
    const src = fake(w) as Any;
    return { mode, home: 'unused', ledger: src.ledger, sessions: src.sessions, resources: src.resources, dispatcher: src.dispatcher, flushOutbox: async () => ({ sent: 0, refused: [], warnings: [] }), close: async () => undefined };
  };
  const run = async (argv: string[], w: Partial<World>): Promise<{ lines: string[]; code: number | undefined; opened: Any }> => {
    const saved = process.exitCode;
    process.exitCode = undefined;
    const lines: string[] = [];
    const opened: Any = {};
    try {
      await main(argv, { out: (l) => lines.push(l), err: (l) => lines.push(l) }, {
        packCommands: noPackCommands,
        openBackend: async (o?: Any) => {
          Object.assign(opened, o);
          return { ok: true, backend: backendFor(w) } as never;
        },
      });
      return { lines, code: process.exitCode as number | undefined, opened };
    } finally {
      process.exitCode = saved;
    }
  };

  it('kim report progress --json prints one document with the schema, opens read-only, exit 0 when complete', async () => {
    const r = await run(['report', 'progress', '--json', '--limit', '1'], { projects: [project('p1')], tasks: [task('t1')] });
    expect(r.lines).toHaveLength(1);
    expect(JSON.parse(r.lines[0] as string)).toMatchObject({ schema: 'kim.report.progress/2', partial: false, projects: { total: 1 } });
    expect(r.opened.readOnly).toBe(true);
    expect(r.code ?? 0).toBe(0);
  });

  it('kim report away --since 07:30 --json parses the time of day; a partial report exits 2 and still prints', async () => {
    const r = await run(['report', 'away', '--since', '07:30', '--json'], { fail: ['status'] });
    const doc = JSON.parse(r.lines[0] as string);
    expect(doc).toMatchObject({ schema: 'kim.report.away/1', partial: true, since: { basis: 'option' } });
    expect(new Date(doc.since.at).getMinutes()).toBe(30);
    expect(r.code).toBe(2);
  });

  it('--http: a refused connection or a 401 prints only the error and exits 1, and the token is never printed', async () => {
    const TOKEN = 'secret-token-123';
    const saved = process.env.KIM_HTTP_TOKEN;
    process.env.KIM_HTTP_TOKEN = TOKEN;
    try {
      for (const f of [
        async () => {
          throw new Error('connect ECONNREFUSED 127.0.0.1:9');
        },
        async () => ({ ok: false, status: 401, json: async () => ({ ok: false, error: { message: 'unauthorized' } }) }),
      ]) {
        vi.stubGlobal('fetch', f);
        const r = await run(['report', 'progress', '--http', 'http://127.0.0.1:9'], {});
        expect(r.lines).toHaveLength(1);
        expect(r.lines[0]).toMatch(/^error: /);
        expect(r.lines.join('\n')).not.toContain(TOKEN);
        expect(r.code).toBe(1);
      }
    } finally {
      if (saved === undefined) delete process.env.KIM_HTTP_TOKEN;
      else process.env.KIM_HTTP_TOKEN = saved;
    }
  });

  it('a bad option prints only the error and exits 1', async () => {
    const r = await run(['report', 'away', '--since', 'someday'], {});
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(/^error: --since/);
    expect(r.code).toBe(1);
    const l = await run(['report', 'progress', '--limit', '0'], {});
    expect(l.code).toBe(1);
  });
});

describe('progress: the five questions', () => {
  const run = (over: Any = {}): Any => ({ id: 'run1', taskId: 't1', kind: 'work', status: 'running', claimedBy: null, workerKind: null, workerId: null, due: null, machine: null, reservedAt: h(2), startedAt: h(2), ...over });
  const doc = async (extra: Any, w: Partial<World> = {}): Promise<ProgressDoc> => {
    const src = fake({ tasks: [task('t1', { title: 'Bake' })], ...w }) as Any;
    for (const [mod, fns] of Object.entries(extra)) src[mod] = { ...src[mod], ...(fns as Any) };
    return buildProgress(await collectProgress(src, { at: AT }), { at: AT, limit: 10 });
  };

  it('1. now: every running row names its machine: the placement for a run of the dispatcher, the machines of the grants of the task for an external claim, no machine when none', async () => {
    const w: Partial<World> = { tasks: [task('t1', { title: 'A' }), task('t2', { title: 'B' }), task('t3', { title: 'C' }), task('t4', { title: 'D' })], resources: [resource('pc.ws'), resource('render.ed')], leases: [lease('l1', 'pc.ws', 'granted', { taskId: 't2', grantedAt: h(5), expiresAt: h(-1) }), lease('l2', 'render.ed', 'granted', { taskId: 't2', grantedAt: h(5), expiresAt: h(-1) })] };
    const d = await doc({ sessions: { active: async () => [run({ id: 'r1', taskId: 't1' }), run({ id: 'r2', taskId: 't2', kind: 'external', claimedBy: 'declared:x', workerKind: 'session', workerId: 'x' }), run({ id: 'r3', taskId: 't3', kind: 'external', claimedBy: 'declared:y', workerKind: 'session', workerId: 'y' }), run({ id: 'r4', taskId: 't4', machine: 'mac' })] } }, w);
    const by = Object.fromEntries((d.now?.runs.rows ?? []).map((r) => [r.runId, r.machine]));
    expect(by).toEqual({ r1: 'home-pc', r2: 'pc, render', r3: 'no machine', r4: 'mac' });
    const text = renderProgress(d).join('\n');
    expect(text).toContain('on home-pc');
    expect(text).toContain('on pc, render');
    expect(text).toContain('on no machine');
  });

  it('machines: a grant names the worker of the live run of its task, taken from the run (nothing stored on the lease)', async () => {
    const w: Partial<World> = { tasks: [task('t1', { title: 'Bake' })], resources: [resource('ue.a')], leases: [lease('l1', 'ue.a', 'granted', { taskId: 't1', grantedAt: h(5), expiresAt: h(-1) })] };
    const d = await doc({ sessions: { active: async () => [run({ id: 'run9', kind: 'external', claimedBy: 'declared:abc', workerKind: 'session' })] } }, w);
    expect(d.machines?.find((m) => m.id === 'ue')?.held.rows[0]?.worker).toEqual({ kind: 'session', id: 'declared:abc', actor: 'session:abc' });
    expect(renderProgress(d).join('\n')).toContain('worked by session:abc');
  });

  it('projects: every project is listed with group, rank, milestones, counts by state and its top open tasks, with the state the task is in', async () => {
    const w: Partial<World> = {
      projects: [project('pa', { goal: { group: 'Work', order: 2 } }), project('pb', { status: 'parked', goal: { track: 'team' } }), project('pc', { goal: { order: 1 } })],
      tasks: [task('t1', { project: 'pa', state: 'running', priority: 5 }), task('t2', { project: 'pa', state: 'ready', priority: 9 }), task('t3', { project: 'pa', state: 'backlog', priority: 1 }), task('t4', { project: 'pa', state: 'held', priority: 99 }), task('t5', { project: 'pa', state: 'done' }), task('t6', { project: 'pb', state: 'backlog' }), task('t7', { project: null, state: 'backlog' })],
    };
    const d = await doc({ ledger: { asks: async () => [ask('a1', { taskId: 't1', kind: 'result_review', decision: 'accept-result' })] } }, w);
    const rows = d.projectProgress?.rows ?? [];
    expect(rows.map((r) => r.id)).toEqual(['pa', 'pb', 'pc', null]);
    expect(rows.map((r) => r.groupRank)).toEqual([0, 1, 2, 2]);
    expect(rows[3]).toMatchObject({ status: 'none', title: 'Tasks of no project', counts: { backlog: 1 }, top: { total: 1 } });
    const pa = rows[0]!;
    expect(pa).toMatchObject({ group: 'Work', rank: 2, counts: { backlog: 1, ready: 1, running: 1, waiting: 0, held: 1, done: 1 } });
    expect(pa.top.rows.map((t) => [t.taskId, t.stateLabel])).toEqual([['t2', 'Ready'], ['t1', 'In review'], ['t3', 'Backlog']]);
    expect(rows[1]).toMatchObject({ group: 'team', rank: null });
    expect(pa.top.rows.some((t) => t.taskId === 't4')).toBe(false);
    expect(pa.top.total).toBe(4);
    expect(renderProgress(d).join('\n')).toContain('All projects (4)');
  });

  it('projects: milestones and the current one, a question of another kind, held tasks last, and the section is absent when a source it needs failed', async () => {
    const w: Partial<World> = {
      projects: [project('pa', { goal: { order: 1 } })],
      milestones: [milestone('m1', { projectId: 'pa', order: 1, status: 'done' }), milestone('m2', { projectId: 'pa', order: 2, status: 'dropped' }), milestone('m3', { projectId: 'pa', order: 3, status: 'active', goal: { title: 'Build it' } })],
      tasks: [task('h1', { project: 'pa', state: 'held', priority: 99 }), task('r1', { project: 'pa', state: 'ready', priority: 1 }), task('r2', { project: 'pa', state: 'ready', priority: 2 }), task('r3', { project: 'pa', state: 'ready', priority: 3 }), task('r4', { project: 'pa', state: 'backlog', priority: 4 })],
    };
    const d = await doc({ ledger: { asks: async () => [ask('a1', { taskId: 'r3', kind: 'direction' })] } }, w);
    const pa = d.projectProgress?.rows[0]!;
    expect(pa.milestones).toEqual({ done: 1, total: 2 });
    expect(pa.current).toMatchObject({ id: 'm3', title: 'Build it' });
    expect(pa.top.rows.map((t) => [t.taskId, t.stateLabel])).toEqual([['r4', 'Backlog'], ['r3', 'Question open'], ['r2', 'Ready']]);
    const failed = await doc({ ledger: { counts: async () => { throw new Error('boom'); } } }, w);
    expect(failed.projectProgress).toBeUndefined();
    expect(failed.partial).toBe(true);
  });

  it('projects: groups with the same best rank are ordered by name like kim roadmap, and a project-less row appears only when such tasks exist', async () => {
    const w: Partial<World> = { projects: [project('pa', { goal: { group: 'team' } }), project('pb', { goal: { group: 'Work' } })], tasks: [task('t1', { project: 'pa', state: 'ready' }), task('t2', { project: 'pb', state: 'ready' })] };
    const d = await doc({}, w);
    const rows = d.projectProgress?.rows ?? [];
    expect(rows.map((r) => r.group)).toEqual(['team', 'Work'].sort((x, y) => x.localeCompare(y)));
    expect(rows.some((r) => r.id === null)).toBe(false);
  });

  it('1. running now: KimBiseo and external runs with who works them; none says why', async () => {
    const d = await doc({ sessions: { active: async () => [run(), run({ id: 'run2', kind: 'external', claimedBy: 'session:abc', workerKind: 'session' }), run({ id: 'run3', kind: 'external', workerKind: 'owner', workerId: 'owner', due: '2000-01-01T00:00:00Z' })] } });
    expect(d.now?.runs.rows.map((r) => [r.worker.kind, r.overdue])).toEqual([['kimbiseo', false], ['session', false], ['owner', true]]);
    expect(d.now?.empty).toBeNull();
    const none = await doc({});
    expect(none.now).toMatchObject({ runs: { total: 0 }, empty: 'no-live-run' });
    expect(renderProgress(none).join('\n')).toContain('1. Running now');
  });

  it('2. next: the ready queue with the pass-over reason, wakes with their effect, waits with what happens at until', async () => {
    const d = await doc(
      { dispatcher: { queue: async () => ({ total: 2, rows: [{ taskId: 't1', title: 'Bake', project: 'p', priority: 5, executor: 'kim', notBefore: null, status: 'skipped', reason: 'workspace-unmapped', detail: 'x', since: h(1) }, { taskId: 't2', title: 'Own', project: null, priority: 1, executor: 'external', notBefore: null, status: 'external', reason: null, detail: null, since: null }] }) } },
      { tasks: [task('t1', { wakeAt: h(-1), state: 'held' }), task('t2')], waits: [wait('w1', 't1', { kind: 'judgment', onExpire: 'judgment', until: h(-2) })] },
    );
    expect(d.next.queue?.rows.map((r) => [r.taskId, r.status, r.reason])).toEqual([['t1', 'skipped', 'workspace-unmapped'], ['t2', 'external', null]]);
    expect(d.next.wakes?.rows[0]).toMatchObject({ taskId: 't1', effect: 'resume', external: false });
    expect(d.next.waits?.rows[0]).toMatchObject({ taskId: 't1', onExpire: 'judgment' });
    expect(d.blocked?.rows.map((b) => [b.kind, b.taskId])).toEqual(expect.arrayContaining([['judgment-wait', 't1'], ['passed-over', 't1']]));
  });

  it('3. owner: the change lists are the ledger\'s ready ones only (no listing of the version control system); results and questions are named by state', async () => {
    const d = await doc({}, { asks: [ask('r1', { taskId: 't1', kind: 'result_review', decision: 'accept-result' }), ask('d1', { taskId: 't1', kind: 'decision' })] });

    expect(d.owner.submit?.rows).toEqual([]);
    expect(d.owner).not.toHaveProperty('outside');
    expect(d.owner).not.toHaveProperty('notReady');
    expect(d.owner.review?.rows.map((r) => r.askId)).toEqual(['r1']);
    expect(d.owner.review?.rows[0]?.state).toEqual(expect.any(String));
    expect(d.owner.decide?.rows.map((r) => r.askId)).toEqual(['d1']);
    const text = renderProgress(d).join('\n');
    expect(text).not.toContain('P4 check');
    expect(text).toContain('results waiting for the owner');
    expect(text).toContain('questions waiting for the owner');
  });

  it('5. held: counts by who held; the import bulk hold is one group and is not listed', async () => {
    const hold = (taskId: string, heldBy: string) => ({ taskId, title: taskId, project: null, priority: 1, heldBy, by: '', reason: '', heldAt: h(1), untouched: heldBy === 'import' });
    const d = await doc({ ledger: { holds: async () => ({ total: 3, rows: [hold('a', 'import'), hold('b', 'import'), hold('c', 'coordinator')] }) } });
    expect(d.held).toMatchObject({ total: 3, groups: [{ heldBy: 'import', count: 2 }, { heldBy: 'coordinator', count: 1 }], rows: { total: 1 } });
    expect(renderProgress(d).join('\n')).toContain('2 imported from Song, not sorted yet');
  });

  it('a source that fails leaves its section out and says so', async () => {
    const d = await doc({ dispatcher: { queue: async () => { throw new Error('down'); } } });
    expect(d.next.queue).toBeUndefined();
    expect(d.partial).toBe(true);
    expect(d.warnings.map((x) => x.source)).toContain('dispatcher.queue');
  });
});
