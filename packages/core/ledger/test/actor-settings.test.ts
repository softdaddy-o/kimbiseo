import { describe, expect, it } from 'vitest';
import { ProjectSettings, USER, todoOf } from '@kimbiseo/contracts';
import { boot, mk, ok, start, tr } from './helpers.js';

// `ProjectSettings.actors` (action-items-ai6.md, unit AI-6a): who a project's items are for. Structure and defaults only: nothing is written by the code.

async function ask(h: Awaited<ReturnType<typeof boot>>, project: string, title: string) {
  const t = await mk(h, { title, project });
  const runId = await start(h, t.id);
  await ok(tr(h, t.id, 'run-end:ask', 'dispatcher', { runId, ask: { kind: 'direction', subject: `s-${title}`, question: `q ${title}`, options: ['a', 'b'] } }));
  return t.id;
}

describe('settings.actors', () => {
  it('is strict, all keys optional, and lists are valid references that are never empty', () => {
    expect(ProjectSettings.safeParse({ actors: {} }).success).toBe(true);
    expect(ProjectSettings.safeParse({ actors: { owners: ['person:alice'], submitters: ['person:bob'], escalation: ['person:alice', 'person:carol'] } }).success).toBe(true);
    expect(ProjectSettings.safeParse({ actors: { owners: [] } }).success).toBe(false);
    expect(ProjectSettings.safeParse({ actors: { owners: ['nonsense'] } }).success).toBe(false);
    expect(ProjectSettings.safeParse({ actors: { owner: ['person:alice'] } }).success).toBe(false);
  });

  it('a project without actors gives the items to the default owner, exactly as before', () => {
    const base = { actor: 'person:owner', tasks: [{ id: '1', title: 't', priority: 1, project: 'p' }], asks: [{ id: 'a', taskId: '1', status: 'open', kind: 'decision', subject: 's', question: 'q', options: ['x'], createdAt: '2030-01-01T00:00:00.000Z' }] as never };
    expect(todoOf(base)).toEqual(todoOf({ ...base, projectSettings: { p: {} } }));
    expect(todoOf(base)[0]).toMatchObject({ actors: ['person:owner'], projectId: 'p' });
  });

  it('through the real ledger: a project that names its owners moves its items to them, another project is unchanged, and `all` shows both', async () => {
    const h = await boot();
    await ok(h.c.putProject({ commandId: h.cid(), id: 'alpha', title: 'Alpha', status: 'active', settings: {} }));
    await ok(h.c.putProject({ commandId: h.cid(), id: 'beta', title: 'Beta', status: 'active', settings: { actors: { owners: ['person:alice'] } } }));
    const a = await ask(h, 'alpha', 'in alpha');
    const b = await ask(h, 'beta', 'in beta');
    expect((await h.c.todo({})).map((i) => i.taskId)).toEqual([a]);
    expect((await h.c.todo({ actor: 'person:alice' })).map((i) => i.taskId)).toEqual([b]);
    expect(await h.c.todo({ actor: 'person:alice' })).toEqual([expect.objectContaining({ projectId: 'beta', actors: ['person:alice'] })]);
    expect((await h.as(USER).todo({ actor: 'all' })).map((i) => i.taskId).sort()).toEqual([a, b].sort());
  });

  it('`all` is for the owner, a coordinator and the system principal: a session and a call with no caller are refused', async () => {
    const h = await boot();
    await expect(h.as({ kind: 'session', id: '0f8fad5b-d9cb-469f-a165-70867728950e', credentialId: 'c1' }).todo({ actor: 'all' })).rejects.toThrow(/owner and a coordinator/);
    // a call that carries no caller at all is not the host: it is refused too (a permission is never granted by the absence of a caller)
    await expect(h.handlers.todo!({ actor: 'all', limit: 10 } as never)).rejects.toThrow(/owner and a coordinator/);
    await expect(h.as({ kind: 'system', id: 'cli' } as never).todo({ actor: 'all' })).resolves.toEqual([]); // the in-process backend of the CLI carries the system principal
    await expect(h.as({ kind: 'coordinator', id: '0f8fad5b-d9cb-469f-a165-70867728950e', credentialId: 'c2' }).todo({ actor: 'all' })).resolves.toEqual([]);
  });
});
