import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { CredentialKind, MachineId, newId } from '@kimbiseo/contracts';
import type { Principal } from '@kimbiseo/contracts';

// The credential store of caller identity (docs/architecture/caller-identity.md). One file in the home, written only by
// the process that holds the home (the server, or the CLI when no server runs). Only the sha256 of a token is kept; the
// token itself is shown once, at issue.

export const CredentialRow = z.object({
  id: z.string().min(1),
  tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
  kind: CredentialKind,
  /** `owner` for `user`; a session GUID for `coordinator` and `session`; a run id for `worker`. */
  subject: z.string().min(1),
  issuedBy: z.string().min(1),
  issuedAt: z.string(),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
});
export type CredentialRow = z.infer<typeof CredentialRow>;

// Version 2 is written only while a `runner` credential exists. A program that does not know the kind fails to read the file either way (unknown kind); the version tells the operator why.
const FileSchema = z.object({ schemaVersion: z.union([z.literal(1), z.literal(2)]), credentials: z.array(CredentialRow) });

export const credentialsPath = (home: string): string => join(home, 'state', 'credentials.json');

const hashOf = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type IssueRefusal = 'not-allowed' | 'bad-subject';

/** Who may issue which kind (the transition table of caller-identity.md). */
export function mayIssue(issuer: Principal, kind: CredentialKind): boolean {
  switch (kind) {
    case 'user':
    case 'coordinator':
      return issuer.kind === 'user';
    case 'session':
      return issuer.kind === 'user' || issuer.kind === 'coordinator';
    case 'worker':
      return issuer.kind === 'system';
    case 'runner':
      return issuer.kind === 'user';
  }
}

export interface CredentialStore {
  /** The principal of a live token, or null (unknown, revoked or expired). */
  lookup(token: string): Promise<Principal | null>;
  /** Why a token is not live: when it expired or was revoked, or that it is unknown. Null when it is live. */
  explain(token: string): Promise<string | null>;
  issue(issuer: Principal, issuedBy: string, o: { kind: CredentialKind; subject?: string; ttlMin?: number | null }): { token: string; row: CredentialRow } | { refusal: IssueRefusal };
  /** Revokes a credential; the user may revoke any, an issuer its own. */
  revoke(caller: Principal, callerString: string, id: string): { ok: true; row: CredentialRow } | { refusal: 'not-found' | 'not-allowed' };
  list(): CredentialRow[];
  /** Revokes every live worker credential of a run (the run ended). Returns how many it revoked. For the host itself: there is no caller to check. */
  revokeWorker(runId: string): number;
  /**
   * Revokes the live worker credentials whose run is not in `liveRunIds` (a start after a crash must leave no live token of a run that is gone),
   * and drops the worker rows that have been revoked or expired for more than a day, so the file does not grow with every run.
   */
  sweepWorkers(liveRunIds: ReadonlySet<string>): { revoked: number; dropped: number };
}

/** The worker credential of a run, as `sessions` sees it (the sessions module cannot import the host, so it takes this small shape). */
export interface WorkerCredentials {
  issue(runId: string, ttlSec: number): Promise<string>;
  revoke(runId: string): Promise<void>;
}

const SESSIONS_PRINCIPAL: Principal = { kind: 'system', id: 'sessions', credentialId: null };
const DAY_MS = 86_400_000;

/**
 * The adapter the host hands to the sessions module. A worker credential is issued by `system` only (`mayIssue`), with the run id as its subject.
 * A second issue for the same run (the one re-request of a run) revokes the first, so a run holds one live credential.
 */
export function workerCredentialsOf(store: CredentialStore): WorkerCredentials {
  return {
    async issue(runId, ttlSec) {
      store.revokeWorker(runId);
      const r = store.issue(SESSIONS_PRINCIPAL, 'sessions', { kind: 'worker', subject: runId, ttlMin: Math.max(1, Math.ceil(ttlSec / 60)) });
      if ('refusal' in r) throw new Error(`worker credential refused: ${r.refusal}`);
      return r.token;
    },
    async revoke(runId) {
      store.revokeWorker(runId);
    },
  };
}

