import { describe, expect, it } from 'vitest';
import type { AskView, MilestoneView, TaskView } from '@kimbiseo/contracts';
import { DEFAULT_OWNERS, formatTaskId, todoOf } from '@kimbiseo/contracts';
import { buildOwner } from '@kimbiseo/reports';
import type { AskRow, OwnerTurn, SubmitRow } from '@kimbiseo/reports';

interface Data {
  tasks?: TaskView[];
  milestones?: MilestoneView[];
  asks?: AskView[];
  submits?: Array<{ ref: string; taskId: string; description: string; registeredAt: string }>;
}
type List<T> = { total: number; rows: T[] };
const list = <T>(all: T[], limit: number): List<T> => ({ total: all.length, rows: all.slice(0, limit) });
const goalTitle = (goal: Record<string, unknown>, fallback: string): string => (typeof goal.title === 'string' && goal.title !== '' ? goal.title : fallback);

/** The owner turn as it was written before `todoOf` (copied unchanged from reports/src/index.ts, commit edd3542), the reference of the equality test. */
function legacyBuildOwner(data: Data, limit: number, isNew: ((time: string) => boolean) | null): OwnerTurn {
  const out: OwnerTurn = {};
  const tasks = data.tasks;
  const titleOf = new Map((tasks ?? []).map((t) => [t.id, t.title]));
  const priorityOf = new Map((tasks ?? []).map((t) => [t.id, t.priority]));
  const mark = <R extends { new?: boolean }>(row: R, time: string): R => (isNew ? { ...row, new: isNew(time) } : row);

  if (data.submits && tasks) {
    const rows = [...data.submits].sort((a, b) => (priorityOf.get(b.taskId) ?? 0) - (priorityOf.get(a.taskId) ?? 0) || a.registeredAt.localeCompare(b.registeredAt) || a.ref.localeCompare(b.ref));
    out.submit = list(rows.map((s) => mark<SubmitRow>({ ref: s.ref, description: s.description, taskId: s.taskId, title: titleOf.get(s.taskId) ?? formatTaskId(s.taskId), registeredAt: s.registeredAt }, s.registeredAt)), limit);
  }
  if (data.asks && tasks) {
    // Without the milestones (their source failed) a milestone question shows its owner id and has priority 0.
    const ms_ = new Map((data.milestones ?? []).map((m) => [m.id, m]));
    // A question of a milestone takes the highest priority of the milestone's tasks.
    const milestonePriority = (id: string): number => !data.milestones ? 0 : tasks.filter((t) => t.milestone === id).reduce((m, t) => Math.max(m, t.priority), 0);
    const prepared = data.asks
      .filter((a) => a.status === 'open')
      .map((a) => {
        const own = a.ownerKind === 'milestone' && a.ownerId !== null;
        const title = own ? goalTitle(ms_.get(a.ownerId as string)?.goal ?? {}, a.ownerId as string) : a.taskId ? (titleOf.get(a.taskId) ?? formatTaskId(a.taskId)) : a.subject;
        const priority = own ? milestonePriority(a.ownerId as string) : a.taskId ? (priorityOf.get(a.taskId) ?? 0) : 0;
        const row = mark<AskRow>({ askId: a.id, taskId: a.taskId, ownerKind: a.ownerKind ?? null, ownerId: a.ownerId ?? null, title, kind: a.kind, question: a.question, options: a.options, createdAt: a.createdAt }, a.createdAt);
        return { row, priority };
      })
      .sort((a, b) => b.priority - a.priority || a.row.createdAt.localeCompare(b.row.createdAt) || a.row.askId.localeCompare(b.row.askId));
    const of = (kinds: string[]): List<AskRow> =>
      list(
        prepared.filter((p) => kinds.includes(p.row.kind)).map((p) => p.row),
        limit,
      );
    out.decide = of(['direction', 'decision', 'spec_gap']);
    out.act = of(['user_action']);
    out.review = of(['result_review']);
  }
  return out;
}


