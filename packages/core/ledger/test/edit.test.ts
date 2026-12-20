import { describe, expect, it } from 'vitest';
import { USER } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { boot, ok } from './helpers.js';

// editProject and editMilestone (web-edit.md): the owner changes names and texts; `expect` is the value the caller started from; a different stored value refuses with `stale`.

const session: Principal = { kind: 'session', id: '0f8fad5b-d9cb-469f-a165-70867728950e', credentialId: 'c1' };

async function seed() {
  const h = await boot();
  await ok(h.c.putProject({ commandId: h.cid(), id: 'p', title: 'Project', status: 'active', goal: { text: 'Old goal', order: 5, track: 'team' } }));
  await ok(h.c.putMilestone({ commandId: h.cid(), id: 'p/M1', projectId: 'p', order: 1, goal: { title: 'First', goal: 'g', deliverable: 'd', success: 's', legacyId: 'L1' }, origin: 'import:roadmap' }));
  return h;
}
const events = async (h: Awaited<ReturnType<typeof boot>>, type: string) => (await h.c.events({ afterSeq: 0, limit: 1000 })).filter((e) => e.type === type);

describe('editProject', () => {
  it('changes the title and the text, keeps every other goal key, writes one event with the old and the new values', async () => {
    const h = await seed();
    const r = await h.as(USER).editProject({ commandId: h.cid(), actor: 'user', id: 'p', expect: { title: 'Project', text: 'Old goal' }, set: { title: '  Renamed ', text: 'New\ngoal' } });
    expect(r).toMatchObject({ ok: true, changed: ['title', 'text'] });
    expect(await h.c.projects({ id: 'p' })).toMatchObject([{ title: 'Renamed', status: 'active', goal: { text: 'New\ngoal', order: 5, track: 'team' } }]);
    const ev = await events(h, 'project.edited');
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ taskId: 'project:p', actor: 'user' });
    expect(ev[0]!.payload).toMatchObject({ changes: { title: { from: 'Project', to: 'Renamed' }, text: { from: 'Old goal', to: 'New\ngoal' } } });
  });

  it('a tags change with a stale expect.tags refuses with stale and the stored tags; a current expect.tags, and a call without expect.tags, succeed (one stale rule, write-requests.md 2)', async () => {
    const h = await seed();
    await ok(h.as(USER).editProject({ commandId: h.cid(), actor: 'user', id: 'p', expect: {}, set: { addTags: ['a', 'b'] } }));
    const stale = await h.as(USER).editProject({ commandId: h.cid(), actor: 'user', id: 'p', expect: { tags: ['a'] }, set: { addTags: ['c'] } });
    expect(stale).toMatchObject({ ok: false, reason: 'stale', current: { tags: ['a', 'b'] } });
    expect(await h.c.projects({ id: 'p' })).toMatchObject([{ goal: { tags: ['a', 'b'] } }]);
    expect(await h.as(USER).editProject({ commandId: h.cid(), actor: 'user', id: 'p', expect: { tags: ['a', 'b'] }, set: { addTags: ['c'] } })).toMatchObject({ ok: true, changed: ['tags'] });
    expect(await h.as(USER).editProject({ commandId: h.cid(), actor: 'user', id: 'p', expect: {}, set: { removeTags: ['c'] } })).toMatchObject({ ok: true, changed: ['tags'] });
  });

  it('the group, the rank and the tags: tags are added and removed, not replaced', async () => {
    const h = await seed();
    await ok(h.as(USER).editProject({ commandId: h.cid(), actor: 'user', id: 'p', set: { group: 'G', addTags: ['a', 'b'], rank: 1 } }));
    await ok(h.as(USER).editProject({ commandId: h.cid(), actor: 'user', id: 'p', set: { addTags: ['c'], removeTags: ['a'] } }));
    expect(await h.c.projects({ id: 'p' })).toMatchObject([{ goal: { group: 'G', order: 1, tags: ['b', 'c'], text: 'Old goal' } }]);
  });

  it('a different stored value refuses with stale and the stored values; nothing is written; the other key still succeeds on its own', async () => {
    const h = await seed();
    const r = await h.as(USER).editProject({ commandId: h.cid(), actor: 'user', id: 'p', expect: { title: 'What the page saw', text: 'Old goal' }, set: { title: 'Mine', text: 'Mine too' } });
    expect(r).toMatchObject({ ok: false, reason: 'stale', current: { title: 'Project' } });
    expect(await h.c.projects({ id: 'p' })).toMatchObject([{ title: 'Project', goal: { text: 'Old goal' } }]);
    expect(await h.as(USER).editProject({ commandId: h.cid(), actor: 'user', id: 'p', expect: { text: 'Old goal' }, set: { text: 'Only the text' } })).toMatchObject({ ok: true, changed: ['text'] });
  });

  it('the same values again change nothing and write no event; a repeat of a command id answers the same', async () => {
    const h = await seed();
    const cmd = h.cid();
    const a = await h.as(USER).editProject({ commandId: cmd, actor: 'user', id: 'p', set: { title: 'Project' } });
    expect(a).toMatchObject({ ok: true, changed: [] });
    expect(await events(h, 'project.edited')).toHaveLength(0);
    const first = await h.as(USER).editProject({ commandId: 'same', actor: 'user', id: 'p', set: { title: 'X' } });
    expect(await h.as(USER).editProject({ commandId: 'same', actor: 'user', id: 'p', set: { title: 'X' } })).toEqual(first);
    expect(await events(h, 'project.edited')).toHaveLength(1);
  });

  it('only the owner: a session is refused; an unknown project and a bad value are refused', async () => {
    const h = await seed();
    expect(await h.as(session).editProject({ commandId: h.cid(), actor: 'user', id: 'p', set: { title: 'No' } })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.as(USER).editProject({ commandId: h.cid(), actor: 'user', id: 'nope', set: { title: 'No' } })).toMatchObject({ ok: false, reason: 'unknown' });
    expect(await h.as(USER).editProject({ commandId: h.cid(), actor: 'user', id: 'p', set: { title: '   ' } })).toMatchObject({ ok: false, reason: 'evidence-invalid:title' });
    expect(await h.as(USER).editProject({ commandId: h.cid(), actor: 'user', id: 'p', set: { group: '-' } })).toMatchObject({ ok: false });
    expect(await h.c.projects({ id: 'p' })).toMatchObject([{ title: 'Project' }]);
  });
});

