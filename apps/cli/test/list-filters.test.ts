import { describe, expect, it } from 'vitest';
import { listTasks } from '../src/main.js';

// The filters that the board's "Same in the CLI" line uses (--unasked, --asked, --without-project, the 1000-task note), on a fake ledger.

const T = (id: string, state: string, project: string | null, over: Record<string, unknown> = {}) => ({ id, state, project, title: `task ${id}`, priority: 5, updatedAt: `2026-12-12T00:00:${id.padStart(2, '0')}Z`, ...over });
const TASKS = [T('1', 'running', 'web'), T('2', 'running', 'web'), T('3', 'ready', null), T('4', 'done', 'web'), T('5', 'waiting', null)];
// What `ledger.todo` returns for the owner: a question of task 2 and a result to check of task 5.
const ITEMS = [{ taskId: '2', kind: 'decide', origin: { source: 'ask' } }, { taskId: '5', kind: 'review', origin: { source: 'ask' } }];
const backend = (tasks = TASKS) =>
  ({
    ledger: {
      find: async (q: { states: string[]; project?: string; limit: number }) => tasks.filter((t) => q.states.includes(t.state) && (q.project === undefined || t.project === q.project)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, q.limit),
      todo: async () => ITEMS,
    },
  }) as never;
const ids = async (o: Record<string, unknown>, tasks?: typeof TASKS) => {
  const r = await listTasks(backend(tasks), { limit: 100, ...o } as never);
  if ('error' in r) throw new Error(r.error);
  return r.rows.map((x) => x.id).sort();
};

describe('kim ls against a server that has no `todo` yet', () => {
  it('falls back only when the server says the query is not in its contract; any other error stays an error', async () => {
    const failing = (message: string) => ({ ledger: { find: async () => [], todo: async () => { throw new Error(message); }, asks: async () => [] } }) as never;
    await expect(listTasks(failing('storage is locked'), { limit: 10 })).rejects.toThrow('storage is locked');
    await expect(listTasks(failing('ledger.todo is not in the contract'), { limit: 10 })).resolves.toMatchObject({ rows: [] });
  });

  it('counts the open questions from `asks`, with the review label from accept-result', async () => {
    const old = {
      ledger: {
        find: async (q: { states: string[] }) => TASKS.filter((t) => q.states.includes(t.state)),
        todo: async () => {
          throw new Error('ledger.todo is not in the contract');
        },
        asks: async () => [{ taskId: '2', kind: 'direction', decision: 'run-question' }, { taskId: '5', kind: 'result_review', decision: 'accept-result' }],
      },
    } as never;
    const r = await listTasks(old, { state: 'running,ready,waiting', limit: 100, asked: true });
    if ('error' in r) throw new Error(r.error);
    expect(r.rows.map((x) => x.id).sort()).toEqual(['2', '5']);
  });
});

describe('kim ls filters of the board line', () => {
  it('--unasked drops the tasks with an open question or a result to check; --asked keeps only them', async () => {
    expect(await ids({ state: 'running,ready,waiting' })).toEqual(['1', '2', '3', '5']);
    expect(await ids({ state: 'running,ready,waiting', unasked: true })).toEqual(['1', '3']);
    expect(await ids({ state: 'running,ready,waiting', asked: true })).toEqual(['2', '5']);
  });

  it('--without-project keeps the tasks of no project', async () => {
    expect(await ids({ state: 'all', withoutProject: true })).toEqual(['3', '5']);
    expect(await ids({ state: 'all', project: 'web' })).toEqual(['1', '2', '4']);
  });

  it('--recent reads only the newest n tasks of each state before it filters', async () => {
    const done = Array.from({ length: 25 }, (_, i) => T(String(i + 10), 'done', 'web', { title: i === 0 ? 'deploy old' : 'other' }));
    expect(await ids({ state: 'done', search: 'deploy' }, done as never)).toEqual(['10']);
    expect(await ids({ state: 'done', search: 'deploy', recent: 20 }, done as never)).toEqual([]);
    expect(await ids({ state: 'done', recent: 20 }, done as never)).toHaveLength(20);
    // the project filter comes after the read, as on the board: the 20 newest done tasks overall, then the project
    const mixed = [...done.slice(0, 5).map((t) => ({ ...t, project: 'old' })), ...done.slice(5).map((t) => ({ ...t, project: 'web' }))];
    expect(await ids({ state: 'done', project: 'old', recent: 20 }, mixed as never)).toEqual([]);
    expect(await ids({ state: 'done', project: 'old' }, mixed as never)).toHaveLength(5);
  });

  it('says which states hold 1000 tasks when a filter reads whole pages, and nothing otherwise', async () => {
    const many = Array.from({ length: 1000 }, (_, i) => T(String(i + 10), 'done', 'web'));
    const wide = await listTasks(backend(many as never), { state: 'done', limit: 5, search: 'task' });
    expect('capped' in wide && wide.capped).toEqual(['done']);
    const narrow = await listTasks(backend(many as never), { state: 'done', limit: 5 });
    expect('capped' in narrow && narrow.capped).toEqual([]);
  });
});
