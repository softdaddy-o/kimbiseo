import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { CredentialKind, newId } from '@kimbiseo/contracts';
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

const FileSchema = z.object({ schemaVersion: z.literal(1), credentials: z.array(CredentialRow) });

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
  }
}

export interface CredentialStore {
  /** The principal of a live token, or null (unknown, revoked or expired). */
  lookup(token: string): Promise<Principal | null>;
  issue(issuer: Principal, issuedBy: string, o: { kind: CredentialKind; subject?: string; ttlMin?: number | null }): { token: string; row: CredentialRow } | { refusal: IssueRefusal };
  /** Revokes a credential; the user may revoke any, an issuer its own. */
  revoke(caller: Principal, callerString: string, id: string): { ok: true; row: CredentialRow } | { refusal: 'not-found' | 'not-allowed' };
  list(): CredentialRow[];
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
    writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, credentials: rows }, null, 2) + '\n', { mode: 0o600 });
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
    issue(issuer, issuedBy, o) {
      if (!mayIssue(issuer, o.kind)) return { refusal: 'not-allowed' };
      const subject = o.kind === 'user' ? 'owner' : (o.subject ?? '');
      if (subject === '' || ((o.kind === 'coordinator' || o.kind === 'session') && !GUID.test(subject))) return { refusal: 'bad-subject' };
      const at = now();
      const token = randomBytes(32).toString('hex');
      const row: CredentialRow = {
        id: newId(),
        tokenHash: hashOf(token),
        kind: o.kind,
        subject: o.kind === 'user' ? subject : subject.toLowerCase(),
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
  };
}
