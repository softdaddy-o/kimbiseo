import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SYSTEM, USER, UNKNOWN, isProven, principalOf, principalString } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { credentialsPath, mayIssue, openCredentialStore } from '@kimbiseo/host';

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const home = () => mkdtempSync(join(tmpdir(), 'kb-cred-'));

describe('caller identity: principals', () => {
  it('a credential decides; a declared GUID without one is declared; nothing is unknown; a wrong credential refuses', async () => {
    const lookup = async (t: string): Promise<Principal | null> => (t === 'ok' ? { kind: 'worker', id: 'run-1', credentialId: 'c' } : null);
    expect(principalString((await principalOf({ credential: 'ok', session: GUID }, lookup)) as Principal)).toBe('worker:run-1');
    expect(principalString((await principalOf({ session: GUID.toUpperCase() }, lookup)) as Principal)).toBe(`declared:${GUID}`);
    expect(await principalOf({ session: 'sess-a' }, lookup)).toEqual(UNKNOWN);
    expect(await principalOf({}, lookup)).toEqual(UNKNOWN);
    expect(await principalOf({ credential: 'bad' }, lookup)).toBeNull();
    expect(await principalOf({ credential: 'ok' }, undefined)).toBeNull();
  });

  it('only credential-backed and system principals are proven', () => {
    expect([USER, SYSTEM('dispatcher'), { kind: 'session', id: GUID, credentialId: 'c' } as Principal].every(isProven)).toBe(true);
    expect([UNKNOWN, { kind: 'declared', id: GUID, credentialId: null } as Principal].some(isProven)).toBe(false);
    expect(principalString(USER)).toBe('user');
    expect(principalString(SYSTEM('judgment'))).toBe('judgment');
  });
});

describe('caller identity: credential store', () => {
  it('follows the issue table: user and coordinator by the user, session by user or coordinator, worker by the system only', () => {
    const coord: Principal = { kind: 'coordinator', id: GUID, credentialId: 'c' };
    const declared: Principal = { kind: 'declared', id: GUID, credentialId: null };
    expect(mayIssue(USER, 'coordinator')).toBe(true);
    expect(mayIssue(coord, 'coordinator')).toBe(false);
    expect(mayIssue(coord, 'session')).toBe(true);
    expect(mayIssue(declared, 'session')).toBe(false);
    expect(mayIssue(UNKNOWN, 'user')).toBe(false);
    expect(mayIssue(USER, 'worker')).toBe(false);
    expect(mayIssue(SYSTEM('sessions'), 'worker')).toBe(true);
  });

  it('issues a token once, keeps only its hash, looks it up, and stops it at revoke and at expiry', async () => {
    const h = home();
    let now = new Date('2026-12-11T00:00:00Z');
    const store = openCredentialStore(h, () => now);
    const r = store.issue(USER, 'user', { kind: 'session', subject: GUID.toUpperCase(), ttlMin: 60 });
    if ('refusal' in r) throw new Error(r.refusal);
    expect(readFileSync(credentialsPath(h), 'utf8')).not.toContain(r.token);
    expect(await store.lookup(r.token)).toEqual({ kind: 'session', id: GUID, credentialId: r.row.id });
    expect(await store.lookup('x' + r.token.slice(1))).toBeNull();
    now = new Date('2026-12-11T01:00:01Z');
    expect(await store.lookup(r.token)).toBeNull();

    const s = store.issue(USER, 'user', { kind: 'coordinator', subject: GUID });
    if ('refusal' in s) throw new Error(s.refusal);
    expect(store.revoke({ kind: 'declared', id: GUID, credentialId: null }, `declared:${GUID}`, s.row.id)).toEqual({ refusal: 'not-allowed' });
    expect(store.revoke(USER, 'user', 'nope')).toEqual({ refusal: 'not-found' });
    expect('ok' in store.revoke(USER, 'user', s.row.id)).toBe(true);
    expect(await store.lookup(s.token)).toBeNull();
  });

  it('refuses an issuer outside the table and a session credential without a GUID', () => {
    const store = openCredentialStore(home());
    expect(store.issue(UNKNOWN, 'unknown', { kind: 'session', subject: GUID })).toEqual({ refusal: 'not-allowed' });
    expect(store.issue(USER, 'user', { kind: 'session', subject: 'sess-a' })).toEqual({ refusal: 'bad-subject' });
    expect(store.list()).toHaveLength(0);
  });
});
