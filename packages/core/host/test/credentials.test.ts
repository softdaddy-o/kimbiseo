import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SYSTEM, USER, UNKNOWN, isProven, principalOf, principalString } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';
import { credentialsPath, mayIssue, openCredentialStore, workerCredentialsOf } from '@kimbiseo/host';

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

  it('issues a runner credential only to the user and only for a machine id; its principal is runner:<machine>', async () => {
    const store = openCredentialStore(home(), () => new Date('2026-12-12T00:00:00Z'));
    const coord: Principal = { kind: 'coordinator', id: GUID, credentialId: 'c' };
    expect(mayIssue(USER, 'runner')).toBe(true);
    expect(mayIssue(coord, 'runner')).toBe(false);
    expect(mayIssue(SYSTEM('sessions'), 'runner')).toBe(false);
    expect(store.issue(coord, 'coordinator:x', { kind: 'runner', subject: 'mac' })).toEqual({ refusal: 'not-allowed' });
    for (const bad of ['', 'Mac', 'a b', 'x'.repeat(41), GUID + '/']) expect(store.issue(USER, 'user', { kind: 'runner', subject: bad })).toEqual({ refusal: 'bad-subject' });
    const r = store.issue(USER, 'user', { kind: 'runner', subject: 'build-2' });
    if ('refusal' in r) throw new Error(r.refusal);
    const p = (await store.lookup(r.token)) as Principal;
    expect(p).toEqual({ kind: 'runner', id: 'build-2', credentialId: r.row.id });
    expect(principalString(p)).toBe('runner:build-2');
    expect(isProven(p)).toBe(true);
  });

  it('writes credentials.json as version 2 only while a runner credential exists, so an older program refuses the file by its version', () => {
    const h = home();
    const store = openCredentialStore(h, () => new Date('2026-12-12T00:00:00Z'));
    const s = store.issue(USER, 'user', { kind: 'session', subject: GUID });
    if ('refusal' in s) throw new Error(s.refusal);
    expect(JSON.parse(readFileSync(credentialsPath(h), 'utf8')).schemaVersion).toBe(1);
    const r = store.issue(USER, 'user', { kind: 'runner', subject: 'mac' });
    if ('refusal' in r) throw new Error(r.refusal);
    expect(JSON.parse(readFileSync(credentialsPath(h), 'utf8')).schemaVersion).toBe(2);
    expect(openCredentialStore(h, () => new Date('2026-12-12T00:00:00Z')).list()).toHaveLength(2);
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

    expect(await store.explain(r.token)).toBe('token expired at 2026-12-11T01:00:00.000Z; reissue with kim auth issue');
    expect(await store.explain('nope')).toMatch(/not known to this server/);
    const s = store.issue(USER, 'user', { kind: 'coordinator', subject: GUID });
    if ('refusal' in s) throw new Error(s.refusal);
    expect(store.revoke({ kind: 'declared', id: GUID, credentialId: null }, `declared:${GUID}`, s.row.id)).toEqual({ refusal: 'not-allowed' });
    expect(store.revoke(USER, 'user', 'nope')).toEqual({ refusal: 'not-found' });
    expect('ok' in store.revoke(USER, 'user', s.row.id)).toBe(true);
    expect(await store.lookup(s.token)).toBeNull();
    expect(await store.explain(s.token)).toMatch(/^token revoked at .*; reissue with kim auth issue$/);
  });

  it('refuses an issuer outside the table and a session credential without a GUID', () => {
    const store = openCredentialStore(home());
    expect(store.issue(UNKNOWN, 'unknown', { kind: 'session', subject: GUID })).toEqual({ refusal: 'not-allowed' });
    expect(store.issue(USER, 'user', { kind: 'session', subject: 'sess-a' })).toEqual({ refusal: 'bad-subject' });
    expect(store.list()).toHaveLength(0);
  });
});

