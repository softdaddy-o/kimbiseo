import { describe, expect, it } from 'vitest';
import { MAX_OPEN_REQUESTS, REQUEST_ACTORS, RequestArgs, RequestMeta, RequestOp, missingExpect } from '../src/index.js';

// The closed vocabulary and the stored meta of a write request (write-requests.md 2).

describe('request vocabulary', () => {
  it('has three operations and a strict argument schema for each', () => {
    expect(RequestOp.options).toEqual(['milestone.add', 'milestone.set', 'project.goal.set']);
    expect(RequestOp.safeParse('putMilestone').success).toBe(false);
    expect(RequestArgs['milestone.add'].safeParse({ projectId: 'p', id: 'p/M9', title: 't', goal: 'g', deliverable: 'd', success: 's', dependsOn: [] }).success).toBe(true);
    expect(RequestArgs['milestone.add'].safeParse({ projectId: 'p', id: 'p/M9', title: 't', goal: 'g', deliverable: 'd', success: 's', dependsOn: [], status: 'done' }).success).toBe(false);
    expect(RequestArgs['milestone.set'].safeParse({ id: 'p/M1', set: { goal: 'x' }, expect: { goal: 'g' } }).success).toBe(true);
    expect(RequestArgs['milestone.set'].safeParse({ id: 'p/M1', set: { order: 3 }, expect: {} }).success).toBe(false);
    expect(RequestArgs['project.goal.set'].safeParse({ id: 'p', set: { addTags: ['a'] }, expect: { tags: [] } }).success).toBe(true);
    expect(RequestArgs['project.goal.set'].safeParse({ id: 'p', set: { status: 'done' }, expect: {} }).success).toBe(false);
  });

  it('expect has one key per changed field, tags standing for addTags and removeTags', () => {
    expect(missingExpect('milestone.set', { set: { goal: 'x' }, expect: { goal: 'g' } })).toBeNull();
    expect(missingExpect('milestone.set', { set: { goal: 'x', title: 'y' }, expect: { goal: 'g' } })).toBe('title');
    expect(missingExpect('milestone.set', { set: { goal: 'x' }, expect: { goal: 'g', title: 'y' } })).toBe('title');
    expect(missingExpect('milestone.set', { set: {}, expect: {} })).toBe('set');
    expect(missingExpect('project.goal.set', { set: { addTags: ['a'], removeTags: ['b'] }, expect: { tags: [] } })).toBeNull();
    expect(missingExpect('project.goal.set', { set: { addTags: ['a'] }, expect: {} })).toBe('tags');
    expect(missingExpect('milestone.add', {})).toBeNull();
  });

  it('the stored meta is strict, args are checked by the schema of the op, and every nested object is strict', () => {
    const add = { projectId: 'p', id: 'p/M9', title: 't', goal: 'g', deliverable: 'd', success: 's', dependsOn: [] };
    const meta = { op: 'milestone.add', by: 'session:s', args: add, state: 'open', dryRun: { ok: true, reason: null, diff: {} }, resolution: null };
    expect(RequestMeta.safeParse(meta).success).toBe(true);
    expect(RequestMeta.safeParse({ ...meta, state: 'half-done' }).success).toBe(false);
    expect(RequestMeta.safeParse({ ...meta, requestedBy: 'x' }).success).toBe(false);
    // the requester is stored once, in `by`
    expect(RequestMeta.safeParse({ ...meta, by: undefined }).success).toBe(false);
    expect(RequestMeta.safeParse({ ...meta, by: '' }).success).toBe(false);
    // args: an unknown key, a wrong field, a missing required field, and the args of another op
    expect(RequestMeta.safeParse({ ...meta, args: { ...add, status: 'done' } }).success).toBe(false);
    expect(RequestMeta.safeParse({ ...meta, args: { ...add, title: 7 } }).success).toBe(false);
    expect(RequestMeta.safeParse({ ...meta, args: { ...add, dependsOn: undefined } }).success).toBe(false);
    expect(RequestMeta.safeParse({ ...meta, args: { id: 'p/M1', set: { goal: 'x' }, expect: { goal: 'g' } } }).success).toBe(false);
    expect(RequestMeta.safeParse({ ...meta, op: 'putMilestone' }).success).toBe(false);
    const set = { op: 'project.goal.set', by: 'session:s', args: { id: 'p', set: { addTags: ['a'] }, expect: { tags: [] } }, state: 'open', dryRun: { ok: true, reason: null, diff: {} }, resolution: null };
    expect(RequestMeta.safeParse(set).success).toBe(true);
    expect(RequestMeta.safeParse({ ...set, args: { ...set.args, set: { addTags: ['a'], status: 'x' } } }).success).toBe(false);
    // nested: the dry-run, a diff entry and the resolution with its result are strict
    expect(RequestMeta.safeParse({ ...meta, dryRun: { ...meta.dryRun, extra: 1 } }).success).toBe(false);
    expect(RequestMeta.safeParse({ ...meta, dryRun: { ok: false, reason: 'r', diff: { goal: { from: 'a', to: 'b', note: 'n' } } } }).success).toBe(false);
    const resolution = { by: 'user', at: '2030-01-01T00:00:00.000Z', reason: null, result: { ok: true, reason: null, changed: ['goal'] } };
    expect(RequestMeta.safeParse({ ...meta, state: 'applied', resolution }).success).toBe(true);
    expect(RequestMeta.safeParse({ ...meta, state: 'applied', resolution: { ...resolution, extra: 1 } }).success).toBe(false);
    expect(RequestMeta.safeParse({ ...meta, state: 'applied', resolution: { ...resolution, result: { ...resolution.result, extra: 1 } } }).success).toBe(false);
    expect(REQUEST_ACTORS.file).toEqual(['user', 'coordinator', 'session', 'declared']);
    expect(MAX_OPEN_REQUESTS).toBe(20);
  });
});
