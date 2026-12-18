import { describe, expect, it } from 'vitest';
import { ledgerContract, nullLogger, systemClock } from '@kimbiseo/contracts';
import { client, createInprocTransport, createTestStorage, fixedClock, sequentialIds } from '@kimbiseo/sdk/testing';
import { createLedger } from '@kimbiseo/ledger';
import { dependencyOrder, parseRoadmap, parseTaskMap, releaseProjects, reportMeta, runRoadmapImport } from '../src/import-roadmap.js';
import type { RoadmapFile } from '../src/import-roadmap.js';

// `kim import roadmap` against a real ledger on memory storage. The data is made up.

const AT = '2030-01-01T00:00:00.000Z';

async function boot() {
  const storage = await createTestStorage({ id: 's', options: { strictIndexes: false }, clock: systemClock, logger: nullLogger });
  const ledger = await createLedger({ storage: storage.namespace('ledger'), clock: fixedClock(AT, 0), ids: sequentialIds('id') });
  const t = createInprocTransport({ validateResponses: true });
  t.mount(ledgerContract, ledger.handlers);
  return client(ledgerContract, t);
}

const rep = (legacyId: string, over: Record<string, unknown>) => ({ legacyId, ref: `/results/${legacyId}.md`, status: 'final', createdAt: AT, statusAt: AT, origin: 'index:alpha', kind: 'report', ...over });

const doc = () => ({
  format: 'song-roadmap-export/1',
  source: 'frozen.db',
  exportedAt: AT,
  projects: [
    { legacyId: 'alpha', order: 0, title: 'Alpha', status: 'active', legacyStatus: 'active', goal: { text: 'Build alpha', graduation: null, constraints: ['keep it small'], track: 'personal', createdAt: AT, migratedFrom: null }, settings: { workspace: null, memo: [{ at: AT, text: 'an old note' }], requireReview: true } },
    { legacyId: 'beta', order: 1, title: 'Beta', status: 'done', legacyStatus: 'done', goal: { text: 'Finished beta' }, settings: {} },
  ],
  milestones: [
    { legacyId: 'alpha/M2', projectLegacyId: 'alpha', order: 2, status: 'pending', goal: { title: 'Second', goal: 'g2', deliverable: 'd2', success: 's2', legacyId: 'alpha/M2' }, dependsOn: ['alpha/M1'] },
    { legacyId: 'alpha/M1', projectLegacyId: 'alpha', order: 1, status: 'done', goal: { title: 'First', goal: null, deliverable: null, success: 's1', legacyId: 'alpha/M1', doneAt: AT }, dependsOn: [] },
    { legacyId: 'beta/M1', projectLegacyId: 'beta', order: 1, status: 'done', goal: { title: 'Only', goal: null, deliverable: null, success: null, legacyId: 'beta/M1' }, dependsOn: [] },
  ],
  reports: [
    rep('100', { projectLegacyId: 'alpha' }),
    rep('101', { projectLegacyId: 'alpha', ref: 'https://tracker.example.test/browse/ALPHA-1', note: 'linked ticket' }),
    rep('102', { taskLegacyId: 'T-1', origin: 'k:T-1' }),
    rep('103', { taskLegacyId: 'T-1', origin: 'k:T-1' }),
    rep('104', { taskLegacyId: 'T-2', origin: 'k:T-2', skipped: 'auto-alert' }),
  ],
});

const parsed = (d: unknown): RoadmapFile => {
  const r = parseRoadmap(d);
  if (!r.ok) throw new Error(r.problems.join('; '));
  return r.value;
};
const mapOf = (o: Record<string, { taskId: number }>) => {
  const r = parseTaskMap(o);
  if (!r.ok) throw new Error(r.problems.join('; '));
  return r.value;
};
const newTask = async (c: Awaited<ReturnType<typeof boot>>): Promise<number> => {
  const r = await c.create({ commandId: `mk-${Math.random()}`, title: 't', lane: 'normal', actor: 'user', ack: 'auto', state: 'ready', project: null, blockedBy: [], origin: 'local' } as never);
  if (!r.ok) throw new Error(r.reason);
  return Number(r.id);
};

