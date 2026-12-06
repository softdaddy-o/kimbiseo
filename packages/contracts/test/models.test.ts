import { describe, expect, it } from 'vitest';
import { ModelPermission, evaluateModelPermission, usageCandidates } from '@kimbiseo/contracts';

const at = (s: string) => new Date(s);
const NOW = at('2030-06-01T00:00:00Z');

describe('evaluateModelPermission', () => {
  it('allows everything when there is no list or an empty one', () => {
    expect(evaluateModelPermission(undefined, { model: 'x', now: NOW })).toMatchObject({ allowed: true, reason: 'unrestricted' });
    expect(evaluateModelPermission([], { model: 'x', now: NOW })).toMatchObject({ allowed: true });
  });

  it('allows a listed model with no scope and no period, and refuses one that is not listed', () => {
    const list = [{ model: 'a' }];
    expect(evaluateModelPermission(list, { model: 'a', now: NOW })).toMatchObject({ allowed: true, reason: 'allowed' });
    expect(evaluateModelPermission(list, { model: 'b', now: NOW })).toMatchObject({ allowed: false, reason: 'not-listed' });
  });

  it('includes `from` and excludes `to`, and says when a later permission starts', () => {
    const list = [{ model: 'a', from: '2030-06-01T00:00:00Z', to: '2030-07-01T00:00:00Z' }];
    expect(evaluateModelPermission(list, { model: 'a', now: at('2030-06-01T00:00:00Z') }).allowed).toBe(true);
    expect(evaluateModelPermission(list, { model: 'a', now: at('2030-06-30T23:59:59Z') }).allowed).toBe(true);
    expect(evaluateModelPermission(list, { model: 'a', now: at('2030-07-01T00:00:00Z') })).toMatchObject({ allowed: false, reason: 'expired', retryAt: null });
    expect(evaluateModelPermission(list, { model: 'a', now: at('2030-05-31T23:59:59Z') })).toMatchObject({ allowed: false, reason: 'not-yet', retryAt: '2030-06-01T00:00:00Z' });
  });

  it('applies scope: an entry for another task or project does not count', () => {
    const list = [{ model: 'a', scope: { task: 't1' } }, { model: 'b', scope: { project: 'p1' } }];
    expect(evaluateModelPermission(list, { model: 'a', now: NOW, task: 't1' }).allowed).toBe(true);
    expect(evaluateModelPermission(list, { model: 'a', now: NOW, task: 't2' })).toMatchObject({ allowed: false, reason: 'out-of-scope' });
    expect(evaluateModelPermission(list, { model: 'b', now: NOW, project: 'p1' }).allowed).toBe(true);
    expect(evaluateModelPermission(list, { model: 'b', now: NOW, project: null })).toMatchObject({ allowed: false });
  });

  it('lets another entry for the same model save a refused one, and picks the earliest start', () => {
    const list = [
      { model: 'a', to: '2030-01-01T00:00:00Z' },
      { model: 'a', from: '2031-01-01T00:00:00Z' },
      { model: 'a', from: '2030-09-01T00:00:00Z' },
    ];
    expect(evaluateModelPermission(list, { model: 'a', now: NOW })).toMatchObject({ allowed: false, reason: 'not-yet', retryAt: '2030-09-01T00:00:00Z' });
    expect(evaluateModelPermission([...list, { model: 'a' }], { model: 'a', now: NOW }).allowed).toBe(true);
  });

  it('refuses an entry whose period is backwards or whose time is not a time', () => {
    expect(ModelPermission.safeParse({ model: 'a', from: '2030-02-01T00:00:00Z', to: '2030-01-01T00:00:00Z' }).success).toBe(false);
    expect(ModelPermission.safeParse({ model: 'a', to: 'next week' }).success).toBe(false);
  });
});

describe('usageCandidates', () => {
  const catalog = [
    { id: 'u-b', providers: ['p'], windows: [] },
    { id: 'u-a', providers: ['p', 'q'], windows: [] },
    { id: 'u-c', providers: ['q'], windows: [] },
  ];
  it('lists the readers of the provider in id order', () => {
    expect(usageCandidates({ provider: 'p' }, catalog)).toEqual(['u-a', 'u-b']);
    expect(usageCandidates({ provider: 'z' }, catalog)).toEqual([]);
  });
  it('uses only the reader the account names, and none when it is not loaded', () => {
    expect(usageCandidates({ provider: 'p', reader: 'u-c' }, catalog)).toEqual(['u-c']);
    expect(usageCandidates({ provider: 'p', reader: 'gone' }, catalog)).toEqual([]);
  });
});