/** What the ledger answers to `todo` for the owner: the same `todoOf` over the same rows (the server runs it; this fake stands for the server). */
const todoFor = (d: Data) => todoOf({ actor: DEFAULT_OWNERS[0] as string, tasks: d.tasks ?? [], ...(d.milestones ? { milestones: d.milestones } : {}), ...(d.asks ? { asks: d.asks } : {}), ...(d.submits ? { submits: d.submits } : {}) });

// ---- fixtures -------------------------------------------------------------------------------------------------------------

const KINDS = ['direction', 'decision', 'user_action', 'result_review', 'spec_gap'] as const;
// xorshift32: the earlier multiply-and-mask generator lost its low bits above 2^53 and returned 0 for almost every small range.
let seed = 0x2545f491;
const rnd = (n: number): number => {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  seed >>>= 0;
  return seed % n;
};
const task = (id: string, priority: number, milestone: string | null): TaskView => ({ id, title: `task ${id}`, priority, milestone }) as unknown as TaskView;
const ask = (id: string, o: Partial<AskView>): AskView =>
  ({ id, taskId: null, kind: 'decision', ownerKind: null, ownerId: null, items: null, subject: `subject ${id}`, question: `question ${id}`, options: ['yes', 'no'], recommend: null, reversible: true, status: 'open', createdAt: '2026-12-14T00:00:00.000Z', answeredAt: null, answer: null, answeredBy: null, fromWait: null, decision: null, conclusion: null, ...o }) as AskView;
const ms = (id: string, title: string | null): MilestoneView => ({ id, goal: title === null ? {} : { title } }) as unknown as MilestoneView;

function random(): Data {
  const tasks = Array.from({ length: 6 }, (_, i) => task(String(100 + i), rnd(5), i % 2 === 0 ? 'P/M1' : i % 3 === 0 ? 'P/M2' : null));
  const asks: AskView[] = [];
  for (let i = 0; i < 18; i++) {
    const shape = rnd(7);
    // 0: a question of a milestone; 1: a milestone question without an owner id; 2: no task and no milestone (the subject is its title);
    // 3: `ownerKind` absent from the row; otherwise a question of a task, sometimes of a task that is not in the list.
    const base: Partial<AskView> = {
      kind: KINDS[rnd(5)] as AskView['kind'],
      status: rnd(5) === 0 ? 'answered' : 'open',
      createdAt: `2026-12-1${rnd(4)}T0${rnd(9)}:00:00.000Z`,
      recommend: rnd(2) ? 'yes' : null,
    };
    if (shape === 0) Object.assign(base, { taskId: null, ownerKind: 'milestone', ownerId: ['P/M1', 'P/M2', 'P/M9'][rnd(3)] });
    else if (shape === 1) Object.assign(base, { taskId: null, ownerKind: 'milestone', ownerId: null });
    else if (shape === 2) Object.assign(base, { taskId: null, ownerKind: 'task', ownerId: null });
    else {
      Object.assign(base, { taskId: rnd(8) === 0 ? '999' : (tasks[rnd(6)] as TaskView).id });
      if (shape === 3) Object.assign(base, { ownerKind: undefined, ownerId: undefined });
    }
    asks.push(ask(`a${i}`, base));
  }
  const submits = Array.from({ length: 5 }, (_, i) => ({ ref: `7${rnd(9)}${i}`, taskId: rnd(6) === 0 ? '998' : (tasks[rnd(6)] as TaskView).id, description: `change ${i}`, registeredAt: `2026-12-1${rnd(4)}T1${rnd(9)}:00:00.000Z` }));
  return { tasks, milestones: [ms('P/M1', 'first milestone'), ms('P/M2', null)], asks, submits };
}

