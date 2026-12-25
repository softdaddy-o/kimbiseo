import { z } from 'zod';

// Caller identity (docs/architecture/caller-identity.md). A principal is computed by a transport from the credential of a
// connection, never taken from a request body. Handlers read it from the call context.

export const PrincipalKind = z.enum(['user', 'coordinator', 'session', 'declared', 'worker', 'runner', 'unknown', 'system']);
export type PrincipalKind = z.infer<typeof PrincipalKind>;

/** A credential that the host issued. `system`, `declared` and `unknown` principals have none. */
export const CredentialKind = z.enum(['user', 'coordinator', 'session', 'worker', 'runner']);
export type CredentialKind = z.infer<typeof CredentialKind>;

export interface Principal {
  kind: PrincipalKind;
  /** `owner` for `user`; a session GUID for `coordinator`, `session`, `declared`; a run id for `worker`; a machine id for `runner`; a system name for `system`; null for `unknown`. */
  id: string | null;
  /** The credential row the principal came from, or null. */
  credentialId: string | null;
}

export interface CallContext {
  principal: Principal;
}

/** What a client presents when it connects, beside the transport's own token. */
export interface Hello {
  /** A credential token issued by the host (`KIM_TOKEN`). */
  credential?: string;
  /** A session GUID the caller declares (`KIM_SESSION_ID` or `--session`); not proven. */
  session?: string;
}

/** Resolves a credential token to its principal; null when the token is not a live credential. */
export type CredentialLookup = (token: string) => Promise<Principal | null>;

export const SYSTEM = (name: string): Principal => ({ kind: 'system', id: name, credentialId: null });
export const UNKNOWN: Principal = { kind: 'unknown', id: null, credentialId: null };
export const USER: Principal = { kind: 'user', id: 'owner', credentialId: null };
/** The context of an in-process call that no connection made: the host itself. */
export const SYSTEM_CONTEXT: CallContext = { principal: SYSTEM('host') };

/** The start of the message a client gets when the server refuses its credential: the cause follows. */
export const CREDENTIAL_REFUSED = 'credential refused: ';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The principal of a connection. A credential, when given, decides: a live one gives its principal, any other refuses the
 * connection (null), because a wrong credential is not a missing one. Without a credential a declared session GUID gives
 * `declared`, and nothing gives `unknown`; both are recorded and allowed (recording fails open).
 */
export async function principalOf(hello: Hello, lookup: CredentialLookup | undefined): Promise<Principal | null> {
  if (hello.credential !== undefined && hello.credential !== '') {
    if (!lookup) return null;
    return lookup(hello.credential);
  }
  if (typeof hello.session === 'string' && GUID.test(hello.session)) return { kind: 'declared', id: hello.session.toLowerCase(), credentialId: null };
  return UNKNOWN;
}

/** The one stored form of a principal in `by`, `actor`, `reviewedBy`, `meta.by` and a grant holder. */
export function principalString(p: Principal): string {
  switch (p.kind) {
    case 'user':
      return 'user';
    case 'unknown':
      return 'unknown';
    case 'system':
      return p.id ?? 'system';
    default:
      return `${p.kind}:${p.id ?? ''}`;
  }
}

/**
 * What a client sends as the session when it holds a credential and has no session id of its own: the server replaces it with the
 * id of the credential's principal (a grant call) and refuses a principal that has no id. It is never stored.
 */
export const CREDENTIAL_SESSION = 'from-credential';

/**
 * True for a stored author name (`by`, `actor`) that means "a person (or a session acting for one) wrote this": the owner and every
 * connection principal. Not the host's own names (`dispatcher`, `judgment`, `tracker:<id>`). The one rule behind the ledger's `user` class;
 * a reader that wakes on or shows what a person wrote uses it instead of comparing with the literal `'user'`, because the ledger stores
 * the principal of the caller (`unknown`, `declared:<guid>`, `session:<guid>`, ...), not the name the caller typed.
 */
export const isHumanActor = (actor: string): boolean => actor === 'user' || actor === 'unknown' || /^(coordinator|session|declared|worker):./.test(actor);

/** True for the callers that may do what is the owner's to do in the media store: the owner, a coordinator, and the host itself. */
export const actsForOwner = (p: Principal): boolean => p.kind === 'user' || p.kind === 'coordinator' || p.kind === 'system';

/** True for a principal whose identity a credential proves (permission decisions accept only these). */
export const isProven = (p: Principal): boolean => p.kind === 'user' || p.kind === 'coordinator' || p.kind === 'session' || p.kind === 'worker' || p.kind === 'runner' || p.kind === 'system';