describe('editMilestone', () => {
  it('changes the given texts only, keeps status, order, dependencies and the other goal keys, clears the import mark, writes one event', async () => {
    const h = await seed();
    const r = await h.as(USER).editMilestone({ commandId: h.cid(), actor: 'user', id: 'p/M1', expect: { title: 'First', deliverable: 'd' }, set: { title: 'Renamed', deliverable: '' } });
    expect(r).toMatchObject({ ok: true, changed: ['title', 'deliverable'] });
    const m = (await h.c.milestones({ projectId: 'p' }))[0]!;
    expect(m).toMatchObject({ id: 'p/M1', order: 1, status: 'pending', importedBy: null, goal: { title: 'Renamed', goal: 'g', deliverable: null, success: 's', legacyId: 'L1' } });
    const ev = await events(h, 'milestone.edited');
    expect(ev).toHaveLength(1);
    expect(ev[0]!.payload).toMatchObject({ changes: { title: { from: 'First', to: 'Renamed' }, deliverable: { from: 'd', to: '' } } });
  });

  it('stale, same value, not the owner, unknown and a bad title', async () => {
    const h = await seed();
    expect(await h.as(USER).editMilestone({ commandId: h.cid(), actor: 'user', id: 'p/M1', expect: { goal: 'seen elsewhere' }, set: { goal: 'Mine' } })).toMatchObject({ ok: false, reason: 'stale', current: { goal: 'g' } });
    expect(await h.as(USER).editMilestone({ commandId: h.cid(), actor: 'user', id: 'p/M1', set: { goal: 'g' } })).toMatchObject({ ok: true, changed: [] });
    expect((await h.c.milestones({ projectId: 'p' }))[0]).toMatchObject({ importedBy: 'import:roadmap' });
    expect(await h.as(session).editMilestone({ commandId: h.cid(), actor: 'user', id: 'p/M1', set: { goal: 'No' } })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.as(USER).editMilestone({ commandId: h.cid(), actor: 'user', id: 'p/nope', set: { goal: 'No' } })).toMatchObject({ ok: false, reason: 'unknown' });
    expect(await h.as(USER).editMilestone({ commandId: h.cid(), actor: 'user', id: 'p/M1', set: { title: '' } })).toMatchObject({ ok: false, reason: 'evidence-invalid:title' });
  });
  it('the caller is the connection principal, not the name in the request: a session that writes actor user is still refused, and the owner is the owner whatever name it sends', async () => {
    const h = await seed();
    expect(await h.as(session).editProject({ commandId: h.cid(), actor: 'user', id: 'p', set: { title: 'Claimed' } })).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.as(session).editMilestone({ commandId: h.cid(), actor: 'user', id: 'p/M1', set: { goal: 'Claimed' } })).toMatchObject({ ok: false, reason: 'not-owner' });
    // no context at all (a host call) keeps the name it gives
    const direct = h.handlers.editProject as (r: never) => Promise<unknown>;
    expect(await direct({ commandId: h.cid(), actor: 'session:x', id: 'p', expect: {}, set: { title: 'Host' } } as never)).toMatchObject({ ok: false, reason: 'not-owner' });
    expect(await h.c.projects({ id: 'p' })).toMatchObject([{ title: 'Project' }]);
    expect(await h.as(USER).editProject({ commandId: h.cid(), actor: 'whatever', id: 'p', set: { title: 'Mine' } })).toMatchObject({ ok: true });
    expect((await events(h, 'project.edited'))[0]).toMatchObject({ actor: 'user' });
  });
});