describe('parseRoadmap', () => {
  it('refuses a known setting with a bad value before any write', () => {
    const d = doc();
    (d.projects[0] as { settings: Record<string, unknown> }).settings = { requireReview: 'yes' };
    const r = parseRoadmap(d);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.join('\n')).toMatch(/projects\[0\]\.settings: requireReview/);
  });

  it('reads a valid file', () => {
    const f = parsed(doc());
    expect([f.projects.length, f.milestones.length, f.reports.length]).toEqual([2, 3, 5]);
    expect(f.reports[4]?.skipped).toBe('auto-alert');
  });

  it.each([
    ['not an object', [], /must be a JSON object/],
    ['wrong format', { ...doc(), format: 'song-roadmap-export/2' }, /format: must be song-roadmap-export\/1/],
    ['reports not a list', { ...doc(), reports: {} }, /reports: must be a list/],
    ['bad project status', mut((d) => ((d.projects[0] as { status: string }).status = 'gone')), /projects\[0\]\.status/],
    ['duplicate project', mut((d) => d.projects.push({ ...(d.projects[0] as object) } as never)), /listed twice/],
    ['milestone of an unknown project', mut((d) => ((d.milestones[0] as { projectLegacyId: string }).projectLegacyId = 'zzz')), /not a project of the file/],
    ['unknown dependency', mut((d) => ((d.milestones[0] as { dependsOn: string[] }).dependsOn = ['nope'])), /not a milestone of the file/],
    ['dependency in another project', mut((d) => ((d.milestones[0] as { dependsOn: string[] }).dependsOn = ['beta/M1'])), /another project/],
    ['cycle', mut((d) => ((d.milestones[1] as { dependsOn: string[] }).dependsOn = ['alpha/M2'])), /cycle/],
    ['report with both owners', mut((d) => Object.assign(d.reports[0] as object, { taskLegacyId: 'T-9' })), /exactly one of/],
    ['report with no owner', mut((d) => delete (d.reports[0] as Record<string, unknown>).projectLegacyId), /exactly one of/],
    ['report of an unknown project', mut((d) => ((d.reports[0] as { projectLegacyId: string }).projectLegacyId = 'zzz')), /not a project of the file/],
    ['report with a bad time', mut((d) => ((d.reports[0] as { createdAt: string }).createdAt = 'yesterday')), /createdAt/],
    ['report id twice', mut((d) => ((d.reports[1] as { legacyId: string }).legacyId = '100')), /listed twice/],
    ['unknown row key', mut((d) => Object.assign(d.reports[0] as object, { extra: 1 })), /unknown key extra/],
  ])('refuses %s', (_n, d, msg) => {
    const r = parseRoadmap(d);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems.join('\n')).toMatch(msg);
  });

  it('reports every problem, not only the first', () => {
    const d = doc();
    (d.projects[0] as { status: string }).status = 'gone';
    (d.milestones[0] as { order: unknown }).order = 'x';
    const r = parseRoadmap(d);
    expect(r.ok === false && r.problems.length).toBe(2);
  });

  it('orders milestones after what they depend on', () => {
    const o = dependencyOrder(parsed(doc()).milestones);
    expect(o.ok && o.order.map((m) => m.id)).toEqual(['alpha/M1', 'alpha/M2', 'beta/M1']);
  });

  it('refuses a task map with a text or fractional id', () => {
    expect(parseTaskMap({ 'T-1': { taskId: '5' } }).ok).toBe(false);
    expect(parseTaskMap({ 'T-1': { taskId: 1.5 } }).ok).toBe(false);
    expect(parseTaskMap({ 'T-1': { taskId: 5, group: 'open', ulid: 'x' } }).ok).toBe(true);
  });

  it('marks a ref with a scheme as a url and any other as a path', () => {
    const [a, b] = [parsed(doc()).reports[0]!, parsed(doc()).reports[1]!];
    expect(reportMeta(a)).toEqual({ legacyId: '100', status: 'final', createdAt: AT, statusAt: AT, origin: 'index:alpha', refKind: 'path' });
    expect(reportMeta(b)).toMatchObject({ refKind: 'url', note: 'linked ticket' });
  });
});