export function openCredentialStore(home: string, now: () => Date = () => new Date()): CredentialStore {
  const file = credentialsPath(home);
  const read = (): CredentialRow[] => {
    if (!existsSync(file)) return [];
    return FileSchema.parse(JSON.parse(readFileSync(file, 'utf8'))).credentials;
  };
  const write = (rows: CredentialRow[]): void => {
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.partial`;
    writeFileSync(tmp, JSON.stringify({ schemaVersion: rows.some((r) => r.kind === 'runner') ? 2 : 1, credentials: rows }, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, file);
  };
  const live = (r: CredentialRow, at: Date): boolean => r.revokedAt === null && (r.expiresAt === null || Date.parse(r.expiresAt) > at.getTime());
  return {
    async lookup(token) {
      if (token === '') return null;
      const h = Buffer.from(hashOf(token));
      const at = now();
      const row = read().find((r) => {
        const x = Buffer.from(r.tokenHash);
        return x.length === h.length && timingSafeEqual(x, h);
      });
      if (!row || !live(row, at)) return null;
      return { kind: row.kind, id: row.subject, credentialId: row.id };
    },
    async explain(token) {
      if (token === '') return 'the token is empty; reissue with kim auth issue';
      const h = Buffer.from(hashOf(token));
      const row = read().find((r) => {
        const x = Buffer.from(r.tokenHash);
        return x.length === h.length && timingSafeEqual(x, h);
      });
      if (!row) return 'the token is not known to this server (wrong home or already dropped); reissue with kim auth issue';
      if (row.revokedAt !== null) return `token revoked at ${row.revokedAt}; reissue with kim auth issue`;
      if (!live(row, now())) return `token expired at ${row.expiresAt}; reissue with kim auth issue`;
      return null;
    },
    issue(issuer, issuedBy, o) {
      if (!mayIssue(issuer, o.kind)) return { refusal: 'not-allowed' };
      const subject = o.kind === 'user' ? 'owner' : (o.subject ?? '');
      if (subject === '' || ((o.kind === 'coordinator' || o.kind === 'session') && !GUID.test(subject)) || (o.kind === 'runner' && !MachineId.safeParse(subject).success)) return { refusal: 'bad-subject' };
      const at = now();
      const token = randomBytes(32).toString('hex');
      const row: CredentialRow = {
        id: newId(),
        tokenHash: hashOf(token),
        kind: o.kind,
        // A GUID is stored in lower case; a run id (kind worker) is kept as the run has it, so `worker:<runId>` names the run.
        subject: o.kind === 'coordinator' || o.kind === 'session' ? subject.toLowerCase() : subject,
        issuedBy,
        issuedAt: at.toISOString(),
        expiresAt: o.ttlMin ? new Date(at.getTime() + o.ttlMin * 60_000).toISOString() : null,
        revokedAt: null,
      };
      write([...read(), row]);
      return { token, row };
    },
    revoke(caller, callerString, id) {
      const rows = read();
      const row = rows.find((r) => r.id === id);
      if (!row) return { refusal: 'not-found' };
      if (!(caller.kind === 'user' || caller.kind === 'system' || row.issuedBy === callerString)) return { refusal: 'not-allowed' };
      if (row.revokedAt === null) row.revokedAt = now().toISOString();
      write(rows);
      return { ok: true, row };
    },
    list: () => read(),
    revokeWorker(runId) {
      const rows = read();
      const at = now();
      let n = 0;
      for (const r of rows) {
        if (r.kind === 'worker' && r.subject === runId && r.revokedAt === null) {
          r.revokedAt = at.toISOString();
          n++;
        }
      }
      if (n > 0) write(rows);
      return n;
    },
    sweepWorkers(liveRunIds) {
      const rows = read();
      const at = now();
      let revoked = 0;
      for (const r of rows) {
        if (r.kind === 'worker' && r.revokedAt === null && !liveRunIds.has(r.subject)) {
          r.revokedAt = at.toISOString();
          revoked++;
        }
      }
      const old = (r: CredentialRow): boolean => {
        if (r.kind !== 'worker') return false;
        // It ended when it was revoked or when it expired, whichever came first.
        const ends = [r.revokedAt, r.expiresAt].filter((x): x is string => x !== null).map((x) => Date.parse(x));
        return ends.length > 0 && at.getTime() - Math.min(...ends) > DAY_MS;
      };
      const kept = rows.filter((r) => !old(r));
      const dropped = rows.length - kept.length;
      if (revoked > 0 || dropped > 0) write(kept);
      return { revoked, dropped };
    },
  };
}