describe('owner turn from todoOf equals the owner turn written before it', () => {
  const sample = Array.from({ length: 60 }, () => random());
  it('the fixtures reach every branch the comparison needs', () => {
    const open = sample.flatMap((d) => (d.asks ?? []).filter((a) => a.status === 'open'));
    const known = new Set(sample.flatMap((d) => (d.tasks ?? []).map((x) => x.id)));
    const count = (f: (a: AskView) => boolean): number => open.filter(f).length;
    expect(count((a) => a.taskId !== null && known.has(a.taskId))).toBeGreaterThan(20);
    expect(count((a) => a.taskId === '999')).toBeGreaterThan(5);
    expect(count((a) => a.ownerId === 'P/M1')).toBeGreaterThan(5);
    expect(count((a) => a.ownerId === 'P/M2')).toBeGreaterThan(5);
    expect(count((a) => a.ownerId === 'P/M9')).toBeGreaterThan(5);
    expect(count((a) => a.ownerKind === 'milestone' && a.ownerId === null)).toBeGreaterThan(5);
    expect(count((a) => a.taskId === null && a.ownerKind === 'task')).toBeGreaterThan(5);
    expect(count((a) => a.ownerKind === undefined)).toBeGreaterThan(5);
    expect(count((a) => a.recommend === 'yes')).toBeGreaterThan(20);
    const priorities = new Set(sample.flatMap((d) => (d.tasks ?? []).map((x) => x.priority)));
    expect(priorities.size).toBeGreaterThan(3);
    for (const k of KINDS) expect(count((a) => a.kind === k)).toBeGreaterThan(10);
  });
  const variants: Array<[string, (d: Data) => Data]> = [
    ['complete', (d) => d],
    ['no milestones', ({ milestones, ...d }) => d],
    ['no asks', ({ asks, ...d }) => ({ ...d, asks: [] })],
    ['no submits', ({ submits, ...d }) => ({ ...d, submits: [] })],
  ];
  for (const [name, cut] of variants) {
    for (const limit of [1, 3, 50]) {
      for (const isNew of [null, (t: string) => t > '2026-12-12T00:00:00.000Z']) {
        it(`${name}, limit ${limit}, ${isNew ? 'with' : 'without'} new marks`, () => {
          for (const d of sample) {
            const data = cut(d);
            expect(buildOwner({ failures: [], notes: [], todo: todoFor(data) } as never, limit, isNew)).toStrictEqual(legacyBuildOwner(data, limit, isNew));
          }
        });
      }
    }
  }
  it('shows no owner lists when the todo source failed', () => {
    expect(buildOwner({ failures: [], notes: [], tasks: [task('1', 1, null)] } as never, 5, null)).toEqual({});
  });
  it('leaves out a question whose kind this build does not know', () => {
    const d: Data = { tasks: [task('1', 1, null)], asks: [ask('known', { taskId: '1' }), ask('newer', { taskId: '1', kind: 'future_kind' as never })] };
    const o = buildOwner({ failures: [], notes: [], todo: todoFor(d) } as never, 10, null);
    expect(o.decide?.rows.map((r) => r.askId)).toEqual(['known']);
    expect([o.act, o.review].map((l) => l?.total)).toEqual([0, 0]);
  });
  it('lists a question by the bucket of its kind', () => {
    const d: Data = { tasks: [task('1', 1, null)], asks: KINDS.map((k, i) => ask(`k${i}`, { kind: k, taskId: '1', createdAt: `2026-12-14T0${i}:00:00.000Z` })) };
    const o = buildOwner({ failures: [], notes: [], todo: todoFor(d) } as never, 10, null);
    expect(o.decide?.rows.map((r) => r.kind)).toEqual(['direction', 'decision', 'spec_gap']);
    expect(o.act?.rows.map((r) => r.kind)).toEqual(['user_action']);
    expect(o.review?.rows.map((r) => r.kind)).toEqual(['result_review']);
  });
  it('names the title of a task that is not in the list by its number', () => {
    const o = buildOwner({ failures: [], notes: [], todo: todoFor({ tasks: [], asks: [ask('x', { taskId: '55' })] }) } as never, 5, null);
    expect(o.decide?.rows[0]?.title).toBe(formatTaskId('55'));
  });
});