function mut(f: (d: ReturnType<typeof doc>) => unknown): unknown {
  const d = doc();
  f(d);
  return d;
}

describe('runRoadmapImport', () => {
  const opts = (taskMap: Record<string, { taskId: number }>, over: Record<string, unknown> = {}) => ({ dryRun: false, taskMap: mapOf(taskMap), allowUnresolved: false, ...over });

  it('imports, and a second run changes nothing', async () => {
    const c = await boot();
    const t = await newTask(c);
    const file = parsed(doc());
    const first = await runRoadmapImport(c, file, opts({ 'T-1': { taskId: t } }));
    expect(first.outcome).toBe('applied');
    expect(first.failed).toEqual([]);
    expect(first.counts).toEqual({
      projects: { insert: 2, update: 0, unchanged: 0, skipped: 0 },
      milestones: { insert: 3, update: 0, unchanged: 0, skipped: 0 },
      reports: { insert: 4, update: 0, unchanged: 0, skipped: 1 },
    });

    const alpha = (await c.projects({ id: 'alpha' }))[0]!;
    expect(alpha.status).toBe('active');
    expect(alpha.settings).toEqual({ requireReview: true });
    expect(alpha.goal).toMatchObject({ text: 'Build alpha', order: 0, legacyStatus: 'active', legacySettings: { memo: [{ at: AT, text: 'an old note' }] } });
    expect(alpha.goal).not.toHaveProperty('legacySettings.workspace');
    expect((await c.projects({ id: 'beta' }))[0]!.status).toBe('done');

    const ms = await c.milestones({ projectId: 'alpha' });
    expect(ms.map((m) => [m.id, m.dependsOn])).toEqual([['alpha/M1', []], ['alpha/M2', ['alpha/M1']]]);
    expect(ms[0]!.goal).toMatchObject({ goal: null, deliverable: null, success: 's1' });
    expect((await c.milestones({ projectId: 'beta' }))[0]!.goal).toMatchObject({ success: null });

    const mine = await c.artifactsList({ projectId: 'alpha', kind: 'report' });
    expect(mine.map((a) => [a.path, a.hash, a.taskId, (a.meta as { refKind: string }).refKind])).toEqual([
      ['/results/100.md', '', null, 'path'],
      ['https://tracker.example.test/browse/ALPHA-1', '', null, 'url'],
    ]);
    expect(mine[1]!.meta).toMatchObject({ legacyId: '101', status: 'final', createdAt: AT, statusAt: AT, origin: 'index:alpha', note: 'linked ticket' });
    expect((await c.artifactsList({ taskId: String(t) })).map((a) => (a.meta as { legacyId: string }).legacyId)).toEqual(['102', '103']);
    expect(first.idMap.tasks).toEqual({ 'T-1': t });
    expect(first.idMap.projects).toEqual({ alpha: 'alpha', beta: 'beta' });
    expect(Object.keys(first.idMap.reports).sort()).toEqual(['100', '101', '102', '103']);

    const before = (await c.artifactsList({})).length;
    const second = await runRoadmapImport(c, file, opts({ 'T-1': { taskId: t } }));
    expect(second.outcome).toBe('applied');
    expect(second.counts).toEqual({
      projects: { insert: 0, update: 0, unchanged: 2, skipped: 0 },
      milestones: { insert: 0, update: 0, unchanged: 3, skipped: 0 },
      reports: { insert: 0, update: 0, unchanged: 4, skipped: 1 },
    });
    expect((await c.artifactsList({})).length).toBe(before);
    expect(second.idMap.reports).toEqual(first.idMap.reports);
  });

  it('a changed row is an update, and a stale command id does not hide it', async () => {
    const c = await boot();
    const d = doc();
    await runRoadmapImport(c, parsed(d), opts({}, { allowUnresolved: true }));
    (d.projects[0] as { title: string }).title = 'Alpha 2';
    (d.milestones[0] as { status: string }).status = 'active';
    const r = await runRoadmapImport(c, parsed(d), opts({}, { allowUnresolved: true }));
    expect(r.counts.projects).toMatchObject({ update: 1, unchanged: 1 });
    expect(r.counts.milestones).toMatchObject({ update: 1, unchanged: 2 });
    expect((await c.projects({ id: 'alpha' }))[0]!.title).toBe('Alpha 2');
    // and back to the first content: it is written again, not replayed as done
    (d.projects[0] as { title: string }).title = 'Alpha';
    await runRoadmapImport(c, parsed(d), opts({}, { allowUnresolved: true }));
    expect((await c.projects({ id: 'alpha' }))[0]!.title).toBe('Alpha');
  });

  it('a dry run writes nothing and says what would happen', async () => {
    const c = await boot();
    const t = await newTask(c);
    const r = await runRoadmapImport(c, parsed(doc()), opts({ 'T-1': { taskId: t } }, { dryRun: true }));
    expect(r.outcome).toBe('dry-run');
    expect(r.counts.projects.insert).toBe(2);
    expect(r.counts.reports).toMatchObject({ insert: 4, skipped: 1 });
    expect(await c.projects({})).toEqual([]);
    expect(await c.artifactsList({})).toEqual([]);
  });

  it('refuses to apply when a task id is unresolved, writes nothing, and lists it', async () => {
    const c = await boot();
    const r = await runRoadmapImport(c, parsed(doc()), opts({}));
    expect(r.outcome).toBe('refused');
    expect(r.refusal).toBe('unresolved-task-ids');
    expect(r.unresolved).toEqual(['T-1']);
    expect(await c.projects({})).toEqual([]);
    expect(await c.artifactsList({})).toEqual([]);
    const dry = await runRoadmapImport(c, parsed(doc()), opts({}, { dryRun: true }));
    expect(dry.unresolved).toEqual(['T-1']);
    expect(dry.wouldRefuse).toBe('unresolved-task-ids');
  });

  it('a mapped task that does not exist is unresolved too', async () => {
    const c = await boot();
    const r = await runRoadmapImport(c, parsed(doc()), opts({ 'T-1': { taskId: 999 } }));
    expect(r.outcome).toBe('refused');
    expect(r.unresolved).toEqual(['T-1']);
  });

  it('with allowUnresolved the unresolved rows are skipped and listed, and the rest is imported', async () => {
    const c = await boot();
    const r = await runRoadmapImport(c, parsed(doc()), opts({}, { allowUnresolved: true }));
    expect(r.outcome).toBe('applied');
    expect(r.unresolved).toEqual(['T-1']);
    expect(r.counts.reports).toMatchObject({ insert: 2, skipped: 3 });
    expect((await c.artifactsList({})).length).toBe(2);
  });

  it('refuses before writing when a project would leave a terminal status', async () => {
    const c = await boot();
    await runRoadmapImport(c, parsed(doc()), opts({}, { allowUnresolved: true }));
    const d = doc();
    (d.projects[1] as { status: string }).status = 'active';
    const r = await runRoadmapImport(c, parsed(d), opts({}, { allowUnresolved: true }));
    expect(r.outcome).toBe('refused');
    expect(r.refusal).toBe('project-status');
    expect(r.blocked).toEqual([{ project: 'beta', from: 'done', to: 'active' }]);
  });

  it('turns a project that was stored as retired into done', async () => {
    const c = await boot();
    await c.putProject({ commandId: 'seed', id: 'beta', title: 'Beta', status: 'retired' });
    const r = await runRoadmapImport(c, parsed(doc()), opts({}, { allowUnresolved: true }));
    expect(r.outcome).toBe('applied');
    expect(r.counts.projects).toMatchObject({ insert: 1, update: 1 });
    expect((await c.projects({ id: 'beta' }))[0]!.status).toBe('done');
  });

  it('the old executor key of a project in the file is read as the set it stands for; kim clears a stored set, and a second run changes nothing', async () => {
    const c = await boot();
    const withExecutor = (executor: string) => {
      const d = doc();
      (d.projects[0] as { settings: Record<string, unknown> }).settings = { requireReview: true, executor };
      return parsed(d);
    };
    expect((await runRoadmapImport(c, withExecutor('external'), opts({}, { allowUnresolved: true }))).outcome).toBe('applied');
    expect((await c.projects({ id: 'alpha' }))[0]!.settings).toEqual({ requireReview: true, assignees: ['session:*', 'llm:*', 'person:*'] });
    const again = await runRoadmapImport(c, withExecutor('external'), opts({}, { allowUnresolved: true }));
    expect(again.counts.projects).toMatchObject({ insert: 0, update: 0 });
    expect((await runRoadmapImport(c, withExecutor('kim'), opts({}, { allowUnresolved: true }))).outcome).toBe('applied');
    expect((await c.projects({ id: 'alpha' }))[0]!.settings).toEqual({ requireReview: true });
    expect((await runRoadmapImport(c, withExecutor('kim'), opts({}, { allowUnresolved: true }))).counts.projects).toMatchObject({ insert: 0, update: 0 });
  });

  it('lays the file over a project that exists: a live setting and a live goal key survive, and the merged value is what is compared', async () => {
    const c = await boot();
    await c.putProject({ commandId: 'seed', id: 'alpha', title: 'Alpha', status: 'active', goal: { liveKey: 'kept' }, settings: { judgmentAssignable: false } });
    const r = await runRoadmapImport(c, parsed(doc()), opts({}, { allowUnresolved: true }));
    expect(r.outcome).toBe('applied');
    const alpha = (await c.projects({ id: 'alpha' }))[0]!;
    expect(alpha.settings).toEqual({ judgmentAssignable: false, requireReview: true });
    expect(alpha.goal).toMatchObject({ liveKey: 'kept', text: 'Build alpha', order: 0 });
    const again = await runRoadmapImport(c, parsed(doc()), opts({}, { allowUnresolved: true }));
    expect(again.counts.projects).toMatchObject({ insert: 0, update: 0, unchanged: 2 });
  });

  it('refuses up front, in a dry run and before any write, a file that would drop stored specDefaults revisions', async () => {
    const c = await boot();
    const rev = { rev: 1, spec: { budget: { maxTurns: 3, maxMinutes: 10 } } };
    const seeded = await c.putProject({ commandId: 'seed', id: 'alpha', title: 'Alpha', status: 'active', settings: { specDefaults: [rev] } as never });
    expect(seeded.ok).toBe(true);
    const d = doc();
    (d.projects[0] as { settings: Record<string, unknown> }).settings = { specDefaults: [{ rev: 1, spec: { budget: { maxTurns: 9, maxMinutes: 10 } } }] };
    const dry = await runRoadmapImport(c, parsed(d), opts({}, { dryRun: true, allowUnresolved: true }));
    expect(dry.wouldRefuse).toBe('spec-defaults');
    expect(dry.specDefaultsConflicts).toEqual(['alpha']);
    const r = await runRoadmapImport(c, parsed(d), opts({}, { allowUnresolved: true }));
    expect(r.outcome).toBe('refused');
    expect(r.refusal).toBe('spec-defaults');
    expect(await c.projects({ id: 'beta' })).toEqual([]);
    // a file without specDefaults keeps the stored ones
    const ok = await runRoadmapImport(c, parsed(doc()), opts({}, { allowUnresolved: true }));
    expect(ok.outcome).toBe('applied');
    expect(((await c.projects({ id: 'alpha' }))[0]!.settings as { specDefaults: unknown[] }).specDefaults).toHaveLength(1);
  });

  it('marks imported milestones, so J4 drafts none; a milestone changed live is kept live and not re-marked; --release lets J4 start', async () => {
    const c = await boot();
    await runRoadmapImport(c, parsed(doc()), opts({}, { allowUnresolved: true }));
    const ms = await c.milestones({ projectId: 'alpha' });
    expect(ms.map((m) => m.importedBy)).toEqual(['import:roadmap', 'import:roadmap']);
    expect(await c.specDrafts({})).toEqual([]);

    // someone edits M2 (no import mark), then the file says something else about it
    await c.putMilestone({ commandId: 'edit', id: 'alpha/M2', projectId: 'alpha', order: 2, status: 'active', goal: { title: 'Second, edited' }, dependsOn: ['alpha/M1'] });
    const d = doc();
    (d.milestones[0] as { goal: Record<string, unknown> }).goal = { title: 'Second, from the file' };
    const r = await runRoadmapImport(c, parsed(d), opts({}, { allowUnresolved: true }));
    expect(r.keptLive).toEqual(['alpha/M2']);
    expect(r.counts.milestones).toMatchObject({ insert: 0, update: 0, unchanged: 2 });
    const after = (await c.milestones({ projectId: 'alpha' })).find((m) => m.id === 'alpha/M2')!;
    expect(after).toMatchObject({ importedBy: null, status: 'active', goal: { title: 'Second, edited' } });
    expect((await c.specDrafts({})).map((x) => x.ownerId)).toEqual(['alpha/M2']);

    const rel = await releaseProjects(c, ['alpha'], 'rel-1');
    expect(rel).toEqual({ ok: true, released: 1, unknown: [] });
    // M1 is done, so it is not drafted whether or not it is marked
    expect((await c.milestones({ projectId: 'alpha' })).map((m) => m.importedBy)).toEqual([null, null]);
  });

  it('a reordering import succeeds by its final order; one that ends with a duplicate order is refused and writes nothing (I13)', async () => {
    const c = await boot();
    await runRoadmapImport(c, parsed(doc()), opts({}, { allowUnresolved: true }));
    const order = () => c.milestones({ projectId: 'alpha' }).then((ms) => ms.map((m) => `${m.id}:${m.order}`).sort());
    expect(await order()).toEqual(['alpha/M1:1', 'alpha/M2:2']);
    const swap = doc();
    for (const m of swap.milestones) if (m.projectLegacyId === 'alpha') m.order = 3 - m.order;
    const r = await runRoadmapImport(c, parsed(swap), opts({}, { allowUnresolved: true }));
    expect(r.failed).toEqual([]);
    expect(await order()).toEqual(['alpha/M1:2', 'alpha/M2:1']);
    const dup = doc();
    for (const m of dup.milestones) if (m.projectLegacyId === 'alpha') m.order = 5;
    const bad = await runRoadmapImport(c, parsed(dup), opts({}, { allowUnresolved: true }));
    expect(bad.failed).toMatchObject([{ kind: 'milestone', reason: expect.stringContaining('order-not-unique: alpha/M1, alpha/M2') }]);
    expect(await order()).toEqual(['alpha/M1:2', 'alpha/M2:1']);
  });

  it('writes the report events with the import as actor', async () => {
    const c = await boot();
    const t = await newTask(c);
    await runRoadmapImport(c, parsed(doc()), opts({ 'T-1': { taskId: t } }));
    const actors = (await c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === 'artifact.registered').map((e) => e.actor);
    expect(actors.length).toBe(4);
    expect(new Set(actors)).toEqual(new Set(['import:roadmap']));
  });
});