describe('caller identity: worker credentials of runs', () => {
  const at = (iso: string) => () => new Date(iso);

  it('issues one per run as the system, with the run id as subject and a ttl over the timeout, and a revoked one no longer looks up', async () => {
    const h = home();
    const store = openCredentialStore(h, at('2026-12-11T10:00:00Z'));
    const creds = workerCredentialsOf(store);
    const token = await creds.issue('run-1', 90);
    expect(await store.lookup(token)).toMatchObject({ kind: 'worker', id: 'run-1' });
    const [row] = store.list();
    expect(row).toMatchObject({ kind: 'worker', subject: 'run-1', issuedBy: 'sessions', revokedAt: null });
    expect(Date.parse(row!.expiresAt as string) - Date.parse(row!.issuedAt)).toBe(120_000);
    // The file holds the hash, never the token.
    expect(readFileSync(credentialsPath(h), 'utf8').includes(token)).toBe(false);
    await creds.revoke('run-1');
    expect(await store.lookup(token)).toBeNull();
    await creds.revoke('run-1');
    expect(store.list()).toHaveLength(1);
  });

  it('a second issue for the same run revokes the first, and another run is left alone', async () => {
    const store = openCredentialStore(home());
    const creds = workerCredentialsOf(store);
    const a1 = await creds.issue('run-a', 60);
    const b = await creds.issue('run-b', 60);
    const a2 = await creds.issue('run-a', 60);
    expect(await store.lookup(a1)).toBeNull();
    expect(await store.lookup(a2)).toMatchObject({ id: 'run-a' });
    expect(await store.lookup(b)).toMatchObject({ id: 'run-b' });
  });

  it('keeps the run id as the run has it (a ULID is upper case)', async () => {
    const store = openCredentialStore(home());
    const token = await workerCredentialsOf(store).issue('01M9J3EYN7SHNWFVYKMFZD4RM9', 60);
    expect(await store.lookup(token)).toMatchObject({ kind: 'worker', id: '01M9J3EYN7SHNWFVYKMFZD4RM9' });
    expect(store.list()[0]!.subject).toBe('01M9J3EYN7SHNWFVYKMFZD4RM9');
    store.sweepWorkers(new Set(['01M9J3EYN7SHNWFVYKMFZD4RM9']));
    expect(await store.lookup(token)).not.toBeNull();
  });

  it('only the system may issue a worker credential', () => {
    const store = openCredentialStore(home());
    expect(store.issue(USER, 'user', { kind: 'worker', subject: 'run-1' })).toEqual({ refusal: 'not-allowed' });
    expect(store.issue(SYSTEM('sessions'), 'sessions', { kind: 'worker', subject: 'run-1' })).toHaveProperty('token');
  });

  it('the sweep at start revokes the worker credentials of runs that are not live, and keeps the live ones and the other kinds', async () => {
    const store = openCredentialStore(home());
    const creds = workerCredentialsOf(store);
    const live = await creds.issue('run-live', 600);
    const gone = await creds.issue('run-gone', 600);
    const session = store.issue(USER, 'user', { kind: 'session', subject: GUID });
    if ('refusal' in session) throw new Error(session.refusal);
    expect(store.sweepWorkers(new Set(['run-live']))).toEqual({ revoked: 1, dropped: 0 });
    expect(await store.lookup(live)).toMatchObject({ id: 'run-live' });
    expect(await store.lookup(gone)).toBeNull();
    expect(await store.lookup(session.token)).toMatchObject({ kind: 'session' });
    expect(store.sweepWorkers(new Set(['run-live']))).toEqual({ revoked: 0, dropped: 0 });
  });

  it('the sweep drops worker rows that ended more than a day ago, so the file does not grow with every run', async () => {
    const h = home();
    const early = openCredentialStore(h, at('2026-12-01T00:00:00Z'));
    await workerCredentialsOf(early).issue('run-old', 60);
    await workerCredentialsOf(early).revoke('run-old');
    await workerCredentialsOf(early).issue('run-expired', 60);
    const later = openCredentialStore(h, at('2026-12-11T00:00:00Z'));
    await workerCredentialsOf(later).issue('run-new', 60);
    // run-old was revoked ten days ago; run-expired expired ten days ago and was never revoked (it is revoked now, but it ended when it expired).
    expect(later.sweepWorkers(new Set(['run-new']))).toEqual({ revoked: 1, dropped: 2 });
    expect(later.list().map((r) => r.subject)).toEqual(['run-new']);
  });
});
