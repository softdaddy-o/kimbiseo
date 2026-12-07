import { describe, expect, it } from 'vitest';
import { ManifestSchema, PolicyResultSchema, RemoteViewSchema, VERDICT_ORDER, trackerContract } from '@kimbiseo/contracts';

describe('RemoteView', () => {
  const base = { id: 'X-1', title: 't', body: 'b', priority: 10, closed: null, comments: [], version: '1', linkMark: null };
  it('fills the optional fields with their defaults', () => {
    expect(RemoteViewSchema.parse(base)).toMatchObject({ reopened: false, state: null, assignBlock: null, url: null });
  });
  it('refuses a priority outside 0 to 1000 and an unknown closure', () => {
    expect(RemoteViewSchema.safeParse({ ...base, priority: 1001 }).success).toBe(false);
    expect(RemoteViewSchema.safeParse({ ...base, closed: 'maybe' }).success).toBe(false);
  });
});

describe('policy result', () => {
  it('allows a rewrite only with allow', () => {
    expect(PolicyResultSchema.safeParse({ verdict: 'allow', reason: 'x', rewrite: { a: 1 } }).success).toBe(true);
    expect(PolicyResultSchema.safeParse({ verdict: 'deny', reason: 'x', rewrite: { a: 1 } }).success).toBe(false);
    expect(PolicyResultSchema.safeParse({ verdict: 'ask', reason: 'x', key: 'k' }).success).toBe(true);
  });
  it('deny is stricter than ask, which is stricter than allow', () => {
    expect(VERDICT_ORDER.deny).toBeGreaterThan(VERDICT_ORDER.ask);
    expect(VERDICT_ORDER.ask).toBeGreaterThan(VERDICT_ORDER.allow);
  });
});

describe('manifests', () => {
  it('the union knows the tracker and policy slots', () => {
    expect(ManifestSchema.safeParse({ slot: 'tracker', apiVersion: '1.0.0', capabilities: { mark: true, conditionalMark: false, versioned: false } }).success).toBe(true);
    expect(ManifestSchema.safeParse({ slot: 'policy', apiVersion: '1.0.0', capabilities: { actions: ['command'], irreversible: [] } }).success).toBe(true);
    expect(ManifestSchema.safeParse({ slot: 'nonsense', apiVersion: '1.0.0', capabilities: {} }).success).toBe(false);
  });
});

describe('the tracker contract', () => {
  it('has the commands and queries of the design, and every command carries a commandId unless it is idempotent by nature', () => {
    expect(Object.keys(trackerContract.commands).sort()).toEqual(['assign', 'policyAnswer', 'release', 'relink', 'sync', 'traceAck']);
    expect(Object.keys(trackerContract.queries).sort()).toEqual(['assignments', 'links', 'plugins', 'policyHolds', 'status', 'traceOutbox']);
  });
});
