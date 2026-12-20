import { describe, expect, it } from 'vitest';
import { MAX_OPEN_REQUESTS, REQUEST_ACTORS, RequestArgs, RequestMeta, RequestOp, missingExpect } from '../src/index.js';

// The closed vocabulary and the stored meta of a write request (write-requests.md 2).

describe('request vocabulary', () => {
  it('has three operations and a strict argument schema for each', () => {
    expect(RequestOp.options).toEqual(['milestone.add', 'milestone.set', 'project.goal.set']);
    expect(RequestOp.safeParse('putMilestone').success).toBe(false);
    expect(RequestArgs['milestone.add'].safeParse({ projectId: 'p', id: 'p/M9', title: 't', goal: 'g', deliverable: 'd', success: 's' }).success).toBe(true);
    expect(RequestArgs['milestone.add'].safeParse({ projectId: 'p', id: 'p/M9', title: 't', goal: 'g', deliverable: 'd', success: 's', status: 'done' }).success).toBe(false);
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

  it('the stored meta is strict and the callers are data', () => {
    const meta = { op: 'milestone.add', args: {}, state: 'open', dryRun: { ok: true, reason: null, diff: {} }, resolution: null };
    expect(RequestMeta.safeParse(meta).success).toBe(true);
    expect(RequestMeta.safeParse({ ...meta, state: 'half-done' }).success).toBe(false);
    expect(RequestMeta.safeParse({ ...meta, requestedBy: 'x' }).success).toBe(false);
    expect(REQUEST_ACTORS.file).toEqual(['user', 'coordinator', 'session', 'declared']);
    expect(MAX_OPEN_REQUESTS).toBe(20);
  });
});
